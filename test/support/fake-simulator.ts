import { readFileSync } from "node:fs";
import type { UiNode } from "../../src/simulator/dialogs.js";
import type { MenuItem } from "../../src/simulator/menu.js";

type Entry = { path: string[]; enabled?: boolean; checked?: boolean; kind?: "command" | "toggle" | "radio"; onPress?: () => void };

/** Answers native commands from memory: menus with check marks, and dialogs made of UI nodes. */
export class FakeSimulator {
  readonly calls: string[][] = [];
  dialogs: UiNode[] = [];
  /** Presses to ignore, as the real simulator does right after a dialog closes. */
  ignorePresses = 0;
  /** How many more times the menu is listed with every item greyed out, as macOS does during and just after a warning. */
  greyFor = 0;
  /** The menus greyed out then; all of them unless named. macOS brings them back one at a time. */
  greyMenus?: string[];
  /** While true, presses do nothing, as when a modal dialog is open. */
  blocked = false;
  onAction: (node: UiNode, action: string, value?: string) => void = () => {};

  constructor(readonly entries: Entry[]) {}

  find = (...path: string[]) => this.entries.find((entry) => entry.path.join(">") === path.join(">"))!;
  presses = () => this.calls.filter(([command]) => command === "menu").map((args) => args.slice(2));

  private items(): MenuItem[] {
    const grey = this.greyFor > 0;
    if (grey) this.greyFor--;
    const items = new Map<string, MenuItem>();
    for (const entry of this.entries) {
      for (let length = 1; length < entry.path.length; length++) {
        const path = entry.path.slice(0, length);
        items.set(path.join(">"), { path, enabled: true, checked: false, hasSubmenu: true });
      }
      items.set(entry.path.join(">"), { path: entry.path, enabled: !(grey && (this.greyMenus?.includes(entry.path[0]) ?? true)) && (entry.enabled ?? true), checked: entry.checked ?? false, hasSubmenu: false });
    }
    return [...items.values()];
  }

  private at(route: string): UiNode {
    const [first, ...rest] = route.split(".").map(Number);
    return rest.reduce((node, index) => node.children!.find((child) => child.path.at(-1) === index)!, this.dialogs.find((dialog) => dialog.path[0] === first)!);
  }

  /** What each pop-up or list offers, by its path. */
  choices: Record<string, string[]> = {};

  private act(node: UiNode, action: string, value: string): { ok: boolean; error?: string; choices?: string[] } {
    if (action === "set" || action === "set-date") node.AXValue = value;
    if (action === "choose") {
      const choices = this.choices[node.path.join(".")] ?? [];
      if (!choices.includes(value)) return { ok: false, error: `"${value}" is not offered`, choices };
      node.AXValue = value;
    }
    if (action === "AXPress" && /CheckBox/.test(node.AXRole ?? "")) node.AXValue = Number(node.AXValue) ? 0 : 1;
    if (action === "AXPress" && /^(OK|Cancel)$/.test(node.AXTitle ?? "")) {
      this.dialogs = this.dialogs.filter((dialog) => dialog.path[0] !== node.path[0]).map(renumber);
    }
    return { ok: true };
  }

  run = async (args: string[]): Promise<any> => {
    this.calls.push(args);
    switch (args[0]) {
      case "menu-list": return { ok: true, items: this.items() };
      case "menu": {
        const entry = this.find(...args.slice(2));
        if (!entry) return { ok: false, error: `Menu item not found: ${args.at(-1)}` };
        if (this.blocked) return { ok: true };
        if (this.ignorePresses > 0) { this.ignorePresses--; return { ok: true }; }
        if (entry.kind === "toggle") entry.checked = !entry.checked;
        if (entry.kind === "radio") {
          const parent = entry.path.slice(0, -1).join(">");
          for (const other of this.entries) if (other.path.slice(0, -1).join(">") === parent) other.checked = other === entry;
        }
        entry.onPress?.();
        return { ok: true };
      }
      case "dialogs": return { ok: true, windows: this.dialogs };
      case "ui-action": {
        const node = this.at(args[1]);
        if (args[2] === "close") {
          this.dialogs = this.dialogs.filter((dialog) => dialog !== node).map((dialog, index) => renumber(dialog, index));
          return { ok: true };
        }
        this.onAction(node, args[2], args[3]);
        return this.act(node, args[2], args[3]);
      }
      default: throw new Error(`Unexpected native command: ${args.join(" ")}`);
    }
  };
}

const renumber = (node: UiNode, index: number): UiNode =>
  ({ ...node, path: [index, ...node.path.slice(1)], children: node.children?.map((child) => renumber(child, index)) });

/** A window whose text sits in one static text, like the simulator's warnings. */
export function warning(title: string, text: string, index = 0): UiNode {
  return { path: [index], AXRole: "AXWindow", AXTitle: title, children: [
    { path: [index, 0], AXRole: "AXStaticText", AXValue: text },
    { path: [index, 1], AXRole: "AXButton", AXTitle: "OK" },
  ] };
}

/** Part of the real simulator's menu, in its real order. */
export const REAL_MENU: Entry[] = [
  { path: ["File", "Kill App"] },
  { path: ["File", "Kill Device"] },
  { path: ["File", "View Memory"] },
  { path: ["File", "View Screen Heat Map"] },
  { path: ["Settings", "Set User Profile"] },
  { path: ["Simulation", "Background Events"] },
  { path: ["Simulation", "Time Simulation"] },
  { path: ["Settings", "Set Battery Status"] },
  { path: ["Settings", "Units Display", "Statute"], kind: "radio", checked: true },
  { path: ["Settings", "Units Display", "Metric"], kind: "radio" },
  { path: ["Settings", "Connection Type", "BLE", "Not Initialized"], kind: "radio" },
  { path: ["Settings", "Connection Type", "BLE", "Not Connected"], kind: "radio", checked: true },
  { path: ["Settings", "Connection Type", "BLE", "Connected"], kind: "radio" },
  { path: ["Settings", "Connection Type", "WiFi (Bulk Download/Media Sync)", "Not Connected"], kind: "radio", checked: true },
  { path: ["Settings", "Connection Type", "WiFi (Bulk Download/Media Sync)", "Connected"], kind: "radio" },
  { path: ["Settings", "Do Not Disturb"], kind: "toggle" },
  { path: ["Settings", "Tones"], kind: "toggle", checked: true },
  { path: ["Simulation", "Activity Data"] },
  { path: ["Simulation", "Complications"], enabled: false },
];

/** Dialogs recorded from the real simulator on macOS. */
const RECORDED: Record<string, UiNode> = JSON.parse(readFileSync(new URL("../fixtures/dialogs-macos.json", import.meta.url), "utf8"));
export const recorded = (name: string): UiNode => structuredClone(RECORDED[name]);

/** The same dialog as Windows UI Automation would describe it: other roles, and labels named by their title. */
export function onWindows(node: UiNode): UiNode {
  const roles: Record<string, string> = { AXWindow: "Window", AXStaticText: "Text", AXTextField: "Edit", AXTextArea: "Document", AXCheckBox: "CheckBox",
    AXPopUpButton: "ComboBox", AXComboBox: "ComboBox", AXButton: "Button", AXTable: "List", AXRow: "ListItem", AXIncrementor: "Spinner" };
  const date = node.AXRole === "AXDateTimeArea";
  const converted: UiNode = { ...node, AXRole: `ControlType.${date ? "Pane" : roles[node.AXRole!] ?? "Pane"}`, ...(date ? { className: "SysDateTimePick32" } : {}) };
  if (node.AXRole === "AXStaticText") Object.assign(converted, { AXTitle: node.AXValue, AXValue: undefined });
  return { ...converted, children: node.children?.map(onWindows) };
}
