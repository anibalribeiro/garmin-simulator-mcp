import { runBridgeCommand } from "./bridge.js";
import { describeDialog, listDialogs, native, sleep, type Native, type SimulatorDialog } from "./dialogs.js";
import { matchTitle, normalTitle } from "./match.js";

export interface MenuItem {
  path: string[];
  enabled: boolean;
  checked: boolean;
  hasSubmenu: boolean;
}

const TRIES = 3;
const samePath = (a: string[], b: string[]) => a.length === b.length && a.every((title, i) => title === b[i]);
const childrenOf = (items: MenuItem[], parent: string[]) =>
  items.filter((item) => item.path.length === parent.length + 1 && samePath(item.path.slice(0, -1), parent));

/** The simulator's own menus; the Apple, application, Window and Help menus are never listed. */
export async function listMenu(run: Native = runBridgeCommand): Promise<MenuItem[]> {
  return (await native(run, ["menu-list"])).items;
}

/**
 * Whether the menu shows what the watch offers. macOS greys out every item under a warning and brings
 * the menus back one at a time, but each of them always has an item to use otherwise.
 */
function isReady(items: MenuItem[]): boolean {
  const usable = new Set(items.filter((item) => item.enabled && !item.hasSubmenu).map((item) => item.path[0]));
  return process.platform === "win32" ? usable.size > 0 : items.every((item) => usable.has(item.path[0]));
}

/**
 * The menu once it can be used. While a warning is open, and for up to a second after it closes,
 * its items are greyed out, which must not be taken for something the watch lacks.
 */
export async function usableMenu(run: Native = runBridgeCommand, waitMs = 2000): Promise<MenuItem[]> {
  for (let waited = 0; ; waited += 100) {
    const items = await listMenu(run);
    if (waited >= waitMs || isReady(items)) return items;
    const dialogs = await listDialogs(run);
    if (dialogs.length) throw new Error(`An open dialog blocks the simulator's menu: ${dialogs.map(describeDialog).join("; ")}. Close it first.`);
    await sleep(100);
  }
}

/** Before the first app runs the simulator has no watch, and offers little; that says nothing about the watch. */
export const noAppYet = (items: MenuItem[]) => items.some((item) => item.path.join(">") === "File>Kill App" && !item.enabled);

/**
 * Finds the item a caller means. A full title always wins; part of a title counts only
 * if exactly one item has it, so "Connected" never becomes "Not Connected".
 */
export function resolveMenuItem(items: MenuItem[], path: string[]): MenuItem {
  const wanted = path.flatMap((part) => part.split(">")).map(normalTitle).filter(Boolean);
  if (!wanted.length) throw new Error("The menu path is empty.");
  let found: MenuItem | undefined;
  for (const title of wanted) {
    const parent: string[] = found?.path ?? [];
    const where = parent.length ? parent.join(" > ") : "the simulator's menu bar";
    const choices = childrenOf(items, parent);
    const matches = matchTitle(choices, title, (item) => item.path.at(-1)!);
    const names = (list: MenuItem[]) => list.map((item) => item.path.at(-1)).join(", ");
    if (!matches.length) throw new Error(`"${title}" was not found in ${where}. Available: ${names(choices) || "nothing"}.`);
    if (matches.length > 1) throw new Error(`"${title}" matches several items in ${where}: ${names(matches)}. Use the full title.`);
    found = matches[0];
    if (!found.enabled) throw new Error(`"${found.path.join(" > ")}" is disabled for the current watch or app.`);
  }
  if (found!.hasSubmenu) {
    throw new Error(`"${found!.path.join(" > ")}" is a submenu. Choose one of: ${childrenOf(items, found!.path).map((item) => item.path.at(-1)).join(", ")}.`);
  }
  return found!;
}

/** Whether the item is one of a set of choices, of which exactly one has a check mark. */
function isChoice(items: MenuItem[], item: MenuItem): boolean {
  const group = childrenOf(items, item.path.slice(0, -1)).filter((other) => !other.hasSubmenu);
  // Top-level menus mix commands and switches, so only submenus count.
  return item.path.length > 2 && group.filter((other) => other.checked).length === 1;
}

/**
 * Presses a menu item and reads the result back. `verified` is true when the check mark
 * changed as expected or a dialog opened. A plain command shows neither, so it stays false.
 */
export async function pressMenu(
  path: string[],
  expect?: { checked: boolean },
  run: Native = runBridgeCommand
): Promise<{ item: MenuItem; verified: boolean; dialogs: SimulatorDialog[] }> {
  const items = await usableMenu(run);
  const start = resolveMenuItem(items, path);
  const read = async () => (await listMenu(run)).find((item) => samePath(item.path, start.path)) ?? start;
  const open = await listDialogs(run);
  if (expect && start.checked === expect.checked) return { item: start, verified: true, dialogs: open };

  const choice = isChoice(items, start);
  const target = expect?.checked ?? (choice && !start.checked ? true : undefined);
  let item = start;
  for (let attempt = 0; attempt < (target === undefined ? 1 : TRIES); attempt++) {
    await native(run, ["menu", "--path", ...start.path]);
    for (let waited = 0; waited < 400; waited += 100) {
      item = await read();
      const dialogs = await listDialogs(run);
      const changed = target === undefined ? item.checked !== start.checked : item.checked === target;
      // A dialog may be the result, or a warning about it. Either way, do not press again behind it.
      if (changed || dialogs.length > open.length) return { item, verified: changed || target === undefined, dialogs };
      await sleep(100);
    }
  }
  const name = `"${start.path.join(" > ")}"`;
  // A choice that was selected before and still is has what the caller wanted.
  if (target === undefined) return { item, verified: choice && item.checked, dialogs: await listDialogs(run) };
  if (open.length) throw new Error(`${name} did not change. This dialog is open and may block it: ${open.map(describeDialog).join("; ")}. Close it first.`);
  throw new Error(`${name} did not change after ${TRIES} tries.`);
}
