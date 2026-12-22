import { runBridgeCommand } from "../simulator/bridge.js";
import { describeDialog, type Native } from "../simulator/dialogs.js";
import { listMenu, pressMenu } from "../simulator/menu.js";
import type { ToolResult } from "./define.js";
import { actThenCapture } from "./shared.js";

/** Presses a menu item and describes what came of it. */
async function pressAndDescribe(path: string[], run: Native, expect?: { checked: boolean }): Promise<string> {
  const { item, verified, dialogs } = await pressMenu(path, expect, run);
  const outcome = item.checked ? "; it is now selected." : verified ? "; it took effect." : dialogs.length > 0 ? ". A dialog is open, so check the result."
    : ". It has no check mark, so nothing on screen confirms the result.";
  return `Pressed "${item.path.join(" > ")}"${outcome}` +
    (dialogs.length ? ` Open dialogs: ${dialogs.map(describeDialog).join("; ")}.` : "");
}

/** Tool handler: trigger_menu_action */
export function handleTriggerMenuAction(args: {
  menu_path: string[];
  capture_after?: boolean;
  wait_ms?: number;
}, run: Native = runBridgeCommand): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    if (!args.menu_path?.length) throw new Error("menu_path must be a non-empty array of menu item titles.");
    return pressAndDescribe(args.menu_path, run);
  }, `Failed to trigger menu item "${args.menu_path?.join(" > ")}"`);
}

/** Tool handler: set_glance_mode */
export function handleSetGlanceMode(args: {
  enabled?: boolean;
  capture_after?: boolean;
  wait_ms?: number;
} = {}, run: Native = runBridgeCommand): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    const path = (glance: boolean) => ["Settings", "Glance Launch Mode", glance ? "Launch in Glance Mode" : "Launch in Normal Mode"];
    const current = (await listMenu(run)).some((item) => item.checked && item.path.at(-1) === path(true)[2]);
    const target = args.enabled ?? !current;
    const pressed = await pressAndDescribe(path(target), run, { checked: true });
    return `Glance mode is ${target ? "on" : "off"}. ${pressed}`;
  }, "Failed to set glance mode");
}
