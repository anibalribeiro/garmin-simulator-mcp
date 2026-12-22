import assert from "node:assert/strict";
import { test } from "node:test";
import { closeDialog, listDialogs } from "../src/simulator/dialogs.js";
import { FakeSimulator, warning } from "./support/fake-simulator.js";

test("listDialogs returns each window with its text, without button titles", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("Warning", "Luminance exceeds 10%"), warning("", "Untitled", 2)];
  const dialogs = await listDialogs(fake.run);
  assert.deepEqual(dialogs.map(({ title, text }) => ({ title, text })), [
    { title: "Warning", text: ["Luminance exceeds 10%"] }, { title: "", text: ["Untitled"] }]);
});

test("a text with an empty value still counts by its title, as on Windows", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [{ path: [0], AXRole: "ControlType.Window", AXTitle: "Memory", children: [{ path: [0, 0], AXRole: "ControlType.Text", AXTitle: "Peak Memory", AXValue: "" }] }];
  assert.deepEqual((await listDialogs(fake.run))[0].text, ["Peak Memory"]);
});

test("closeDialog closes the window it was given", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("First", "a"), warning("Second", "b", 1)];
  await closeDialog((await listDialogs(fake.run))[1], fake.run);
  assert.deepEqual((await listDialogs(fake.run)).map((dialog) => dialog.title), ["First"]);
});

test("dialogs from one list can be closed one after another", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("", "Warning!"), warning("Heat Map", "Luminance Usage: 18.17%", 1), warning("Memory", "x", 2)];
  const listed = await listDialogs(fake.run);
  // The heat map keeps updating its text while open.
  fake.dialogs[1].children![0].AXValue = "Luminance Usage: 18.20%";
  for (const dialog of listed.slice(0, 2)) await closeDialog(dialog, fake.run);
  assert.deepEqual((await listDialogs(fake.run)).map((dialog) => dialog.title), ["Memory"]);
});

test("closeDialog passes on a question the simulator asks instead of closing", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("Time Simulation", "Simulation Speed")];
  const asking = async (args: string[]) => {
    if (args[2] === "close") { fake.dialogs.push(warning("", "Stop the simulation?", 1)); return { ok: true, pending: true }; }
    return fake.run(args);
  };
  const [dialog] = await listDialogs(fake.run);
  const started = Date.now();
  await assert.rejects(closeDialog(dialog, asking), /did not close.*Time Simulation.*The simulator asks: "untitled": Stop the simulation\? \(buttons: OK\)/s);
  assert.ok(Date.now() - started < 1500);
});

test("closeDialog names the buttons when a question offers no neutral way out", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [{ path: [0], AXRole: "AXWindow", AXTitle: "", children: [{ path: [0, 0], AXRole: "AXStaticText", AXValue: "Stop?" }, { path: [0, 1], AXRole: "AXButton", AXTitle: "No" }, { path: [0, 2], AXRole: "AXButton", AXTitle: "Yes" }] }];
  const refusing = async (args: string[]) => args[2] === "close" ? { ok: false, error: "The element refused close (AXError -25206)" } : fake.run(args);
  await assert.rejects(closeDialog((await listDialogs(fake.run))[0], refusing), /did not close.*Stop\? \(buttons: No, Yes\)/s);
});

test("closeDialog fails when the window stays open", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("Stuck", "a")];
  const [dialog] = await listDialogs(fake.run);
  const stuck = async (args: string[]) => (args[2] === "close" ? { ok: true } : fake.run(args));
  await assert.rejects(closeDialog(dialog, stuck), /did not close: "Stuck"/);
});
