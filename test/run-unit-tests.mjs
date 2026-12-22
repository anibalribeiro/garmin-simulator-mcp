import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

// Suites run side by side with their output grouped. `windows-native` runs alone
// afterwards because it needs window focus. `e2e-*` is a separate, opt-in script.
const CONCURRENCY = Math.max(4, Math.min(8, os.availableParallelism() - 2));
const root = fileURLToPath(new URL("../", import.meta.url));
const tsx = path.join(root, "node_modules/tsx/dist/cli.mjs");
const only = process.argv.slice(2);
const suites = fs.readdirSync(path.join(root, "test"))
  .filter((name) => name.endsWith(".test.ts") && !name.startsWith("e2e-"))
  .map((name) => name.slice(0, -".test.ts".length))
  .filter((name) => !only.length || only.includes(name))
  .sort();
const alone = suites.filter((name) => name === "windows-native" && process.platform === "win32");
const together = suites.filter((name) => name !== "windows-native");

const runSuite = (suite) => new Promise((resolve) => {
  const started = Date.now();
  const child = spawn(process.execPath, [tsx, `test/${suite}.test.ts`], { cwd: root });
  const output = [];
  let error;
  child.stdout.on("data", (chunk) => output.push(chunk));
  child.stderr.on("data", (chunk) => output.push(chunk));
  child.once("error", (reason) => { error = reason.message; });
  child.once("close", (exitCode, signal) => {
    const passed = !error && exitCode === 0 && !signal;
    console.log(`\n##### ${suite}: ${passed ? "PASS" : "FAIL"} (${Date.now() - started} ms)`);
    process.stdout.write(Buffer.concat(output));
    resolve({ suite, exitCode, signal, error, durationMs: Date.now() - started, passed });
  });
});

const results = [];
const waiting = [...together];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let suite = waiting.shift(); suite; suite = waiting.shift()) results.push(await runSuite(suite));
}));
for (const suite of alone) results.push(await runSuite(suite));
results.sort((a, b) => a.suite.localeCompare(b.suite));

const report = { time: new Date().toISOString(), passed: results.filter((r) => r.passed).length,
  failed: results.filter((r) => !r.passed).length, results };
if (process.env.GARMIN_MCP_TEST_REPORT) fs.writeFileSync(process.env.GARMIN_MCP_TEST_REPORT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${report.passed} MCP suites passed; ${report.failed} failed${report.failed ? `: ${results.filter((r) => !r.passed).map((r) => r.suite).join(", ")}` : ""}.`);
if (report.failed || !results.length) process.exitCode = 1;
