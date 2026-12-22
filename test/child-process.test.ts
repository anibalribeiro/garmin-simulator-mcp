import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { killTree } from "../src/simulator/child-process.js";
import { SimulatorProcessManager } from "../src/simulator/process-manager.js";
import type { GarminSdkPaths } from "../src/types.js";

// A launcher shaped like Garmin's: it starts a child, does not exec it, and waits.
// Running it as `node launcher.js <device>` works on every platform.
const sdk = { monkeydoPath: process.execPath } as GarminSdkPaths;
let folder: string, launcher: string, pidFile: string, events: string;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const childPids = async () => (await fs.readFile(pidFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
const options = (waitMs = 1000) => ({ prgPath: launcher, deviceId: "testround", waitMs });

before(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-tree-"));
  launcher = path.join(folder, "launcher.cjs");
  pidFile = path.join(folder, "pids");
  events = path.join(folder, "events");
  const child = `
    const fs = require("node:fs");
    fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
    setInterval(() => console.log("still logging"), 50);
    setTimeout(() => process.exit(), 15000);`;
  await fs.writeFile(launcher, `
    const fs = require("node:fs");
    if (process.argv.includes("-t")) {
      const pids = fs.readFileSync(${JSON.stringify(pidFile)}, "utf8").split("\\n").filter(Boolean).map(Number);
      const running = pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
      fs.writeFileSync(${JSON.stringify(events)}, "app children alive when tests started: " + running.length);
    }
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" });
    setTimeout(() => process.exit(), 15000); // Never outlive a failing test for long.`);
});
beforeEach(() => fs.writeFile(pidFile, ""));
after(async () => {
  for (const pid of await childPids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  await fs.rm(folder, { recursive: true, force: true });
});

test("stopActiveApp ends the launcher's child", async () => {
  const manager = new SimulatorProcessManager();
  assert.equal((await manager.runAppInSimulator(sdk, options())).launched, true);
  const [pid] = await childPids();
  assert.ok(alive(pid));
  assert.deepEqual(await manager.stopActiveApp(), { stopped: true });
  assert.equal(alive(pid), false);
  assert.equal(manager.isAppRunning(), false);
});

test("no log lines arrive after stop", async () => {
  const manager = new SimulatorProcessManager();
  await manager.runAppInSimulator(sdk, options());
  await manager.stopActiveApp();
  const count = manager.getLogs().length;
  await sleep(500);
  assert.equal(manager.getLogs().length, count);
});

test("a timed-out unit test leaves nothing running", async () => {
  const manager = new SimulatorProcessManager();
  const result = await manager.runUnitTests(sdk, { ...options(), timeoutMs: 1000 });
  assert.equal(result.timedOut, true);
  const [pid] = await childPids();
  assert.ok(pid);
  assert.equal(alive(pid), false);
});

test("runUnitTests stops the running app first", async () => {
  const manager = new SimulatorProcessManager();
  await manager.runAppInSimulator(sdk, options());
  await manager.runUnitTests(sdk, { ...options(), timeoutMs: 1000 });
  assert.equal(await fs.readFile(events, "utf8"), "app children alive when tests started: 0");
});

test("two parallel runAppInSimulator calls leave one launcher", async () => {
  const manager = new SimulatorProcessManager();
  await Promise.all([manager.runAppInSimulator(sdk, options()), manager.runAppInSimulator(sdk, options())]);
  const pids = await childPids();
  assert.equal(pids.length, 2);
  assert.equal(pids.filter(alive).length, 1);
  await manager.stopActiveApp();
  assert.equal(pids.filter(alive).length, 0);
});

test("stopActiveApp interrupts a running unit test", async () => {
  const manager = new SimulatorProcessManager();
  const started = Date.now();
  const running = manager.runUnitTests(sdk, { ...options(), timeoutMs: 20_000 });
  await sleep(700);
  assert.deepEqual(await manager.stopActiveApp(), { stopped: true });
  assert.equal((await running).passed, false);
  assert.ok(Date.now() - started < 10_000);
});

test("dispose ends every launcher at once, for process exit", async () => {
  const manager = new SimulatorProcessManager();
  await manager.runAppInSimulator(sdk, options());
  const [pid] = await childPids();
  manager.dispose();
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(25);
  assert.equal(alive(pid), false);
});

test("killTree waits for the close event, even when the output streams ended before it", async () => {
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(gone, "close");
  const child = Object.assign(new EventEmitter(), { pid: gone.pid, stdout: { destroyed: true }, stderr: { destroyed: true } }) as unknown as ChildProcess;
  let closed = false;
  setTimeout(() => { closed = true; child.emit("close", 1, null); }, 200);
  await killTree(child);
  assert.equal(closed, true);
});
