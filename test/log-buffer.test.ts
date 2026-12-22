import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LineDecoder, LogBuffer } from "../src/simulator/log-buffer.js";
import { SimulatorProcessManager } from "../src/simulator/process-manager.js";
import { handleGetAppLogs } from "../src/tools/visual.js";
import { processManager } from "../src/simulator/process-manager.js";
import type { GarminSdkPaths } from "../src/types.js";

const texts = (buffer: LogBuffer, query = {}) => buffer.read(query).entries.map((entry) => entry.text);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a line split inside a character stays one whole line", () => {
  const bytes = Buffer.from("Temp 21°C ok\r\nnext");
  const inside = bytes.indexOf(0xc2) + 1;
  const decoder = new LineDecoder();
  assert.deepEqual(decoder.push(bytes.subarray(0, inside)), []);
  assert.deepEqual(decoder.push(bytes.subarray(inside)), ["Temp 21°C ok"]);
  assert.equal(decoder.pending, "next");
  assert.deepEqual(decoder.flush(), ["next"]);
  assert.deepEqual(decoder.flush(), []);
});

test("a line break split between two chunks adds no empty line", () => {
  const decoder = new LineDecoder();
  assert.deepEqual([...decoder.push(Buffer.from("one\r")), ...decoder.push(Buffer.from("\ntwo\n"))], ["one", "two"]);
});

test("read filters by cursor, text and source, and limits to the newest", () => {
  const buffer = new LogBuffer(10);
  buffer.add("stdout", "Heart 70");
  const { cursor } = buffer.read();
  buffer.add("stderr", "heart 71");
  buffer.add("stdout", "steps 5\nHEART 72\n");
  assert.deepEqual(texts(buffer, { after: cursor }), ["heart 71", "steps 5", "HEART 72"]);
  assert.deepEqual(texts(buffer, { contains: "heart" }), ["Heart 70", "heart 71", "HEART 72"]);
  assert.deepEqual(texts(buffer, { source: "stderr" }), ["heart 71"]);
  assert.deepEqual(texts(buffer, { lines: 2 }), ["steps 5", "HEART 72"]);
  // The cursor covers lines the filter hid, so the next read does not repeat them.
  assert.deepEqual(texts(buffer, { after: buffer.read({ contains: "70" }).cursor }), []);
});

test("read says when lines after the cursor were dropped", () => {
  const buffer = new LogBuffer(3);
  buffer.add("stdout", "a");
  const { cursor } = buffer.read();
  buffer.add("stdout", "b\nc\nd");
  assert.equal(buffer.read({ after: cursor }).lost, false);
  buffer.add("stdout", "e");
  assert.deepEqual(texts(buffer, { after: cursor }), ["c", "d", "e"]);
  assert.equal(buffer.read({ after: cursor }).lost, true);
});

test("a cursor from an earlier server returns everything, marked as lost", () => {
  const buffer = new LogBuffer(3);
  buffer.add("stdout", "a");
  const result = buffer.read({ after: 900 });
  assert.equal(result.lost, true);
  assert.equal(result.entries.length, 1);
});

test("build output never pushes app output out", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-logs-"));
  try {
    const key = path.join(folder, "key.der");
    await fs.writeFile(key, "");
    const manager = new SimulatorProcessManager();
    manager.appendLog("stdout", "app says hello");
    // Node rejects monkeyc's options, which makes a small failing compiler.
    const result = await manager.buildMonkeyCProject({ monkeycPath: process.execPath } as GarminSdkPaths,
      { projectDir: folder, deviceId: "testround", developerKeyPath: key });
    assert.equal(result.success, false);
    assert.ok(manager.buildLogs.read({ contains: "bad option" }).entries.length);
    assert.deepEqual(manager.appLogs.read().entries.map((entry) => entry.text), ["app says hello"]);
    manager.buildLogs.add("stdout", "x\n".repeat(5000));
    assert.equal(manager.buildLogs.read().entries.length, 2000);
    assert.match(manager.getLogs().join("\n"), /app says hello/);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("a crash after launch is remembered until the next run", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-logs-"));
  const manager = new SimulatorProcessManager();
  const run = async (name: string, script: string) => {
    const prgPath = path.join(folder, name);
    await fs.writeFile(prgPath, script);
    return manager.runAppInSimulator({ monkeydoPath: process.execPath } as GarminSdkPaths, { prgPath, deviceId: "testround", waitMs: 3000 });
  };
  try {
    const stay = "setTimeout(() => {}, 15000);";
    assert.equal((await run("crash.cjs", `console.log("deviceStarted");
      setTimeout(() => console.log("Error: Unhandled Exception\\nStack: x\\nEncountered an app crash."), 100); ${stay}`)).launched, true);
    assert.equal(manager.crash, undefined);
    for (let i = 0; i < 40 && !manager.crash; i++) await sleep(50);
    assert.equal(manager.crash, "Error: Unhandled Exception");
    assert.deepEqual(manager.activeApp, { running: true, prgPath: path.join(folder, "crash.cjs"), deviceId: "testround", crash: "Error: Unhandled Exception" });
    await run("fine.cjs", `console.log("deviceStarted"); ${stay}`);
    assert.equal(manager.crash, undefined);
    await manager.stopActiveApp();
    assert.deepEqual(manager.activeApp, { running: false });
  } finally {
    await manager.stopActiveApp();
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("get_app_logs filters, chooses a log and ends with a cursor", async () => {
  processManager.clearLogs();
  processManager.buildLogs.clear();
  processManager.appendLog("stdout", "first");
  const text = async (args: Parameters<typeof handleGetAppLogs>[0]) => {
    const [content] = (await handleGetAppLogs(args)).content;
    assert.equal(content.type, "text");
    return (content as { text: string }).text;
  };
  const cursor = Number((await text({})).match(/\nCursor: (\d+)$/)?.[1]);
  processManager.appendLog("stdout", "second");
  processManager.buildLogs.add("stdout", "WARNING: build line");
  const newer = await text({ after: cursor });
  assert.match(newer, /^Simulator & App Logs \(1 line\):\n\n\[.+\] \[stdout\] second\n\nCursor: \d+$/);
  assert.match(await text({ contains: "FIRST" }), /\[stdout\] first/);
  assert.match(await text({ log: "build" }), /^Build Logs \(1 line\):[^]*WARNING: build line/);
  assert.match(await text({ source: "stderr" }), /No matching log lines/);
});
