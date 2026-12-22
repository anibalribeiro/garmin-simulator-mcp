import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { processSimulatorScreenshot, readDisplayPixels } from "../src/simulator/image-processor.js";
import { waitForApp, waitForSettledScreen } from "../src/simulator/settle.js";
import { handleListDevices } from "../src/tools/lifecycle.js";
import { actThenCapture, type Watch } from "../src/tools/shared.js";
import type { DeviceProfile } from "../src/types.js";
import { createSdkRoot } from "./support/sdk-root.js";

let sdk: Awaited<ReturnType<typeof createSdkRoot>>;
const previousRoot = process.env.GARMIN_SDK_ROOT;
before(async () => { sdk = await createSdkRoot(); });
after(async () => {
  if (previousRoot === undefined) delete process.env.GARMIN_SDK_ROOT; else process.env.GARMIN_SDK_ROOT = previousRoot;
  await sdk.cleanup();
});

/** Hands out the given frames in order, then repeats the last one. */
const frames = (...values: number[]) => {
  let taken = 0;
  return Object.assign(async () => Buffer.from([values[Math.min(taken++, values.length - 1)]]), { count: () => taken });
};

test("a still screen settles well before the cap", async () => {
  const result = await waitForSettledScreen(frames(1), { minMs: 10, maxMs: 900, quietMs: 40 });
  assert.equal(result.settled, true);
  assert.ok(result.waitedMs >= 40 && result.waitedMs < 500, `${result.waitedMs}`);
});

test("settling waits for the last change and returns the final frame", async () => {
  const result = await waitForSettledScreen(frames(1, 2, 3), { minMs: 0, maxMs: 900, quietMs: 40 });
  assert.equal(result.settled, true);
  assert.deepEqual([...result.frame], [3]);
});

test("a screen that never stops ends at the cap and says so", async () => {
  let value = 0;
  const result = await waitForSettledScreen(async () => Buffer.from([value++ % 256]), { minMs: 0, maxMs: 200, quietMs: 60 });
  assert.equal(result.settled, false);
  assert.ok(result.waitedMs >= 200 && result.waitedMs < 600, `${result.waitedMs}`);
});

const watch = (capture: () => Promise<Buffer>): Watch => ({
  deviceId: "testround", width: 1, height: 1,
  pixels: async () => { const value = (await capture())[0]; return Buffer.from([value, value, value]); },
});

test("actThenCapture settles by default and shows the settled frame", async () => {
  const capture = frames(1, 9);
  const result = await actThenCapture({}, async () => "Tapped.", "Failed to tap", async () => watch(capture));
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content.map((item) => item.type), ["text", "image", "text"]);
  const image = result.content[1] as { data: string };
  assert.deepEqual([...(await sharp(Buffer.from(image.data, "base64")).removeAlpha().raw().toBuffer())], [9, 9, 9]);
  assert.ok(capture.count() > 1);
});

test("an explicit wait_ms skips settling; capture_after: false takes no picture", async () => {
  const capture = frames(1);
  await actThenCapture({ wait_ms: 0 }, async () => "Tapped.", "Failed to tap", async () => watch(capture));
  assert.equal(capture.count(), 1);
  const silent = await actThenCapture({ capture_after: false }, async () => "Tapped.", "Failed to tap", async () => watch(capture));
  assert.deepEqual(silent.content, [{ type: "text", text: "Tapped." }]);
  assert.equal(capture.count(), 1);
});

test("a moving screen is reported, not hidden", async () => {
  let value = 0;
  const result = await actThenCapture({}, async () => "Tapped.", "Failed to tap", async () => watch(async () => Buffer.from([value++ % 256])));
  assert.match((result.content[2] as { text: string }).text, /still changing/);
});

test("a failed action is an error; a failed picture after a good action is not", async () => {
  const failed = await actThenCapture({}, async () => { throw new Error("no such button"); }, "Failed to press", async () => watch(frames(1)));
  assert.deepEqual(failed, { content: [{ type: "text", text: "Failed to press: no such button" }], isError: true });
  const blind = await actThenCapture({}, async () => "Pressed.", "Failed to press", async () => { throw new Error("no window"); });
  assert.equal(blind.isError, undefined);
  assert.match(blind.content.map((item) => (item as { text: string }).text).join(" "), /Pressed\..*no window/);
});

/** A simulator whose screen goes through the given moments, one per look. */
const screens = (...moments: Array<[deviceId: string, title: string, value: number]>) => {
  let looks = 0;
  const open = async () => {
    const [deviceId, title, value] = moments[Math.min(looks++, moments.length - 1)];
    return { deviceId, title, pixels: async () => Buffer.from([value]) };
  };
  return Object.assign(open, { looks: () => looks });
};
const idle = { title: "Round", pixels: Buffer.from([0]) };

test("an app counts as shown once the idle screen changes", async () => {
  const open = screens(["round", "Round", 0], ["round", "Round", 0], ["round", "Round", 5]);
  assert.equal(await waitForApp(open, "round", idle, () => false), true);
  assert.equal(open.looks(), 3);
});

test("the idle screen of a newly loaded watch is not the app", async () => {
  const open = screens(["square", "Square", 0], ["round", "Round", 1], ["round", "Round", 1], ["round", "Round", 5]);
  assert.equal(await waitForApp(open, "round", { title: "Square", pixels: Buffer.from([0]) }, () => false), true);
  assert.equal(open.looks(), 4);
});

test("a still app that was already there on the first look is accepted after a moment", async () => {
  const started = Date.now();
  assert.equal(await waitForApp(screens(["round", "Round", 5]), "round", undefined, () => false, 200), true);
  assert.ok(Date.now() - started >= 200);
});

test("waiting for an app ends when cancelled, also while the simulator cannot be read", async () => {
  const started = Date.now();
  const cancelled = () => Date.now() - started > 150;
  assert.equal(await waitForApp(screens(["round", "Round", 0]), "round", idle, cancelled), false);
  assert.equal(await waitForApp(async () => { throw new Error("no window"); }, "round", idle, cancelled), false);
});

test("the screen view is the same picture as before, in one pass", async () => {
  const profile = {
    deviceId: "testround", bezelDimensions: { width: 300, height: 340 },
    display: { isTouch: true, shape: "round", location: { x: 50, y: 60, width: 200, height: 200 }, behaviors: [] }, keys: [],
  } as unknown as DeviceProfile;
  const windowBounds = { x: 0, y: 0, width: 300, height: 368 };
  // Fine detail, in a 2x window whose watch starts 28 points down.
  const raw = Buffer.alloc(600 * 736 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7 + Math.floor(i / 1800) * 31) % 256;
  const rawWindowPng = await sharp(raw, { raw: { width: 600, height: 736, channels: 3 } }).png().toBuffer();

  const bezel = await sharp(rawWindowPng).extract({ left: 0, top: 56, width: 600, height: 680 }).resize(300, 340, { fit: "fill" }).png().toBuffer();
  const expected = await sharp(bezel).extract({ left: 50, top: 60, width: 200, height: 200 }).removeAlpha().raw().toBuffer();

  const shown = await processSimulatorScreenshot({ rawWindowPng, windowBounds, profile, view: "screen" });
  const views = [await sharp(Buffer.from(shown.base64Png, "base64")).removeAlpha().raw().toBuffer(), await readDisplayPixels({ rawWindowPng, windowBounds, profile })];
  for (const actual of views) {
    assert.equal(actual.length, expected.length);
    assert.ok(actual.every((value, i) => Math.abs(value - expected[i]) <= 2));
  }
});

test("list_devices stays short for a full SDK, and gives buttons for a few", async () => {
  const devicesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "garmin-many-")), "Devices");
  const source = path.join(sdk.root, "Devices", "testround");
  await Promise.all(Array.from({ length: 176 }, (_, i) => fs.cp(source, path.join(devicesDir, `forerunner970model${i}`), { recursive: true })));
  const text = async (args: Parameters<typeof handleListDevices>[0]) => ((await handleListDevices(args, devicesDir)).content[0] as { text: string }).text;
  try {
    const all = await text({});
    assert.ok(all.length <= 17_000, `${all.length} characters`);
    const { total, devices } = JSON.parse(all);
    assert.equal(total, 176);
    assert.ok(devices.every((device: any) => device.deviceId && device.displayName && /^\d+x\d+ \w+( touch)?$/.test(device.screen)));
    assert.equal(devices[0].buttons, undefined);
    assert.ok(JSON.parse(await text({ query: "model17", details: true })).devices[0].buttons.length > 0);
    assert.ok(JSON.parse(await text({ query: "model175" })).devices[0].buttons.length > 0);
  } finally {
    await fs.rm(path.dirname(devicesDir), { recursive: true, force: true });
  }
});
