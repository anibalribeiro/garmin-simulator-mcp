import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { resolveDeviceOnScreen, setActiveDeviceId } from "../src/tools/shared.js";
import { createSdkRoot } from "./support/sdk-root.js";

let sdk: Awaited<ReturnType<typeof createSdkRoot>>;
before(async () => { sdk = await createSdkRoot(); process.env.GARMIN_CONNECTIQ_ROOT = sdk.root; });
after(() => sdk.cleanup());
const square = { title: "CIQ Simulator - Test Square (3.4.0)" };

test("without a choice, the watch on screen is used silently", () => {
  const { profile, note } = resolveDeviceOnScreen(square);
  assert.equal(profile.deviceId, "testsquare");
  assert.equal(note, undefined);
});

test("the watch on screen wins over the requested one, and says so", () => {
  const { profile, note } = resolveDeviceOnScreen(square, "testround");
  assert.equal(profile.deviceId, "testsquare");
  assert.match(note ?? "", /shows testsquare, not testround/);
});

test("the same goes for the active device", () => {
  setActiveDeviceId("testround");
  assert.match(resolveDeviceOnScreen(square).note ?? "", /shows testsquare, not testround/);
  assert.equal(resolveDeviceOnScreen({ title: "CIQ Simulator - Test Round® (6.0.3)" }).note, undefined);
});

test("an unreadable title falls back to the active device", () => {
  setActiveDeviceId("testround");
  assert.equal(resolveDeviceOnScreen({}).profile.deviceId, "testround");
  assert.equal(resolveDeviceOnScreen({ title: "Something else" }, "testsquare").profile.deviceId, "testsquare");
});

test("a simulator with no watch loaded says so", () => {
  const { profile, note } = resolveDeviceOnScreen({ title: "CIQ Simulator" }, "testround");
  assert.equal(profile.deviceId, "testround");
  assert.match(note ?? "", /shows no watch yet/);
});
