import fs from "node:fs";
import path from "node:path";
import sharp, { type Sharp } from "sharp";
import type {
  DeviceProfile,
  ProcessedScreenshot,
  Rect,
  ScreenshotViewMode
} from "../types.js";
import { computeCanvasOrigin } from "./bridge.js";

/**
 * Escapes characters for safe inclusion in SVG text and attributes.
 */
function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generates an SVG annotation overlay showing the watch screen boundary,
 * coordinate ticks, and physical button hitboxes.
 */
export function generateAnnotationOverlay(
  profile: DeviceProfile,
  bezelW: number,
  bezelH: number
): string {
  const disp = profile.display.location;
  const elements: string[] = [];

  // 1. Green dashed boundary around the watch display
  elements.push(`
    <!-- Screen Display Boundary -->
    <rect x="${disp.x}" y="${disp.y}" width="${disp.width}" height="${disp.height}"
          fill="rgba(0, 230, 118, 0.06)" stroke="#00E676" stroke-width="2" stroke-dasharray="6,4" />
  `);

  // Screen display title badge
  elements.push(`
    <rect x="${disp.x + 4}" y="${disp.y + 4}" width="150" height="20" rx="3" fill="rgba(0, 0, 0, 0.75)" />
    <text x="${disp.x + 8}" y="${disp.y + 18}" fill="#00E676" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="bold">SCREEN (${disp.width}x${disp.height})</text>
  `);

  // Coordinate ticks every 100px along X
  for (let offset = 100; offset < disp.width; offset += 100) {
    const tx = disp.x + offset;
    elements.push(`
      <line x1="${tx}" y1="${disp.y}" x2="${tx}" y2="${disp.y + 8}" stroke="#00E676" stroke-width="1.5" />
      <line x1="${tx}" y1="${disp.y + disp.height - 8}" x2="${tx}" y2="${disp.y + disp.height}" stroke="#00E676" stroke-width="1.5" />
      <text x="${tx}" y="${disp.y + 20}" fill="#00E676" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" text-anchor="middle">${offset}</text>
    `);
  }

  // Coordinate ticks every 100px along Y
  for (let offset = 100; offset < disp.height; offset += 100) {
    const ty = disp.y + offset;
    elements.push(`
      <line x1="${disp.x}" y1="${ty}" x2="${disp.x + 8}" y2="${ty}" stroke="#00E676" stroke-width="1.5" />
      <line x1="${disp.x + disp.width - 8}" y1="${ty}" x2="${disp.x + disp.width}" y2="${ty}" stroke="#00E676" stroke-width="1.5" />
      <text x="${disp.x + 12}" y="${ty + 4}" fill="#00E676" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" text-anchor="start">${offset}</text>
    `);
  }

  // Center crosshair
  const cx = disp.x + Math.round(disp.width / 2);
  const cy = disp.y + Math.round(disp.height / 2);
  elements.push(`
    <line x1="${cx - 10}" y1="${cy}" x2="${cx + 10}" y2="${cy}" stroke="#00E676" stroke-width="1.5" />
    <line x1="${cx}" y1="${cy - 10}" x2="${cx}" y2="${cy + 10}" stroke="#00E676" stroke-width="1.5" />
    <text x="${cx}" y="${cy - 12}" fill="#00E676" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" text-anchor="middle" font-weight="bold">(${Math.round(disp.width / 2)}, ${Math.round(disp.height / 2)})</text>
  `);

  // 2. Physical button hitboxes
  const colors = [
    "#FF5252",
    "#448AFF",
    "#FFD700",
    "#FF4081",
    "#7C4DFF",
    "#FF9100",
    "#00B0FF",
    "#E040FB"
  ];

  profile.keys.forEach((key, index) => {
    const color = colors[index % colors.length];
    const loc = key.location;
    const label = `${key.id}${key.behavior ? ` (${key.behavior})` : ""}${key.isHold ? " [HOLD]" : ""}`;
    const escapedLabel = escapeXml(label);

    const badgeWidth = Math.max(70, label.length * 6.5 + 12);
    const badgeX = Math.max(2, Math.min(loc.x, bezelW - badgeWidth - 2));
    const badgeY = loc.y > 20 ? loc.y - 6 : loc.y + loc.height + 16;

    elements.push(`
      <!-- Key: ${escapedLabel} -->
      <rect x="${loc.x}" y="${loc.y}" width="${loc.width}" height="${loc.height}"
            fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2" rx="4" />
      <circle cx="${key.center.x}" cy="${key.center.y}" r="3.5" fill="${color}" />
      <rect x="${badgeX}" y="${badgeY - 14}" width="${badgeWidth}" height="16" rx="3" fill="rgba(0, 0, 0, 0.85)" stroke="${color}" stroke-width="1" />
      <text x="${badgeX + 6}" y="${badgeY - 2}" fill="${color}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="bold">${escapedLabel}</text>
    `);
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${bezelW}" height="${bezelH}" viewBox="0 0 ${bezelW} ${bezelH}">${elements.join("\n")}</svg>`;
}

export interface WindowCapture {
  rawWindowPng: Buffer;
  windowBounds: Rect;
  contentOffset?: { x: number; y: number };
  windowScale?: number;
  profile: DeviceProfile;
}

/**
 * Cuts the simulator's watch picture out of a window capture at 1x, whatever the screen's
 * scale. Further steps can be chained on, so the picture is decoded and encoded only once.
 */
async function cropToBezel(capture: WindowCapture): Promise<{ image: Sharp; width: number; height: number }> {
  const { rawWindowPng, windowBounds, profile } = capture;
  const metadata = await sharp(rawWindowPng).metadata();
  const imageWidth = metadata.width ?? windowBounds.width;
  const imageHeight = metadata.height ?? windowBounds.height;
  const scaleX = imageWidth / (windowBounds.width || 1);
  const scaleY = imageHeight / (windowBounds.height || 1);

  const known = capture.windowScale && capture.contentOffset ? { origin: capture.contentOffset, scale: capture.windowScale } : undefined;
  const origin = known?.origin ?? computeCanvasOrigin(windowBounds, profile.bezelDimensions);
  const deviceScale = known?.scale ?? 1;
  const width = profile.bezelDimensions?.width ?? windowBounds.width;
  const height = profile.bezelDimensions?.height ?? Math.max(1, windowBounds.height - origin.y);

  const left = Math.max(0, Math.min(Math.round(origin.x * scaleX), imageWidth - 1));
  const top = Math.max(0, Math.min(Math.round(origin.y * scaleY), imageHeight - 1));
  const region = {
    left, top,
    width: Math.max(1, Math.min(Math.round(width * scaleX * deviceScale), imageWidth - left)),
    height: Math.max(1, Math.min(Math.round(height * scaleY * deviceScale), imageHeight - top)),
  };
  return { image: sharp(rawWindowPng).extract(region).resize(width, height, { fit: "fill" }), width, height };
}

/** The watch's display within the bezel picture. */
function displayRegion(profile: DeviceProfile, bezel: { width: number; height: number }) {
  const { x, y, width, height } = profile.display.location;
  const left = Math.max(0, Math.min(x, bezel.width - 1));
  const top = Math.max(0, Math.min(y, bezel.height - 1));
  return { left, top, width: Math.max(1, Math.min(width, bezel.width - left)), height: Math.max(1, Math.min(height, bezel.height - top)) };
}

/** The display's pixels as raw RGB, for comparing one moment with another. */
export async function readDisplayPixels(capture: WindowCapture): Promise<Buffer> {
  const bezel = await cropToBezel(capture);
  return bezel.image.extract(displayRegion(capture.profile, bezel)).removeAlpha().raw().toBuffer();
}

/**
 * Renders a window capture as one of the views:
 * - "screen": the watch's display only, matching tap_screen coordinates.
 * - "bezel": the whole simulated watch.
 * - "annotated": the watch with its buttons and coordinate ticks drawn on top.
 */
export async function processSimulatorScreenshot(params: WindowCapture & {
  view: ScreenshotViewMode;
  savePath?: string;
}): Promise<ProcessedScreenshot> {
  const { profile, view, savePath } = params;
  const bezel = await cropToBezel(params);
  let { image, width, height } = bezel;
  if (view === "screen") {
    const region = displayRegion(profile, bezel);
    ({ width, height } = region);
    image = image.extract(region);
  } else if (view === "annotated") {
    image = image.composite([{ input: Buffer.from(generateAnnotationOverlay(profile, width, height)), top: 0, left: 0 }]);
  }
  const png = await image.png().toBuffer();

  if (savePath) {
    await fs.promises.mkdir(path.dirname(savePath), { recursive: true });
    await fs.promises.writeFile(savePath, png);
  }
  return { base64Png: png.toString("base64"), width, height, view, deviceId: profile.deviceId, savedPath: savePath };
}
