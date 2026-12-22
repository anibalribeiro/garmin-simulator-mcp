import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mock, test } from "node:test";
import { createBridge, getBridgeBinaryPath, helperCommand } from "../src/simulator/bridge.js";
import { NativeHelper } from "../src/simulator/native-helper.js";

// Speaks the helper protocol: one base64 JSON line per request and per response.
const FAKE = `
  const readline = require("node:readline");
  const reply = (id, result) => console.log(Buffer.from(JSON.stringify({ id, result })).toString("base64"));
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, args, simulatorPath } = JSON.parse(Buffer.from(line, "base64").toString("utf8"));
    if (args[0] === "exit") { console.error("fake helper crashed"); process.exit(3); }
    if (args.includes("silent")) return;
    if (args[0] === "noise") { console.log("not base64 json"); reply(id + 100, "someone else's"); }
    setTimeout(() => reply(id, { pid: process.pid, args, simulatorPath }), args[0] === "slow" ? 150 : 0);
  }).on("close", () => process.exit());`;

function fake() {
  let starts = 0;
  const helper = new NativeHelper(() => { starts++; return spawn(process.execPath, ["-e", FAKE]); }, 0);
  return { helper, starts: () => starts };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("calls reuse one process and each gets its own reply", async () => {
  const { helper, starts } = fake();
  const results = await Promise.all([helper.call(["slow", "a"], 5000), helper.call(["noise", "b"], 5000), helper.call(["quick", "c"], 5000, "C:\\sim.exe")]);
  assert.deepEqual(results.map((r) => r.args[1]), ["a", "b", "c"]);
  assert.equal(results[2].simulatorPath, "C:\\sim.exe");
  assert.equal(starts(), 1);
  helper.dispose();
});

test("text outside ASCII survives the round trip", async () => {
  const { helper } = fake();
  assert.deepEqual((await helper.call(["set", "Forerunner® 970 – 21°C 你好"], 5000)).args, ["set", "Forerunner® 970 – 21°C 你好"]);
  helper.dispose();
});

test("a helper that dies fails its call only, and the next call gets a new one", async () => {
  const { helper, starts } = fake();
  const [died, queued] = await Promise.allSettled([helper.call(["exit"], 5000), helper.call(["after"], 5000)]);
  assert.equal(died.status, "rejected");
  assert.match(String((died as PromiseRejectedResult).reason), /helper stopped.*fake helper crashed/s);
  assert.equal(queued.status, "fulfilled");
  assert.equal(starts(), 2);
  helper.dispose();
});

test("a silent helper times out and is replaced", async () => {
  const { helper, starts } = fake();
  const { pid } = await helper.call(["first"], 5000);
  await assert.rejects(helper.call(["silent"], 200), /timed out.*silent/);
  assert.notEqual((await helper.call(["next"], 5000)).pid, pid);
  assert.equal(starts(), 2);
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(pid), false);
  helper.dispose();
});

test("reading text has its own process, so nothing waits while its model loads", async () => {
  const started: ReturnType<typeof spawn>[] = [];
  const run = createBridge(() => { const child = spawn(process.execPath, ["-e", FAKE]); started.push(child); return child; }, () => undefined);
  // Helpers and mocked timers do not keep Node running, so something must.
  const awake = setInterval(() => {}, 1000);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const reading = run(["ocr", "silent"]);
    let ended: Error | undefined;
    reading.catch((error) => { ended = error; });
    assert.ok((await run(["window-info"])).pid, "answered while the text is still being read");
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ended, undefined, "the first load can take 25 seconds on macOS");
    mock.timers.tick(60_000);
    await assert.rejects(reading, /timed out.*ocr/);
    assert.equal(started.length, 2);
  } finally {
    mock.timers.reset();
    clearInterval(awake);
    for (const child of started) child.kill();
  }
});

test("a helper that cannot start says why", async () => {
  const helper = new NativeHelper(() => spawn("no-such-helper"), 0);
  await assert.rejects(helper.call(["window-info"], 5000), /helper stopped.*ENOENT/);
});

test("dispose ends the process and fails the call in progress", async () => {
  const { helper } = fake();
  const { pid } = await helper.call(["first"], 5000);
  const running = helper.call(["silent"], 5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  helper.dispose();
  await assert.rejects(running, /helper stopped/);
  for (let i = 0; i < 80 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(pid), false);
});

test("the macOS helper answers many calls from one process", { skip: process.platform !== "darwin" }, async () => {
  let starts = 0;
  const [command, args] = helperCommand();
  assert.equal(command, getBridgeBinaryPath());
  const helper = new NativeHelper(() => { starts++; return spawn(command, args); });
  for (let i = 0; i < 10; i++) assert.equal(typeof (await helper.call(["window-info"])).running, "boolean");
  assert.match((await helper.call(["click"])).error, /Missing --x/);
  assert.match((await helper.call(["no-such-command"])).error, /Unknown command/);
  assert.equal(starts, 1);
  helper.dispose();
});

// Only on CI: there is no simulator there, so nothing can be clicked.
test("macOS refuses input when no simulator is running", { skip: process.platform !== "darwin" || !process.env.CI }, async () => {
  const [command, args] = helperCommand();
  const helper = new NativeHelper(() => spawn(command, args));
  for (const input of [["click", "--x", "5", "--y", "5"], ["drag", "--x1", "5", "--y1", "5", "--x2", "9", "--y2", "9"], ["key", "--code", "53"]]) {
    const result = await helper.call(input);
    assert.equal(result.ok, false);
    assert.match(result.error, /not running/);
  }
  helper.dispose();
});
