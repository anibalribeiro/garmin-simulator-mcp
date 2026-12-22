import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { waitForSettledScreen } from "../simulator/settle.js";
import type { Rect } from "../types.js";
import { textResult, type ToolResult } from "./define.js";
import { openWatch, pngFromPixels } from "./shared.js";

export interface CompareOptions {
  /** Leave out what lies outside the circle that fits the picture. */
  round?: boolean;
  ignore?: Rect[];
  /** How far a color channel (0 to 255) may move before the pixel counts as changed. */
  channelThreshold?: number;
}

const decode = (png: Buffer) => sharp(png).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });

/** The share of pixels that differ, and a picture with those in red over a faded copy of `b`. */
export async function compareImages(a: Buffer, b: Buffer, { round = false, ignore = [], channelThreshold = 16 }: CompareOptions = {}): Promise<{ diffPercent: number; diffPng: Buffer }> {
  const [before, now] = await Promise.all([decode(a), decode(b)]);
  const { width, height } = now.info;
  if (before.info.width !== width || before.info.height !== height) {
    throw new Error(`The pictures differ in size: ${before.info.width}x${before.info.height} and ${width}x${height}. They may come from different watches.`);
  }
  const diff = Buffer.alloc(now.data.length);
  let compared = 0, changed = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const outside = round && ((x + 0.5) / width * 2 - 1) ** 2 + ((y + 0.5) / height * 2 - 1) ** 2 > 1;
      const skipped = outside || ignore.some((area) => x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height);
      const differs = !skipped && [0, 1, 2].some((channel) => Math.abs(before.data[i + channel] - now.data[i + channel]) > channelThreshold);
      if (!skipped) compared++;
      if (differs) {
        changed++;
        diff[i] = 255;
      } else {
        for (let channel = 0; channel < 3; channel++) diff[i + channel] = now.data[i + channel] / (skipped ? 8 : 3);
      }
    }
  }
  if (!compared) throw new Error("With those regions ignored, there is nothing left to compare.");
  return { diffPercent: changed / compared * 100, diffPng: await pngFromPixels(diff, { width, height }) };
}

/** Tool handler: compare_screenshot */
export async function handleCompareScreenshot(
  args: { baseline_path: string; max_diff_percent?: number; ignore_regions?: Rect[]; update_baseline?: boolean; device_id?: string },
  open: typeof openWatch = openWatch
): Promise<ToolResult> {
  try {
    const baselinePath = path.resolve(args.baseline_path);
    if (path.extname(baselinePath).toLowerCase() !== ".png") throw new Error(`The baseline must be a .png file, not "${args.baseline_path}".`);
    const baseline = args.update_baseline ? undefined : await fs.readFile(baselinePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw new Error(`There is no baseline at ${baselinePath}. Call again with update_baseline: true to save the current screen as one.`);
    });

    const watch = await open(args.device_id);
    const { frame, settled } = await waitForSettledScreen(() => watch.pixels());
    const current = await pngFromPixels(frame, watch);
    const note = [settled ? "" : "The screen was still changing.", watch.note ?? ""].filter(Boolean).join(" ") || undefined;
    if (!baseline) {
      await fs.mkdir(path.dirname(baselinePath), { recursive: true });
      await fs.writeFile(baselinePath, current);
      return textResult(JSON.stringify({ updated: true, baselinePath, deviceId: watch.deviceId, note }));
    }

    const { diffPercent, diffPng } = await compareImages(baseline, current, { round: watch.round, ignore: args.ignore_regions });
    const maxDiffPercent = args.max_diff_percent ?? 0.5;
    const passed = diffPercent <= maxDiffPercent;
    let diffPath: string | undefined;
    if (diffPercent > 0) {
      diffPath = baselinePath.replace(/\.png$/i, ".diff.png");
      await fs.writeFile(diffPath, diffPng);
    }
    // Rounded up, so a small difference never reads as none.
    const report = { passed, diffPercent: Math.ceil(diffPercent * 1000) / 1000, maxDiffPercent, baselinePath, diffPath, deviceId: watch.deviceId, note };
    const result = textResult(JSON.stringify(report), !passed);
    if (!passed) result.content.push({ type: "image", data: diffPng.toString("base64"), mimeType: "image/png" });
    return result;
  } catch (error) {
    return textResult(`Failed to compare the screen: ${error instanceof Error ? error.message : error}`, true);
  }
}
