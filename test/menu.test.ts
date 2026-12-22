import assert from "node:assert/strict";
import { test } from "node:test";
import { listMenu, pressMenu, resolveMenuItem, usableMenu } from "../src/simulator/menu.js";
import { FakeSimulator, REAL_MENU, warning } from "./support/fake-simulator.js";

const simulator = () => new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
const items = await listMenu(simulator().run);
const resolve = (path: string[]) => resolveMenuItem(items, path).path;

test("an exact title wins over an earlier one that contains it", () => {
  assert.deepEqual(resolve(["Settings", "Connection Type", "BLE", "Connected"]), ["Settings", "Connection Type", "BLE", "Connected"]);
});

test("a part of a title works when only one item has it", () => {
  assert.deepEqual(resolve(["Settings", "Connection Type", "WiFi", "Connected"]), ["Settings", "Connection Type", "WiFi (Bulk Download/Media Sync)", "Connected"]);
});

test("case, spaces and a joined path do not matter", () => {
  assert.deepEqual(resolve(["settings", " units  display ", "metric"]), ["Settings", "Units Display", "Metric"]);
  assert.deepEqual(resolve(["Settings > Units Display > Metric"]), ["Settings", "Units Display", "Metric"]);
});

test("an unclear, missing, disabled or parent item is an error that names the choices", () => {
  assert.throws(() => resolve(["Settings", "Set"]), /matches several.*Set User Profile/s);
  assert.throws(() => resolve(["Apple", "Restart…"]), /not found.*File, Settings, Simulation/s);
  assert.throws(() => resolve(["Simulation", "Complications"]), /disabled/);
  assert.throws(() => resolve(["Settings", "Units Display"]), /submenu.*Statute, Metric/s);
  assert.throws(() => resolve([]), /empty/);
});

test("pressing a choice reads it back and repeats an ignored press", async () => {
  const fake = simulator();
  fake.ignorePresses = 1;
  const result = await pressMenu(["Settings", "Units Display", "Metric"], undefined, fake.run);
  assert.equal(result.verified, true);
  assert.equal(result.item.checked, true);
  assert.equal(fake.presses().length, 2);
});

test("a switch already where it should be is not pressed", async () => {
  const fake = simulator();
  assert.equal((await pressMenu(["Settings", "Tones"], { checked: true }, fake.run)).verified, true);
  assert.equal(fake.presses().length, 0);
  assert.equal((await pressMenu(["Settings", "Tones"], { checked: false }, fake.run)).item.checked, false);
  assert.equal(fake.presses().length, 1);
});

test("a choice that is already selected counts as verified", async () => {
  const result = await pressMenu(["Settings", "Units Display", "Statute"], undefined, simulator().run);
  assert.equal(result.verified, true);
  assert.equal(result.item.checked, true);
});

test("hyphens count as spaces", () => {
  const mode = [{ path: ["Always-On"], enabled: true, checked: false, hasSubmenu: false }];
  assert.deepEqual(resolveMenuItem(mode, ["always on"]).path, ["Always-On"]);
});

test("a plain command is pressed once and not called verified", async () => {
  const fake = simulator();
  const result = await pressMenu(["Simulation", "Activity Data"], undefined, fake.run);
  assert.equal(result.verified, false);
  assert.equal(fake.presses().length, 1);
});

test("a command that opens a dialog is verified and reports it", async () => {
  const fake = simulator();
  fake.find("File", "View Memory").onPress = () => { fake.dialogs = [warning("Memory", "Peak Memory: 13.6kB")]; };
  const result = await pressMenu(["File", "View Memory"], undefined, fake.run);
  assert.equal(result.verified, true);
  assert.deepEqual(result.dialogs.map((dialog) => [dialog.title, dialog.text]), [["Memory", ["Peak Memory: 13.6kB"]]]);
});

test("a dialog that blocks a change is named with its text", async () => {
  const fake = simulator();
  fake.dialogs = [warning("Warning", "Screen update will be shutoff")];
  fake.blocked = true;
  await assert.rejects(pressMenu(["Settings", "Units Display", "Metric"], undefined, fake.run), /did not change.*Warning.*Screen update will be shutoff/s);
});

test("a change that never happens is an error, not a success", async () => {
  const fake = simulator();
  fake.blocked = true;
  await assert.rejects(pressMenu(["Settings", "Do Not Disturb"], { checked: true }, fake.run), /did not change after 3 tries/);
  assert.equal(fake.presses().length, 3);
});

test("a menu that is greyed out just after a warning is waited for", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  fake.greyFor = 3;
  assert.equal((await pressMenu(["Settings", "Do Not Disturb"], { checked: true }, fake.run)).item.checked, true);
});

test("a menu greyed out by an open dialog names that dialog and presses nothing", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  fake.greyFor = Infinity;
  fake.dialogs = [warning("", "Simulation Warning!")];
  await assert.rejects(pressMenu(["Settings", "Do Not Disturb"], undefined, fake.run), /blocks the simulator's menu.*Simulation Warning!.*Close it/s);
  assert.deepEqual(fake.presses(), []);
});

test("a menu that macOS has only partly brought back is not used yet", { skip: process.platform === "win32" && "only macOS greys menus" }, async () => {
  const fake = new FakeSimulator([{ path: ["File", "Kill App"] }, { path: ["Settings", "Tones"], kind: "toggle" }]);
  fake.greyFor = 3;
  fake.greyMenus = ["Settings"];
  assert.ok((await usableMenu(fake.run)).every((item) => item.enabled));
});
