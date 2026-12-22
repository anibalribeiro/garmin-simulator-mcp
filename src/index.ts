#!/usr/bin/env node

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { testingResult, inspectUI, actOnUI, snapshotAppFiles, restoreAppFiles } from "./tools/testing.js";
import { runBridgeCommand } from "./simulator/bridge.js";
import { processManager } from "./simulator/process-manager.js";
import {
  handleBuildApp,
  handleLaunchSimulator,
  handleListDevices,
  handleRunApp,
  handleRunUnitTests,
  handleSetActiveDevice,
  handleSimulatorStatus,
  handleStopApp,
} from "./tools/lifecycle.js";
import {
  handleHoldScreen,
  handlePressButton,
  handlePressButtonSequence,
  handleSendKey,
  handleSwipeScreen,
  handleTapScreen,
} from "./tools/navigation.js";
import {
  handleGetAppLogs,
  handleGetScreenshot,
} from "./tools/visual.js";
import {
  handleSetGlanceMode,
  handleTriggerMenuAction,
} from "./tools/environment.js";
import { handleCompareScreenshot } from "./tools/compare.js";
import { handleWaitFor } from "./tools/wait.js";
import { handleTestOnDevices } from "./tools/multi-device.js";
import { handleRunScenario, scenarioStep, type StepTool } from "./tools/scenario.js";
import { handleCheckAlwaysOn, handleMemoryUsage } from "./tools/watchface.js";
import { changesSchema, handleEditDialog, handleGetSettings, handleSetSettings, handleTriggerBackgroundEvent } from "./tools/settings.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { defaultSession, defineTool, holdMs, timeoutMs, waitMs, type Session, type Stopped, type ToolMode, type ToolResult } from "./tools/define.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = `Builds, runs and tests Garmin Connect IQ watch faces and apps in Garmin's simulator.

Usual order: simulator_status, launch_simulator if it is not running, build_app, run_app, then look with get_screenshot and get_app_logs. Pass device_id once; the watch run last stays active, and the watch on screen always decides where input goes.
Coordinates are display pixels, or ratios from 0 to 1 with normalized: true.
Pass the Cursor from get_app_logs as after to read only new lines.
One session drives the simulator at a time. Reading always works; other tools are refused while another session is active.
If a menu press or stop_app reports an open dialog, close it with inspect_ui and act_on_ui (action close) before going on.`;

/**
 * Creates and configures the Garmin Emulator MCP Server.
 */
export function createServer(session: Session = defaultSession): McpServer {
  const server = new McpServer({ name: "garmin-emulator-mcp", version: VERSION }, { instructions: INSTRUCTIONS });
  // Scenarios call these directly, because they hold the simulator for all their steps.
  const tools = new Map<string, StepTool>();
  const tool = <Schema extends z.ZodRawShape>(mode: ToolMode, name: string, description: string, schema: Schema,
    handler: (args: z.infer<z.ZodObject<Schema>>, stopped: Stopped) => Promise<ToolResult>, annotations?: ToolAnnotations) => {
    tools.set(name, { schema, handler });
    defineTool(server, session, { name, description, schema, mode, annotations }, handler);
  };

  // ==========================================
  // Lifecycle Tools
  // ==========================================

  tool("read", 
    "simulator_status",
    "Inspect Connect IQ simulator process status, window ID, bounds, macOS Screen Recording and Accessibility permissions, TCP port 1234 status, and active device profile metadata.",
    {},
    async () => handleSimulatorStatus(session.lock)
  );

  tool("simulator", 
    "launch_simulator",
    "Launch the Garmin Connect IQ simulator application (ConnectIQ.app) from the SDK and wait for its TCP port 1234 to be open.",
    {
      wait_ms: waitMs
        .optional()
        .describe(
          "Maximum milliseconds to wait for the simulator TCP port 1234 to open (default: 15000)"
        ),
      take_over: z.boolean().optional()
        .describe("Take the simulator from another session that is still active"),
    },
    async (args) => handleLaunchSimulator(args)
  );

  tool("read", 
    "list_devices",
    "List all installed Garmin device profiles in Connect IQ SDK Devices directory with display resolutions, touch support, screen shape, and available buttons.",
    {
      query: z
        .string()
        .optional()
        .describe(
          "Filter devices by ID or display name substring (e.g. 'fenix', 'forerunner', 'venu', 'edge')"
        ),
      touch_only: z
        .boolean()
        .optional()
        .describe("Only return touchscreen-enabled devices"),
      details: z.boolean().optional()
        .describe("Include button names; on by default for 5 or fewer matches"),
    },
    async (args) => handleListDevices(args)
  );

  tool("read", 
    "set_active_device",
    "Set the active Garmin device ID for subsequent simulator commands, button presses, touch gestures, and screenshot cropping.",
    {
      device_id: z
        .string()
        .describe(
          "Target device ID (e.g. 'fenix847mm', 'venu3', 'fr965', 'epix2pro47mm')"
        ),
    },
    async (args) => handleSetActiveDevice(args), { readOnlyHint: false });

  tool("read", 
    "build_app",
    "Build a Monkey C project for a specified device using the SDK monkeyc compiler. Returns errors and warnings with file, line and column.",
    {
      project_dir: z
        .string()
        .describe(
          "Path to Monkey C project directory containing monkey.jungle or manifest.xml"
        ),
      device_id: z
        .string()
        .optional()
        .describe(
          "Garmin device ID to build for (e.g. 'fenix847mm'). Defaults to active device."
        ),
      jungle_file: z
        .string()
        .optional()
        .describe(
          "Jungle build file, absolute or relative to project_dir (default: monkey.jungle)"
        ),
      developer_key_path: z
        .string()
        .optional()
        .describe(
          "Developer key (.der), absolute or relative to project_dir. Default: developer_key.der in the project, then GARMIN_DEVELOPER_KEY, then the SDK Manager's key."
        ),
      output_prg_path: z
        .string()
        .optional()
        .describe("Output .prg file, absolute or relative to project_dir (default: bin/app.prg)"),
      unit_test: z.boolean().optional().describe("Build with unit tests, for run_unit_tests"),
      extra_args: z
        .array(z.string())
        .optional()
        .describe("Extra CLI flags to pass directly to monkeyc"),
    },
    async (args) => handleBuildApp(args), { readOnlyHint: false });

  tool("simulator", 
    "run_app",
    "Push and run a compiled Monkey C executable (.prg) on the active device in the simulator using monkeydo, and stream logs.",
    {
      prg_path: z
        .string()
        .describe("Path to the compiled executable .prg file"),
      device_id: z
        .string()
        .optional()
        .describe("Garmin device ID to run on (defaults to active device)"),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long after launching. By default it waits until the app shows, up to 10 seconds"
        ),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture and return an initial watch screenshot after launching (default: true)"
        ),
    },
    async (args) => handleRunApp(args)
  );

  tool("interrupt", 
    "stop_app",
    "Close the running app on the watch (File > Kill App) and end its launcher or running unit tests. Also ends a running scenario, test_on_devices or button sequence after its current step.",
    {},
    async () => handleStopApp()
  );

  tool("simulator", 
    "run_unit_tests",
    "Run Monkey C unit tests for a compiled .prg test binary in the simulator using monkeydo -t.",
    {
      prg_path: z
        .string()
        .describe("Path to compiled test .prg executable"),
      device_id: z
        .string()
        .optional()
        .describe("Device ID to execute tests on (defaults to active device)"),
      test_name: z
        .string()
        .optional()
        .describe("Optional specific test name or suite prefix to execute"),
      timeout_ms: timeoutMs
        .optional()
        .describe("Maximum execution timeout in milliseconds (default: 30000)"),
    },
    async (args) => handleRunUnitTests(args)
  );

  // ==========================================
  // Navigation & User Input Tools
  // ==========================================

  tool("simulator", 
    "press_button",
    "Press a physical bezel button on the active Garmin device (e.g. 'select', 'back', 'up', 'down', 'menu'). Supports short clicks or long-press holds, and returns the updated watch screen.",
    {
      button: z
        .string()
        .describe(
          "Button identifier or alias (e.g. 'select', 'enter', 'start', 'back', 'esc', 'up', 'down', 'menu')"
        ),
      hold: z
        .boolean()
        .optional()
        .describe("Perform a long press (hold) instead of short click"),
      hold_ms: holdMs
        .optional()
        .describe(
          "Custom hold duration in milliseconds (defaults to 1200ms for hold, 80ms for short click)"
        ),
      device_id: z
        .string()
        .optional()
        .describe(
          "Device profile ID to resolve button coordinates from (defaults to active device)"
        ),
      method: z
        .enum(["mouse", "key"])
        .optional()
        .describe(
          "Input synthesis method: 'mouse' clicks bezel hitbox center; 'key' sends macOS virtual keycode (default: 'mouse')"
        ),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture and return a screenshot after the button press (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handlePressButton(args)
  );

  tool("simulator", 
    "press_button_sequence",
    "Execute a sequence of button presses in order with configurable delays, capturing the final watch screen.",
    {
      steps: z
        .array(
          z.object({
            button: z.string().describe("Button name"),
            hold: z.boolean().optional().describe("Long press"),
            hold_ms: holdMs.optional().describe("Custom hold ms"),
            wait_ms: waitMs
              .optional()
              .describe("Delay after step (default: 300ms)"),
          })
        )
        .describe("List of button press steps to execute in sequence"),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after sequence completes (default: true)"
        ),
    },
    async (args, stopped) => handlePressButtonSequence(args, stopped)
  );

  tool("simulator", 
    "send_key",
    "Send a platform virtual key code or named key ('enter', 'esc', 'up', 'down', 'menu', 'space') to the Connect IQ simulator window.",
    {
      key: z
        .string()
        .optional()
        .describe(
          "Key name or alias (e.g. 'enter', 'return', 'select', 'esc', 'back', 'up', 'down', 'menu', 'space')"
        ),
      key_code: z
        .number()
        .optional()
        .describe(
          "Platform virtual key code (Windows and macOS use different codes)"
        ),
      hold_ms: holdMs
        .optional()
        .describe("Key hold duration in milliseconds (default: 80)"),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture and return a screenshot after key press (default: false)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
    },
    async (args) => handleSendKey(args)
  );

  tool("simulator", 
    "tap_screen",
    "Tap the watch touchscreen at specific display coordinates (X, Y) or normalized coordinates (0.0..1.0).",
    {
      x: z
        .number()
        .describe(
          "X coordinate: display pixels (0..width) or normalized ratio (0.0..1.0 if normalized: true)"
        ),
      y: z
        .number()
        .describe(
          "Y coordinate: display pixels (0..height) or normalized ratio (0.0..1.0 if normalized: true)"
        ),
      normalized: z
        .boolean()
        .optional()
        .describe(
          "Whether coordinates are normalized 0.0 to 1.0 (default: false)"
        ),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after tapping (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handleTapScreen(args)
  );

  tool("simulator", 
    "swipe_screen",
    "Synthesize a touch drag gesture on the watch display in a cardinal direction ('up', 'down', 'left', 'right'), adhering to device gesture thresholds.",
    {
      direction: z
        .enum(["up", "down", "left", "right"])
        .describe(
          "Direction of swipe gesture: 'up' (next page), 'down' (previous page), 'right' (back/exit), 'left'"
        ),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after swiping (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handleSwipeScreen(args)
  );

  tool("simulator", 
    "hold_screen",
    "Long-press at specific coordinates on the watch touchscreen (e.g. to open a watchface complication or menu).",
    {
      x: z
        .number()
        .describe("X coordinate: display pixels or normalized ratio"),
      y: z
        .number()
        .describe("Y coordinate: display pixels or normalized ratio"),
      duration_ms: holdMs
        .optional()
        .describe("Touch hold duration in milliseconds (default: 1000)"),
      normalized: z
        .boolean()
        .optional()
        .describe(
          "Whether coordinates are normalized 0.0 to 1.0 (default: false)"
        ),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after holding (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handleHoldScreen(args)
  );

  // ==========================================
  // Visual Inspection & Logs Tools
  // ==========================================

  tool("read", 
    "get_screenshot",
    "Capture a screenshot of the Connect IQ simulator. Supports watch display crop ('screen', 1:1 pixel mapping), full window with bezel ('bezel'), or annotated debug view with button hitboxes and coordinate grid ('annotated').",
    {
      view: z
        .enum(["screen", "bezel", "annotated"])
        .optional()
        .describe(
          "Screenshot view mode: 'screen' crops to watch display; 'bezel' captures device bezel; 'annotated' composites SVG debug overlay (default: 'screen')"
        ),
      device_id: z
        .string()
        .optional()
        .describe("Device profile ID (defaults to active device)"),
      save_path: z
        .string()
        .optional()
        .describe("Optional file path on disk to save the PNG image; best absolute, as a relative one starts from this server's folder"),
    },
    async (args) => handleGetScreenshot(args)
  );

  tool("read",
    "wait_for",
    "Wait for new log text, for the screen to change, or for it to stay still for half a second. Changes nothing, so it can run beside an input tool. An error after timeout_ms means it did not happen.",
    {
      for: z.enum(["log", "screen_change", "screen_stable"]),
      text: z.string().min(1).optional().describe("The log text to wait for, ignoring case (for: log)"),
      after: z.number().int().min(0).optional().describe("Accept lines after this Cursor from get_app_logs (default: only lines after this call)"),
      timeout_ms: timeoutMs.optional().describe("Give up after this long (default: 10000)"),
      device_id: z.string().optional().describe("Garmin device ID (defaults to the watch on screen)"),
    },
    async (args, stopped) => handleWaitFor(args, { stopped })
  );

  tool("read",
    "compare_screenshot",
    "Compare the settled watch screen with a saved picture. Fails if more than max_diff_percent of the pixels differ, and saves the difference beside the baseline as <name>.diff.png. Use ignore_regions for parts that change, such as the time.",
    {
      baseline_path: z.string().describe("Path of the .png to compare with; best absolute, as a relative one starts from this server's folder"),
      max_diff_percent: z.number().min(0).max(100).optional().describe("How many percent of the pixels may differ (default: 0.5)"),
      ignore_regions: z.array(z.strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })).max(50).optional()
        .describe("Areas to leave out, in display pixels"),
      update_baseline: z.boolean().optional().describe("Save the current screen as the baseline instead, replacing the old one"),
      device_id: z.string().optional().describe("Garmin device ID (defaults to the watch on screen)"),
    },
    async (args) => handleCompareScreenshot(args),
    { readOnlyHint: false }
  );

  tool("read", 
    "get_app_logs",
    "Retrieve console output, System.println logs, and crash traces from the running Monkey C application and simulator.",
    {
      lines: z
        .number()
        .optional()
        .describe(
          "Number of most recent log lines to retrieve (defaults to all)"
        ),
      clear: z
        .boolean()
        .optional()
        .describe(
          "Whether to clear the log buffer after reading (default: false)"
        ),
      after: z.number().int().min(0).optional()
        .describe("Only lines newer than the `Cursor` an earlier call returned"),
      contains: z.string().optional().describe("Only lines containing this text, ignoring case"),
      source: z.enum(["stdout", "stderr", "system"]).optional()
        .describe("Only lines from this source; `system` is this server's own notes"),
      log: z.enum(["app", "build"]).optional()
        .describe("`app` (default) for the running app, `build` for compiler output"),
    },
    async (args) => handleGetAppLogs(args)
  );

  // ==========================================
  // Environment & Menu Automation Tools
  // ==========================================

  tool("simulator", 
    "trigger_menu_action",
    "Press an item in the simulator's own menus and read the result back. Reports open dialogs. A full title always wins; part of a title works when only one item has it.",
    {
      menu_path: z
        .array(z.string())
        .describe(
          "Hierarchical menu path to click, e.g. ['Simulation', 'Activity Data'] or ['Settings', 'Glance View']"
        ),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after menu trigger (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handleTriggerMenuAction(args)
  );

  tool("simulator",
    "get_simulator_settings",
    "Read the simulator's settings: units, clock, language, phone connection, display mode, glance and sleep mode, do not disturb, touch, battery and notifications. Lists those the current watch does not have.",
    {},
    async () => handleGetSettings()
  );

  tool("simulator",
    "set_simulator_settings",
    "Change simulator settings and check each one. Returns the values before and after, so they can be put back. Any warning the simulator shows is included and stays open.",
    { changes: changesSchema.describe('What to change, e.g. {"battery_percent": 15, "clock": "24h", "display_mode": "always_on"}') },
    async (args) => handleSetSettings(args)
  );

  tool("simulator",
    "check_always_on",
    "Check a watch face for always-on (AMOLED) use: switch to always-on mode, take a screenshot, read the simulator's burn-in warning and heat map, then put the display mode back. passed is true only if the simulator reports no burn-in. Watches without always-on answer supported: false.",
    {
      observe_ms: waitMs.optional().describe("How long to watch for the simulator's warning (default: 3000)"),
      device_id: z.string().optional().describe("Garmin device ID (defaults to the watch on screen)"),
    },
    async (args) => handleCheckAlwaysOn(args)
  );

  tool("simulator",
    "get_memory_usage",
    "Read the running app's current and peak memory, its limit, and object counts from the simulator.",
    {},
    async () => handleMemoryUsage()
  );

  tool("simulator",
    "run_test_scenario",
    "Run steps and assertions in order, stopping at the first failure. Saves a report, the app's log and pictures. " +
      "A step is {action, ...arguments}: a tool of that name with its own arguments, or wait {ms}, assert_logs {contains}, assert_no_errors {}, " +
      "assert_text {contains} (reads the screen; the first time can take half a minute on macOS), assert_memory_below {kb} (peak). Logs count from the start of the scenario.",
    {
      name: z.string().min(1).max(200),
      steps: z.array(scenarioStep).min(1).max(100)
        .describe('e.g. [{"action": "press_button", "button": "start"}, {"action": "wait_for", "for": "log", "text": "saved"}, {"action": "assert_no_errors"}]'),
      timeout_ms: timeoutMs.optional().describe("Stop after this long (default: 60000)"),
    },
    async (args, stopped) => handleRunScenario(args, { tools, stopped })
  );

  tool("simulator",
    "test_on_devices",
    "Build a project for up to 20 watches, run it on each in turn, and return per watch whether it built, launched, crashed, its memory use and a screenshot, with all screens on one contact sheet. Optional steps run on every watch, as in run_test_scenario.",
    {
      project_dir: z.string().describe("Monkey C project directory"),
      device_ids: z.array(z.string()).min(1).max(20).describe("Garmin device IDs; the project's manifest must list them"),
      steps: z.array(scenarioStep).max(100).optional().describe('Steps to run on every watch. "{device}" in baseline_path and save_path becomes the device ID; relative paths start from project_dir'),
      jungle_file: z.string().optional().describe("Jungle build file, absolute or relative to project_dir (default: monkey.jungle)"),
      developer_key_path: z.string().optional().describe("Developer key (.der), absolute or relative to project_dir. Default: as in build_app"),
    },
    async (args, stopped) => handleTestOnDevices(args, { tools, stopped })
  );

  tool("simulator",
    "edit_simulator_dialog",
    "Open a simulator dialog from the menu, set its fields by label, check the values and press OK. Fields can be text, numbers, tick boxes, pop-ups and dates. A wrong label or choice lists the ones available. dialogOpen: true means the dialog is still open. Examples: Settings > Set Weather, Set User Profile, Set Position; Simulation > Activity Monitoring > Set Activity Monitor Info.",
    {
      menu_path: z.array(z.string()).min(1).describe('Menu path that opens the dialog, e.g. ["Settings", "Set Weather"]'),
      fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .describe('Values by label, e.g. {"Condition": "Rain", "Temperature (C)": 21}. Dates in local time, as 2026-03-04T05:06:00. Several fields behind one label: values separated by commas'),
      button: z.string().optional().describe("Button to press afterwards (default: OK, else Apply or Save)"),
    },
    async (args) => handleEditDialog(args)
  );

  tool("simulator",
    "trigger_background_event",
    "Send a background event to an app, as Simulation > Background Events does: e.g. Temporal Event, Sleep Event, Wake Event, Step Goal Event. An unknown event lists the ones this simulator offers.",
    {
      event: z.string().describe('Event type, e.g. "Temporal Event"'),
      app: z.string().optional().describe("Name of the app to send it to (default: the one the dialog shows)"),
    },
    async (args) => handleTriggerBackgroundEvent(args)
  );

  tool("simulator", 
    "set_glance_mode",
    "Set or toggle whether apps launch as a glance (Settings > Glance Launch Mode).",
    {
      enabled: z
        .boolean()
        .optional()
        .describe(
          "Target glance view state (true to enable, false to disable, or omitted to toggle)"
        ),
      capture_after: z
        .boolean()
        .optional()
        .describe(
          "Whether to capture a screenshot after toggling (default: true)"
        ),
      wait_ms: waitMs
        .optional()
        .describe(
          "Wait exactly this long before the screenshot. By default it waits until the screen settles, up to 0.9 seconds"
        ),
    },
    async (args) => handleSetGlanceMode(args)
  );

  tool("read", "inspect_ui", "Read the simulator's windows, native dialogs and own menus. Paths are ephemeral: inspect before acting.",
    { depth: z.number().int().min(1).max(14).default(7) },
    async ({ depth }) => testingResult(() => inspectUI(depth)));
  tool("simulator", "act_on_ui", "Act on a freshly inspected native simulator element. set writes AXValue; AXPress activates controls; close leaves a dialog without applying it. The menus of macOS itself are refused.",
    { path: z.array(z.number().int().nonnegative()).min(1), action: z.enum(["set", "select", "focus", "AXPress", "AXConfirm", "AXIncrement", "AXDecrement", "close"]), value: z.string().optional() },
    async (args) => testingResult(() => actOnUI(args.path, args.action, args.value)));
  tool("read", "snapshot_app_files", "Back up only files matching explicit PRG basenames from simulator APPS. Does not stop the app; use an idle/stopped session.",
    { directory: z.string(), app_names: z.array(z.string()) },
    async (args) => testingResult(() => snapshotAppFiles(args.directory, args.app_names)), { readOnlyHint: false });
  tool("simulator", "restore_app_files", "Restore a verified app-scoped snapshot. Requires explicit confirmation and a stopped app; never use while app/background writes are active.",
    { directory: z.string(), app_names: z.array(z.string()), confirm_stopped: z.literal(true) },
    async (args) => testingResult(() => restoreAppFiles(args.directory, args.app_names)), { destructiveHint: true });
  tool("interrupt", "terminate_simulator", "Terminate only ConnectIQ.app; force is for an unresponsive simulator. Does not delete stored data. Relaunch separately after confirming stopped status.",
    { force: z.boolean().default(false) },
    async ({ force }) => {
      const result = await testingResult(() => runBridgeCommand(["terminate", ...(force ? ["--force"] : [])]));
      if (!result.isError) session.lock.release();
      return result;
    }, { destructiveHint: true });
  tool("read", "recognize_image_text", "Recognize text in a saved simulator PNG using on-device OCR. Returns text and normalized bounds; confidence is available on macOS. OCR is evidence, not a replacement for storage assertions. On macOS the first call can take half a minute while the system loads its model.",
    { image_path: z.string() },
    async ({ image_path }) => testingResult(() => runBridgeCommand(["ocr", image_path])));
  tool("simulator", "close_storage_editor", "Close the simulator's persistent-storage editor and verify the window is gone. Safe when already closed.",
    {},
    async () => testingResult(() => runBridgeCommand(["storage-close"])));
  return server;
}

/**
 * Server main function: starts the stdio transport.
 */
export async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Do not leave a simulator launcher behind when this server exits; stale
  // monkeydo/shell processes accumulate and fight over port 1234.
  process.once("exit", () => {
    processManager.dispose();
    defaultSession.lock.release();
  });
  const shutdown = () => process.exit(0);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, shutdown);
  // A client that just closes the pipe sends no signal, so watch for that too.
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
}

/** True when Node was started with this file, directly or through a link such as npm's bin. */
function isEntryPoint(): boolean {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err) => {
    console.error("Fatal error starting Garmin Emulator MCP server:", err);
    process.exit(1);
  });
}
