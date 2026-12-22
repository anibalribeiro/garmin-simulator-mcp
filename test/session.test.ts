import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createServer } from "../src/index.js";
import { ActionQueue } from "../src/simulator/action-queue.js";
import { SimulatorProcessManager } from "../src/simulator/process-manager.js";
import { SessionLock, type LockInfo } from "../src/simulator/session-lock.js";
import { defineTool, TAKEN_OVER, textResult, type Stopped, type ToolMode } from "../src/tools/define.js";
import { stopApp } from "../src/tools/lifecycle.js";
import type { GarminSdkPaths } from "../src/types.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder: string, file: string, other: ChildProcess;
before(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-session-"));
  file = path.join(folder, "test.lock");
  other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  await once(other, "spawn");
});
beforeEach(() => fs.rm(file, { force: true }));
after(async () => { other.kill(); await fs.rm(folder, { recursive: true, force: true }); });

const heldBy = (pid: number, lastUsed = new Date()) =>
  fs.writeFile(file, JSON.stringify({ pid, project: "/projects/other", since: lastUsed.toISOString(), lastUsed: lastUsed.toISOString() }));
const onDisk = async (): Promise<LockInfo> => JSON.parse(await fs.readFile(file, "utf8"));

test("queued work never overlaps, and one failure does not stop the next", async () => {
  const queue = new ActionQueue();
  const events: string[] = [];
  const job = (name: string, ms: number, fail = false) => queue.run(async () => {
    events.push(`${name} starts`);
    await sleep(ms);
    events.push(`${name} ends`);
    if (fail) throw new Error(name);
    return name;
  });
  const results = await Promise.allSettled([job("a", 30), job("b", 10, true), job("c", 0)]);
  assert.deepEqual(events, ["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected", "fulfilled"]);
});

test("a free lock is taken, kept and released", async () => {
  const lock = new SessionLock({ file });
  assert.deepEqual(lock.acquire(), { ok: true });
  const first = await onDisk();
  assert.equal(first.pid, process.pid);
  await sleep(5);
  assert.deepEqual(lock.acquire(), { ok: true });
  const second = await onDisk();
  assert.equal(second.since, first.since);
  assert.ok(second.lastUsed > first.lastUsed);
  lock.release();
  assert.equal(lock.holder(), undefined);
});

test("a live session is refused with who holds it", async () => {
  await heldBy(other.pid!);
  const result = new SessionLock({ file }).acquire();
  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? undefined : [result.holder.pid, result.holder.project], [other.pid, "/projects/other"]);
});

test("a dead, idle or damaged lock is replaced; takeOver always wins", async () => {
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "exit");
  await heldBy(gone.pid!);
  assert.equal(new SessionLock({ file }).acquire().ok, true);
  assert.equal((await onDisk()).pid, process.pid);

  const lastUsed = new Date();
  await heldBy(other.pid!, lastUsed);
  assert.equal(new SessionLock({ file, now: () => lastUsed.getTime() + 299_000 }).acquire().ok, false);
  assert.equal(new SessionLock({ file, now: () => lastUsed.getTime() + 300_000 }).acquire().ok, true);

  await fs.writeFile(file, "{ damaged");
  assert.equal(new SessionLock({ file }).acquire().ok, true);

  await heldBy(other.pid!);
  assert.equal(new SessionLock({ file }).acquire(true).ok, true);
  assert.equal((await onDisk()).pid, process.pid);
  assert.deepEqual((await fs.readdir(folder)).filter((name) => name !== "test.lock"), [], "no temporary files stay behind");
});

test("of several sessions finding the same dead lock, exactly one gets it", async () => {
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "exit");
  const rounds = 120, sessions = 5, races = await fs.mkdtemp(path.join(folder, "races-"));
  const old = new Date().toISOString();
  await Promise.all(Array.from({ length: rounds }, (_, i) => fs.writeFile(path.join(races, `${i}.lock`), JSON.stringify({ pid: gone.pid, project: "/gone", since: old, lastUsed: old }))));
  const script = path.join(races, "session.mts");
  await fs.writeFile(script, `
    import { SessionLock } from ${JSON.stringify(new URL("../src/simulator/session-lock.ts", import.meta.url).href)};
    process.stdout.write("ready\\n");
    const start = Number(await new Promise((resolve) => process.stdin.once("data", (data) => resolve(String(data)))));
    const won = [];
    for (let i = 0; i < ${rounds}; i++) {
      while (Date.now() < start + i * 8) {} // Everyone tries at the same instant.
      if (new SessionLock({ file: ${JSON.stringify(races)} + "/" + i + ".lock" }).acquire().ok) won.push(i);
    }
    process.stdout.write(JSON.stringify(won) + "\\n");
    process.stdin.once("data", () => process.exit()); // A session that ended would lose its lock.
  `);
  const children = Array.from({ length: sessions }, () => spawn(process.execPath, ["--import", "tsx", script], { stdio: ["pipe", "pipe", "inherit"] }));
  try {
    const line = async (child: ChildProcess) => String((await once(child.stdout!, "data"))[0]).trim();
    await Promise.all(children.map(line));
    const answers = Promise.all(children.map(line));
    for (const child of children) child.stdin!.write(String(Date.now() + 100));
    const wins = (await answers).flatMap((won) => JSON.parse(won) as number[]);
    const shared = Array.from({ length: rounds }, (_, i) => wins.filter((round) => round === i).length).filter((winners) => winners !== 1);
    assert.deepEqual(shared, [], "winners in the rounds without exactly one");
    assert.deepEqual((await fs.readdir(races)).filter((name) => !/^\d+\.lock$|^session/.test(name)), [], "nothing else stays behind");
  } finally {
    for (const child of children) child.kill();
  }
});

test("a lock that could not be replaced is not reported as held", async () => {
  await heldBy(other.pid!, new Date(Date.now() - 400_000));
  const { renameSync } = fsSync;
  let refusals = 0;
  const refuse = (times: number) => { fsSync.renameSync = (from, to) => { if (refusals++ < times) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); renameSync(from, to); }; };
  try {
    refuse(Infinity);
    assert.equal(new SessionLock({ file }).acquire().ok, false);
    refusals = 0;
    refuse(2); // Windows refuses while someone reads the file.
    assert.equal(new SessionLock({ file }).acquire().ok, true);
  } finally {
    fsSync.renameSync = renameSync;
  }
  assert.equal((await onDisk()).pid, process.pid);
});

test("a session that died while changing the lock does not block the next one", async () => {
  await fs.writeFile(`${file}.claim`, "");
  await fs.utimes(`${file}.claim`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.equal(new SessionLock({ file }).acquire().ok, true);
  assert.equal((await onDisk()).pid, process.pid);
});

test("activeHolder names only a session that still counts", async () => {
  const lock = new SessionLock({ file });
  assert.equal(lock.activeHolder(), undefined);
  await heldBy(other.pid!);
  assert.equal(lock.activeHolder()?.pid, other.pid);
  await heldBy(other.pid!, new Date(Date.now() - 300_000));
  assert.equal(lock.activeHolder(), undefined, "an idle session no longer holds it");
  lock.acquire();
  assert.equal(lock.activeHolder()?.pid, process.pid);
});

test("release and touch leave another session's lock alone", async () => {
  const lock = new SessionLock({ file });
  lock.acquire();
  await heldBy(other.pid!);
  lock.touch();
  lock.release();
  assert.equal((await onDisk()).pid, other.pid);
});

/** A server with only the given tools, and a client connected to it. */
async function serverWith(lock: SessionLock, tools: Array<[string, ToolMode, () => Promise<string>]>) {
  const server = new McpServer({ name: "test", version: "1" });
  const session = { lock, queue: new ActionQueue() };
  for (const [name, mode, work] of tools) {
    defineTool(server, session, { name, description: name, schema: { take_over: z.boolean().optional() }, mode }, async () => textResult(await work()));
  }
  return connect(server);
}
async function connect(server: McpServer) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "session-test", version: "1" }, { capabilities: {} });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: (result.content as Array<{ text: string }>)[0].text, isError: result.isError ?? false };
  };
  return { client, call };
}

test("only read tools work while another session holds the simulator", async () => {
  await heldBy(other.pid!);
  let ran = "";
  const { call } = await serverWith(new SessionLock({ file }), [
    ["look", "read", async () => (ran += "look ")], ["tap", "simulator", async () => (ran += "tap ")], ["stop", "interrupt", async () => (ran += "stop ")]]);
  assert.equal((await call("look")).isError, false);
  for (const name of ["tap", "stop"]) {
    const refused = await call(name);
    assert.equal(refused.isError, true);
    assert.match(refused.text, new RegExp(`in use by another session \\(pid ${other.pid}, /projects/other\\), last active .*take_over: true`));
  }
  assert.equal(ran, "look ");
  assert.equal((await call("tap", { take_over: true })).isError, false);
  assert.equal((await call("stop")).isError, false);
});

test("a tool that throws reports the message", async () => {
  const { call } = await serverWith(new SessionLock({ file }), [["bad", "simulator", async () => { throw new Error("It broke."); }]]);
  assert.deepEqual(await call("bad"), { text: "It broke.", isError: true });
});

test("stop_app interrupts run_unit_tests, while other simulator tools wait", async () => {
  const prgPath = path.join(folder, "tests.cjs");
  await fs.writeFile(prgPath, "setTimeout(() => {}, 20000);");
  const manager = new SimulatorProcessManager();
  const noSimulator = async () => ({ ok: false, error: "not running" });
  const order: string[] = [];
  const { call } = await serverWith(new SessionLock({ file }), [
    ["run_unit_tests", "simulator", async () => {
      const { passed } = await manager.runUnitTests({ monkeydoPath: process.execPath } as GarminSdkPaths, { prgPath, deviceId: "x", timeoutMs: 15_000 });
      order.push("tests ended");
      return `passed: ${passed}`;
    }],
    ["tap_screen", "simulator", async () => { order.push("tapped"); return "tapped"; }],
    ["stop_app", "interrupt", async () => JSON.stringify(await stopApp(manager, noSimulator))],
  ]);
  const started = Date.now();
  const tests = call("run_unit_tests");
  await sleep(300);
  const tap = call("tap_screen");
  assert.match((await call("stop_app")).text, /"launcherStopped":true/);
  assert.equal((await tests).text, "passed: false");
  await tap;
  assert.deepEqual(order, ["tests ended", "tapped"]);
  assert.ok(Date.now() - started < 8000);
});

/** A tool that works until it is told to stop, and one that stops it. */
async function longWork(lock = new SessionLock({ file })) {
  const server = new McpServer({ name: "test", version: "1" });
  const session = { lock, queue: new ActionQueue() };
  const seen: string[] = [];
  let begin = () => {};
  const begun = new Promise<void>((resolve) => { begin = resolve; });
  const work = async (_args: object, stopped: Stopped) => {
    begin();
    for (let i = 0; i < 100 && !stopped(); i++) await sleep(20);
    seen.push(stopped() ?? "finished");
    return textResult(seen.at(-1)!);
  };
  defineTool(server, session, { name: "long", description: "", schema: {}, mode: "simulator" }, work);
  defineTool(server, session, { name: "watch", description: "", schema: {}, mode: "read" }, work);
  defineTool(server, session, { name: "quick", description: "", schema: {}, mode: "simulator" }, async (_args, stopped) => textResult(stopped() ?? "free"));
  defineTool(server, session, { name: "stop_app", description: "", schema: {}, mode: "interrupt" }, async () => textResult("ok"));
  return { ...await connect(server), begun, seen };
}

test("stop_app tells the running tool to end, and only that one", async () => {
  const { call, begun } = await longWork();
  const running = call("long");
  await begun;
  await call("stop_app");
  assert.equal((await running).text, "stop_app was called.");
  assert.equal((await call("quick")).text, "free");
});

test("a tool whose session lost the simulator is told", async () => {
  const { call, begun } = await longWork();
  const running = call("long");
  await begun;
  await heldBy(other.pid!);
  assert.equal((await running).text, TAKEN_OVER);
});

test("a cancelled call ends, and one still waiting never starts", async () => {
  const { client, call, begun, seen } = await longWork();
  const cancel = new AbortController();
  const running = client.callTool({ name: "long", arguments: {} }, undefined, { signal: cancel.signal }).catch(() => {});
  const waiting = client.callTool({ name: "long", arguments: {} }, undefined, { signal: cancel.signal }).catch(() => {});
  await begun;
  cancel.abort();
  await Promise.all([running, waiting]);
  assert.equal((await call("quick")).text, "free");
  assert.deepEqual(seen, ["The client cancelled the call."]);

  const watching = new AbortController();
  const read = client.callTool({ name: "watch", arguments: {} }, undefined, { signal: watching.signal }).catch(() => {});
  await sleep(60);
  watching.abort();
  await read;
  await sleep(60);
  assert.equal(seen.length, 2, "reading tools are told too");
});

test("every tool declares whether it only reads", async () => {
  const { client } = await connect(createServer({ lock: new SessionLock({ file }), queue: new ActionQueue() }));
  const { tools } = await client.listTools();
  const reads = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
  for (const name of ["simulator_status", "list_devices", "get_screenshot", "get_app_logs", "inspect_ui", "recognize_image_text"]) assert.ok(reads.includes(name), name);
  for (const name of ["tap_screen", "run_app", "stop_app", "terminate_simulator", "restore_app_files", "build_app"]) assert.ok(!reads.includes(name), name);
  const launch = tools.find((tool) => tool.name === "launch_simulator")!;
  assert.ok((launch.inputSchema.properties as Record<string, unknown>).take_over);
  assert.match(client.getInstructions() ?? "", /simulator_status/);
});
