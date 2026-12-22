// Checks the tools against the real Garmin simulator, on macOS or Windows: npm run test:live [-- DEVICE_ID]
// It uses the mouse, so it never runs as part of `npm test`.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";
import { listInstalledDevices } from "../src/metadata/device-parser.js";
import { closeDialog, listDialogs } from "../src/simulator/dialogs.js";
import { processManager } from "../src/simulator/process-manager.js";
import { defaultSession, refusal, type ToolResult } from "../src/tools/define.js";

class Skip extends Error {}
const tally = { PASS: 0, FAIL: 0, SKIP: 0 };
async function check(name: string, work: () => Promise<string | void>): Promise<boolean> {
  const started = performance.now();
  let outcome: keyof typeof tally = "PASS", detail: string | void;
  try {
    detail = await work();
  } catch (error) {
    outcome = error instanceof Skip ? "SKIP" : "FAIL";
    detail = error instanceof Error ? error.message : String(error);
  }
  tally[outcome]++;
  console.log(`${outcome} ${name}${detail ? `: ${detail}` : ""} (${Math.round(performance.now() - started)} ms)`);
  return outcome === "PASS";
}

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "live-check", version: "1" });
await Promise.all([createServer().connect(serverSide), client.connect(clientSide)]);
/** Calls a tool. Returns its text, parsed if it is JSON. */
async function call(name: string, args: object = {}, mayFail = false): Promise<any> {
  const result = await client.callTool({ name, arguments: { ...args } }, undefined, { timeout: 180_000 }) as ToolResult;
  const text = result.content.map((item) => item.type === "text" ? item.text : "").join(" ");
  if (result.isError && !mayFail) throw new Error(`${name}: ${text}`);
  const [first] = result.content;
  try {
    return { failed: Boolean(result.isError), text, ...JSON.parse(first.type === "text" ? first.text : "") };
  } catch {
    return { failed: Boolean(result.isError), text };
  }
}

const cursor = async () => Number((await call("get_app_logs", { lines: 1 })).text.match(/Cursor: (\d+)/)[1]);

const holder = defaultSession.lock.activeHolder();
if (holder && !defaultSession.lock.isMine()) {
  console.error(refusal(holder));
  process.exit(1);
}
const installed = listInstalledDevices().map((device) => device.deviceId);
const deviceId = process.argv[2] ?? ["fr970", "venu3", "fenix847mm", "fr965", "epix2"].find((id) => installed.includes(id));
if (!deviceId || !installed.includes(deviceId)) {
  console.error(`${deviceId ?? "No suitable watch"} is not installed. Pass one: npm run test:live -- DEVICE_ID`);
  process.exit(1);
}
console.log(`This uses your mouse and keyboard in the Garmin simulator for about a minute, on ${deviceId}. Please leave both alone.\nStarting in 3 seconds; press Ctrl+C to stop.`);
await new Promise((resolve) => setTimeout(resolve, 3000));

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-live-"));
process.env.GARMIN_ARTIFACT_DIR = path.join(folder, "artifacts");
const prg = (face: string) => path.join(folder, `${face}.prg`);
const alreadyOpen = await processManager.isSimulatorPortOpen();
const CHANGED = ["battery_percent", "phone_connection", "display_mode", "do_not_disturb"];
let before: Record<string, unknown> | undefined;
try {
  await check("launch", async () => { assert.equal((await call("launch_simulator", { wait_ms: 30_000 })).success, true); });

  await check("build", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 4096 });
    await fs.writeFile(path.join(folder, "key.der"), privateKey.export({ type: "pkcs8", format: "der" }));
    await fs.cp(fixtures, folder, { recursive: true });
    await Promise.all(["watchface", "watchface-bright"].map(async (face) => {
      const manifest = path.join(folder, face, "manifest.xml");
      await fs.writeFile(manifest, (await fs.readFile(manifest, "utf8")).replace('product id="fr970"', `product id="${deviceId}"`));
      await call("build_app", { project_dir: path.join(folder, face), device_id: deviceId, developer_key_path: "../key.der", output_prg_path: prg(face) });
    }));
  });

  const ran = await check("run", async () => {
    const { launched, startupConfirmed, note } = await call("run_app", { prg_path: prg("watchface"), device_id: deviceId });
    assert.deepEqual([launched, startupConfirmed], [true, true], note);
  });
  if (!ran) throw new Error("Without a running app there is nothing more to check.");
  before = (await call("get_simulator_settings")).settings;

  await check("battery reaches the app's log and its screen", async () => {
    const report = await call("run_test_scenario", { name: "battery", timeout_ms: 120_000, steps: [
      { action: "set_simulator_settings", changes: { battery_percent: 15 } },
      { action: "wait_for", for: "log", text: "BATTERY 15 " },
      { action: "assert_text", contains: "15" },
      { action: "assert_no_errors" },
    ] });
    assert.equal(report.passed, true);
  });

  for (const [connection, word] of [["not_connected", "ALONE"], ["connected", "CONNECTED"]]) {
    await check(`phone ${connection}`, async () => {
      const after = await cursor();
      const { before: was } = await call("set_simulator_settings", { changes: { phone_connection: connection } });
      if (was.phone_connection === connection) return "already set";
      await call("wait_for", { for: "log", text: `PHONE ${word}`, after });
    });
  }

  await check("a long press lands where it was aimed", async () => {
    const { device } = await call("simulator_status");
    if (!device.isTouch) throw new Skip(`${deviceId} has no touch screen`);
    const x = Math.round(device.resolution.width * 0.3), y = Math.round(device.resolution.height * 0.6);
    const after = await cursor();
    await call("hold_screen", { x, y, duration_ms: 1500 });
    const { line } = await call("wait_for", { for: "log", text: "PRESS ", after });
    const at = line.match(/PRESS (\d+),(\d+)/).slice(1).map(Number);
    assert.ok(Math.abs(at[0] - x) <= 2 && Math.abs(at[1] - y) <= 2, `aimed at ${x},${y} but hit ${at}`);
    return `${at}`;
  });

  await check("a tap outside the display is refused", async () => {
    const { failed, text } = await call("tap_screen", { x: 5000, y: 10 }, true);
    assert.ok(failed && /outside/.test(text), text);
  });

  await check("a dialog filled by its labels reaches the app", async () => {
    const after = await cursor();
    const { after: kept } = await call("edit_simulator_dialog", { menu_path: ["Settings", "Set Battery Status"], fields: { "Battery Percentage": 33 } });
    assert.equal(kept["Battery Percentage"], 33);
    await call("wait_for", { for: "log", text: "BATTERY 33 ", after });
  });

  await check("a background event is sent", async () => {
    const { text } = await call("trigger_background_event", { event: "Temporal Event" });
    assert.match(text, /Sent "Temporal Event"/);
    return text.match(/to "[^"]*"/)?.[0];
  });

  await check("a picture matches itself, and not another battery level", async () => {
    const picture = { baseline_path: path.join(folder, "battery.png") };
    await call("compare_screenshot", { ...picture, update_baseline: true });
    const same = await call("compare_screenshot", picture);
    await call("set_simulator_settings", { changes: { battery_percent: 88 } });
    await call("wait_for", { for: "log", text: "BATTERY 88 " , after: 0 });
    const other = await call("compare_screenshot", { ...picture, max_diff_percent: 0.1 }, true);
    assert.deepEqual([same.passed, other.passed], [true, false], other.text);
    return `${same.diffPercent}% and ${other.diffPercent}%`;
  });

  await check("memory", async () => {
    const { currentKb, peakKb, limitKb } = await call("get_memory_usage");
    assert.ok(currentKb > 0 && peakKb >= currentKb && limitKb > peakKb);
    return `peak ${peakKb} of ${limitKb} kB`;
  });

  await check("always-on passes for a dark face", async () => {
    const report = await call("check_always_on");
    if (!report.supported) throw new Skip(report.reason);
    assert.deepEqual([report.passed, report.restored], [true, true], report.text);
    return `${report.luminancePercent}%`;
  });

  await check("a run on a device list builds, launches and saves its pictures", async () => {
    const project = path.join(folder, "watchface");
    const { passed, results, text } = await call("test_on_devices", {
      project_dir: project, device_ids: [deviceId], developer_key_path: "../key.der",
      steps: [{ action: "assert_no_errors" }, { action: "get_screenshot", save_path: "{device}.png" }],
    });
    assert.equal(passed, true, text);
    assert.ok((await fs.stat(path.join(project, `${deviceId}.png`))).size > 0);
    return `${results[0].memory.peakKb} kB at most`;
  });

  await check("always-on fails for a bright face", async () => {
    await call("run_app", { prg_path: prg("watchface-bright"), device_id: deviceId, capture_after: false });
    const report = await call("check_always_on");
    if (!report.supported) throw new Skip(report.reason);
    assert.deepEqual([report.passed, report.restored], [false, true], report.text);
    assert.ok(report.luminancePercent > 10, report.text);
    return `${report.luminancePercent}%`;
  });

  await check("input behind a warning is refused", async () => {
    if (!before!.display_mode) throw new Skip("no display modes, so no warning to raise");
    await call("trigger_menu_action", { menu_path: ["Settings", "Display Mode", "Always-On"], capture_after: false }, true);
    for (const [tool, args] of [["tap_screen", { x: 100, y: 100 }], ["press_button", { button: "select" }], ["send_key", { key: "enter" }]] as const) {
      const { failed, text } = await call(tool, { ...args, capture_after: false }, true);
      assert.ok(failed && /Warning.*no input was sent/s.test(text), `${tool}: ${text}`);
    }
  });

  await check("a menu press blocked by a dialog says so", async () => {
    if (!before!.display_mode) throw new Skip("no display modes, so no warning to raise");
    await call("trigger_menu_action", { menu_path: ["Settings", "Display Mode", "Always-On"], capture_after: false }, true);
    const { text } = await call("trigger_menu_action", { menu_path: ["Settings", "Do Not Disturb"], capture_after: false }, true);
    assert.match(text, /dialog.*Simulation Warning/s);
  });
} catch (error) {
  tally.FAIL++;
  console.log(`FAIL ${error instanceof Error ? error.message : error}`);
} finally {
  await check("settings restored", async () => {
    if (!before) throw new Skip("nothing was changed");
    for (const dialog of await listDialogs()) await closeDialog(dialog);
    await call("set_simulator_settings", { changes: Object.fromEntries(CHANGED.filter((key) => before![key] !== undefined).map((key) => [key, before![key]])) });
    assert.deepEqual((await call("get_simulator_settings")).settings, before);
  });
  await check("stop_app closes the app and its launcher", async () => {
    const { launcherStopped, appClosed } = await call("stop_app");
    assert.deepEqual([launcherStopped, appClosed, processManager.isBusy()], [true, true, false]);
  });
  await check("terminate", async () => {
    if (alreadyOpen) throw new Skip("the simulator was open before, so it stays open");
    assert.equal((await call("terminate_simulator")).terminated, true);
    assert.equal((await call("simulator_status")).running, false);
  });
  processManager.dispose();
  defaultSession.lock.release();
  await fs.rm(folder, { recursive: true, force: true });
}
console.log(`\n${tally.PASS} passed, ${tally.FAIL} failed, ${tally.SKIP} skipped.`);
process.exit(tally.FAIL ? 1 : 0);
