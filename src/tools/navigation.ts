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
  actThenCapture,
  resolveDeviceOnScreen,
  toWatchPoint,
  watchPointToScreenPoint,
} from "./shared.js";
import type { Stopped, ToolResult } from "./define.js";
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

/** Tool handler: press_button */
export function handlePressButton(args: {
  button: string;
  hold?: boolean;
  hold_ms?: number;
  device_id?: string;
  method?: "mouse" | "key";
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    const { keyMapping, profile, method, screenPoint, holdDuration, note } = await performButtonPress(args);
    return `Pressed button "${keyMapping.id}" on "${profile.deviceId}" via ${method}` +
      `${screenPoint ? ` at (${screenPoint.x}, ${screenPoint.y})` : ""} (hold: ${holdDuration}ms).${note}`;
  }, `Failed to press button "${args.button}"`);
}

/** Tool handler: press_button_sequence */
export function handlePressButtonSequence(args: {
  steps: Array<{ button: string; hold?: boolean; hold_ms?: number; wait_ms?: number }>;
  device_id?: string;
  capture_after?: boolean;
}, stopped: Stopped = () => undefined): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    if (!args.steps?.length) throw new Error("press_button_sequence requires at least one step.");
    const lines: string[] = [];
    let note = "";
    for (const [i, step] of args.steps.entries()) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, args.steps[i - 1].wait_ms ?? 300));
      if (stopped()) throw new Error([`Stopped before step ${i + 1} of ${args.steps.length}: ${stopped()}`, ...lines].join("\n"));
      const result = await performButtonPress({ ...step, device_id: args.device_id }).catch((error: Error) => {
        // Say how far it got: the steps before this one did happen.
        throw new Error([`step ${i + 1} of ${args.steps.length}: ${error.message}`, ...lines].join("\n"));
      });
      note = result.note;
      lines.push(`Step ${i + 1}: pressed "${result.keyMapping.id}" (${result.holdDuration}ms)`);
    }
    return [`Executed button sequence (${lines.length} steps):`, ...lines, ...(note ? [note.trim()] : [])].join("\n");
  }, "Button sequence execution failed");
}

/** Tool handler: tap_screen */
export function handleTapScreen(args: {
  x: number;
  y: number;
  normalized?: boolean;
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    const { profile, target, note, watchToScreen } = await aim(args.device_id,
      (profile) => toWatchPoint(profile, args.x, args.y, args.normalized));
    const point = watchToScreen(target);
    await clickScreenPoint(point.x, point.y, 80);
    return `Tapped screen on "${profile.deviceId}" at display point (${target.x}, ${target.y}) [screen point (${point.x}, ${point.y})]` +
      `${profile.display.isTouch ? "" : " (Note: device display is not marked touch-enabled)"}.${note}`;
  }, `Failed to tap screen at (${args.x}, ${args.y})`);
}

/** Tool handler: swipe_screen */
export function handleSwipeScreen(args: {
  direction: "up" | "down" | "left" | "right";
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    const { profile, target: { startWatch, endWatch, durationMs }, note, watchToScreen } = await aim(args.device_id,
      (profile) => computeSwipePoints(profile, args.direction));
    const start = watchToScreen(startWatch);
    const end = watchToScreen(endWatch);
    await dragScreenPoints(start.x, start.y, end.x, end.y, durationMs);
    return `Swiped ${args.direction} on "${profile.deviceId}" from display (${startWatch.x}, ${startWatch.y}) ` +
      `to (${endWatch.x}, ${endWatch.y}) over ${durationMs}ms.${note}`;
  }, `Failed to swipe screen ${args.direction}`);
}

/** Tool handler: hold_screen */
export function handleHoldScreen(args: {
  x: number;
  y: number;
  duration_ms?: number;
  normalized?: boolean;
  device_id?: string;
  capture_after?: boolean;
  wait_ms?: number;
}): Promise<ToolResult> {
  return actThenCapture(args, async () => {
    const { profile, target, note, watchToScreen } = await aim(args.device_id,
      (profile) => toWatchPoint(profile, args.x, args.y, args.normalized));
    const point = watchToScreen(target);
    const duration = args.duration_ms ?? 1000;
    await clickScreenPoint(point.x, point.y, duration);
    return `Held screen touch on "${profile.deviceId}" at display (${target.x}, ${target.y}) for ${duration}ms.${note}`;
  }, `Failed to hold screen at (${args.x}, ${args.y})`);
}

/** Tool handler: send_key */
export function handleSendKey(args: {
  key?: string;
  key_code?: number;
  hold_ms?: number;
  capture_after?: boolean;
  wait_ms?: number;
  device_id?: string;
}): Promise<ToolResult> {
  // Unlike the other tools, this one only takes a picture when asked to.
  return actThenCapture({ ...args, capture_after: args.capture_after ?? false }, async () => {
    const keyCode = args.key_code ?? (args.key ? getVirtualKeyCodeForButton(args.key) : undefined);
    if (keyCode === undefined) {
      throw new Error(
        `Invalid or unspecified key. Provide either a valid 'key_code' (e.g. 36 for Return) or 'key' (e.g. 'enter', 'esc', 'up', 'down', 'menu', 'space'). Provided: key=${args.key}, key_code=${args.key_code}`
      );
    }
    const holdDuration = args.hold_ms ?? 80;
    await sendKeyCode(keyCode, holdDuration);
    return `Sent virtual keycode ${keyCode}${args.key ? ` ('${args.key}')` : ""} (hold: ${holdDuration}ms).`;
  }, "Failed to send key");
}
