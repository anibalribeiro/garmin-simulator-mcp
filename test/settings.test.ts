import assert from "node:assert/strict";
import { test } from "node:test";
import { readSettings, writeSettings, type SimulatorSettings } from "../src/simulator/settings.js";
import { changesSchema, handleGetSettings, handleSetSettings } from "../src/tools/settings.js";
import { FakeSimulator, recorded, warning } from "./support/fake-simulator.js";

const choice = (parent: string[], titles: string[], checked: string, enabled = true) =>
  titles.map((title) => ({ path: ["Settings", ...parent, title], kind: "radio" as const, checked: title === checked, enabled }));
const toggle = (title: string, checked = false) => ({ path: ["Settings", title], kind: "toggle" as const, checked });

/** The simulator's settings as they are after a fresh start. */
function simulator() {
  const fake = new FakeSimulator([
    ...choice(["Time Display"], ["12 Hour", "24 Hour"], "12 Hour"),
    ...choice(["Units Display"], ["Metric", "Statute"], "Metric"),
    ...choice(["Connection Type", "BLE"], ["Not Initialized", "Not Connected", "Connected"], "Connected"),
    ...choice(["Language"], ["Not Set", "English (eng)", "Portuguese (por)"], "English (eng)"),
    toggle("Sleep Mode"), toggle("Do Not Disturb"), toggle("Toggle Touch Screen", true),
    ...choice(["Glance Launch Mode"], ["Launch in Normal Mode", "Launch in Glance Mode"], "Launch in Normal Mode"),
    { path: ["Settings", "Set Battery Status"] }, { path: ["Settings", "Set Phone Notifications"] },
    ...choice(["Display Mode"], ["High Power", "Always-On", "Off"], "High Power"),
  ]);
  const saved = { battery: recorded("battery"), notifications: recorded("notifications") };
  const opens = { battery: 0, notifications: 0 };
  for (const [key, title] of [["battery", "Set Battery Status"], ["notifications", "Set Phone Notifications"]] as const) {
    fake.find("Settings", title).onPress = () => { opens[key]++; fake.dialogs = [structuredClone(saved[key])]; };
  }
  fake.onAction = (node, action) => {
    if (action !== "AXPress" || node.AXTitle !== "OK") return;
    saved[fake.dialogs[0].AXTitle === "Set Battery Status" ? "battery" : "notifications"] = structuredClone(fake.dialogs[0]);
  };
  return Object.assign(fake, { opens });
}

const FRESH: SimulatorSettings = {
  units: "metric", clock: "12h", language: "eng", phone_connection: "connected", display_mode: "high_power", glance_mode: false,
  sleep_mode: false, do_not_disturb: false, touch: true, battery_percent: 50, battery_days_remaining: 5, battery_charging: false, notification_count: 0,
};
const CHANGED: SimulatorSettings = {
  units: "statute", clock: "24h", language: "por", phone_connection: "not_connected", display_mode: "always_on", glance_mode: true,
  sleep_mode: true, do_not_disturb: true, touch: false, battery_percent: 15, battery_days_remaining: 2, battery_charging: true, notification_count: 7,
};

test("every setting can be read, changed and read back", async () => {
  const fake = simulator();
  assert.deepEqual(await readSettings(fake.run), FRESH);
  const result = await writeSettings(CHANGED, fake.run);
  assert.deepEqual(result, { before: FRESH, after: CHANGED, dialogs: [] });
  assert.deepEqual(await readSettings(fake.run), CHANGED);
  assert.deepEqual((await writeSettings(FRESH, fake.run)).after, FRESH);
});

test("only the changed settings are touched, and a dialog is edited once for all its settings", async () => {
  const fake = simulator();
  const result = await writeSettings({ battery_percent: 20, battery_charging: true, do_not_disturb: false, units: "metric" }, fake.run);
  assert.deepEqual(result.after, { battery_percent: 20, battery_charging: true, do_not_disturb: false, units: "metric" });
  assert.deepEqual(fake.opens, { battery: 2, notifications: 0 }, "once to edit, once to check");
  assert.ok(fake.presses().every((path) => path[1] === "Set Battery Status"), "settings already right are not pressed");
});

test("a value that does not stick names the setting and what was already changed", async () => {
  const fake = simulator();
  const stuck = async (args: string[]) => args[0] === "menu" && args.at(-1) === "Sleep Mode" ? { ok: true } : fake.run(args);
  await assert.rejects(writeSettings({ units: "statute", sleep_mode: true }, stuck), /^Error: sleep_mode: .*did not change after 3 tries.*Already changed: units\.$/s);
});

test("a dialog value the simulator limits or ignores is an error, though the field showed it", async () => {
  const fake = simulator();
  const keep = fake.onAction;
  // As on the real simulator: at most 20 notifications, and "Days Remaining" always stays 5.
  fake.onAction = (node, action, value) => {
    if (action === "AXPress" && node.AXTitle === "OK") {
      const [first, , second] = fake.dialogs[0].children!;
      if (fake.dialogs[0].AXTitle === "Set Battery Status") second.AXValue = "5.00";
      else first.AXValue = String(Math.min(20, Number(first.AXValue)));
    }
    keep(node, action, value);
  };
  await assert.rejects(writeSettings({ notification_count: 99 }, fake.run), /notification_count: the simulator kept 20, not 99/);
  await assert.rejects(writeSettings({ battery_percent: 30, battery_days_remaining: 2 }, fake.run),
    /battery_days_remaining: the simulator kept 5, not 2\. Already changed: battery_percent\./);
});

test("what this watch lacks is left out when reading and refused when writing", async () => {
  const fake = simulator();
  for (const title of ["Launch in Normal Mode", "Launch in Glance Mode"]) fake.find("Settings", "Glance Launch Mode", title).enabled = false;
  fake.entries.splice(fake.entries.findIndex((entry) => entry.path[1] === "Sleep Mode"), 1);
  const settings = await readSettings(fake.run);
  assert.ok(!("glance_mode" in settings) && !("sleep_mode" in settings));
  await assert.rejects(writeSettings({ glance_mode: true }, fake.run), /glance_mode: not available on this watch/);
  await assert.rejects(writeSettings({ sleep_mode: true }, fake.run), /sleep_mode: not available on this watch/);
  fake.entries.push({ path: ["File", "Kill App"], enabled: false }, { path: ["File", "Quit"] });
  await assert.rejects(writeSettings({ glance_mode: true }, fake.run), /glance_mode: not available while no app is running.*run_app/);
  const reported = JSON.parse(((await handleGetSettings(fake.run)).content[0] as { text: string }).text);
  assert.deepEqual(reported.unavailable, ["glance_mode", "sleep_mode"]);
});

test("a dialog that greys out the menu is named, not mistaken for a watch without the setting", async () => {
  const fake = simulator();
  fake.greyFor = Infinity;
  fake.dialogs = [warning("", "Simulation Warning!")];
  for (const work of [() => readSettings(fake.run), () => writeSettings({ battery_percent: 20 }, fake.run)]) {
    await assert.rejects(work, (error: Error) => /Simulation Warning!/.test(error.message) && !/not available/.test(error.message));
  }
});

test("a warning that greys out the menu does not hide the value that was set", async () => {
  const fake = simulator();
  fake.find("Settings", "Display Mode", "Always-On").onPress = () => { fake.dialogs = [warning("", "Simulation Warning!")]; fake.greyFor = Infinity; };
  assert.deepEqual((await writeSettings({ display_mode: "always_on" }, fake.run)).after, { display_mode: "always_on" });
});

test("a dialog setting that was applied but cannot be checked says exactly that", async () => {
  const fake = simulator();
  const keep = fake.onAction;
  fake.onAction = (node, action, value) => {
    keep(node, action, value);
    if (action === "AXPress" && node.AXTitle === "OK") { fake.dialogs.push(warning("", "Simulation Warning!", 1)); fake.greyFor = Infinity; }
  };
  await assert.rejects(writeSettings({ battery_percent: 20 }, fake.run), /battery_percent: OK was pressed.*could not be checked.*Simulation Warning!/s);
});

test("an unknown language lists the codes there are", async () => {
  await assert.rejects(writeSettings({ language: "xyz" }, simulator().run), /language: "xyz" is not offered\. Available: eng, por\./);
});

test("a warning raised by a change is passed on", async () => {
  const fake = simulator();
  fake.find("Settings", "Display Mode", "Always-On").onPress = () => { fake.dialogs = [warning("", "Simulation Warning!")]; };
  const result = await handleSetSettings({ changes: { display_mode: "always_on", battery_percent: 30 } }, fake.run);
  const report = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual(report.after, { battery_percent: 30, display_mode: "always_on" });
  assert.match(report.dialogs[0], /Simulation Warning!/);
});

test("unknown settings and values out of range are refused before anything changes", () => {
  for (const bad of [{ colour: "red" }, { battery_percent: 101 }, { battery_percent: -1 }, { notification_count: 100 }, { units: "imperial" }, { touch: "yes" }, {}]) {
    assert.equal(changesSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(changesSchema.safeParse(CHANGED).success, true);
});
