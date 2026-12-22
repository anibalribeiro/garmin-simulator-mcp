import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { helperCommand } from "../src/simulator/bridge.js";
import { editDialog, openDialog } from "../src/simulator/dialog-fields.js";
import { closeDialog, listDialogs } from "../src/simulator/dialogs.js";
import { listMenu, pressMenu } from "../src/simulator/menu.js";
import { NativeHelper } from "../src/simulator/native-helper.js";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const encode = (text: string) => Buffer.from(text).toString("base64");

async function run() {
  if (process.platform !== "win32") { console.log("SKIP Windows native bridge tests on this platform"); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-native-test-"));
  const expected = path.join(root, "sdk", "simulator.exe");
  const unrelated = path.join(root, "unrelated", "simulator.exe");
  const processes: ChildProcess[] = [];
  // Everything runs through one long-lived helper, as in the server.
  let starts = 0;
  const helper = new NativeHelper(() => { starts++; const [command, args] = helperCommand(); return spawn(command, args); });
  const bridge = (args: string[]) => helper.call(args, 15_000, expected);
  const oneShot = async (args: string[]) => {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(repo, "src/native/windows-bridge.ps1"), encode(JSON.stringify(args)), expected]);
    return JSON.parse(stdout.trim());
  };
  const start = async (exe: string, mode = "normal") => {
    const child = spawn(exe, [mode], { stdio: "ignore" });
    processes.push(child);
    await once(child, "spawn");
    await exec("powershell.exe", ["-NoProfile", "-Command",
      `$p=Get-Process -Id ${child.pid}; for($i=0;$i -lt 40;$i++){ $p.Refresh(); if($p.MainWindowHandle -ne 0){exit 0}; Start-Sleep -Milliseconds 100 }; exit 1`]);
    return child;
  };
  const stop = async (child: ChildProcess) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit"); child.kill(); await exited;
  };
  type Node = { AXTitle?: string; path: number[]; children?: Node[] };
  const find = (node: Node, title: string): Node | undefined =>
    node.AXTitle === title ? node : node.children?.map(child => find(child, title)).find(Boolean);
  try {
    await fs.mkdir(path.dirname(expected)); await fs.mkdir(path.dirname(unrelated));
    const source = await fs.readFile(path.join(repo, "test/fixtures/windows-simulator.cs"), "utf8");
    const build = `$source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(source)}')); ` +
      `$output=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(expected)}')); ` +
      "Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly $output -OutputType WindowsApplication";
    await exec("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(build, "utf16le").toString("base64")]);
    await fs.copyFile(expected, unrelated);
    const other = await start(unrelated);
    assert.equal((await bridge(["window-info"])).running, false);
    assert.equal((await bridge(["terminate", "--force"])).alreadyStopped, true);
    assert.equal(other.exitCode, null, "unrelated simulator must remain alive");
    console.log("PASS ignores unrelated simulator.exe, including forced termination");

    const main = await start(expected, "maximized");
    const before = await bridge(["window-info"]);
    assert.equal(before.title, "CIQ Simulator - Fixture Forerunner® (1.0.0)");
    assert.equal((await oneShot(["window-info"])).title, before.title);
    console.log("PASS reads the window title intact, in serve and one-shot modes");
    assert.equal(before.pid, main.pid, `bridge said ${JSON.stringify(before)} for ${expected}`);
    const focused = await bridge(["raise"]);
    assert.equal(typeof focused.foregroundWindowId, "number", focused.error);
    assert.equal(focused.ok, focused.foregroundWindowId === before.windowId, "success requires the actual foreground window");
    assert.deepEqual((await bridge(["window-info"])).bounds, before.bounds);
    console.log("PASS raise preserves maximized geometry");
    const duplicate = await start(expected);
    const ambiguous = await bridge(["terminate", "--force"]);
    assert.equal(ambiguous.ok, false); assert.match(ambiguous.error, /Multiple Garmin simulators/);
    assert.equal(main.exitCode, null); assert.equal(duplicate.exitCode, null);
    await stop(duplicate); await stop(main);
    console.log("PASS refuses ambiguous simulator instances");

    const minimized = await start(expected, "minimized");
    await bridge(["raise"]);
    const restored = await bridge(["window-info"]);
    assert.ok(restored.bounds.x > -30000 && restored.bounds.y > -30000);
    await stop(minimized);
    console.log("PASS restores minimized windows");

    const modal = await start(expected, "modal-editor");
    for (const args of [["key", "--code", "invalid"], ["click", "--x", "invalid"], ["drag", "--x1", "invalid"]]) {
      const blocked = await bridge(args);
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /not the foreground window; no input was sent/);
    }
    await stop(modal);
    console.log("PASS blocks key, click and drag when the main window is not foreground");

    const covered = await start(expected, "covered");
    const { ok: inFront } = await bridge(["raise"]);
    const { bounds: under } = await bridge(["window-info"]);
    const x = String(Math.round(under.x + under.width / 2)), y = String(Math.round(under.y + under.height / 2));
    for (const args of [["click", "--x", x, "--y", y], ["drag", "--x1", x, "--y1", y, "--x2", x, "--y2", y]]) {
      const blocked = await bridge(args);
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, inFront ? /covered by "Cover"; no input was sent/ : /not the foreground window; no input was sent/);
    }
    await stop(covered);
    console.log(inFront ? "PASS blocks click and drag under a window that stays on top" : "SKIP a covered window: Windows did not bring the simulator to the front");

    const editor = await start(expected, "editor");
    const inspected = await bridge(["ui-tree", "4"]);
    const cancel = find(inspected.tree, "Cancel"); assert.ok(cancel);
    const press = await bridge(["ui-action", cancel.path.join("."), "AXPress"]);
    assert.equal(press.ok, true, press.error);
    assert.equal(find((await bridge(["ui-tree", "4"])).tree, "Modify Object Store"), undefined);
    await stop(editor);
    console.log("PASS activates native Cancel through its freshly inspected path");

    const closeable = await start(expected, "editor");
    const closed = await bridge(["storage-close"]);
    assert.equal(closed.closed, true, closed.error);
    assert.equal(find((await bridge(["ui-tree", "4"])).tree, "Modify Object Store"), undefined);
    assert.equal((await bridge(["storage-close"])).alreadyClosed, true);
    await stop(closeable);
    const held = await start(expected, "hold-editor");
    const failed = await bridge(["storage-close"]);
    assert.equal(failed.ok, false); assert.match(failed.error, /remained open/);
    assert.ok(find((await bridge(["ui-tree", "4"])).tree, "Modify Object Store"));
    await stop(held);
    console.log("PASS closes owned storage editor and rejects unsuccessful cancellation");

    const menus = await start(expected, "menus");
    assert.deepEqual((await listMenu(bridge)).map((item) => [item.path.join(" > "), item.enabled, item.checked, item.hasSubmenu]), [
      ["File", true, false, true], ["File > View Memory", true, false, false],
      ["Settings", true, false, true], ["Settings > BLE", true, false, true],
      ["Settings > BLE > Not Connected", true, true, false], ["Settings > BLE > Connected", true, false, false],
      ["Settings > Do Not Disturb", true, false, false], ["Settings > Set Battery Status", true, false, false],
      ["Simulation", true, false, true], ["Simulation > Complications", false, false, false],
    ]);
    const connected = await pressMenu(["Settings", "BLE", "Connected"], undefined, bridge);
    assert.deepEqual([connected.item.path.at(-1), connected.verified, connected.item.checked], ["Connected", true, true]);
    assert.equal((await pressMenu(["Settings", "Do Not Disturb"], { checked: true }, bridge)).item.checked, true);
    console.log("PASS lists menus with their state and reads presses back");

    const wanted = { "Battery Percentage": 42.5, "Battery Charging": true, "Event Type": "Sleep Event", Date: "2026-03-04T05:06:07" };
    const shown = await openDialog(["Settings", "Set Battery Status"], bridge);
    await closeDialog(shown, bridge);
    const edited = await editDialog(["Settings", "Set Battery Status"], wanted, undefined, bridge)
      .catch((error: Error) => { throw new Error(`${error.message}\n${JSON.stringify(shown.node)}`); });
    assert.deepEqual(edited.before, { "Battery Percentage": 50, "Battery Charging": false, "Event Type": "Temporal Event", Date: "2020-01-31T10:00:00" });
    assert.deepEqual(edited.after, wanted);
    const [received] = await listDialogs(bridge);
    assert.deepEqual(received.text, ["42.5 True Sleep Event 2026-03-04 05:06:07"], "the program must receive the values, not just show them");
    await closeDialog(received, bridge);
    // One year up and down from 29 February ends on the 28th, so another part of the date must move.
    await editDialog(["Settings", "Set Battery Status"], { Date: "2028-02-29T23:59:59" }, undefined, bridge);
    const [leapDay] = await listDialogs(bridge);
    assert.deepEqual(leapDay.text, ["50.0 False none 2028-02-29 23:59:59"]);
    await closeDialog(leapDay, bridge);
    await assert.rejects(editDialog(["Settings", "Set Battery Status"], { "Event Type": "Lunch" }, undefined, bridge), /Temporal Event, Sleep Event, Wake Event/);
    assert.deepEqual(await listDialogs(bridge), [], "a refused edit must close the dialog");
    console.log("PASS fills a dialog by label, and the program receives the values");

    const memory = await pressMenu(["File", "View Memory"], undefined, bridge);
    assert.deepEqual(memory.dialogs.map(({ title, text }) => ({ title, text })), [{ title: "Active Memory", text: ["Peak Memory: 13.6kB"] }], JSON.stringify(memory.dialogs[0]?.node));
    assert.equal((await bridge(["window-info"])).title, before.title, "an extra window must not be taken for the watch");
    await closeDialog(memory.dialogs[0], bridge);
    assert.deepEqual(await listDialogs(bridge), []);
    await stop(menus);
    console.log("PASS reads and closes a separate window without mistaking it for the watch");

    const warned = await start(expected, "warning");
    const [warning] = await listDialogs(bridge);
    assert.deepEqual([warning.title, warning.text], ["Warning", ["Luminance exceeds 10%"]]);
    await closeDialog(warning, bridge);
    assert.deepEqual(await listDialogs(bridge), []);
    assert.match((await bridge(["ui-action", "0", "close"])).error, /terminate_simulator/);
    await stop(warned);
    console.log("PASS reads and closes a modal warning, and never closes the simulator itself");

    const closing = await start(expected);
    const ended = await bridge(["terminate"]);
    assert.equal(ended.ok, true, ended.error);
    assert.equal(ended.pid, closing.pid);
    assert.equal((await bridge(["window-info"])).running, false);
    const started = Date.now();
    for (let i = 0; i < 10; i++) await bridge(["window-info"]);
    console.log(`PASS closes the simulator; 10 more calls took ${Date.now() - started} ms`);
    assert.equal(starts, 1);
    console.log("PASS one helper process served every call");
  } finally {
    helper.dispose();
    for (const child of processes) await stop(child);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  }
}
await run();
