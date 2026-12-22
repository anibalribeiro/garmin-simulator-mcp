import {
  computeSwipePoints,
  resolveDeviceButton,
} from "../metadata/device-parser.js";
import {
  clickScreenPoint,
  dragScreenPoints,
  getWindowInfo,
  raiseSimulatorWindow,
  sendKeyCode,
} from "../simulator/bridge.js";
import {
  bezelPointToScreenPoint,
  captureAndFormatScreenshot,
  resolveDeviceOnScreen,
  toWatchPoint,
  watchPointToScreenPoint,
  type McpToolContent,
} from "./shared.js";
import type { DeviceKeyMapping, DeviceProfile, Point } from "../types.js";

/**
 * Maps semantic button IDs/aliases to virtual keycodes on macOS.
 */
export function getVirtualKeyCodeForButton(keyId: string): number | undefined {
  const lower = keyId.toLowerCase().trim();
  if (process.platform === "win32") {
    const keys: Record<string, number> = { enter: 13, return: 13, select: 13, start: 13, ok: 13, onselect: 13, esc: 27, escape: 27, back: 27, lap: 27, onback: 27, up: 38, prev: 38, previous: 38, previouspage: 38, down: 40, next: 40, nextpage: 40, left: 37, right: 39, menu: 77, onmenu: 77, space: 32 };
    return keys[lower] ?? (/^\d+$/.test(lower) ? Number(lower) : undefined);
  }
  switch (lower) {
    case "enter":
    case "return":
    case "select":
    case "start":
    case "ok":
    case "onselect":
      return 36; // kVK_Return
    case "esc":
    case "escape":
    case "back":
    case "lap":
    case "onback":
      return 53; // kVK_Escape
    case "up":
    case "prev":
    case "previous":
    case "previouspage":
      return 126; // kVK_UpArrow
    case "down":
    case "next":
    case "nextpage":
      return 125; // kVK_DownArrow
    case "left":
      return 123; // kVK_LeftArrow
    case "right":
      return 124; // kVK_RightArrow
    case "menu":
    case "onmenu":
      return 46; // kVK_ANSI_M
    case "space":
      return 49; // kVK_Space
    default:
      if (/^\d+$/.test(lower)) {
        return parseInt(lower, 10);
      }
      return undefined;
  }
}

/**
 * Checks a request against the watch on screen, then brings the simulator forward and
 * reads where it is. `plan` runs first, so a bad request changes nothing on screen.
 */
async function aim<T>(deviceId: string | undefined, plan: (profile: DeviceProfile) => T) {
  const before = await getWindowInfo();
  if (!before.running) throw new Error(NOT_VISIBLE);
  const { profile, note } = resolveDeviceOnScreen(before, deviceId);
  const target = plan(profile);
  // Raising can restore a minimized window, so read geometry afterwards.
  await raiseSimulatorWindow();
  const window = await getWindowInfo();
  if (!window.running || !window.bounds) throw new Error(NOT_VISIBLE);
  const { bounds, scale } = window;
  const offset = scale ? window.contentOffset : undefined;
  return {
    profile, target, note: note ? ` ${note}` : "",
    bezelToScreen: (point: Point) => bezelPointToScreenPoint(point, bounds, profile, offset, scale),
    watchToScreen: (point: Point) => watchPointToScreenPoint(point, bounds, profile, offset, scale),
  };
}

const NOT_VISIBLE = "Connect IQ simulator window is not running or not visible. Launch it first using launch_simulator.";

interface PerformButtonPressResult {
  note: string;
  profile: DeviceProfile;
  keyMapping: DeviceKeyMapping;
  holdDuration: number;
  method: "mouse" | "key";
  screenPoint?: Point;
}

/**
 * Internal helper to resolve and synthesize a single physical or virtual button press.
 */
async function performButtonPress(options: {
  button: string;
  hold?: boolean;
  hold_ms?: number;
  device_id?: string;
  method?: "mouse" | "key";
}): Promise<PerformButtonPressResult> {
  const { profile, target: keyMapping, note, bezelToScreen } = await aim(options.device_id, (profile) => {
    const key = resolveDeviceButton(profile, options.button, options.hold);
    if (!key) {
      const available = profile.keys.map((k) => k.id).join(", ");
      throw new Error(
        `Button "${options.button}" not recognized on device "${profile.deviceId}". Available buttons: ${available}`
      );
    }
    return key;
  });

  const isLongPress = options.hold || keyMapping.isHold;
  const holdDuration = options.hold_ms ?? (isLongPress ? 1200 : 80);

  if (options.method === "key") {
    const keyCode =
      getVirtualKeyCodeForButton(keyMapping.id) ??
      getVirtualKeyCodeForButton(options.button);

    if (keyCode !== undefined) {
      await sendKeyCode(keyCode, holdDuration);
      return { note, profile, keyMapping, holdDuration, method: "key" };
    }
    // Fall back to mouse click if keycode is not mapped
  }

  const screenPoint = bezelToScreen(keyMapping.center);
  await clickScreenPoint(screenPoint.x, screenPoint.y, holdDuration);
  return { note, profile, keyMapping, holdDuration, method: "mouse", screenPoint };
}

/**
 * Tool handler: press_button
 */
export async function handlePressButton(args: {
  button: string;
  hold?: boolean;
  hold_ms?: number;
  device_id?: string;
  method?: "mouse" | "key";
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const result = await performButtonPress({
      button: args.button,
      hold: args.hold,
      hold_ms: args.hold_ms,
      device_id: args.device_id,
      method: args.method,
    });

    const statusText =
      `Pressed button "${result.keyMapping.id}" on "${result.profile.deviceId}" ` +
      `via ${result.method}${result.screenPoint ? ` at (${result.screenPoint.x}, ${result.screenPoint.y})` : ""} ` +
      `(hold: ${result.holdDuration}ms).${result.note}`;

    const content: McpToolContent[] = [
      {
        type: "text",
        text: statusText,
      },
    ];

    if (args.capture_after !== false) {
      await new Promise((r) => setTimeout(r, args.wait_ms ?? 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: result.profile.deviceId,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to press button "${args.button}": ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: press_button_sequence
 */
export async function handlePressButtonSequence(args: {
  steps: Array<{
    button: string;
    hold?: boolean;
    hold_ms?: number;
    wait_ms?: number;
  }>;
  device_id?: string;
  capture_after?: boolean;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    if (!args.steps || args.steps.length === 0) {
      throw new Error("press_button_sequence requires at least one step.");
    }

    const executedSteps: string[] = [];
    let lastDeviceId = args.device_id;
    let note = "";

    for (let i = 0; i < args.steps.length; i++) {
      const step = args.steps[i];
      const result = await performButtonPress({
        button: step.button,
        hold: step.hold,
        hold_ms: step.hold_ms,
        device_id: args.device_id,
      });
      lastDeviceId = result.profile.deviceId;
      note = result.note;
      executedSteps.push(
        `Step ${i + 1}: pressed "${result.keyMapping.id}" (${result.holdDuration}ms)`
      );

      // Sleep between steps if there are subsequent steps
      if (i < args.steps.length - 1) {
        await new Promise((r) => setTimeout(r, step.wait_ms ?? 300));
      }
    }

    const summaryText =
      `Executed button sequence (${args.steps.length} steps):\n` +
      executedSteps.join("\n") + note.replace(" ", "\n");

    const content: McpToolContent[] = [
      {
        type: "text",
        text: summaryText,
      },
    ];

    if (args.capture_after !== false) {
      await new Promise((r) => setTimeout(r, 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: lastDeviceId,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Button sequence execution failed: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: tap_screen
 */
export async function handleTapScreen(args: {
  x: number;
  y: number;
  normalized?: boolean;
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const { profile, target: watchPt, note, watchToScreen } = await aim(args.device_id,
      (profile) => toWatchPoint(profile, args.x, args.y, args.normalized));
    const screenPt = watchToScreen(watchPt);

    await clickScreenPoint(screenPt.x, screenPt.y, 80);

    const statusText =
      `Tapped screen on "${profile.deviceId}" at display point (${watchPt.x}, ${watchPt.y})` +
      ` [screen point (${screenPt.x}, ${screenPt.y})]` +
      (!profile.display.isTouch ? " (Note: device display is not marked touch-enabled)" : "") +
      `.${note}`;

    const content: McpToolContent[] = [
      {
        type: "text",
        text: statusText,
      },
    ];

    if (args.capture_after !== false) {
      await new Promise((r) => setTimeout(r, args.wait_ms ?? 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: profile.deviceId,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to tap screen at (${args.x}, ${args.y}): ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: swipe_screen
 */
export async function handleSwipeScreen(args: {
  direction: "up" | "down" | "left" | "right";
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const { profile, target: { startWatch, endWatch, durationMs }, note, watchToScreen } = await aim(args.device_id,
      (profile) => computeSwipePoints(profile, args.direction));
    const startScreen = watchToScreen(startWatch);
    const endScreen = watchToScreen(endWatch);

    await dragScreenPoints(
      startScreen.x,
      startScreen.y,
      endScreen.x,
      endScreen.y,
      durationMs
    );

    const statusText =
      `Swiped ${args.direction} on "${profile.deviceId}" from display (${startWatch.x}, ${startWatch.y}) ` +
      `to (${endWatch.x}, ${endWatch.y}) over ${durationMs}ms.${note}`;

    const content: McpToolContent[] = [
      {
        type: "text",
        text: statusText,
      },
    ];

    if (args.capture_after !== false) {
      await new Promise((r) => setTimeout(r, args.wait_ms ?? 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: profile.deviceId,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to swipe screen ${args.direction}: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: hold_screen
 */
export async function handleHoldScreen(args: {
  x: number;
  y: number;
  duration_ms?: number;
  normalized?: boolean;
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    const { profile, target: watchPt, note, watchToScreen } = await aim(args.device_id,
      (profile) => toWatchPoint(profile, args.x, args.y, args.normalized));
    const screenPt = watchToScreen(watchPt);

    const duration = args.duration_ms ?? 1000;
    await clickScreenPoint(screenPt.x, screenPt.y, duration);

    const statusText =
      `Held screen touch on "${profile.deviceId}" at display (${watchPt.x}, ${watchPt.y}) ` +
      `for ${duration}ms.${note}`;

    const content: McpToolContent[] = [
      {
        type: "text",
        text: statusText,
      },
    ];

    if (args.capture_after !== false) {
      await new Promise((r) => setTimeout(r, args.wait_ms ?? 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: profile.deviceId,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to hold screen at (${args.x}, ${args.y}): ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

/**
 * Tool handler: send_key
 */
export async function handleSendKey(args: {
  key?: string;
  key_code?: number;
  hold_ms?: number;
  capture_after?: boolean;
  wait_ms?: number;
  device_id?: string;
}): Promise<{
  content: McpToolContent[];
  isError?: boolean;
}> {
  try {
    let keyCode = args.key_code;
    if (keyCode === undefined && args.key) {
      keyCode = getVirtualKeyCodeForButton(args.key);
    }
    if (keyCode === undefined) {
      throw new Error(
        `Invalid or unspecified key. Provide either a valid 'key_code' (e.g. 36 for Return) or 'key' (e.g. 'enter', 'esc', 'up', 'down', 'menu', 'space'). Provided: key=${args.key}, key_code=${args.key_code}`
      );
    }

    const holdDuration = args.hold_ms ?? 80;
    await sendKeyCode(keyCode, holdDuration);

    const statusText = `Sent virtual keycode ${keyCode}${args.key ? ` ('${args.key}')` : ""} (hold: ${holdDuration}ms).`;
    const content: McpToolContent[] = [
      {
        type: "text",
        text: statusText,
      },
    ];

    if (args.capture_after) {
      await new Promise((r) => setTimeout(r, args.wait_ms ?? 350));
      const screenshotResult = await captureAndFormatScreenshot({
        view: "screen",
        deviceId: args.device_id,
      });
      content.push(...screenshotResult.mcpContent);
    }

    return {
      content,
    };
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `Failed to send key: ${err?.message || err}`,
        },
      ],
      isError: true,
    };
  }
}

