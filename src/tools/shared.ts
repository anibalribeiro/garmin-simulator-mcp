import type {
  DeviceProfile,
  Point,
  ProcessedScreenshot,
  Rect,
  ScreenshotViewMode,
  WindowInfoResponse,
} from "../types.js";
import { readSimulatorIni } from "../config/sdk-locator.js";
import { listInstalledDevices, parseDeviceProfile } from "../metadata/device-parser.js";
import {
  computeCanvasOrigin,
  getWindowInfo,
  captureRawWindowPng,
} from "../simulator/bridge.js";
import { processSimulatorScreenshot } from "../simulator/image-processor.js";

let activeDeviceId: string | undefined;

/** Makes a device active. The one selected or run last wins. */
export function setActiveDeviceId(id: string): void {
  activeDeviceId = id;
}

/**
 * The device to use: the explicit argument, else the one selected or run last,
 * else the simulator's last used device, else "fenix847mm".
 */
export function getActiveDeviceId(explicitDeviceId?: string): string {
  if (explicitDeviceId) {
    return explicitDeviceId;
  }
  if (activeDeviceId) {
    return activeDeviceId;
  }
  try {
    const iniState = readSimulatorIni();
    if (iniState.lastUsedDevice) {
      return iniState.lastUsedDevice;
    }
  } catch {
    // SDK root or simulator.ini may not be initialized yet
  }
  return "fenix847mm";
}

/** The installed device named in the simulator's window title, e.g. "CIQ Simulator - Venu® 3 (6.0.3)". */
export function deviceFromWindowTitle(title: string | undefined, devicesDir?: string): string | undefined {
  const name = title?.match(/^CIQ Simulator - (.+) \([^()]*\)\s*$/)?.[1];
  return name === undefined ? undefined
    : listInstalledDevices({ devicesDir }).find((device) => device.displayName === name)?.deviceId;
}

/**
 * The watch to aim at and crop to: the one on screen, whatever was asked for, because
 * another watch's layout would hit and show the wrong places. `note` says when they differ.
 */
export function resolveDeviceOnScreen(
  window: Pick<WindowInfoResponse, "title">,
  requested?: string
): { profile: DeviceProfile; note?: string } {
  const onScreen = deviceFromWindowTitle(window.title);
  const wanted = requested ?? activeDeviceId;
  if (!onScreen || onScreen === wanted) {
    return {
      profile: resolveActiveDeviceProfile(requested),
      // A note, not an error: other simulator versions may leave the watch out of the title.
      note: window.title === "CIQ Simulator" ? "The simulator shows no watch yet. Run an app first." : undefined,
    };
  }
  return {
    profile: parseDeviceProfile(onScreen),
    note: wanted ? `The simulator shows ${onScreen}, not ${wanted}, so ${onScreen} was used.` : undefined,
  };
}

/** Checks a point the caller gave and turns it into display pixels. Never clicks outside the watch. */
export function toWatchPoint(profile: DeviceProfile, x: number, y: number, normalized = false): Point {
  const { width, height } = profile.display.location;
  const ratio = (value: number) => value >= 0 && value <= 1;
  if (normalized) {
    if (!ratio(x) || !ratio(y)) throw new Error(`Normalized coordinates must be between 0 and 1, not (${x}, ${y}).`);
    x *= width;
    y *= height;
  } else {
    if (ratio(x) && ratio(y) && !(Number.isInteger(x) && Number.isInteger(y))) {
      throw new Error(`(${x}, ${y}) looks like a ratio. Pass normalized: true, or use display pixels.`);
    }
    if (!(x >= 0 && y >= 0 && x < width && y < height)) {
      throw new Error(`(${x}, ${y}) is outside the ${width}x${height} display of ${profile.deviceId}.`);
    }
  }
  return { x: Math.min(width - 1, Math.round(x)), y: Math.min(height - 1, Math.round(y)) };
}

/**
 * Resolves and parses the DeviceProfile for the active or explicitly requested device.
 */
export function resolveActiveDeviceProfile(
  explicitDeviceId?: string
): DeviceProfile {
  const deviceId = getActiveDeviceId(explicitDeviceId);
  return parseDeviceProfile(deviceId);
}

/**
 * Translates a watch bezel-relative coordinate (0..bezelWidth, 0..bezelHeight)
 * to an absolute macOS screen coordinate (X, Y) suitable for Quartz / CGEvent.
 */
export function bezelPointToScreenPoint(
  bezelPt: Point,
  windowBounds: Rect,
  profile: DeviceProfile,
  contentOffset?: Point,
  scale = 1
): Point {
  if (contentOffset) {
    return { x: Math.round(windowBounds.x + contentOffset.x + bezelPt.x * scale), y: Math.round(windowBounds.y + contentOffset.y + bezelPt.y * scale) };
  }
  const canvasOrigin = computeCanvasOrigin(
    windowBounds,
    profile.bezelDimensions
  );
  return {
    x: Math.round(windowBounds.x + canvasOrigin.x + bezelPt.x),
    y: Math.round(windowBounds.y + canvasOrigin.y + bezelPt.y),
  };
}

/**
 * Translates a watch display-relative coordinate (0..displayWidth, 0..displayHeight)
 * to an absolute macOS screen coordinate (X, Y) suitable for Quartz / CGEvent.
 */
export function watchPointToScreenPoint(
  watchPt: Point,
  windowBounds: Rect,
  profile: DeviceProfile,
  contentOffset?: Point,
  scale = 1
): Point {
  return bezelPointToScreenPoint(
    {
      x: profile.display.location.x + watchPt.x,
      y: profile.display.location.y + watchPt.y,
    },
    windowBounds,
    profile,
    contentOffset,
    scale
  );
}

export type McpToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * Captures a screenshot from the running Connect IQ simulator window, processes it
 * into the requested view mode ("screen", "bezel", or "annotated"), and formats it
 * as MCP content blocks (image block + concise text summary).
 */
export async function captureAndFormatScreenshot(options?: {
  view?: ScreenshotViewMode;
  deviceId?: string;
  savePath?: string;
}): Promise<{
  screenshot: ProcessedScreenshot;
  mcpContent: McpToolContent[];
}> {
  const windowInfo = await getWindowInfo();

  if (!windowInfo.running || !windowInfo.windowId || !windowInfo.bounds) {
    throw new Error(
      "Connect IQ simulator window is not running or not visible. Launch the simulator first using launch_simulator."
    );
  }

  const { profile, note } = resolveDeviceOnScreen(windowInfo, options?.deviceId);
  const rawWindowPng = await captureRawWindowPng(windowInfo.windowId, windowInfo.scale);

  const screenshot = await processSimulatorScreenshot({
    rawWindowPng,
    windowBounds: windowInfo.bounds,
    contentOffset: windowInfo.contentOffset,
    windowScale: windowInfo.scale,
    profile,
    view: options?.view ?? "screen",
    savePath: options?.savePath,
  });

  const metadataText =
    `Garmin simulator screenshot captured [device: ${screenshot.deviceId}, ` +
    `view: ${screenshot.view}, dimensions: ${screenshot.width}x${screenshot.height}px` +
    `${screenshot.savedPath ? `, saved: ${screenshot.savedPath}` : ""}].${note ? ` ${note}` : ""}`;

  const mcpContent: McpToolContent[] = [
    {
      type: "image",
      data: screenshot.base64Png,
      mimeType: "image/png",
    },
    {
      type: "text",
      text: metadataText,
    },
  ];

  return {
    screenshot,
    mcpContent,
  };
}
