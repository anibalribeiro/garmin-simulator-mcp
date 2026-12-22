import assert from "node:assert/strict";
import { test } from "node:test";
import type { Watch } from "../src/tools/shared.js";
import { handleCheckAlwaysOn, handleMemoryUsage, parseHeatMap, parseLuminanceLimit, parseMemory } from "../src/tools/watchface.js";
import { FakeSimulator, warning } from "./support/fake-simulator.js";

// Texts as the real simulator shows them.
const LUMINANCE = "Warning!\nScreen update will be shutoff due to display luminance exceeding 10% of maximum display luminance in low power mode. See Screen Heat Map for more details.";
const heatMap = (burnIn: "YES" | "NO", percent: string) => `Power Mode: OFF\nScreen Protection: ON\nBurn-in State: ${burnIn}\nLuminance Usage: ${percent}%\n`;
const MEMORY = ["Memory Usage: 12.1/123.8kB", "Peak Memory: 13.6kB", "Object Usage: 31/65535", "Peak Objects: 46"];

test("the simulator's texts are read", () => {
  assert.deepEqual(parseHeatMap([heatMap("YES", "18.17")]), { powerMode: "OFF", screenProtection: true, burnIn: true, luminancePercent: 18.17 });
  assert.deepEqual(parseHeatMap(["Screen Heat Map", heatMap("NO", "4")]), { powerMode: "OFF", screenProtection: true, burnIn: false, luminancePercent: 4 });
  assert.deepEqual(parseHeatMap(["Loading"]), {});
  assert.equal(parseLuminanceLimit([LUMINANCE]), 10);
  assert.equal(parseLuminanceLimit(["Something else"]), undefined);
  assert.deepEqual(parseMemory(MEMORY), { currentKb: 12.1, limitKb: 123.8, peakKb: 13.6, objects: 31, objectLimit: 65535, peakObjects: 46 });
  assert.throws(() => parseMemory(["Memory Usage: "]), /no memory figures/i);
});

const mode = (title: string, checked = false, enabled = true) => ({ path: ["Settings", "Display Mode", title], kind: "radio" as const, checked, enabled });
const HEAT_MAP = "Screen Burn-In Simulation";

/** A simulator showing a face that passes, or trips the burn-in protection as the real one does. */
function simulator(face: { warns?: boolean; heatMap?: string } = {}) {
  const fake = new FakeSimulator([
    { path: ["File", "View Memory"], onPress: () => { fake.dialogs = [warning("Active Memory", MEMORY.join("\n"))]; } },
    { path: ["File", "View Screen Heat Map"], onPress: () => { fake.dialogs = [...fake.dialogs, warning(HEAT_MAP, face.heatMap ?? heatMap("NO", "4.20"), fake.dialogs.length)]; } },
    mode("High Power", true), mode("Always-On"), mode("Off"),
  ]);
  if (face.warns) {
    fake.find("Settings", "Display Mode", "Always-On").onPress = () => {
      fake.dialogs = [warning("", LUMINANCE), warning(HEAT_MAP, heatMap("YES", "18.17"), 1)];
      for (const title of ["High Power", "Always-On", "Off"]) fake.find("Settings", "Display Mode", title).checked = title === "Off";
    };
  }
  return fake;
}
const current = (fake: FakeSimulator) => fake.entries.find((entry) => entry.checked)!.path.at(-1);
const open = async (): Promise<Watch> => ({ deviceId: "testround", width: 1, height: 1, pixels: async () => Buffer.from([1, 2, 3]) });
async function check(fake: FakeSimulator, run = fake.run) {
  const result = await handleCheckAlwaysOn({ observe_ms: 200 }, { run, open });
  const text = (result.content[0] as { text: string }).text;
  return { result, text, report: result.isError ? undefined : JSON.parse(text) };
}

test("a face within the limit passes, with a picture, and the mode is put back", async () => {
  const fake = simulator();
  const { result, report } = await check(fake);
  assert.deepEqual(report, { supported: true, passed: true, burnIn: false, luminancePercent: 4.2, restored: true });
  assert.ok(result.content.some((item) => item.type === "image"));
  assert.equal(current(fake), "High Power");
  assert.deepEqual(fake.dialogs, []);
});

test("a face that is too bright fails with the warning and the limit", async () => {
  const fake = simulator({ warns: true });
  const { report } = await check(fake);
  assert.match(report.note, /switched the screen off/);
  assert.deepEqual({ ...report, warning: undefined, note: undefined }, { supported: true, passed: false, burnIn: true, luminancePercent: 18.17, limitPercent: 10, warning: undefined, note: undefined, restored: true });
  assert.match(report.warning, /exceeding 10%/);
  assert.equal(current(fake), "High Power");
  assert.deepEqual(fake.dialogs, []);
});

test("a watch without always-on is unsupported, not failed or passed", async () => {
  const missing = simulator();
  missing.entries.splice(missing.entries.findIndex((entry) => entry.path.at(-1) === "Always-On"), 1);
  const disabled = simulator();
  disabled.find("Settings", "Display Mode", "Always-On").enabled = false;
  for (const fake of [missing, disabled]) {
    const { result, report } = await check(fake);
    assert.equal(result.isError, undefined);
    assert.equal(report.supported, false);
    assert.equal("passed" in report, false);
    assert.deepEqual(fake.presses(), []);
  }
});

test("without heat map figures nothing is claimed", async () => {
  const { report } = await check(simulator({ heatMap: "Loading" }));
  assert.equal("passed" in report, false);
  assert.match(report.reason, /heat map/);
  assert.equal(report.restored, true);
});

test("before any app has run, nothing is said about the watch", async () => {
  const fake = new FakeSimulator([{ path: ["File", "Kill App"], enabled: false }, { path: ["File", "Quit"] }, mode("High Power", false, false), mode("Always-On", false, false)]);
  const { result, text } = await check(fake);
  assert.equal(result.isError, true);
  assert.match(text, /No app is running.*run_app/);
});

test("a simulator with no app running is no pass", async () => {
  // As the real simulator shows it: no burn-in, and no luminance figure.
  const { report } = await check(simulator({ heatMap: "Power Mode: OFF\nScreen Protection: ON\nBurn-in State: NO\n" }));
  assert.equal("passed" in report, false);
  assert.match(report.reason, /luminance.*run_app/s);
});

test("a failure half-way still puts the display mode back", async () => {
  const fake = simulator();
  const broken = async (args: string[]) => {
    if (args[0] === "menu" && args.at(-1) === "View Screen Heat Map") return { ok: false, error: "The simulator went away" };
    return fake.run(args);
  };
  const { result, text } = await check(fake, broken);
  assert.equal(result.isError, true);
  assert.match(text, /went away/);
  assert.equal(current(fake), "High Power");
});

test("memory use is read and the window closed; one that was already open stays", async () => {
  const fake = simulator();
  const read = async () => JSON.parse(((await handleMemoryUsage(fake.run)).content[0] as { text: string }).text);
  const expected = { currentKb: 12.1, limitKb: 123.8, peakKb: 13.6, objects: 31, objectLimit: 65535, peakObjects: 46, peakPercent: 11 };
  assert.deepEqual(await read(), expected);
  assert.deepEqual(fake.dialogs, []);
  fake.dialogs = [warning("Active Memory", MEMORY.join("\n"))];
  assert.deepEqual(await read(), expected);
  assert.equal(fake.dialogs.length, 1);
});
