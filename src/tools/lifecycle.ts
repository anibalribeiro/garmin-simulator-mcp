import fs from "node:fs";
import path from "node:path";
import { locateGarminSdk } from "../config/sdk-locator.js";
import {
  listInstalledDevices,
  parseDeviceProfile,
} from "../metadata/device-parser.js";
import { getWindowInfo, runBridgeCommand } from "../simulator/bridge.js";
import { describeDialog, listDialogs, native, sleep, type Native } from "../simulator/dialogs.js";
import { parseDiagnostics } from "../simulator/diagnostics.js";
import { listMenu, usableMenu } from "../simulator/menu.js";
import { processManager, type ActiveApp, type BuildResult } from "../simulator/process-manager.js";
import {
  captureSettled,
  openWatch,
  type Watch,
  deviceFromWindowTitle,
  getActiveDeviceId,
  resolveActiveDeviceProfile,
  setActiveDeviceId,
  type McpToolContent,
} from "./shared.js";
import { defaultSession, textResult, type ToolResult } from "./define.js";
import { testingResult } from "./testing.js";
import type { LockInfo } from "../simulator/session-lock.js";
import { waitForApp, waitForSettledScreen } from "../simulator/settle.js";
import type { DeviceProfile } from "../types.js";

export interface SimulatorStatusResult {
  running: boolean;
  port1234Open: boolean;
  windowId?: number;
  bounds?: { x: number; y: number; width: number; height: number };
  permissions: {
    screenRecording: boolean;
    accessibility: boolean;
  };
  /** Which session drives the simulator. */
  session: { mine: boolean; heldBy?: LockInfo };
  activeDeviceId: string;
  /** The watch the simulator shows, when its window title names an installed one. */
  deviceOnScreen?: string;
  /** The app this server started, and its first crash line if it crashed. */
  app: ActiveApp;
  device?: {
    displayName: string;
    resolution: { width: number; height: number };
    isTouch: boolean;
    shape: string;
    buttons: Array<{
      id: string;
      behavior?: string;
      isHold: boolean;
      aliases: string[];
    }>;
  };
}

/**
 * Checks the status of the Connect IQ simulator process, window, network port,
 * permissions, and active device profile.
 */
export async function getSimulatorStatus(lock = defaultSession.lock): Promise<SimulatorStatusResult> {
  const windowInfo = await getWindowInfo();
  const port1234Open = await processManager.isSimulatorPortOpen(1234);
  const activeDeviceId = getActiveDeviceId();

  let profile: DeviceProfile | undefined;
  try {
    profile = resolveActiveDeviceProfile(activeDeviceId);
  } catch {
    // Device profile might not be parsed if SDK root not yet available
  }

  const result: SimulatorStatusResult = {
    running: windowInfo.running,
    port1234Open,
    windowId: windowInfo.windowId,
    bounds: windowInfo.bounds,
    permissions: windowInfo.permissions,
    session: { mine: lock.isMine(), heldBy: lock.activeHolder() },
    activeDeviceId,
    deviceOnScreen: deviceFromWindowTitle(windowInfo.title),
    app: processManager.activeApp,
  };

  if (profile) {
    result.device = {
      displayName: profile.displayName,
      resolution: {
        width: profile.display.location.width,
        height: profile.display.location.height,
      },
      isTouch: profile.display.isTouch,
      shape: profile.display.shape,
      buttons: profile.keys.map((k) => ({
        id: k.id,
        behavior: k.behavior,
        isHold: k.isHold,
        aliases: k.aliases,
      })),
    };
  }

  return result;
}

/**
 * Tool handler: simulator_status
 */
export async function handleSimulatorStatus(lock = defaultSession.lock): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const status = await getSimulatorStatus(lock);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(status, null, 2),
        },
      ],
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Error checking simulator status: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: launch_simulator
 */
export async function handleLaunchSimulator(args?: {
  wait_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const sdkPaths = locateGarminSdk();
    const result = await processManager.launchSimulatorApp(
      sdkPaths,
      args?.wait_ms ?? 15000
    );

    const activeDeviceId = getActiveDeviceId();
    const status = await getSimulatorStatus();

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              success: result.started && result.portOpen,
              started: result.started,
              port1234Open: result.portOpen,
              activeDeviceId,
              window: status.bounds,
              permissions: status.permissions,
            },
            null,
            2
          ),
        },
      ],
      isError: !result.started || !result.portOpen,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to launch Connect IQ simulator: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/** Tool handler: list_devices. Every installed watch fits in one short answer; buttons come on request. */
export async function handleListDevices(args: {
  query?: string;
  touch_only?: boolean;
  details?: boolean;
} = {}, devicesDir?: string): Promise<ToolResult> {
  try {
    const found = listInstalledDevices({ query: args.query, touchOnly: args.touch_only, devicesDir });
    const detailed = args.details ?? found.length <= 5;
    const devices = found.map(({ deviceId, displayName, resolution, shape, isTouch, buttons }) => ({
      deviceId, displayName, screen: `${resolution.width}x${resolution.height} ${shape}${isTouch ? " touch" : ""}`,
      ...(detailed ? { buttons } : {}),
    }));
    return textResult(JSON.stringify({ total: devices.length, devices }));
  } catch (error) {
    return textResult(`Failed to list installed devices: ${error instanceof Error ? error.message : error}`, true);
  }
}

/**
 * Tool handler: set_active_device
 */
export async function handleSetActiveDevice(args: {
  device_id: string;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const profile = parseDeviceProfile(args.device_id);
    setActiveDeviceId(profile.deviceId);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              success: true,
              activeDeviceId: profile.deviceId,
              displayName: profile.displayName,
              resolution: {
                width: profile.display.location.width,
                height: profile.display.location.height,
              },
              isTouch: profile.display.isTouch,
              shape: profile.display.shape,
              buttons: profile.keys.map((k) => ({
                id: k.id,
                behavior: k.behavior,
                isHold: k.isHold,
                aliases: k.aliases,
              })),
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to set active device to "${args.device_id}": ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/** What build_app reports. The raw output only matters when the build fails. */
export function buildReport(deviceId: string, { success, exitCode, outputPrgPath, stdout, stderr }: BuildResult) {
  return {
    success, exitCode, deviceId, outputPrgPath,
    diagnostics: parseDiagnostics(`${stderr}\n${stdout}`),
    ...(success ? {} : { stdout, stderr }),
  };
}

/** Tool handler: build_app */
export async function handleBuildApp(args: {
  project_dir: string;
  device_id?: string;
  jungle_file?: string;
  developer_key_path?: string;
  output_prg_path?: string;
  unit_test?: boolean;
  extra_args?: string[];
}): Promise<ToolResult> {
  try {
    const projectDir = path.resolve(args.project_dir);
    const inProject = (file?: string) => file ? path.resolve(projectDir, file) : undefined;
    const deviceId = getActiveDeviceId(args.device_id);
    const result = await processManager.buildMonkeyCProject(locateGarminSdk(), {
      projectDir,
      deviceId,
      jungleFile: inProject(args.jungle_file),
      developerKeyPath: inProject(args.developer_key_path),
      outputPrgPath: inProject(args.output_prg_path),
      extraArgs: [...(args.unit_test && !args.extra_args?.includes("-t") ? ["-t"] : []), ...(args.extra_args ?? [])],
    });
    return textResult(JSON.stringify(buildReport(deviceId, result), null, 2), !result.success);
  } catch (error) {
    return textResult(`Build failed with error: ${error instanceof Error ? error.message : error}`, true);
  }
}

/**
 * Tool handler: run_app
 */
export async function handleRunApp(args: {
  prg_path: string;
  device_id?: string;
  wait_ms?: number;
  capture_after?: boolean;
}, { run = runBridgeCommand, open = openWatch, appearWithinMs = 10_000 }: { run?: Native; open?: typeof openWatch; appearWithinMs?: number } = {}): Promise<ToolResult> {
  try {
    const sdkPaths = locateGarminSdk();
    const { deviceId } = resolveActiveDeviceProfile(args.device_id);
    const prgPath = path.resolve(args.prg_path);
    if (!fs.existsSync(prgPath)) {
      const fatalError = `Executable .prg file not found at ${prgPath}. Any running app was left as it is.`;
      return textResult(JSON.stringify({ launched: false, startupConfirmed: false, fatalError, deviceId, initialLogs: [] }, null, 2), true);
    }
    setActiveDeviceId(deviceId);

    // With the old app gone, whatever shows next is the new one. Otherwise a failed launch
    // would look like a success, with the old app still in the picture.
    const closed = await stopApp(processManager, run);
    const look = () => open(deviceId);
    // The old app may take a moment to leave the screen.
    const idle = (watch: Watch) => closed.stopped || closed.note ? waitForSettledScreen(() => watch.pixels()).then(({ frame }) => frame) : watch.pixels();
    const before = args.wait_ms !== undefined ? undefined : await look()
      .then(async (watch) => ({ title: watch.title, pixels: await idle(watch) }))
      .catch(() => undefined);

    const result = await processManager.runAppInSimulator(sdkPaths, {
      prgPath,
      deviceId,
      waitMs: args.wait_ms ?? appearWithinMs,
      appeared: args.wait_ms === undefined ? (cancelled) => waitForApp(look, deviceId, before, cancelled) : undefined,
    });

    const unseen = result.launched && args.wait_ms === undefined && !result.startupConfirmed;
    const report = textResult(JSON.stringify({
      launched: result.launched,
      startupConfirmed: result.startupConfirmed ?? false,
      fatalError: result.fatalError,
      deviceId: result.activeDeviceId,
      initialLogs: result.initialLogs,
      note: unseen ? [`The screen did not change within ${appearWithinMs / 1000} s of launching.`, closed.appClosed ? undefined : closed.note].filter(Boolean).join(" ") : undefined,
    }, null, 2), !result.launched);

    if (result.launched && args.capture_after !== false) {
      try {
        report.content.push(...await captureSettled(await look(), undefined, { minMs: 0 }));
      } catch (error) {
        report.content.push({ type: "text", text: `Note: App launched, but could not capture initial screenshot: ${error instanceof Error ? error.message : error}` });
      }
    }
    return report;
  } catch (error) {
    return textResult(`Failed to run app in simulator: ${error instanceof Error ? error.message : error}`, true);
  }
}

export interface StopResult {
  stopped: boolean;
  launcherStopped: boolean;
  /** True only when the launcher ended by itself, which it does once the app is gone. */
  appClosed: boolean;
  note?: string;
}

/**
 * Closes the app on the watch, then its launcher. Ending only the launcher would leave
 * the app running in the simulator.
 */
export async function stopApp(
  manager: Pick<typeof processManager, "isBusy" | "stopActiveApp"> = processManager,
  run: Native = runBridgeCommand
): Promise<StopResult> {
  const busy = manager.isBusy();
  const listed = await listMenu(run).catch(() => undefined); // Fails when the simulator is not running.
  const menu = listed && await usableMenu(run).catch(() => listed);
  const killApp = menu?.find((item) => item.path.join(">") === "File>Kill App" && item.enabled);
  let appClosed = false, failure: string | undefined;
  if (killApp) {
    // Whatever happens here, the launcher must still be ended.
    failure = await native(run, ["menu", "--path", ...killApp.path]).then(() => undefined, (error: Error) => error.message);
    for (let waited = 0; !failure && busy && waited < 2000 && !(appClosed = !manager.isBusy()); waited += 50) await sleep(50);
  }
  await manager.stopActiveApp();
  const result: StopResult = { stopped: busy, launcherStopped: busy, appClosed };
  if (busy && menu && !appClosed) {
    const dialogs = await listDialogs(run).catch(() => []);
    result.note = "The app may still be on the watch." +
      (failure ? ` File > Kill App could not be pressed: ${failure}` : "") +
      (dialogs.length ? ` This dialog is open and may block the menu: ${dialogs.map(describeDialog).join("; ")}.` : "");
  } else if (killApp && !busy) {
    result.note = "This server had started no app. " +
      (failure ? `File > Kill App could not be pressed: ${failure}` : "File > Kill App was pressed, in case another one was running.");
  }
  return result;
}

/**
 * Tool handler: stop_app
 */
export const handleStopApp = () => testingResult(() => stopApp());

/**
 * Tool handler: run_unit_tests
 */
export async function handleRunUnitTests(args: {
  prg_path: string;
  device_id?: string;
  test_name?: string;
  timeout_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const sdkPaths = locateGarminSdk();
    const { deviceId } = resolveActiveDeviceProfile(args.device_id);
    const resolvedPrgPath = path.resolve(args.prg_path);
    setActiveDeviceId(deviceId);

    const result = await processManager.runUnitTests(sdkPaths, {
      prgPath: resolvedPrgPath,
      deviceId,
      testName: args.test_name,
      timeoutMs: args.timeout_ms ?? 30000,
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              passed: result.passed,
              exitCode: result.exitCode,
              deviceId,
              output: result.output,
              summary: result.summary,
              signal: result.signal,
              timedOut: result.timedOut ?? false,
              exitCodeWarning: result.exitCodeWarning,
            },
            null,
            2
          ),
        },
      ],
      isError: !result.passed,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to execute unit tests: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}
