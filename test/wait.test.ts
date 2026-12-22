import assert from "node:assert/strict";
import { test } from "node:test";
import { LogBuffer } from "../src/simulator/log-buffer.js";
import type { Watch } from "../src/tools/shared.js";
import { handleWaitFor } from "../src/tools/wait.js";

/** A screen whose picture depends on the time since the test began. */
const watch = (value: (ms: number) => number) => {
  const started = performance.now();
  return async (): Promise<Watch> => ({ deviceId: "testround", width: 1, height: 1, pixels: async () => Buffer.alloc(3, value(performance.now() - started)) });
};
const still = watch(() => 1);
const report = (result: Awaited<ReturnType<typeof handleWaitFor>>) => JSON.parse((result.content[0] as { text: string }).text);

test("a log line that comes later is found, with its cursor", async () => {
  const log = new LogBuffer(100);
  setTimeout(() => { log.add("stdout", "other"); log.add("stdout", "Saved: OK"); log.add("stdout", "later"); }, 200);
  const result = await handleWaitFor({ for: "log", text: "saved" }, { log, open: still });
  assert.equal(result.isError, undefined);
  const { matched, waitedMs, line, cursor } = report(result);
  assert.deepEqual([matched, cursor], [true, 2]);
  assert.match(line, /Saved: OK$/);
  assert.ok(waitedMs >= 150 && waitedMs < 2000, `${waitedMs}`);
});

test("only lines after the cursor count, and without one only new lines", async () => {
  const log = new LogBuffer(100);
  log.add("stdout", "ready");
  log.add("stdout", "ready again");
  assert.match(report(await handleWaitFor({ for: "log", text: "ready", after: 1, timeout_ms: 100 }, { log, open: still })).line, /ready again$/);
  for (const after of [2, undefined]) {
    const result = await handleWaitFor({ for: "log", text: "ready", after, timeout_ms: 100 }, { log, open: still });
    assert.equal(result.isError, true);
    assert.equal(report(result).matched, false);
  }
  assert.match(report(await handleWaitFor({ for: "log", text: "ready", timeout_ms: 100 }, { log, open: still })).note, /after: 1\b/, "says how to accept the earlier line");
});

test("waiting for a log line needs the text", async () => {
  const result = await handleWaitFor({ for: "log" }, { log: new LogBuffer(10), open: still });
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text: string }).text, /text/);
});

test("a screen change is seen and shown; a still screen times out", async () => {
  const log = new LogBuffer(10);
  const changed = await handleWaitFor({ for: "screen_change", timeout_ms: 2000 }, { log, open: watch((ms) => ms < 200 ? 1 : 2) });
  assert.equal(report(changed).matched, true);
  assert.ok(changed.content.some((item) => item.type === "image"));
  const unchanged = await handleWaitFor({ for: "screen_change", timeout_ms: 150 }, { log, open: still });
  assert.equal(unchanged.isError, true);
  assert.equal(report(unchanged).matched, false);
});

test("a screen that stops is stable; one that never stops times out", async () => {
  const log = new LogBuffer(10);
  const stopped = await handleWaitFor({ for: "screen_stable", timeout_ms: 5000 }, { log, open: watch((ms) => ms < 200 ? Math.floor(ms) % 250 : 251) });
  assert.equal(report(stopped).matched, true);
  assert.ok(stopped.content.some((item) => item.type === "image"));
  const moving = await handleWaitFor({ for: "screen_stable", timeout_ms: 700 }, { log, open: watch((ms) => Math.floor(ms) % 250) });
  assert.equal(moving.isError, true);
  assert.equal(report(moving).matched, false);
});

test("a simulator that is not running is reported, not waited for", async () => {
  const result = await handleWaitFor({ for: "screen_change", timeout_ms: 5000 }, { log: new LogBuffer(10), open: async () => { throw new Error("not running"); } });
  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text: string }).text, /not running/);
});

test("a cancelled wait ends early", async () => {
  const started = performance.now();
  const stopped = () => performance.now() - started > 100 ? "The client cancelled the call." : undefined;
  const moving = watch((ms) => Math.floor(ms) % 250);
  for (const [args, open] of [[{ for: "log", text: "x" }, still], [{ for: "screen_change" }, still], [{ for: "screen_stable" }, moving]] as const) {
    const result = await handleWaitFor({ ...args, timeout_ms: 20_000 }, { log: new LogBuffer(10), open, stopped });
    assert.equal(result.isError, true);
    assert.match((result.content[0] as { text: string }).text, /Stopped: The client cancelled/);
  }
  assert.ok(performance.now() - started < 3000);
});
