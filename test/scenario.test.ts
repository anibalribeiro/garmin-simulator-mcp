import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createServer } from "../src/index.js";
import { ActionQueue } from "../src/simulator/action-queue.js";
import { SessionLock } from "../src/simulator/session-lock.js";
import { LogBuffer } from "../src/simulator/log-buffer.js";
import { textResult, type Stopped, type ToolResult } from "../src/tools/define.js";
import { handleRunScenario, runScenario, TOOL_ACTIONS, type ScenarioStep, type StepTool } from "../src/tools/scenario.js";

let root: string;
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-scenario-")); });
after(() => fs.rm(root, { recursive: true, force: true }));

const image = (value: string): ToolResult => ({ content: [{ type: "text", text: "Shown." }, { type: "image", data: Buffer.from(value).toString("base64"), mimeType: "image/png" }] });

/** Runs steps against a fake simulator that answers from `answers`, by action. */
async function run(steps: ScenarioStep[], answers: Record<string, (args: any, ending: Stopped) => ToolResult | Promise<ToolResult>> = {}, { logs = new LogBuffer(100), timeout_ms = undefined as number | undefined, stopped = (): string | undefined => undefined } = {}) {
  const calls: Array<{ action: string; args: any }> = [];
  const directory = await fs.mkdtemp(path.join(root, "run-"));
  const report = await runScenario({ name: "demo", steps, timeout_ms }, {
    directory, logs, stopped,
    execute: async (action, args, ending) => {
      calls.push({ action, args });
      if (answers[action]) return answers[action](args, ending);
      if (action === "get_screenshot" && (args as any).save_path) await fs.writeFile((args as any).save_path, "png");
      return textResult("ok");
    },
  });
  return { report, calls, directory, actions: calls.map(({ action }) => action) };
}

test("a passing scenario runs every step and writes its report and log", async () => {
  const logs = new LogBuffer(100);
  logs.add("stdout", "before");
  const { report, calls, directory } = await run([{ action: "tap_screen", x: 1, y: 2 }, { action: "assert_logs", contains: "SAVED" }],
    { tap_screen: () => { logs.add("stdout", "saved it"); return image("tapped"); } }, { logs });
  assert.deepEqual([report.name, report.passed, report.failedStep, report.steps.map((step) => [step.index, step.action, step.passed])],
    ["demo", true, undefined, [[1, "tap_screen", true], [2, "assert_logs", true]]]);
  assert.deepEqual(calls[0], { action: "tap_screen", args: { x: 1, y: 2 } });
  assert.equal(await fs.readFile(report.steps[0].screenshot!, "utf8"), "tapped", "pictures are kept as evidence");
  assert.equal(report.reportPath, path.join(directory, "report.json"));
  assert.deepEqual(JSON.parse(await fs.readFile(report.reportPath, "utf8")), JSON.parse(JSON.stringify(report)));
  const log = await fs.readFile(path.join(directory, "app.log"), "utf8");
  assert.ok(log.includes("saved it") && !log.includes("before"));
});

test("it stops at the first failure, says why, and keeps a picture of that moment", async () => {
  const { report, actions } = await run([{ action: "tap_screen", x: 1, y: 2 }, { action: "press_button", button: "up" }, { action: "tap_screen", x: 3, y: 4 }],
    { press_button: () => textResult('Button "up" not recognized', true) });
  assert.deepEqual([report.passed, report.failedStep, report.steps.length], [false, 2, 2]);
  assert.match(report.steps[1].error!, /not recognized/);
  assert.deepEqual(actions, ["tap_screen", "press_button", "get_screenshot"]);
  assert.equal(await fs.readFile(report.steps[1].screenshot!, "utf8"), "png");
});

test("a step that throws is a failure, and so is a failed picture of it", async () => {
  const { report } = await run([{ action: "tap_screen", x: 1, y: 2 }], { tap_screen: () => { throw new Error("gone"); }, get_screenshot: () => { throw new Error("gone too"); } });
  assert.deepEqual([report.passed, report.steps[0].error, report.steps[0].screenshot], [false, "gone", undefined]);
});

test("assert_logs sees only lines since the scenario began", async () => {
  const logs = new LogBuffer(100);
  logs.add("stdout", "READY");
  const { report } = await run([{ action: "assert_logs", contains: "ready" }], {}, { logs });
  assert.equal(report.passed, false);
  assert.match(report.steps[0].error!, /"ready"/);
});

test("wait_for takes lines the step before it already logged", async () => {
  const logs = new LogBuffer(100);
  logs.add("stdout", "old");
  const { calls } = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "wait_for", for: "log", text: "a" }, { action: "wait_for", for: "log", text: "b", after: 0 }],
    { tap_screen: () => { logs.add("stdout", "a"); return textResult("ok"); } }, { logs });
  assert.deepEqual([calls[1].args.after, calls[2].args.after], [1, 0]);
});

test("steps that only look do not hide what the action before them logged", async () => {
  const logs = new LogBuffer(100);
  logs.add("stdout", "old");
  const { calls } = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "get_screenshot" }, { action: "compare_screenshot", baseline_path: "b.png" }, { action: "wait_for", for: "log", text: "saved" }],
    { tap_screen: () => { logs.add("stdout", "saved"); return textResult("ok"); } }, { logs });
  assert.equal(calls.at(-1)!.args.after, 1);
});

test("wait_for screen_change sees a change the action before it made", async () => {
  let shown = "before";
  const tap = { tap_screen: () => { shown = "after"; return textResult("ok"); }, get_screenshot: () => image(shown), wait_for: () => textResult('{"matched":false}', true) };
  const steps: ScenarioStep[] = [{ action: "tap_screen", x: 1, y: 1 }, { action: "wait_for", for: "screen_change" }];
  const changed = await run(steps, tap);
  assert.equal(changed.report.passed, true);
  assert.equal(await fs.readFile(changed.report.steps[1].screenshot!, "utf8"), "after");
  assert.equal((await run([...steps, { action: "wait_for", for: "screen_change" }], { ...tap, tap_screen: () => { shown += "!"; return textResult("ok"); } })).report.failedStep, 3, "one change counts once");
  assert.equal((await run(steps, { ...tap, tap_screen: () => textResult("ok") })).report.failedStep, 2, "no change is still a failure");
});

test("a crash fails the scenario at the step that caused it", async () => {
  const logs = new LogBuffer(100);
  logs.add("stdout", "Encountered an app crash.");
  const { report } = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "press_button", button: "up" }, { action: "tap_screen", x: 1, y: 1 }],
    { press_button: () => { logs.add("stdout", "Error: Symbol Not Found Error\nEncountered an app crash."); return textResult("ok"); } }, { logs });
  assert.deepEqual([report.passed, report.failedStep], [false, 2]);
  assert.match(report.steps[1].error!, /crashed.*Symbol Not Found/);
});

test("a step that outlasts the scenario's time fails, and long tools are told to end", async () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const slow = await run([{ action: "check_always_on" }], { check_always_on: async () => { await pause(150); return textResult('{"supported":true,"passed":true}'); } }, { timeout_ms: 60 });
  assert.deepEqual([slow.report.passed, slow.report.failedStep], [false, 1]);
  assert.match(slow.report.steps[0].error!, /60 ms ran out/);

  let told: string | undefined;
  await run([{ action: "press_button_sequence", steps: [] }], {
    press_button_sequence: async (_args, ending) => { for (let i = 0; i < 100 && !(told = ending()); i++) await pause(10); return textResult("ok"); },
  }, { timeout_ms: 60 });
  assert.match(told!, /60 ms ran out/);
});

test("a stopped scenario does nothing more and says who stopped it", async () => {
  let reason: string | undefined;
  const { report, actions } = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "tap_screen", x: 1, y: 1 }], { tap_screen: () => { reason = "stop_app was called."; return textResult("ok"); } }, { stopped: () => reason });
  assert.deepEqual([report.passed, report.failedStep, report.steps[1].error, actions], [false, 2, "Stopped: stop_app was called.", ["tap_screen"]]);
  const started = Date.now();
  const waiting = await run([{ action: "wait", ms: 20_000 }], {}, { stopped: () => Date.now() - started > 150 ? "The client cancelled the call." : undefined });
  assert.ok(Date.now() - started < 3000);
  assert.equal(waiting.report.steps[0].error, "Stopped: The client cancelled the call.");
});

test("assert_no_errors fails on a crash, and when lines were lost", async () => {
  const crash = new LogBuffer(100);
  crash.add("stdout", "Encountered an app crash.");
  assert.equal((await run([{ action: "assert_no_errors" }], {}, { logs: crash })).report.passed, true, "a crash from before does not count");
  const during = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "assert_no_errors" }], { tap_screen: () => { crash.add("stdout", "Error: Symbol Not Found Error"); return textResult("ok"); } }, { logs: crash });
  assert.match(during.report.steps[1].error!, /Symbol Not Found/);
  const small = new LogBuffer(2);
  const lost = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "assert_no_errors" }], { tap_screen: () => { for (let i = 0; i < 5; i++) small.add("stdout", `line ${i}`); return textResult("ok"); } }, { logs: small });
  assert.match(lost.report.steps[1].error!, /lost/);
});

test("assert_memory_below compares the peak", async () => {
  const memory = { get_memory_usage: () => textResult(JSON.stringify({ currentKb: 10, peakKb: 50.5 })) };
  assert.equal((await run([{ action: "assert_memory_below", kb: 51 }], memory)).report.passed, true);
  assert.match((await run([{ action: "assert_memory_below", kb: 50 }], memory)).report.steps[0].error!, /50\.5 kB/);
});

test("assert_text reads a fresh picture and shows what it found", async () => {
  const ocr = { recognize_image_text: () => textResult(JSON.stringify({ ok: true, lines: [{ text: "Heart  Rate" }, { text: "72" }] })) };
  const found = await run([{ action: "assert_text", contains: "heart rate" }], ocr);
  assert.equal(found.report.passed, true);
  assert.equal(found.calls[1].args.image_path, found.calls[0].args.save_path);
  assert.match((await run([{ action: "assert_text", contains: "steps" }], ocr)).report.steps[0].error!, /Heart {2}Rate.*72/);
});

test("an always-on check must pass, but a watch without the mode is noted, not failed", async () => {
  const check = (report: object) => run([{ action: "check_always_on" }], { check_always_on: () => textResult(JSON.stringify(report)) }).then(({ report }) => report);
  assert.equal((await check({ supported: true, passed: true })).passed, true);
  assert.match((await check({ supported: true, passed: false, luminancePercent: 18 })).steps[0].error!, /18/);
  assert.equal((await check({ supported: true, reason: "no state" })).passed, false);
  const without = await check({ supported: false, reason: "No always-on." });
  assert.deepEqual([without.passed, without.steps[0].note], [true, "No always-on."]);
});

test("the deadline stops the run and shortens waits", async () => {
  const started = Date.now();
  const { report } = await run([{ action: "wait", ms: 20_000 }, { action: "tap_screen", x: 1, y: 1 }], {}, { timeout_ms: 200 });
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual([report.passed, report.failedStep], [false, 1]);
  assert.match(report.steps[0].error!, /200 ms/);
  const { calls } = await run([{ action: "wait_for", for: "screen_change", timeout_ms: 90_000 }], {}, { timeout_ms: 500 });
  assert.ok(calls[0].args.timeout_ms <= 500);
  const slow = await run([{ action: "tap_screen", x: 1, y: 1 }, { action: "tap_screen", x: 1, y: 1 }], { tap_screen: () => new Promise((resolve) => setTimeout(() => resolve(textResult("ok")), 150)) }, { timeout_ms: 100 });
  assert.deepEqual([slow.report.failedStep, slow.actions.filter((action) => action === "tap_screen").length], [1, 1], "the step in which the time ran out is the one that failed");
});

const tools = new Map<string, StepTool>([
  ["tap_screen", { schema: { x: z.number(), y: z.number() }, handler: async () => textResult("ok") }],
  ["get_screenshot", { schema: { save_path: z.string().optional() }, handler: async ({ save_path }) => { if (save_path) await fs.writeFile(save_path, "png"); return image("now"); } }],
]);

test("every step is checked before the first one runs", async () => {
  let ran = 0;
  const watched = new Map(tools).set("tap_screen", { schema: { x: z.number(), y: z.number() }, handler: async () => { ran++; return textResult("ok"); } });
  for (const [bad, reason] of [[{ action: "tap_screen", x: 1 }, /step 2 \(tap_screen\).*y/is], [{ action: "tap_screen", x: 1, y: 1, z: 1 }, /step 2.*z/is], [{ action: "wait" }, /step 2 \(wait\).*ms/is], [{ action: "press_button", button: "up" }, /step 2 \(press_button\)/i]] as const) {
    const result = await handleRunScenario({ name: "x", steps: [{ action: "tap_screen", x: 1, y: 1 }, bad as ScenarioStep] }, { tools: watched, logs: new LogBuffer(10), root });
    assert.equal(result.isError, true);
    assert.match((result.content[0] as { text: string }).text, reason);
  }
  assert.equal(ran, 0);
});

test("the tool returns the report, an error if it failed, and the failure's picture", async () => {
  const good = await handleRunScenario({ name: "My face: día 1/2", steps: [{ action: "tap_screen", x: 1, y: 1 }] }, { tools, logs: new LogBuffer(10), root });
  assert.equal(good.isError, undefined);
  const report = JSON.parse((good.content[0] as { text: string }).text);
  assert.ok(path.dirname(report.reportPath).startsWith(path.join(root, "scenarios") + path.sep));
  await fs.access(report.reportPath);
  const bad = await handleRunScenario({ name: "x", steps: [{ action: "assert_logs", contains: "never" }] }, { tools, logs: new LogBuffer(10), root });
  assert.equal(bad.isError, true);
  assert.ok(bad.content.some((item) => item.type === "image"));
});

test("the server offers every action, and a scenario runs as one action", async () => {
  const lock = new SessionLock({ file: path.join(root, "test.lock") });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([createServer({ lock, queue: new ActionQueue() }).connect(serverSide), client.connect(clientSide)]);
  const previous = process.env.GARMIN_ARTIFACT_DIR;
  process.env.GARMIN_ARTIFACT_DIR = root;
  try {
    const { tools: listed } = await client.listTools();
    const names = new Set(listed.map(({ name }) => name));
    for (const action of ["run_test_scenario", ...TOOL_ACTIONS, "get_memory_usage", "recognize_image_text"]) assert.ok(names.has(action), action);
    const result = await client.callTool({ name: "run_test_scenario", arguments: { name: "wait", steps: [{ action: "wait", ms: 1 }, { action: "assert_no_errors" }] } }) as ToolResult;
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.ok(JSON.parse((result.content[0] as { text: string }).text).reportPath.startsWith(root));
    const none = await client.callTool({ name: "run_test_scenario", arguments: { name: "none", steps: [] } }) as ToolResult;
    assert.equal(none.isError, true);
  } finally {
    if (previous === undefined) delete process.env.GARMIN_ARTIFACT_DIR; else process.env.GARMIN_ARTIFACT_DIR = previous;
    lock.release();
    await client.close();
  }
});
