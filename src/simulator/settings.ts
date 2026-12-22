import { runBridgeCommand } from "./bridge.js";
import { editDialog, readDialog, type FieldValue } from "./dialog-fields.js";
import { describeDialog, type Native } from "./dialogs.js";
import { listMenu, noAppYet, pressMenu, usableMenu, type MenuItem } from "./menu.js";

export interface SimulatorSettings {
  units: "metric" | "statute";
  clock: "12h" | "24h";
  /** Three-letter code, e.g. "eng". */
  language: string;
  phone_connection: "not_initialized" | "not_connected" | "connected";
  display_mode: "high_power" | "always_on" | "off";
  glance_mode: boolean;
  sleep_mode: boolean;
  do_not_disturb: boolean;
  touch: boolean;
  battery_percent: number;
  battery_days_remaining: number;
  battery_charging: boolean;
  notification_count: number;
}
type Key = keyof SimulatorSettings;
type Value = SimulatorSettings[Key];

/** Where a setting lives: one of a submenu's items, an item with a check mark, or a field of a dialog. */
type Place =
  | { menu: string[]; items: Array<[value: Value, title: string]> }
  | { menu: string[]; codes: true }
  | { toggle: string[] }
  | { dialog: string[]; label: string };

const BATTERY = ["Settings", "Set Battery Status"];
// In the order they are applied. The display mode comes last: always-on can raise a warning that blocks the rest.
const PLACES: Record<Key, Place> = {
  battery_percent: { dialog: BATTERY, label: "Battery Percentage" },
  battery_days_remaining: { dialog: BATTERY, label: "Days Remaining" },
  battery_charging: { dialog: BATTERY, label: "Battery Charging" },
  notification_count: { dialog: ["Settings", "Set Phone Notifications"], label: "Phone Notifications" },
  units: { menu: ["Settings", "Units Display"], items: [["metric", "Metric"], ["statute", "Statute"]] },
  clock: { menu: ["Settings", "Time Display"], items: [["12h", "12 Hour"], ["24h", "24 Hour"]] },
  language: { menu: ["Settings", "Language"], codes: true },
  phone_connection: {
    menu: ["Settings", "Connection Type", "BLE"],
    items: [["not_initialized", "Not Initialized"], ["not_connected", "Not Connected"], ["connected", "Connected"]],
  },
  glance_mode: { menu: ["Settings", "Glance Launch Mode"], items: [[true, "Launch in Glance Mode"], [false, "Launch in Normal Mode"]] },
  sleep_mode: { toggle: ["Settings", "Sleep Mode"] },
  do_not_disturb: { toggle: ["Settings", "Do Not Disturb"] },
  touch: { toggle: ["Settings", "Toggle Touch Screen"] },
  display_mode: { menu: ["Settings", "Display Mode"], items: [["high_power", "High Power"], ["always_on", "Always-On"], ["off", "Off"]] },
};
export const SETTING_KEYS = Object.keys(PLACES) as Key[];

const is = (path: string[]) => (item: MenuItem) => item.path.join(">") === path.join(">");
const under = (items: MenuItem[], menu: string[]) => items.filter((item) => item.path.length === menu.length + 1 && is(menu)({ ...item, path: item.path.slice(0, -1) }));
const codeOf = (item: MenuItem) => item.path.at(-1)!.match(/\((\w{3})\)$/)?.[1];

/** Reads one setting from the menu. Undefined when this watch does not have it. */
function fromMenu(items: MenuItem[], place: Place): Value | undefined {
  if ("dialog" in place) return undefined;
  if ("toggle" in place) {
    const item = items.find(is(place.toggle));
    return item?.enabled ? item.checked : undefined;
  }
  const chosen = under(items, place.menu).find((item) => item.enabled && item.checked);
  if (!chosen) return undefined;
  return "codes" in place ? codeOf(chosen) : place.items.find(([, title]) => title === chosen.path.at(-1))?.[0];
}

const fields = (keys: Key[]) => {
  const dialogs = new Map<string[], Array<{ key: Key; label: string }>>();
  for (const key of SETTING_KEYS) {
    const place = PLACES[key];
    if (keys.includes(key) && "dialog" in place) dialogs.set(place.dialog, [...(dialogs.get(place.dialog) ?? []), { key, label: place.label }]);
  }
  return dialogs;
};

const pick = (shown: Record<string, FieldValue>, wanted: Array<{ key: Key; label: string }>) =>
  Object.fromEntries(wanted.filter(({ label }) => label in shown).map(({ key, label }) => [key, shown[label]]));

const inOrder = (values: Partial<Record<Key, unknown>>) =>
  Object.fromEntries(SETTING_KEYS.filter((key) => values[key] !== undefined).map((key) => [key, values[key]])) as Partial<SimulatorSettings>;

/** The simulator's settings, without those the current watch does not have. */
export async function readSettings(run: Native = runBridgeCommand): Promise<Partial<SimulatorSettings>> {
  const items = await usableMenu(run);
  const values: Partial<Record<Key, unknown>> = Object.fromEntries(SETTING_KEYS.map((key) => [key, fromMenu(items, PLACES[key])]));
  for (const [path, wanted] of fields(SETTING_KEYS)) {
    if (items.find(is(path))?.enabled) Object.assign(values, pick(await readDialog(path, run), wanted));
  }
  return inOrder(values);
}

const unavailable = (items: MenuItem[]) =>
  new Error(noAppYet(items) ? "not available while no app is running. Start one with run_app." : "not available on this watch.");

/** The menu item that sets a setting to a value, and whether it should end up checked. */
function targetItem(items: MenuItem[], place: Exclude<Place, { dialog: string[] }>, value: Value): { path: string[]; checked: boolean } {
  if ("toggle" in place) {
    if (!items.find(is(place.toggle))?.enabled) throw unavailable(items);
    return { path: place.toggle, checked: value as boolean };
  }
  const choices = under(items, place.menu).filter((item) => item.enabled);
  if (!choices.length) throw unavailable(items);
  const item = choices.find((choice) => "codes" in place ? codeOf(choice) === value : choice.path.at(-1) === place.items.find(([known]) => known === value)?.[1]);
  if (item) return { path: item.path, checked: true };
  const offered = "codes" in place ? choices.map(codeOf).filter(Boolean) : place.items.filter(([, title]) => choices.some((choice) => choice.path.at(-1) === title)).map(([known]) => known);
  throw new Error(`"${value}" is not offered. Available: ${offered.join(", ")}.`);
}

/** Settings the simulator did not take; the message already names them. */
class Refused extends Error {}

/** Changes settings and checks each one. `dialogs` lists what the simulator had to say about it. */
export async function writeSettings(
  changes: Partial<SimulatorSettings>,
  run: Native = runBridgeCommand
): Promise<{ before: Partial<SimulatorSettings>; after: Partial<SimulatorSettings>; dialogs: string[] }> {
  const keys = SETTING_KEYS.filter((key) => changes[key] !== undefined);
  const before: Partial<Record<Key, unknown>> = {}, after: Partial<Record<Key, unknown>> = {};
  let dialogs: string[] = [];
  const attempt = async (names: Key[], work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      const done = keys.filter((key) => after[key] !== undefined);
      const reason = error instanceof Refused ? error.message : `${names.join(", ")}: ${error instanceof Error ? error.message : error}`;
      throw new Error(`${reason}${done.length ? ` Already changed: ${done.join(", ")}.` : ""}`);
    }
  };

  const items = await usableMenu(run);
  for (const [path, wanted] of fields(keys)) {
    await attempt(wanted.map(({ key }) => key), async () => {
      if (!items.find(is(path))?.enabled) throw unavailable(items);
      const result = await editDialog(path, Object.fromEntries(wanted.map(({ key, label }) => [label, changes[key]!])), undefined, run);
      Object.assign(before, pick(result.before, wanted));
      // The field showing a value does not mean the simulator took it, so look again.
      const shown = await readDialog(path, run)
        .catch((error: Error) => { throw new Error(`${result.pressed} was pressed, but what the simulator kept could not be checked: ${error.message}`); });
      const kept = pick(shown, wanted);
      const refused = wanted.filter(({ key }) => kept[key] !== changes[key]);
      for (const { key } of wanted) if (!refused.some((other) => other.key === key)) after[key] = kept[key];
      if (refused.length) throw new Refused(refused.map(({ key }) => `${key}: the simulator kept ${kept[key]}, not ${changes[key]}`).join("; ") + ".");
    });
  }
  for (const key of keys) {
    const place = PLACES[key];
    if ("dialog" in place) continue;
    await attempt([key], async () => {
      const { path, checked } = targetItem(items, place, changes[key]!);
      before[key] = fromMenu(items, place);
      const pressed = await pressMenu(path, { checked }, run);
      dialogs = pressed.dialogs.map(describeDialog);
      // A warning about the change can grey out the menu, but the check marks still tell.
      const now = fromMenu((await listMenu(run)).map((item) => ({ ...item, enabled: true })), place);
      if (now !== changes[key]) throw new Error(`it is ${now}, not ${changes[key]}.${dialogs.length ? ` Open dialogs: ${dialogs.join("; ")}.` : ""}`);
      after[key] = now;
    });
  }
  return { before: inOrder(before), after: inOrder(after), dialogs };
}
