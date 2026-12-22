import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { compareImages, handleCompareScreenshot } from "../src/tools/compare.js";
import { pngFromPixels, type Watch } from "../src/tools/shared.js";
import type { Rect } from "../src/types.js";

let folder: string;
before(async () => { folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-compare-")); });
after(() => fs.rm(folder, { recursive: true, force: true }));

/** A grey picture with some rectangles in another grey. */
function pixels(width: number, height: number, ...parts: Array<Rect & { value: number }>) {
  const data = Buffer.alloc(width * height * 3, 100);
  for (const part of parts) {
    for (let y = part.y; y < part.y + part.height; y++) data.fill(part.value, (y * width + part.x) * 3, (y * width + part.x + part.width) * 3);
  }
  return data;
}
const png = (width: number, height: number, ...parts: Array<Rect & { value: number }>) => pngFromPixels(pixels(width, height, ...parts), { width, height });
const middle = { x: 40, y: 40, width: 10, height: 10 };
const corner = { x: 0, y: 0, width: 10, height: 10 };

test("the difference is the share of changed pixels", async () => {
  const plain = await png(100, 100);
  assert.equal((await compareImages(plain, plain)).diffPercent, 0);
  const { diffPercent, diffPng } = await compareImages(plain, await png(100, 100, { ...middle, value: 200 }));
  assert.equal(diffPercent, 1);
  const diff = await sharp(diffPng).removeAlpha().raw().toBuffer();
  const at = (x: number, y: number) => [...diff.subarray((y * 100 + x) * 3, (y * 100 + x) * 3 + 3)];
  assert.deepEqual(at(45, 45), [255, 0, 0], "changed pixels are red");
  assert.notDeepEqual(at(5, 5), [255, 0, 0]);
});

test("small shifts in shade do not count", async () => {
  const plain = await png(100, 100);
  assert.equal((await compareImages(plain, await png(100, 100, { ...middle, value: 116 }))).diffPercent, 0);
  assert.equal((await compareImages(plain, await png(100, 100, { ...middle, value: 117 }))).diffPercent, 1);
  assert.equal((await compareImages(plain, await png(100, 100, { ...middle, value: 110 }), { channelThreshold: 5 })).diffPercent, 1);
});

test("ignored regions and the corners of a round watch are left out of both sides of the share", async () => {
  const plain = await png(100, 100);
  assert.equal((await compareImages(plain, await png(100, 100, { ...middle, value: 200 }), { ignore: [middle] })).diffPercent, 0);
  assert.equal((await compareImages(plain, await png(100, 100, { ...corner, value: 200 }), { round: true })).diffPercent, 0);
  const half = { x: 0, y: 0, width: 100, height: 50 };
  assert.equal((await compareImages(plain, await png(100, 100, { x: 0, y: 50, width: 100, height: 25, value: 200 }), { ignore: [half] })).diffPercent, 50);
  await assert.rejects(compareImages(plain, plain, { ignore: [{ x: -5, y: -5, width: 500, height: 500 }] }), /nothing left to compare/);
});

test("pictures of different sizes are refused with both sizes", async () => {
  await assert.rejects(compareImages(await png(100, 100), await png(120, 80)), /100x100.*120x80/);
});

const watch = (frame: Buffer, round = false): Watch => ({ deviceId: "testround", width: 100, height: 100, round, pixels: async () => frame });
async function compare(name: string, frame: Buffer, args: object = {}, round = false) {
  const result = await handleCompareScreenshot({ baseline_path: path.join(folder, name), ...args }, async () => watch(frame, round));
  const text = result.content.find((item) => item.type === "text") as { text: string };
  return { result, text: text.text, report: text.text.startsWith("{") ? JSON.parse(text.text) : undefined };
}
const exists = (file: string) => fs.access(file).then(() => true, () => false);

test("a missing baseline is an error that says how to make one", async () => {
  const { result, text } = await compare("missing.png", pixels(100, 100));
  assert.equal(result.isError, true);
  assert.match(text, /missing\.png.*update_baseline: true/s);
  assert.equal(await exists(path.join(folder, "missing.png")), false);
});

test("a baseline is saved, then matched, then missed with a diff beside it", async () => {
  const saved = await compare("sub/face.png", pixels(100, 100), { update_baseline: true });
  assert.equal(saved.result.isError, undefined);
  assert.equal(saved.report.updated, true);

  const same = await compare("sub/face.png", pixels(100, 100));
  assert.deepEqual([same.result.isError, same.report.passed, same.report.diffPercent, same.report.diffPath], [undefined, true, 0, undefined]);

  const other = await compare("sub/face.png", pixels(100, 100, { ...middle, value: 200 }));
  assert.equal(other.result.isError, true);
  assert.deepEqual([other.report.passed, other.report.diffPercent, other.report.maxDiffPercent], [false, 1, 0.5]);
  assert.equal(other.report.diffPath, path.join(folder, "sub/face.diff.png"));
  assert.equal(await exists(other.report.diffPath), true);
  assert.ok(other.result.content.some((item) => item.type === "image"));

  assert.equal((await compare("sub/face.png", pixels(100, 100, { ...middle, value: 200 }), { max_diff_percent: 1 })).report.passed, true);
  assert.equal((await compare("sub/face.png", pixels(100, 100, { ...middle, value: 200 }), { ignore_regions: [middle] })).report.passed, true);
  assert.equal((await compare("sub/face.png", pixels(100, 100, { ...corner, value: 200 }), {}, true)).report.passed, true, "a round watch has no corners");
});

test("only a .png is ever written", async () => {
  const file = path.join(folder, "notes.txt");
  await fs.writeFile(file, "keep me");
  const { result, text } = await compare("notes.txt", pixels(100, 100), { update_baseline: true });
  assert.equal(result.isError, true);
  assert.match(text, /\.png/);
  assert.equal(await fs.readFile(file, "utf8"), "keep me");
});
