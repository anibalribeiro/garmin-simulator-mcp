import { runBridgeCommand } from "../simulator/bridge.js";
import { editDialog, readDialog, type FieldValue } from "../simulator/dialog-fields.js";
import type { Native } from "../simulator/dialogs.js";
import { z } from "zod";
import { readSettings, SETTING_KEYS, writeSettings, type SimulatorSettings } from "../simulator/settings.js";
import { textResult, type ToolResult } from "./define.js";

/** The settings that can be changed. Anything else is refused, so a typo is never ignored. */
export const changesSchema = z.strictObject({
  units: z.enum(["metric", "statute"]),
  clock: z.enum(["12h", "24h"]),
  language: z.string().regex(/^[a-z]{3}$/).describe("Three-letter code, e.g. eng, por, deu"),
  phone_connection: z.enum(["not_initialized", "not_connected", "connected"]),
  display_mode: z.enum(["high_power", "always_on", "off"]),
  glance_mode: z.boolean(),
  sleep_mode: z.boolean(),
  do_not_disturb: z.boolean(),
  touch: z.boolean(),
  battery_percent: z.number().min(0).max(100),
  battery_days_remaining: z.number().min(0),
  battery_charging: z.boolean(),
  notification_count: z.number().int().min(0).max(99),
}).partial().refine((changes) => Object.keys(changes).length > 0, "Name at least one setting to change.");

/** Tool handler: get_simulator_settings */
export async function handleGetSettings(run: Native = runBridgeCommand): Promise<ToolResult> {
  try {
    const settings = await readSettings(run);
    return textResult(JSON.stringify({ settings, unavailable: SETTING_KEYS.filter((key) => settings[key] === undefined) }));
  } catch (error) {
    return textResult(`Failed to read the simulator's settings: ${error instanceof Error ? error.message : error}`, true);
  }
}

/** Tool handler: set_simulator_settings */
export async function handleSetSettings(args: { changes: Partial<SimulatorSettings> }, run: Native = runBridgeCommand): Promise<ToolResult> {
  try {
    const { before, after, dialogs } = await writeSettings(args.changes, run);
    return textResult(JSON.stringify({ before, after, dialogs: dialogs.length ? dialogs : undefined }));
  } catch (error) {
    return textResult(`Failed to change settings. ${error instanceof Error ? error.message : error}`, true);
  }
}

/** Tool handler: edit_simulator_dialog */
export async function handleEditDialog(args: {
  menu_path: string[];
  fields: Record<string, FieldValue>;
  button?: string;
}, run: Native = runBridgeCommand): Promise<ToolResult> {
  try {
    const result = await editDialog(args.menu_path, args.fields, args.button, run);
    if (result.pressed !== "OK") return textResult(JSON.stringify(result));
    // The simulator quietly limits some values when it takes them, so look again.
    const kept = await readDialog(args.menu_path, run).catch((error: Error) => error);
    if (kept instanceof Error) {
      return textResult(JSON.stringify({ ...result, note: `OK was pressed, but what the simulator kept could not be checked: ${kept.message}` }));
    }
    const differs = Object.keys(result.after).filter((label) => result.after[label] !== result.before[label] && kept[label] !== result.after[label]);
    const note = differs.map((label) => `"${label}" is ${kept[label]}, not ${result.after[label]}`).join("; ");
    return textResult(JSON.stringify({ ...result, after: kept, note: note ? `When opened again, ${note}.` : undefined }));
  } catch (error) {
    return textResult(`Failed to edit "${args.menu_path.join(" > ")}": ${error instanceof Error ? error.message : error}`, true);
  }
}

/** Tool handler: trigger_background_event */
export async function handleTriggerBackgroundEvent(args: { event: string; app?: string }, run: Native = runBridgeCommand): Promise<ToolResult> {
  try {
    const { after } = await editDialog(["Simulation", "Background Events"],
      { "Event Type": args.event, ...(args.app ? { "Target App": args.app } : {}) }, undefined, run);
    return textResult(`Sent "${after["Event Type"]}" to "${after["Target App"]}". Its output, if any, is in get_app_logs.`);
  } catch (error) {
    return textResult(`Failed to send the background event: ${error instanceof Error ? error.message : error}`, true);
  }
}
