import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { SimulatorProcessManager } from "../src/simulator/process-manager.js";
import type { GarminSdkPaths } from "../src/types.js";

// No real simulator or app state is touched by these process-lifecycle regressions.
// Most cases wait, so they run side by side, each with its own launcher and manager.
const windows = process.platform === "win32";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-unit-runner-"));
const good = "RESULTS\nexample PASS\nRan 1 test\nPASSED (failures=0, errors=0)\n";
after(() => fs.rm(root, { recursive: true, force: true }));

/** A fake monkeydo. Windows cannot run a script directly, so there Node runs it as the PRG. */
async function fake(name: string, body: string) {
  const script = path.join(root, `${name}.cjs`), prg = path.join(root, `${name}.prg`);
  await fs.writeFile(script, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  await fs.writeFile(prg, "fixture");
  return { manager: new SimulatorProcessManager(), sdk: { monkeydoPath: windows ? process.execPath : script } as GarminSdkPaths, prgPath: windows ? script : prg };
}

describe("launchers", { concurrency: 2 }, () => {
describe("runUnitTests", { concurrency: 3 }, () => {
  const suites: Array<[string, string, boolean]> = [
    ["success", `process.stdout.write(${JSON.stringify(good)});`, true],
    ["exit1", `process.stdout.write(${JSON.stringify(good)}); process.exitCode=1;`, true],
    ["exit2", `process.stdout.write(${JSON.stringify(good)}); process.exitCode=2;`, false],
    ["fatal", `process.stdout.write(${JSON.stringify(good)}); console.log('Encountered an app crash.');`, false],
    ["empty", ``, false],
    ["partial", `console.log('PASS');`, false],
    ["failed", `console.log('RESULTS\\nfirst PASS\\nsecond ERROR\\nRan 2 tests\\nFAILED (passed=1, failed=0, errors=1)');`, false],
    ["signal", `process.stdout.write(${JSON.stringify(good)}); process.kill(process.pid,'SIGTERM');`, false],
    ["timeout", `console.error('timeout diagnostic'); setInterval(()=>{},1000);`, false],
  ];
  for (const [mode, body, expected] of suites) {
    test(`runner ${mode}`, { skip: mode === "signal" && windows }, async () => {
      const { manager, sdk, prgPath } = await fake(mode, body);
      const result = await manager.runUnitTests(sdk, { prgPath, deviceId: "fenix847mm", timeoutMs: mode === "timeout" ? 2500 : 8000 });
      assert.equal(result.passed, expected);
      if (mode === "exit1") assert.match(result.exitCodeWarning ?? "", /exited 1 despite a complete PASSED summary/);
      if (mode === "exit2") assert.equal(result.exitCode, 2);
      if (mode === "signal") assert.equal(result.signal, "SIGTERM");
      if (mode === "timeout") {
        assert.equal(result.timedOut, true);
        assert.match(result.output, /timeout diagnostic/);
      }
    });
  }

  test("runner spawn error", async () => {
    const missing = await new SimulatorProcessManager().runUnitTests({ monkeydoPath: path.join(root, "missing") } as GarminSdkPaths,
      { prgPath: "unused", deviceId: "fenix847mm", timeoutMs: 1000 });
    assert.equal(missing.passed, false);
  });

  test("runner rejects invalid timeout", async () => {
    const { manager, sdk } = await fake("invalid", "");
    await assert.rejects(manager.runUnitTests(sdk, { prgPath: "unused", deviceId: "fenix847mm", timeoutMs: 0 }));
  });
});

describe("runAppInSimulator", { concurrency: 3 }, () => {
  const launch = async (name: string, body: string, waitMs: number) => {
    const { manager, sdk, prgPath } = await fake(name, body);
    return { manager, result: await manager.runAppInSimulator(sdk, { prgPath, deviceId: "fenix847mm", waitMs }) };
  };

  test("a launcher that exits at once, even with code 0, is not a launch", async () => {
    const { result } = await launch("zero", `process.exit(0);`, 5000);
    assert.equal(result.launched, false);
  });

  test("alive past the wait window with no errors is an inferred launch", async () => {
    const { manager, result } = await launch("alive", `setInterval(()=>{},1000);`, 4000);
    assert.equal(result.launched, true);
    assert.equal(result.startupConfirmed, false);
    await manager.stopActiveApp();
  });

  test("seeing the app on screen ends the wait and confirms the launch", async () => {
    const { manager, sdk, prgPath } = await fake("seen", `setInterval(()=>{},1000);`);
    const started = Date.now();
    const result = await manager.runAppInSimulator(sdk, { prgPath, deviceId: "fenix847mm", waitMs: 8000, appeared: async () => { await new Promise((r) => setTimeout(r, 300)); return true; } });
    assert.deepEqual([result.launched, result.startupConfirmed], [true, true]);
    assert.ok(Date.now() - started < 4000);
    await manager.stopActiveApp();
  });

  test("a failed launch wins over the screen, and stops the watching", async () => {
    const { manager, sdk, prgPath } = await fake("refused", `console.log('Unable to launch'); setInterval(()=>{},1000);`);
    let stopped = false;
    const result = await manager.runAppInSimulator(sdk, { prgPath, deviceId: "fenix847mm", waitMs: 8000, appeared: async (cancelled) => {
      while (!cancelled()) await new Promise((r) => setTimeout(r, 20));
      stopped = true;
      return false;
    } });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual([result.launched, stopped], [false, true]);
  });

  test("an explicit startup marker sets startupConfirmed", async () => {
    const { manager, result } = await launch("marked", `console.log('appStarted'); setInterval(()=>{},1000);`, 5000);
    assert.equal(result.launched, true);
    assert.equal(result.startupConfirmed, true);
    await manager.stopActiveApp();
  });

  test("a startup marker split across chunks is detected", async () => {
    const { manager, result } = await launch("split", `process.stdout.write('appSta'); setTimeout(()=>process.stdout.write('rted\\n'),50); setInterval(()=>{},1000);`, 5000);
    assert.equal(result.launched, true);
    assert.equal(result.startupConfirmed, true);
    await manager.stopActiveApp();
  });

  test("a trailing fatal line without a line break fails the launch", async () => {
    const { manager, result } = await launch("trailing", `process.stdout.write('Unable to connect to simulator'); setInterval(()=>{},1000);`, 6000);
    assert.equal(result.launched, false);
    assert.match(result.fatalError ?? "", /Unable to connect to simulator/);
    assert.equal(manager.isAppRunning(), false);
  });

  test("fatal output fails the launch and stops the process", async () => {
    const { manager, result } = await launch("fatal-launch", `console.log('Unable to connect to simulator'); setInterval(()=>{},1000);`, 6000);
    assert.equal(result.launched, false);
    assert.match(result.fatalError ?? "", /Unable to connect to simulator/);
    assert.equal(manager.isAppRunning(), false);
  });
});
});
