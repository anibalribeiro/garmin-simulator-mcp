import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { locateGarminSdk } from "../src/config/sdk-locator.js";
import { createServer } from "../src/index.js";
import { parseDeviceProfile } from "../src/metadata/device-parser.js";
import { processManager, SimulatorProcessManager } from "../src/simulator/process-manager.js";
import { handleBuildApp, handleRunApp, handleRunUnitTests, handleSetActiveDevice } from "../src/tools/lifecycle.js";
import { handlePressButtonSequence } from "../src/tools/navigation.js";
import { deviceFromWindowTitle, getActiveDeviceId, setActiveDeviceId, toWatchPoint } from "../src/tools/shared.js";
import { restoreAppFiles, snapshotAppFiles } from "../src/tools/testing.js";
import sharp from "sharp";
import { FakeSimulator, REAL_MENU } from "./support/fake-simulator.js";
import { createSdkRoot } from "./support/sdk-root.js";

// run_app closes the app on the watch first. A test must never do that to a simulator someone is using.
const noSimulator = async () => ({ ok: false, error: "not running" });

let sdk: Awaited<ReturnType<typeof createSdkRoot>>;
let project: string;
before(async () => {
  sdk = await createSdkRoot({ sdkVersions: ["9.2.0", "9.10.0"] });
  process.env.GARMIN_CONNECTIQ_ROOT = sdk.root;
  project = path.join(sdk.root, "project");
  await fs.mkdir(project);
});
after(() => sdk.cleanup());

test("the device run last is active, also after set_active_device", async () => {
  const prg = path.join(project, "app.prg");
  await fs.writeFile(prg, "");
  await handleSetActiveDevice({ device_id: "testround" });
  await handleRunApp({ prg_path: prg, device_id: "testsquare", wait_ms: 200, capture_after: false }, { run: noSimulator });
  assert.equal(getActiveDeviceId(), "testsquare");
  await handleRunUnitTests({ prg_path: prg, device_id: "testround", timeout_ms: 2000 });
  assert.equal(getActiveDeviceId(), "testround");
  setActiveDeviceId("testsquare");
  assert.equal(getActiveDeviceId(), "testsquare");
});

// Windows starts monkeydo through Java; there unit-runner.test.ts covers the same path.
test("run_app closes the old app, then shows the new one or says nothing appeared", { skip: process.platform === "win32" }, async () => {
  const prg = path.join(project, "app.prg");
  await fs.writeFile(prg, "");
  const monkeydo = locateGarminSdk().monkeydoPath;
  const original = await fs.readFile(monkeydo);
  await fs.writeFile(monkeydo, `#!${process.execPath}\nsetTimeout(() => {}, 15000);\n`);
  try {
    const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
    let shown = 0;
    const open = async () => ({ deviceId: "testround", title: "Round", width: 1, height: 1, pixels: async () => Buffer.from([shown, shown, shown]) });
    const run = async (appears: boolean) => {
      shown = 7; // the old app
      fake.find("File", "Kill App").onPress = () => { shown = 0; if (appears) setTimeout(() => { shown = 9; }, 900); };
      const result = await handleRunApp({ prg_path: prg, device_id: "testround" }, { run: fake.run, open, appearWithinMs: 1500 });
      return { report: JSON.parse((result.content[0] as { text: string }).text), image: result.content[1] as { data: string } };
    };
    const good = await run(true);
    assert.deepEqual(fake.presses(), [["File", "Kill App"]]);
    assert.deepEqual([good.report.launched, good.report.startupConfirmed, good.report.note], [true, true, undefined]);
    assert.deepEqual([...(await sharp(Buffer.from(good.image.data, "base64")).removeAlpha().raw().toBuffer())], [9, 9, 9]);

    const nothing = await run(false);
    assert.equal(nothing.report.startupConfirmed, false);
    assert.match(nothing.report.note, /screen did not change/);
  } finally {
    await processManager.stopActiveApp();
    await fs.writeFile(monkeydo, original);
  }
});

test("run_app with a missing file leaves the running app alone", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  setActiveDeviceId("testsquare");
  const result = await handleRunApp({ prg_path: path.join(project, "missing.prg"), device_id: "testround" }, { run: fake.run });
  assert.equal(result.isError, true);
  const report = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual([report.launched, report.deviceId], [false, "testround"]);
  assert.match(report.fatalError, /missing\.prg.*running app was left/s);
  assert.deepEqual(fake.presses(), []);
  assert.equal(getActiveDeviceId(), "testsquare");
});

test("an unknown device is refused before anything runs and stays inactive", async () => {
  setActiveDeviceId("testround");
  const { cursor } = processManager.appLogs;
  const result = await handleRunApp({ prg_path: path.join(project, "app.prg"), device_id: "nosuchwatch", capture_after: false }, { run: noSimulator });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /nosuchwatch/);
  assert.equal(getActiveDeviceId(), "testround");
  assert.equal(processManager.appLogs.cursor, cursor);
});

test("points outside the display are refused, with a hint for ratios", () => {
  const round = parseDeviceProfile("testround");
  assert.throws(() => toWatchPoint(round, 5000, 10), /outside the 454x454 display/);
  assert.throws(() => toWatchPoint(round, 454, 10), /outside the 454x454 display/);
  assert.throws(() => toWatchPoint(round, 10, -1), /outside the 454x454 display/);
  assert.throws(() => toWatchPoint(round, 0.5, 0.5), /normalized: true/);
  assert.throws(() => toWatchPoint(round, 1.5, 0.5, true), /between 0 and 1/);
  assert.deepEqual(toWatchPoint(round, 1, 1, true), { x: 453, y: 453 });
  assert.deepEqual(toWatchPoint(round, 0.5, 0.5, true), { x: 227, y: 227 });
  assert.deepEqual(toWatchPoint(round, 0, 0), { x: 0, y: 0 });
  assert.deepEqual(toWatchPoint(round, 453.6, 12.4), { x: 453, y: 12 });
});

test("the window title names the watch on screen", () => {
  assert.equal(deviceFromWindowTitle("CIQ Simulator - Test Round® (6.0.3)"), "testround");
  assert.equal(deviceFromWindowTitle("CIQ Simulator - Test Square (3.4.0)"), "testsquare");
  assert.equal(deviceFromWindowTitle("CIQ Simulator - Unknown (1.0)"), undefined);
  assert.equal(deviceFromWindowTitle("CIQ Simulator"), undefined);
  assert.equal(deviceFromWindowTitle(undefined), undefined);
});

test("the newest SDK is chosen by number, not by letter", () => {
  assert.match(locateGarminSdk().sdkPath, /9\.10\.0$/);
});

test("build_app resolves relative paths against the project folder", async () => {
  await fs.writeFile(path.join(project, "my.der"), "");
  await handleBuildApp({ project_dir: project, device_id: "testround", jungle_file: "test.jungle", developer_key_path: "my.der", output_prg_path: "out/test.prg" });
  const [command] = processManager.buildLogs.read({ contains: "Compiling project" }).entries.slice(-1);
  assert.ok(command.text.includes(`-f ${path.join(project, "test.jungle")}`), command.text);
  assert.ok(command.text.includes(`-y ${path.join(project, "my.der")}`), command.text);
  assert.ok(command.text.includes(`-o ${path.join(project, "out", "test.prg")}`), command.text);
});

test("GARMIN_DEVELOPER_KEY is used after the project's own key", async () => {
  const manager = new SimulatorProcessManager();
  const own = path.join(sdk.root, "with-key"), without = path.join(sdk.root, "without-key"), shared = path.join(sdk.root, "shared.der");
  for (const folder of [own, without]) await fs.mkdir(folder);
  await fs.writeFile(path.join(own, "developer_key.der"), "");
  await fs.writeFile(shared, "");
  process.env.GARMIN_DEVELOPER_KEY = shared;
  try {
    assert.equal(await manager.resolveDeveloperKey(undefined, without, sdk.root), shared);
    assert.equal(await manager.resolveDeveloperKey(undefined, own, sdk.root), path.join(own, "developer_key.der"));
    process.env.GARMIN_DEVELOPER_KEY = path.join(sdk.root, "gone.der");
    await assert.rejects(manager.resolveDeveloperKey(undefined, without, sdk.root), /GARMIN_DEVELOPER_KEY.*does not exist/);
  } finally {
    delete process.env.GARMIN_DEVELOPER_KEY;
  }
});

test("a snapshot without app storage explains itself and leaves no folder", async () => {
  const target = path.join(sdk.root, "snapshot"), storage = path.join(sdk.root, "no-storage");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(snapshotAppFiles(target, ["APP"], storage), /no app storage yet/);
    await assert.rejects(fs.access(target));
  }
});

test("a snapshot can be restored after the simulator's storage was cleared", async () => {
  const target = path.join(sdk.root, "snapshot"), storage = path.join(sdk.root, "storage");
  await fs.mkdir(path.join(storage, "DATA"), { recursive: true });
  await fs.writeFile(path.join(storage, "DATA", "APP.DAT"), "kept");
  await snapshotAppFiles(target, ["APP"], storage);
  await fs.rm(storage, { recursive: true });
  assert.equal((await restoreAppFiles(target, ["APP"], storage)).restored, 1);
  assert.equal(await fs.readFile(path.join(storage, "DATA", "APP.DAT"), "utf8"), "kept");
});

test("every wait, hold and timeout has a limit", async () => {
  const limits: Record<string, [number, number]> = { hold_ms: [1, 10_000], duration_ms: [1, 10_000], wait_ms: [0, 30_000], timeout_ms: [1, 120_000] };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "limits-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([createServer().connect(serverSide), client.connect(clientSide)]);
  let checked = 0;
  const visit = (tool: string, schema: any) => {
    for (const [name, property] of Object.entries<any>(schema?.properties ?? {})) {
      if (limits[name]) {
        checked++;
        assert.deepEqual([property.type, property.minimum, property.maximum], ["integer", ...limits[name]], `${tool}.${name}`);
      }
      visit(tool, property);
      if (property.items) visit(tool, property.items);
    }
  };
  for (const tool of (await client.listTools()).tools) visit(tool.name, tool.inputSchema);
  assert.ok(checked >= 13, `only ${checked} limits found`);
  await client.close();
});

test("a stopped button sequence presses nothing more", async () => {
  const result = await handlePressButtonSequence({ steps: [{ button: "no such button" }], capture_after: false }, () => "stop_app was called.");
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text: string }).text, /Stopped before step 1 of 1: stop_app was called\./);
});
