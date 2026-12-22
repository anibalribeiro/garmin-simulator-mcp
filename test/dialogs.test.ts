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

test("closeDialog closes the window it was given", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("First", "a"), warning("Second", "b", 1)];
  await closeDialog((await listDialogs(fake.run))[1], fake.run);
  assert.deepEqual((await listDialogs(fake.run)).map((dialog) => dialog.title), ["First"]);
});

test("closeDialog fails when the window stays open", async () => {
  const fake = new FakeSimulator([]);
  fake.dialogs = [warning("Stuck", "a")];
  const [dialog] = await listDialogs(fake.run);
  const stuck = async (args: string[]) => (args[2] === "close" ? { ok: true } : fake.run(args));
  await assert.rejects(closeDialog(dialog, stuck), /did not close: "Stuck"/);
});
