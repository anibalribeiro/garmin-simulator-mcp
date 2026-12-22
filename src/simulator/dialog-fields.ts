import { runBridgeCommand } from "./bridge.js";
import { closeDialog, describeDialog, isWindow, listDialogs, native, sleep, type Native, type SimulatorDialog, type UiNode } from "./dialogs.js";
import { matchTitle, normalTitle } from "./match.js";
import { pressMenu } from "./menu.js";

export type FieldValue = string | number | boolean;
export type ControlKind = "text" | "checkbox" | "choice" | "date" | "list" | "button" | "label" | "other";

const KINDS: Record<string, ControlKind> = {
  AXTextField: "text", AXTextArea: "text", Edit: "text", Document: "text",
  AXCheckBox: "checkbox", CheckBox: "checkbox",
  AXPopUpButton: "choice", AXComboBox: "choice", ComboBox: "choice",
  AXDateTimeArea: "date",
  AXTable: "list", AXOutline: "list", AXList: "list", List: "list",
  AXButton: "button", Button: "button",
  AXStaticText: "label", Text: "label",
};

/** What a control is, from its macOS or Windows role. */
export function controlKind(node: UiNode): ControlKind {
  // Windows has no role for date pickers, only a class.
  if (/SysDateTimePick32/i.test(node.className ?? "")) return "date";
  return KINDS[(node.AXRole ?? "").replace("ControlType.", "")] ?? "other";
}

interface Part {
  node: UiNode;
  kind: ControlKind;
  left: number;
  right: number;
  top: number;
  bottom: number;
  middle: number;
  height: number;
}

/** A label with the controls it names. */
interface Field {
  label: string;
  controls: UiNode[];
}

const isField = ({ kind }: Part) => kind !== "other" && kind !== "button" && kind !== "label";
const labelText = (node: UiNode) => String(node.AXValue || node.AXTitle || "").trim().replace(/[:\s]+$/, "");

/** Every control in a window, without what is inside a control or in another window. */
function partsOf(window: UiNode): Part[] {
  return (window.children ?? []).flatMap((node) => {
    if (isWindow(node)) return [];
    const kind = controlKind(node);
    const { x, y, width, height } = node.AXFrame ?? { x: 0, y: 0, width: 0, height: 0 };
    const part = { node, kind, left: x, right: x + width, top: y, bottom: y + height, middle: y + height / 2, height };
    return [...(node.AXFrame ? [part] : []), ...(kind === "other" ? partsOf(node) : [])];
  });
}

/**
 * Works out which label belongs to which controls, from where they are: a label names what
 * follows it on its row, up to the next label. With nothing there it names the row just below,
 * unless that row has labels of its own. That is how a person reads these dialogs.
 */
function fieldsOf(window: UiNode): Field[] {
  const parts = partsOf(window);
  const titleBar = (window.AXFrame?.y ?? -Infinity) + 28;
  // macOS lists the window's title as a text too.
  const labels = parts.filter(({ kind, node, middle }) => kind === "label" && labelText(node) && !(labelText(node) === window.AXTitle && middle < titleBar));
  const controls = parts.filter(isField);
  const sameRow = (label: Part, other: Part) => Math.abs(other.middle - label.middle) <= label.height;
  const rowEnd = (label: Part) => Math.min(...labels.filter((other) => other !== label && sameRow(label, other) && other.left >= label.right).map((other) => other.left), Infinity);

  const beside = new Map(labels.map((label) => {
    const end = rowEnd(label);
    return [label, controls.filter((control) => sameRow(label, control) && control.left >= label.right - 2 && control.left < end)];
  }));
  const taken = new Set([...beside.values()].flat());
  const below = (label: Part) => {
    const end = rowEnd(label);
    const near = controls.filter((control) => !taken.has(control) && control.middle > label.middle &&
      control.top - label.bottom <= label.height * 1.5 && control.left >= label.left - 5 && control.left < end);
    const first = near.reduce<Part | undefined>((top, control) => !top || control.middle < top.middle ? control : top, undefined);
    return first ? near.filter((control) => Math.abs(control.middle - first.middle) <= label.height) : [];
  };

  const named = labels.map((label) => ({ part: label, label: labelText(label.node), found: beside.get(label)!.length ? beside.get(label)! : below(label) }));
  const claimed = new Set(named.flatMap(({ found }) => found));
  const own = controls.filter((part) => part.kind === "checkbox" && part.node.AXTitle && !claimed.has(part)).map((part) => ({ part, label: labelText({ path: [], AXTitle: part.node.AXTitle }), found: [part] }));
  return [...named, ...own].filter(({ found }) => found.length)
    .sort((a, b) => a.part.top - b.part.top || a.part.left - b.part.left)
    .map(({ label, found }) => ({ label, controls: found.sort((a, b) => a.left - b.left).map(({ node }) => node) }));
}

function findField(window: UiNode, label: string): Field {
  const fields = fieldsOf(window);
  const matches = matchTitle(fields, label, (field) => field.label);
  if (matches.length === 1) return matches[0];
  const names = (list: Field[]) => list.map((field) => field.label).join(", ") || "none";
  throw new Error(matches.length
    ? `"${label}" matches several fields of "${window.AXTitle}": ${names(matches)}. Use the full label.`
    : `"${label}" is not a field of "${window.AXTitle}". Fields: ${names(fields)}.`);
}

/** The controls a label names, left to right. */
export function findControls(window: UiNode, label: string): UiNode[] {
  return findField(window, label).controls;
}

const isDate = (value: FieldValue) => !Number.isNaN(Date.parse(String(value)));
/** The native code speaks UTC; people and the simulator's dialogs use local time. */
const localTime = (value: FieldValue) => {
  const date = new Date(String(value));
  return isDate(value) ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19) : value;
};

function valueOf(node: UiNode): FieldValue {
  const value = node.AXValue ?? "";
  if (controlKind(node) === "date") return localTime(value);
  if (controlKind(node) === "checkbox") return Number(value) === 1;
  return controlKind(node) === "text" && /^-?\d+(\.\d+)?$/.test(String(value)) ? Number(value) : value;
}

function readField({ controls }: Field): FieldValue {
  const all = [...new Set(controls.map(valueOf))];
  return all.length === 1 ? all[0] : controls.map((node) => controlKind(node) === "date" ? valueOf(node) : node.AXValue ?? "").join(", ");
}

/** What every labelled field shows. */
export function readDialogFields(window: UiNode): Record<string, FieldValue> {
  return Object.fromEntries(fieldsOf(window).map((field) => [field.label, readField(field)]));
}

const isoTime = (value: FieldValue) => new Date(String(value)).toISOString().replace(/\.\d+Z$/, "Z");

/** Splits a value over a label's controls, and checks that each can take its part. */
function share({ label, controls }: Field, value: FieldValue): FieldValue[] {
  const kind = controlKind(controls[0]);
  if (kind === "date") {
    if (!isDate(value)) throw new Error(`"${label}" is a date: use the form 2026-03-04T05:06:00.`);
    // JavaScript takes a date without a time for midnight in London, which is the day before in America.
    const local = /^\d{4}-\d{2}-\d{2}$/.test(String(value).trim()) ? `${String(value).trim()}T00:00:00` : value;
    return controls.map(() => isoTime(local));
  }
  if (kind === "checkbox") {
    if (typeof value !== "boolean") throw new Error(`"${label}" is a tick box: use true or false.`);
    return controls.map(() => value);
  }
  if (controls.length === 1) return [value];
  const parts = String(value).split(",").map((part) => part.trim());
  if (parts.length !== controls.length) throw new Error(`"${label}" has ${controls.length} fields: give ${controls.length} values separated by commas.`);
  return parts;
}

/** Not every control takes the focus, and most dialogs work without it. */
const focus = (node: UiNode, run: Native) => native(run, ["ui-action", node.path.join("."), "focus"]).catch(() => {});

async function setControl(node: UiNode, value: FieldValue, run: Native): Promise<FieldValue> {
  const act = (action: string, ...values: string[]) => native(run, ["ui-action", node.path.join("."), action, ...values]);
  const kind = controlKind(node);
  if (kind === "checkbox") {
    if (valueOf(node) !== value) await act("AXPress");
  } else if (kind === "date") {
    await act("set-date", String(value));
  } else if (kind === "text") {
    await focus(node, run);
    await act("set", String(value));
  } else {
    // The control knows its choices only once it is open, so a refusal lists them.
    const first = await run(["ui-action", node.path.join("."), "choose", String(value)]);
    if (first.ok) return value;
    const matches = matchTitle((first.choices ?? []) as string[], String(value), (choice) => choice);
    if (!first.choices?.length) throw new Error(first.error);
    if (matches.length !== 1) throw new Error(`"${value}" ${matches.length ? "matches several choices" : "is not a choice"}. Choose one of: ${first.choices.join(", ")}.`);
    await act("choose", matches[0]);
    return matches[0];
  }
  return value;
}

function shows(node: UiNode, wanted: FieldValue): boolean {
  const actual = valueOf(node);
  if (controlKind(node) === "date") return Math.abs(Date.parse(String(actual)) - Date.parse(String(wanted))) < 60_000;
  return actual === wanted || normalTitle(String(actual)) === normalTitle(String(wanted)) ||
    (String(wanted).trim() !== "" && Number(actual) === Number(wanted));
}

/** Opens a dialog from the menu and returns it once it shows. */
export async function openDialog(menuPath: string[], run: Native = runBridgeCommand): Promise<SimulatorDialog> {
  const already = await listDialogs(run);
  let { item, dialogs } = await pressMenu(menuPath, undefined, run);
  for (let waited = 0; ; waited += 100) {
    const opened = dialogs.find((dialog) => !already.some((other) => other.title === dialog.title));
    if (opened) return opened;
    if (waited >= 2000) break;
    await sleep(100);
    dialogs = await listDialogs(run);
  }
  throw new Error(`"${item.path.join(" > ")}" opened no dialog.` +
    (already.length ? ` Already open: ${already.map(describeDialog).join("; ")}. Close it first.` : ""));
}

/** Reads what a dialog shows, then closes it unchanged. */
export async function readDialog(menuPath: string[], run: Native = runBridgeCommand): Promise<Record<string, FieldValue>> {
  const dialog = await openDialog(menuPath, run);
  try {
    return readDialogFields(dialog.node);
  } finally {
    await closeDialog(dialog, run);
  }
}

function findButton(window: UiNode, title?: string): UiNode {
  const buttons = partsOf(window).filter(({ kind, node }) => kind === "button" && node.AXTitle).map(({ node }) => node);
  const found = (title === undefined ? ["OK", "Apply", "Save"] : [title])
    .map((name) => buttons.find((node) => normalTitle(node.AXTitle!) === normalTitle(name))).find(Boolean);
  if (found) return found;
  throw new Error(`"${window.AXTitle}" has no ${title === undefined ? "OK, Apply or Save" : `"${title}"`} button. Buttons: ${buttons.map((node) => node.AXTitle).join(", ") || "none"}.`);
}

export interface EditResult {
  before: Record<string, FieldValue>;
  after: Record<string, FieldValue>;
  pressed: string;
  dialogOpen: boolean;
}

/**
 * Opens a dialog, sets fields by label, checks that each shows its new value and presses a
 * button: OK, else Apply or Save. On any problem it closes the dialog without applying it.
 */
export async function editDialog(
  menuPath: string[],
  fields: Record<string, FieldValue>,
  button?: string,
  run: Native = runBridgeCommand
): Promise<EditResult> {
  const dialog = await openDialog(menuPath, run);
  const current = async () => (await listDialogs(run)).find((other) => other.title === dialog.title);
  try {
    // Everything is checked before anything changes.
    const pressed = findButton(dialog.node, button).AXTitle!;
    const plan = Object.entries(fields).map(([label, value]) => ({ label, values: share(findField(dialog.node, label), value) }));
    const before = readDialogFields(dialog.node);

    let node = dialog.node;
    for (const { label, values } of plan) {
      for (const [i, value] of values.entries()) {
        const set = await setControl(findControls(node, label)[i], value, run);
        const now = await current();
        if (!now) throw new Error(`"${dialog.title}" closed while "${label}" was being set.`);
        node = now.node;
        const control = findControls(node, label)[i];
        if (!shows(control, set)) throw new Error(`"${label}" shows ${valueOf(control)} after setting ${set}.`);
      }
    }
    const after = readDialogFields(node);

    const target = findButton(node, pressed);
    // While another app is in front, the simulator takes a typed value only once its field loses the focus.
    if (plan.some(({ label }) => findControls(node, label).some((control) => controlKind(control) === "text"))) await focus(target, run);
    await native(run, ["ui-action", target.path.join("."), "AXPress"]);
    const applies = /^(apply|save)$/.test(normalTitle(pressed));
    const closes = /^(ok|cancel)$/.test(normalTitle(pressed));
    let open = await current();
    for (let waited = 0; open && closes && waited < 2000; waited += 100) {
      await sleep(100);
      open = await current();
    }
    if (open && closes) {
      const others = (await listDialogs(run)).filter((other) => other.title !== dialog.title);
      for (const other of others) await closeDialog(other, run);
      throw new Error(`"${dialog.title}" did not close after ${pressed}.${others.length ? ` The simulator said: ${others.map(describeDialog).join("; ")}.` : ""}`);
    }
    if (open && applies) await closeDialog(open, run);
    return { before, after, pressed, dialogOpen: Boolean(open) && !applies };
  } catch (error) {
    await closeDialog(dialog, run).catch(() => {});
    throw error;
  }
}
