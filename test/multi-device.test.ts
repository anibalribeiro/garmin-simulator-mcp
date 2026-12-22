import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { handleTestOnDevices, testOnDevices, type DeviceDeps } from "../src/tools/multi-device.js";
import type { ScenarioStep } from "../src/tools/scenario.js";
import { getActiveDeviceId, setActiveDeviceId } from "../src/tools/shared.js";
import { createSdkRoot } from "./support/sdk-root.js";

let root: string, sdk: Awaited<ReturnType<typeof createSdkRoot>>;
const previousRoot = process.env.GARMIN_CONNECTIQ_ROOT;
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-devices-"));
  sdk = await createSdkRoot();
  process.env.GARMIN_CONNECTIQ_ROOT = sdk.root;
});
after(async () => {
  if (previousRoot === undefined) delete process.env.GARMIN_CONNECTIQ_ROOT; else process.env.GARMIN_CONNECTIQ_ROOT = previousRoot;
  await sdk.cleanup();
  await fs.rm(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MEMORY = { currentKb: 10, limitKb: 100, peakKb: 20, objects: 1, objectLimit: 2, peakObjects: 1 };

/** A fake compiler and simulator that keeps a diary. */
async function fakes(overrides: Partial<DeviceDeps> = {}) {
  const diary: string[] = [];
  const directory = await fs.mkdtemp(path.join(root, "run-"));
  const deps: DeviceDeps = {
    directory,
    check: () => {},
    build: async (deviceId) => { diary.push(`build ${deviceId}`); return { success: true, output: "" }; },
    run: async (deviceId) => { diary.push(`run ${deviceId}`); setActiveDeviceId(deviceId); return { launched: true }; },
    scenario: async (steps, folder) => { diary.push(`steps ${steps.length}`); return { name: "", passed: true, durationMs: 1, steps: [], reportPath: path.join(folder, "report.json") }; },
    capture: async () => ({ settled: true, png: await sharp({ create: { width: 454, height: 454, channels: 3, background: "#0000ff" } }).png().toBuffer() }),
    memory: async () => MEMORY,
    crash: () => undefined,
    ...overrides,
  };
  return { deps, diary };
}
const input = (...device_ids: string[]) => ({ project_dir: "/p", device_ids });

test("one failed build is listed with its errors, and the others still run", async () => {
  const { deps, diary } = await fakes();
  const build = deps.build;
  deps.build = async (deviceId, prg) => deviceId === "b" ? { success: false, output: "WARNING: b: Icon\nERROR: b: /p/App.mc:3,1: Undefined symbol ':x' detected." } : build(deviceId, prg);
  const { passed, results, contactSheetPath } = await testOnDevices(input("a", "b", "c"), deps);
  assert.equal(passed, false);
  assert.deepEqual(results.map(({ deviceId, built, launched, passed }) => [deviceId, built, launched, passed]), [["a", true, true, true], ["b", false, false, false], ["c", true, true, true]]);
  assert.deepEqual(results[1].diagnostics, [{ severity: "error", device: "b", file: "/p/App.mc", line: 3, column: 1, message: "Undefined symbol ':x' detected." }]);
  assert.deepEqual(results[0].memory, MEMORY);
  assert.equal((await sharp(results[0].screenshotPath!).metadata()).width, 454);
  assert.deepEqual(diary.filter((line) => line.startsWith("run")), ["run a", "run c"]);

  // One tile per watch, the failed one too: a green or red edge, and a label under the picture.
  const { data, info } = await sharp(contactSheetPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const tile = info.width / 3;
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  for (const [i, good] of [true, false, true].entries()) {
    const [red, green] = at(i * tile + 5, Math.floor(info.height / 2));
    assert.equal(green > red, good, `edge of tile ${i}: ${red},${green}`);
    const label = await sharp(contactSheetPath).extract({ left: i * tile + 8, top: info.height - 44, width: tile - 16, height: 36 }).greyscale().stats();
    assert.ok(label.channels[0].max > 200, `tile ${i} has no label`);
  }
  assert.ok(at(Math.floor(tile / 2), 100)[2] > 200, "shows the screenshot");
});

test("a build that says nothing useful still gives a reason", async () => {
  const { deps } = await fakes({ build: async () => ({ success: false, output: "java: command not found" }) });
  const { results } = await testOnDevices(input("a"), deps);
  assert.match(results[0].error!, /java: command not found/);
});

test("a crash or a failed launch fails only that watch", async () => {
  let running = "";
  const { deps } = await fakes({
    run: async (deviceId) => { running = deviceId; return deviceId === "b" ? { launched: false, error: "Unable to launch" } : { launched: true }; },
    crash: () => running === "a" ? "Encountered an app crash." : undefined,
  });
  const { results } = await testOnDevices(input("a", "b", "c"), deps);
  assert.deepEqual(results.map(({ launched, passed, crash, error }) => ({ launched, passed, crash, error })), [
    { launched: true, passed: false, crash: "Encountered an app crash.", error: undefined },
    { launched: false, passed: false, crash: undefined, error: "Unable to launch" },
    { launched: true, passed: true, crash: undefined, error: undefined },
  ]);
});

test("something unexpected on one watch does not stop the rest", async () => {
  const { deps } = await fakes({ capture: async () => { throw new Error("no window"); } });
  const { results } = await testOnDevices(input("a", "b"), deps);
  assert.deepEqual(results.map(({ passed, error }) => [passed, error]), [[false, "no window"], [false, "no window"]]);
});

test("an unknown watch is refused before any build", async () => {
  const { deps, diary } = await fakes({ check: (deviceId) => { if (deviceId === "nope") throw new Error('Unknown device "nope"'); } });
  await assert.rejects(testOnDevices(input("a", "nope"), deps), /nope/);
  assert.deepEqual(diary, []);
});

test("at most two builds run at once, and only one watch at a time", async () => {
  let builds = 0, mostBuilds = 0, runs = 0, mostRuns = 0;
  const { deps } = await fakes({
    build: async () => { mostBuilds = Math.max(mostBuilds, ++builds); await sleep(20); builds--; return { success: true, output: "" }; },
    run: async () => { mostRuns = Math.max(mostRuns, ++runs); await sleep(10); runs--; return { launched: true }; },
  });
  const { results } = await testOnDevices(input("a", "b", "c", "d", "e", "a"), deps);
  assert.deepEqual([mostBuilds, mostRuns, results.length], [2, 1, 5], "a watch named twice is tested once");
});

test("steps run on each watch, with its name in baseline paths, and a failed step fails it", async () => {
  const seen: Array<{ steps: ScenarioStep[]; folder: string }> = [];
  const { deps } = await fakes({
    scenario: async (steps, folder) => {
      seen.push({ steps, folder });
      const passed = seen.length === 1;
      return { name: "", passed, failedStep: passed ? undefined : 1, durationMs: 1, reportPath: "r", steps: [{ index: 1, action: "compare_screenshot", passed, durationMs: 1, error: passed ? undefined : "Differs" }] };
    },
  });
  const { results } = await testOnDevices({ ...input("a", "b"), steps: [{ action: "compare_screenshot", baseline_path: "/base/{device}.png" }] }, deps);
  assert.deepEqual(seen.map(({ steps }) => steps[0].baseline_path), ["/base/a.png", "/base/b.png"]);
  assert.notEqual(seen[0].folder, seen[1].folder);
  assert.deepEqual(results.map(({ passed, error }) => [passed, error]), [[true, undefined], [false, "Step 1 (compare_screenshot): Differs"]]);
});

test("what a passing step has to add shows in the result, not only in the report", async () => {
  const { deps } = await fakes({ scenario: async () => ({ name: "", passed: true, durationMs: 1, reportPath: "r",
    steps: [{ index: 1, action: "check_always_on", passed: true, durationMs: 1, note: "No always-on here." }] }) });
  const { results } = await testOnDevices({ ...input("a"), steps: [{ action: "check_always_on" }] }, deps);
  assert.deepEqual([results[0].passed, results[0].note], [true, "Step 1 (check_always_on): No always-on here."]);
});

test("a face that never stands still is shown with a note", async () => {
  const { deps } = await fakes();
  const { capture } = deps;
  deps.capture = async (deviceId) => ({ ...await capture(deviceId), settled: deviceId !== "a" });
  const { results } = await testOnDevices(input("a", "b"), deps);
  assert.deepEqual(results.map(({ passed, note }) => [passed, note]), [[true, "The screen was still changing."], [true, undefined]]);
});

test("picture paths in steps start from the project", async () => {
  const seen: unknown[] = [];
  const { deps } = await fakes({ scenario: async (steps) => { seen.push(...steps); return { name: "", passed: true, durationMs: 1, steps: [], reportPath: "r" }; } });
  const elsewhere = path.resolve("/elsewhere/{device}.png");
  await testOnDevices({ ...input("a"), steps: [{ action: "compare_screenshot", baseline_path: "baselines/{device}.png" }, { action: "get_screenshot", save_path: elsewhere }] }, deps);
  assert.deepEqual(seen, [{ action: "compare_screenshot", baseline_path: path.resolve("/p", "baselines/a.png") }, { action: "get_screenshot", save_path: path.resolve("/elsewhere/a.png") }]);
});

test("a stopped run tests no further watch and says so for each", async () => {
  let reason: string | undefined;
  const { deps, diary } = await fakes({ stopped: () => reason });
  const { build, capture } = deps;
  deps.build = async (deviceId, prg) => { const built = await build(deviceId, prg); while (!["a", "b"].includes(deviceId) && !reason) await sleep(5); return built; };
  deps.capture = async (deviceId) => { if (deviceId === "b") reason = "stop_app was called."; return capture(deviceId); };
  const { passed, results } = await testOnDevices(input("a", "b", "c", "d", "e"), deps);
  assert.equal(passed, false);
  assert.deepEqual(diary.filter((line) => line.startsWith("run")), ["run a", "run b"]);
  assert.ok(!diary.includes("build e"), "a stopped run starts no more builds");
  const stopped = "stop_app was called.";
  assert.deepEqual(results.map((result) => [result.passed, result.error]), [[true, undefined], [false, `Stopped: ${stopped}`],
    ...["c", "d", "e"].map(() => [false, `Not tested: ${stopped}`])]);
});

test("the watch that was active before is active again", async () => {
  setActiveDeviceId("testsquare");
  await testOnDevices(input("testround"), (await fakes()).deps);
  assert.equal(getActiveDeviceId(), "testsquare");
});

test("the tool checks watches, steps and the simulator before building anything", async () => {
  const text = async (args: object, running: boolean) => {
    const result = await handleTestOnDevices({ ...input("testround"), ...args }, { tools: new Map(), root, simulatorRunning: async () => running });
    assert.equal(result.isError, true);
    return (result.content[0] as { text: string }).text;
  };
  assert.match(await text({ device_ids: ["nosuchwatch"] }, true), /nosuchwatch/);
  assert.match(await text({ steps: [{ action: "wait" }] }, true), /Step 1 \(wait\)/);
  assert.match(await text({}, false), /launch_simulator/);
});
