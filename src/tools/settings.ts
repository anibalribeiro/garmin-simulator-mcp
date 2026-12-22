import { runBridgeCommand } from "../simulator/bridge.js";
import { editDialog, readDialog, type FieldValue } from "../simulator/dialog-fields.js";
import type { Native } from "../simulator/dialogs.js";
import { textResult, type ToolResult } from "./define.js";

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
    const kept = await readDialog(args.menu_path, run);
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
