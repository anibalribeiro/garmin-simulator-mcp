import { runBridgeCommand } from "./bridge.js";
import type { Rect } from "../types.js";

/** Runs one native command; tests pass a fake. */
export type Native = (args: string[], timeoutMs?: number) => Promise<any>;

/** One element of the simulator's windows, as macOS Accessibility or Windows UI Automation reports it. */
export interface UiNode {
  path: number[];
  AXRole?: string;
  AXSubrole?: string;
  AXTitle?: string;
  AXDescription?: string;
  AXValue?: string | number;
  AXEnabled?: boolean;
  AXFrame?: Rect;
  className?: string;
  children?: UiNode[];
}

/** Any simulator window besides the watch itself. */
export interface SimulatorDialog {
  title: string;
  text: string[];
  node: UiNode;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs a native command and turns a refusal into an error. */
export async function native(run: Native, args: string[]): Promise<any> {
  const result = await run(args);
  if (result?.ok === false) throw new Error(result.error ?? `The simulator refused "${args[0]}".`);
  return result;
}

export const isWindow = (node: UiNode) => /Window|Sheet/.test(node.AXRole ?? "");
const isText = (node: UiNode) => node.AXRole === "AXStaticText" || node.AXRole === "ControlType.Text";

/** The static texts in a window, in order, leaving out windows opened from it. */
export function dialogText(node: UiNode): string[] {
  return (node.children ?? []).flatMap((child) => {
    if (isWindow(child)) return [];
    const text = isText(child) ? String(child.AXValue || child.AXTitle || "").trim() : "";
    return [...(text ? [text] : []), ...dialogText(child)];
  });
}

export async function listDialogs(run: Native = runBridgeCommand): Promise<SimulatorDialog[]> {
  const { windows } = await native(run, ["dialogs"]) as { windows?: UiNode[] };
  return (windows ?? []).map((node) => ({ title: node.AXTitle ?? "", text: dialogText(node), node }));
}

/** Names a dialog and what it says, for messages. */
export function describeDialog({ title, text }: SimulatorDialog): string {
  return `"${title || "untitled"}"${text.length ? `: ${text.join(" ").slice(0, 400)}` : ""}`;
}

/** A dialog that wants an answer: what it says and the buttons it offers. */
function describeQuestion(dialog: SimulatorDialog): string {
  const buttons = (dialog.node.children ?? []).filter((node) => /Button$/.test(node.AXRole ?? "") && node.AXTitle).map((node) => node.AXTitle);
  return describeDialog(dialog) + (buttons.length ? ` (buttons: ${buttons.join(", ")})` : "");
}

/** Closes a dialog without applying anything, and makes sure it is gone. */
export async function closeDialog(dialog: SimulatorDialog, run: Native = runBridgeCommand): Promise<void> {
  // Paths shift when any window closes, so look it up again. Its title identifies it, as its
  // text may keep changing; an untitled warning is identified by what it says.
  const identity = (other: SimulatorDialog) => other.title || other.text.join("\n");
  const isSame = (other: SimulatorDialog) => identity(other) === identity(dialog);
  const before = await listDialogs(run);
  const [current, ...others] = before.filter(isSame);
  if (!current) return;
  const answer = await run(["ui-action", current.node.path.join("."), "close"]);
  if (answer?.ok === false) throw new Error(`The dialog did not close: ${describeQuestion(current)}. ${answer.error ?? ""}`.trim());
  let question: SimulatorDialog | undefined;
  for (let i = 0; i < 20 && !question; i++) {
    const open = await listDialogs(run);
    if (open.filter(isSame).length <= others.length) return;
    question = open.find((other) => !before.some((old) => identity(old) === identity(other)));
    await sleep(100);
  }
  throw new Error(`The dialog did not close: ${describeDialog(dialog)}.${question ? ` The simulator asks: ${describeQuestion(question)}.` : ""}`);
}
