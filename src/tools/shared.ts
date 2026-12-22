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
import { processSimulatorScreenshot, readDisplayPixels, type WindowCapture } from "../simulator/image-processor.js";
import { waitForSettledScreen, type SettleOptions } from "../simulator/settle.js";
import { textResult, type ToolResult } from "./define.js";
import sharp from "sharp";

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

/** The simulator's window and the watch it shows. */
async function findWatch(deviceId?: string) {
  const window = await getWindowInfo();
  if (!window.running || !window.windowId || !window.bounds) {
    throw new Error(
      "Connect IQ simulator window is not running or not visible. Launch the simulator first using launch_simulator."
    );
  }
  const { windowId, bounds, scale, contentOffset } = window;
  const { profile, note } = resolveDeviceOnScreen(window, deviceId);
  const capture = async (): Promise<WindowCapture> =>
    ({ rawWindowPng: await captureRawWindowPng(windowId, scale), windowBounds: bounds, contentOffset, windowScale: scale, profile });
  return { profile, note, title: window.title, capture };
}

/** The display of the watch on screen, readable again and again. */
export interface Watch {
  deviceId: string;
  width: number;
  height: number;
  title?: string;
  note?: string;
  round?: boolean;
  /** Raw RGB pixels, width x height. */
  pixels(): Promise<Buffer>;
}

export async function openWatch(deviceId?: string): Promise<Watch> {
  const { profile, note, title, capture } = await findWatch(deviceId);
  const { width, height } = profile.display.location;
  return { deviceId: profile.deviceId, width, height, title, note, round: profile.display.shape === "round", pixels: async () => readDisplayPixels(await capture()) };
}

export const pngFromPixels = (pixels: Buffer, { width, height }: { width: number; height: number }) =>
  sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();

function screenshotContent(png: string, { deviceId, view, width, height, savedPath }: Omit<ProcessedScreenshot, "base64Png">, notes: Array<string | undefined>): McpToolContent[] {
  const text = `Garmin simulator screenshot captured [device: ${deviceId}, view: ${view}, dimensions: ${width}x${height}px` +
    `${savedPath ? `, saved: ${savedPath}` : ""}].`;
  return [{ type: "image", data: png, mimeType: "image/png" }, { type: "text", text: [text, ...notes].filter(Boolean).join(" ") }];
}

/** A frame of the display as tool output. */
export async function frameContent(watch: Watch, frame: Buffer, note?: string): Promise<McpToolContent[]> {
  return screenshotContent((await pngFromPixels(frame, watch)).toString("base64"), { ...watch, view: "screen" }, [note, watch.note]);
}

/** Waits for the display to settle, or exactly `waitMs`, and shows it. */
export async function captureSettled(watch: Watch, waitMs?: number, options?: SettleOptions): Promise<McpToolContent[]> {
  let frame: Buffer, settled = true;
  if (waitMs === undefined) {
    ({ frame, settled } = await waitForSettledScreen(() => watch.pixels(), options));
  } else {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    frame = await watch.pixels();
  }
  return frameContent(watch, frame, settled ? undefined : "The screen was still changing.");
}

/**
 * Does something to the simulator, then shows the result once the screen settles. Every
 * tool that acts and then looks goes through here.
 */
export async function actThenCapture(
  args: { wait_ms?: number; capture_after?: boolean; device_id?: string },
  act: () => Promise<string>,
  failure: string,
  open: (deviceId?: string) => Promise<Watch> = openWatch
): Promise<ToolResult> {
  let said: string;
  try {
    said = await act();
  } catch (error) {
    return textResult(`${failure}: ${error instanceof Error ? error.message : error}`, true);
  }
  const content: McpToolContent[] = [{ type: "text", text: said }];
  if (args.capture_after !== false) {
    try {
      content.push(...await captureSettled(await open(args.device_id), args.wait_ms));
    } catch (error) {
      // The action itself worked, so this is not a failure of the tool.
      content.push({ type: "text", text: `No screenshot: ${error instanceof Error ? error.message : error}` });
    }
  }
  return { content };
}

/** Takes one screenshot, in any view, without waiting. */
export async function captureAndFormatScreenshot(options?: {
  view?: ScreenshotViewMode;
  deviceId?: string;
  savePath?: string;
}): Promise<{
  screenshot: ProcessedScreenshot;
  mcpContent: McpToolContent[];
}> {
  const { note, capture } = await findWatch(options?.deviceId);
  const screenshot = await processSimulatorScreenshot({ ...await capture(), view: options?.view ?? "screen", savePath: options?.savePath });
  return { screenshot, mcpContent: screenshotContent(screenshot.base64Png, screenshot, [note]) };
}
