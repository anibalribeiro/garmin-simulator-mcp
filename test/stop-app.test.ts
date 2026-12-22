import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { SimulatorProcessManager } from "../src/simulator/process-manager.js";
import { handleSetGlanceMode, handleTriggerMenuAction } from "../src/tools/environment.js";
import { stopApp } from "../src/tools/lifecycle.js";
import type { GarminSdkPaths } from "../src/types.js";
import { FakeSimulator, REAL_MENU, warning } from "./support/fake-simulator.js";

let folder: string, prgPath: string;
before(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-stop-"));
  prgPath = path.join(folder, "app.cjs");
  await fs.writeFile(prgPath, `console.log("appStarted"); setTimeout(() => {}, 15000);`);
});
after(() => fs.rm(folder, { recursive: true, force: true }));

async function running() {
  const manager = new SimulatorProcessManager();
  await manager.runAppInSimulator({ monkeydoPath: process.execPath } as GarminSdkPaths, { prgPath, deviceId: "testround", waitMs: 5000 });
  return { manager, fake: new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry }))) };
}

test("stop_app closes the app on the watch; the launcher ending proves it", async () => {
  const { manager, fake } = await running();
  const launcher = manager.getActiveProcess()!;
  fake.find("File", "Kill App").onPress = () => { launcher.kill(); };
  assert.deepEqual(await stopApp(manager, fake.run), { stopped: true, launcherStopped: true, appClosed: true });
  assert.deepEqual(manager.activeApp, { running: false });
});

test("stop_app still ends the launcher when a dialog blocks the menu, and says so", async () => {
  const { manager, fake } = await running();
  fake.blocked = true;
  fake.dialogs = [warning("Warning", "Luminance")];
  const result = await stopApp(manager, fake.run);
  assert.equal(result.launcherStopped, true);
  assert.equal(result.appClosed, false);
  assert.match(result.note ?? "", /still.*on the watch.*"Warning": Luminance/s);
  assert.equal(manager.isAppRunning(), false);
});

test("stop_app also explains itself when the dialog disables Kill App", async () => {
  const { manager, fake } = await running();
  fake.find("File", "Kill App").enabled = false;
  fake.dialogs = [warning("", "Simulation Warning!")];
  const result = await stopApp(manager, fake.run);
  assert.equal(result.appClosed, false);
  assert.match(result.note ?? "", /still.*on the watch.*Simulation Warning!/s);
});

test("stop_app waits for a menu that is greyed out just after a warning closed", async () => {
  const { manager, fake } = await running();
  const launcher = manager.getActiveProcess()!;
  fake.greyFor = 3;
  fake.find("File", "Kill App").onPress = () => { launcher.kill(); };
  assert.equal((await stopApp(manager, fake.run)).appClosed, true);
});

test("stop_app ends the launcher even if pressing Kill App fails", async () => {
  const { manager, fake } = await running();
  const dies = async (args: string[]) => {
    if (args[0] === "menu") throw new Error("The native helper stopped unexpectedly.");
    return fake.run(args);
  };
  const result = await stopApp(manager, dies);
  assert.deepEqual([result.stopped, result.launcherStopped, result.appClosed], [true, true, false]);
  assert.match(result.note!, /still be on the watch.*helper stopped unexpectedly/s);
  assert.equal(manager.isAppRunning(), false);
  const refused = await stopApp(manager, async (args) => args[0] === "menu" ? { ok: false, error: "No such item." } : fake.run(args));
  assert.match(refused.note!, /could not be pressed.*No such item/s, "nothing was pressed, so it must not say so");
});

test("stop_app without a simulator only ends the launcher", async () => {
  const { manager } = await running();
  const gone = async () => ({ ok: false, error: "Connect IQ simulator is not running" });
  assert.deepEqual(await stopApp(manager, gone), { stopped: true, launcherStopped: true, appClosed: false });
  assert.deepEqual(await stopApp(manager, gone), { stopped: false, launcherStopped: false, appClosed: false });
});

const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((c) => c.text ?? "").join("\n");

test("trigger_menu_action reports the result and open dialogs", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  assert.match(text(await handleTriggerMenuAction({ menu_path: ["settings", "units display", "metric"], capture_after: false }, fake.run)), /"Settings > Units Display > Metric".*now selected/);
  assert.match(text(await handleTriggerMenuAction({ menu_path: ["Simulation", "Activity Data"], capture_after: false }, fake.run)), /nothing on screen confirms/);
  fake.dialogs = [warning("Warning", "Luminance")];
  assert.match(text(await handleTriggerMenuAction({ menu_path: ["Simulation", "Activity Data"], capture_after: false }, fake.run)), /Open dialogs: "Warning": Luminance/);
  const missing = await handleTriggerMenuAction({ menu_path: ["Settings", "Nope"], capture_after: false }, fake.run);
  assert.equal(missing.isError, true);
});

test("trigger_menu_action says when a dialog opened instead of the change showing", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  const metric = fake.find("Settings", "Units Display", "Metric");
  metric.kind = "command";
  metric.onPress = () => { fake.dialogs = [warning("", "Simulation Warning!")]; };
  const said = text(await handleTriggerMenuAction({ menu_path: ["Settings", "Units Display", "Metric"], capture_after: false }, fake.run));
  assert.match(said, /A dialog is open.*Simulation Warning!/s);
  assert.doesNotMatch(said, /no check mark/);
});

test("set_glance_mode reads the current mode from the menu", async () => {
  const fake = new FakeSimulator([
    { path: ["Settings", "Glance Launch Mode", "Launch in Normal Mode"], kind: "radio", checked: true },
    { path: ["Settings", "Glance Launch Mode", "Launch in Glance Mode"], kind: "radio" },
  ]);
  const glance = () => fake.find("Settings", "Glance Launch Mode", "Launch in Glance Mode").checked;
  assert.match(text(await handleSetGlanceMode({ capture_after: false }, fake.run)), /on/);
  assert.equal(glance(), true);
  assert.match(text(await handleSetGlanceMode({ capture_after: false }, fake.run)), /off/);
  assert.equal(glance(), false);
  await handleSetGlanceMode({ enabled: false, capture_after: false }, fake.run);
  assert.equal(fake.presses().length, 2);
});
