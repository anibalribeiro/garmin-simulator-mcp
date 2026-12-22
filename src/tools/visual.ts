import { formatLogEntry } from "../simulator/log-buffer.js";
import { processManager } from "../simulator/process-manager.js";
import {
  captureAndFormatScreenshot,
  type McpToolContent,
} from "./shared.js";
import type { ScreenshotViewMode } from "../types.js";

/**
 * Tool handler: get_screenshot
 */
export async function handleGetScreenshot(args?: {
  view?: ScreenshotViewMode;
  device_id?: string;
  save_path?: string;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const result = await captureAndFormatScreenshot({
      view: args?.view ?? "screen",
      deviceId: args?.device_id,
      savePath: args?.save_path,
    });

    return {
      content: result.mcpContent,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to capture screenshot: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: get_app_logs
 */
export async function handleGetAppLogs(args: {
  lines?: number;
  clear?: boolean;
  after?: number;
  contains?: string;
  source?: string;
  log?: "app" | "build";
} = {}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const log = args.log === "build" ? processManager.buildLogs : processManager.appLogs;
    const { entries, cursor, lost } = log.read(args);
    if (args.clear) log.clear();

    const filtered = args.after !== undefined || args.contains !== undefined || args.source !== undefined;
    const body = entries.length ? entries.map(formatLogEntry).join("\n")
      : filtered ? "No matching log lines." : "No simulator or app logs recorded.";
    const title = args.log === "build" ? "Build Logs" : "Simulator & App Logs";

    return {
      content: [
        {
          type: "text",
          text: `${title} (${entries.length} line${entries.length === 1 ? "" : "s"}):\n\n${body}\n\n` +
            `${lost ? "Some lines after that cursor are no longer available.\n" : ""}Cursor: ${cursor}`,
        },
      ],
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to retrieve logs: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}
