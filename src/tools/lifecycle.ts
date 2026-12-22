import path from "node:path";
import { locateGarminSdk } from "../config/sdk-locator.js";
import {
  listInstalledDevices,
  parseDeviceProfile,
} from "../metadata/device-parser.js";
import { getWindowInfo, runBridgeCommand } from "../simulator/bridge.js";
import { describeDialog, listDialogs, sleep, type Native } from "../simulator/dialogs.js";
import { listMenu } from "../simulator/menu.js";
import { processManager, type ActiveApp } from "../simulator/process-manager.js";
import {
  captureAndFormatScreenshot,
  deviceFromWindowTitle,
  getActiveDeviceId,
  resolveActiveDeviceProfile,
  setActiveDeviceId,
  type McpToolContent,
} from "./shared.js";
import { defaultSession } from "./define.js";
import { testingResult } from "./testing.js";
import type { LockInfo } from "../simulator/session-lock.js";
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

/**
 * Tool handler: list_devices
 */
export async function handleListDevices(args?: {
  query?: string;
  touch_only?: boolean;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const devices = listInstalledDevices({
      query: args?.query,
      touchOnly: args?.touch_only,
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              total: devices.length,
              devices,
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
          text: `Failed to list installed devices: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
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

/**
 * Tool handler: build_app
 */
export async function handleBuildApp(args: {
  project_dir: string;
  device_id?: string;
  jungle_file?: string;
  developer_key_path?: string;
  output_prg_path?: string;
  extra_args?: string[];
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const sdkPaths = locateGarminSdk();
    const deviceId = getActiveDeviceId(args.device_id);
    const resolvedProjectDir = path.resolve(args.project_dir);

    const result = await processManager.buildMonkeyCProject(sdkPaths, {
      projectDir: resolvedProjectDir,
      deviceId,
      jungleFile: args.jungle_file
        ? path.resolve(resolvedProjectDir, args.jungle_file)
        : undefined,
      developerKeyPath: args.developer_key_path
        ? path.resolve(resolvedProjectDir, args.developer_key_path)
        : undefined,
      outputPrgPath: args.output_prg_path
        ? path.resolve(resolvedProjectDir, args.output_prg_path)
        : undefined,
      extraArgs: args.extra_args,
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              success: result.success,
              exitCode: result.exitCode,
              deviceId,
              outputPrgPath: result.outputPrgPath,
              stdout: result.stdout,
              stderr: result.stderr,
            },
            null,
            2
          ),
        },
      ],
      isError: !result.success,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Build failed with error: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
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
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const sdkPaths = locateGarminSdk();
    const { deviceId } = resolveActiveDeviceProfile(args.device_id);
    const resolvedPrgPath = path.resolve(args.prg_path);
    setActiveDeviceId(deviceId);

    const result = await processManager.runAppInSimulator(sdkPaths, {
      prgPath: resolvedPrgPath,
      deviceId,
      waitMs: args.wait_ms ?? 2500,
    });

    const content: McpToolContent[] = [
      {
        type: "text",
        text: JSON.stringify(
          {
            launched: result.launched,
            startupConfirmed: result.startupConfirmed ?? false,
            fatalError: result.fatalError,
            deviceId: result.activeDeviceId,
            initialLogs: result.initialLogs,
          },
          null,
          2
        ),
      },
    ];

    if (result.launched && args.capture_after !== false) {
      try {
        // Allow simulator a brief moment to render first frame
        await new Promise((r) => setTimeout(r, 400));
        const screenshotResult = await captureAndFormatScreenshot({
          view: "screen",
          deviceId,
        });
        content.push(...screenshotResult.mcpContent);
      } catch (screenshotErr: any) {
        content.push({
          type: "text",
          text: `Note: App launched, but could not capture initial screenshot: ${screenshotErr?.message || screenshotErr}`,
        });
      }
    }

    return {
      content,
      isError: !result.launched,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to run app in simulator: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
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
  const menu = await listMenu(run).catch(() => undefined); // Fails when the simulator is not running.
  const killApp = menu?.find((item) => item.path.join(">") === "File>Kill App" && item.enabled);
  let appClosed = false;
  if (killApp) {
    await run(["menu", "--path", ...killApp.path]);
    for (let waited = 0; busy && waited < 2000 && !(appClosed = !manager.isBusy()); waited += 50) await sleep(50);
  }
  await manager.stopActiveApp();
  const result: StopResult = { stopped: busy, launcherStopped: busy, appClosed };
  if (busy && menu && !appClosed) {
    const dialogs = await listDialogs(run).catch(() => []);
    result.note = "The app may still be on the watch." +
      (dialogs.length ? ` This dialog is open and may block the menu: ${dialogs.map(describeDialog).join("; ")}.` : "");
  } else if (killApp && !busy) {
    result.note = "This server had started no app. File > Kill App was pressed, in case another one was running.";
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
