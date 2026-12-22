import assert from "node:assert/strict";
import { test } from "node:test";
import { editDialog, findControls, readDialogFields } from "../src/simulator/dialog-fields.js";
import type { UiNode } from "../src/simulator/dialogs.js";
import { handleEditDialog, handleTriggerBackgroundEvent } from "../src/tools/settings.js";
import { FakeSimulator, REAL_MENU, onWindows, recorded, warning } from "./support/fake-simulator.js";

const values = (window: UiNode, label: string) => findControls(window, label).map((node) => node.AXValue);

for (const [platform, shape] of [["macOS", (node: UiNode) => node], ["Windows", onWindows]] as const) {
  const dialog = (name: string) => shape(recorded(name));

  test(`${platform}: a label finds the field on its row, not the next one`, () => {
    assert.deepEqual(values(dialog("battery"), "Battery Percentage"), ["50.0"]);
    assert.deepEqual(values(dialog("battery"), "days remaining:"), ["5.00"]);
    assert.deepEqual(values(dialog("battery"), "Battery Charging"), [0]);
    assert.deepEqual(values(dialog("weather"), "Observation Location Position"), ["38.855425", "-94.799379"]);
    assert.deepEqual(values(dialog("weather"), "Condition"), ["Partly cloudy"]);
  });

  test(`${platform}: a label above its field finds it, side by side or alone`, () => {
    assert.equal(values(dialog("time"), "Set Simulation Date and Time").length, 2);
    assert.deepEqual(values(dialog("background"), "Target"), ["Analog"]);
    assert.deepEqual(values(dialog("background"), "Event Type"), ["Temporal Event"]);
    assert.deepEqual(values(dialog("position"), "current position"), ["38.855425, -94.799379"]);
    assert.deepEqual(values(dialog("profile"), "Height (cm)"), ["175.0"]);
    assert.deepEqual(values(dialog("profile"), "Weight (kg)"), ["70.0"]);
    assert.equal(findControls(dialog("gps"), "Choose a quality").length, 1);
  });

  test(`${platform}: a heading that repeats a label does not take another field`, () => {
    assert.deepEqual(values(dialog("training"), "Training Status"), ["No Result"]);
  });

  test(`${platform}: a tick box can carry its own label`, () => {
    assert.deepEqual(values(dialog("weather"), "Weather Data Available"), [1]);
  });

  test(`${platform}: an unknown or unclear label lists the fields there are`, () => {
    assert.throws(() => findControls(dialog("battery"), "Voltage"),
      /"Voltage" is not a field of "Set Battery Status"\. Fields: Battery Percentage, Days Remaining, Battery Charging\./);
    assert.throws(() => findControls(dialog("weather"), "Temperature"), /matches several fields.*High Temperature \(C\)/);
  });

  test(`${platform}: all fields can be read at once, with the title left out`, () => {
    assert.deepEqual(readDialogFields(dialog("battery")), { "Battery Percentage": 50, "Days Remaining": 5, "Battery Charging": false });
    assert.deepEqual(Object.keys(readDialogFields(dialog("time"))), ["Set Simulation Date and Time"]);
  });
}

test("Windows: a number box and a tick box named after its label count once", () => {
  const frame = (x: number, y: number, width: number) => ({ x, y, width, height: 20 });
  const window: UiNode = { path: [1], AXRole: "ControlType.Window", AXTitle: "Battery", AXFrame: { x: 0, y: 0, width: 400, height: 200 }, children: [
    { path: [1, 0], AXRole: "ControlType.Text", AXTitle: "Percentage:", AXFrame: frame(10, 40, 80) },
    { path: [1, 1], AXRole: "ControlType.Spinner", className: "WindowsForms10.EDIT.app", AXValue: "50.0", AXFrame: frame(160, 40, 100) },
    { path: [1, 2], AXRole: "ControlType.Text", AXTitle: "Days:", AXFrame: frame(10, 70, 80) },
    { path: [1, 3], AXRole: "ControlType.Edit", className: "Edit", AXValue: "5.00", AXFrame: frame(160, 70, 100) },
    { path: [1, 4], AXRole: "ControlType.Spinner", className: "msctls_updown32", AXValue: 0, AXFrame: frame(262, 70, 16) },
    { path: [1, 5], AXRole: "ControlType.Text", AXTitle: "Charging:", AXFrame: frame(10, 100, 80) },
    { path: [1, 6], AXRole: "ControlType.CheckBox", AXTitle: "Charging:", AXValue: 0, AXFrame: frame(160, 100, 20) },
  ] };
  assert.deepEqual(readDialogFields(window), { Percentage: 50, Days: 5, Charging: false });
  assert.equal(findControls(window, "Charging").length, 1);
});

/** A simulator whose menu item opens a recorded dialog. */
function opening(name: string, ...path: string[]) {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  fake.find(...path).onPress = () => { fake.dialogs = [recorded(name)]; };
  return fake;
}
const actions = (fake: FakeSimulator) => fake.calls.filter(([command]) => command === "ui-action").map((args) => args.slice(1));
const BATTERY = ["Settings", "Set Battery Status"];

test("editDialog fills fields, presses OK and reports before and after", async () => {
  const fake = opening("battery", ...BATTERY);
  const result = await editDialog(BATTERY, { "Battery Percentage": 15, "Battery Charging": true }, undefined, fake.run);
  assert.deepEqual(result, {
    before: { "Battery Percentage": 50, "Days Remaining": 5, "Battery Charging": false },
    after: { "Battery Percentage": 15, "Days Remaining": 5, "Battery Charging": true },
    pressed: "OK", dialogOpen: false,
  });
  assert.deepEqual(actions(fake), [["0.0", "set", "15"], ["0.6", "AXPress"], ["0.8", "AXPress"]]);
});

test("a dialog that applies with Save uses that", async () => {
  const fake = opening("profile", "Settings", "Set User Profile");
  const { pressed, dialogOpen } = await editDialog(["Settings", "Set User Profile"], { "Height (cm)": 180 }, undefined, fake.run);
  assert.deepEqual([pressed, dialogOpen, fake.dialogs], ["Save", false, []]);
});

test("a tick box already right is left alone", async () => {
  const fake = opening("battery", ...BATTERY);
  await editDialog(BATTERY, { "Battery Charging": false }, undefined, fake.run);
  assert.deepEqual(actions(fake), [["0.8", "AXPress"]]);
});

test("a date fills every date field under its label, and other buttons may keep the dialog open", async () => {
  const fake = opening("time", "Simulation", "Time Simulation");
  const { after, dialogOpen } = await editDialog(["Simulation", "Time Simulation"], { "Set Simulation Date and Time": "2026-03-04T05:06:00Z" }, "Start", fake.run);
  assert.deepEqual(actions(fake).slice(0, 2), [["0.0", "set-date", "2026-03-04T05:06:00Z"], ["0.1", "set-date", "2026-03-04T05:06:00Z"]]);
  assert.equal(after["Set Simulation Date and Time"], "2026-03-04T05:06:00Z");
  assert.equal(dialogOpen, true);
});

test("a value that does not stick, a bad value or an unknown button closes the dialog and fails", async () => {
  const run = async (fields: Record<string, string | number | boolean>, button?: string, setup?: (fake: FakeSimulator) => void) => {
    const fake = opening("battery", ...BATTERY);
    setup?.(fake);
    await assert.rejects(editDialog(BATTERY, fields, button, fake.run), (error: Error) => { message = error.message; return true; });
    assert.deepEqual(fake.dialogs, [], "the dialog must not stay open");
    assert.ok(!actions(fake).some(([path, action]) => path === "0.8" && action === "AXPress"), "OK must not be pressed");
  };
  let message = "";
  await run({ "Battery Percentage": 15 }, undefined, (fake) => { fake.onAction = (node) => { Object.defineProperty(node, "AXValue", { get: () => "50.0", set: () => {} }); }; });
  assert.match(message, /"Battery Percentage" shows 50 after setting 15/);
  await run({ "Battery Charging": "maybe" });
  assert.match(message, /"Battery Charging" is a tick box: use true or false/);
  await run({ Voltage: 3 });
  assert.match(message, /not a field/);
  await run({ "Battery Percentage": 15 }, "Launch");
  assert.match(message, /no "Launch" button.*OK, Cancel/);
});

test("a dialog that stays open after OK is an error that says why", async () => {
  const fake = opening("battery", ...BATTERY);
  const press = fake.run;
  const stubborn = async (args: string[]) => {
    if (args[2] === "AXPress" && args[1] === "0.8") { fake.dialogs.push(warning("Error", "Out of range", 1)); return { ok: true }; }
    return press(args);
  };
  await assert.rejects(editDialog(BATTERY, { "Battery Percentage": 500 }, undefined, stubborn), /did not close after OK.*Out of range/s);
});

test("a menu item that opens no dialog is an error", async () => {
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  await assert.rejects(editDialog(BATTERY, {}, undefined, fake.run), /opened no dialog/);
});

test("edit_simulator_dialog looks again after OK and says when the simulator kept something else", async () => {
  let kept = "50.0";
  const fake = new FakeSimulator(REAL_MENU.map((entry) => ({ ...entry })));
  fake.find(...BATTERY).onPress = () => { const dialog = recorded("battery"); dialog.children![0].AXValue = kept; fake.dialogs = [dialog]; };
  fake.onAction = (node, action) => { if (action === "AXPress" && node.AXTitle === "OK") kept = String(Math.min(100, Number(fake.dialogs[0].children![0].AXValue))); };
  const edit = async (percent: number) => JSON.parse(((await handleEditDialog({ menu_path: BATTERY, fields: { "Battery Percentage": percent } }, fake.run)).content[0] as { text: string }).text);
  const fine = await edit(15);
  assert.deepEqual([fine.after["Battery Percentage"], fine.note], [15, undefined]);
  const limited = await edit(500);
  assert.equal(limited.after["Battery Percentage"], 100);
  assert.match(limited.note, /"Battery Percentage" is 100, not 500/);
  assert.deepEqual(fake.dialogs, []);
});

test("trigger_background_event picks from the dialog's own events", async () => {
  const fake = opening("background", "Simulation", "Background Events");
  fake.choices = { "0.0": ["Temporal Event", "Sleep Event", "Wake Event"], "0.1": ["Analog", "Other"] };
  const text = async (args: { event: string; app?: string }) => {
    const result = await handleTriggerBackgroundEvent(args, fake.run);
    return { text: (result.content[0] as { text: string }).text, isError: result.isError };
  };
  assert.match((await text({ event: "sleep" })).text, /Sleep Event.*Analog/s);
  assert.deepEqual(actions(fake).filter(([, action]) => action === "choose").at(-1), ["0.0", "choose", "Sleep Event"]);
  const wrong = await text({ event: "Lunch" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /"Lunch".*Temporal Event, Sleep Event, Wake Event/);
  assert.deepEqual(fake.dialogs, []);
});
