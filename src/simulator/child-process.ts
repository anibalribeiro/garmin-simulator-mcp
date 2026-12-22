import * as path from "node:path";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";

const windows = process.platform === "win32";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts an SDK tool. On macOS the SDK's scripts run Java as a child instead of
 * replacing themselves with it, so each tool gets its own process group for killTree().
 */
export function spawnSdkTool(tool: string, args: string[], options: { cwd?: string } = {}): ChildProcess {
  const child = startTool(tool, args, options);
  child.once("close", () => closed.add(child));
  return child;
}

function startTool(tool: string, args: string[], options: { cwd?: string }): ChildProcess {
  if (!windows || !/monkey(c|do)\.bat$/i.test(tool)) return spawn(tool, args, { ...options, detached: !windows, windowsHide: true });
  const bin = path.dirname(tool);
  const jar = path.join(bin, "monkeybrains.jar");
  if (/monkeyc\.bat$/i.test(tool)) {
    return spawn("java", ["-Xms1g", "-Dfile.encoding=UTF-8", "-cp", jar, "com.garmin.monkeybrains.Monkeybrains", ...args], { ...options, windowsHide: true });
  }
  const [prg, device, ...rest] = args;
  return spawn("java", ["-classpath", jar, "com.garmin.monkeybrains.monkeydodeux.MonkeyDoDeux", "-f", prg, "-d", device, "-s", path.join(bin, "shell.exe"), ...rest], { ...options, windowsHide: true });
}

/** Signals a whole process group; false once nothing in it is left. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false; // ESRCH: gone. EPERM: macOS reports it when only exited members remain.
  }
}

async function groupGone(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
  return true;
}

/** Tools whose "close" event has fired: ended, with all their output delivered. */
const closed = new WeakSet<ChildProcess>();

/** Waits for the close event, so nothing is logged after a stop. Its streams can end a little earlier. */
function whenClosed(child: ChildProcess, withinMs: number): Promise<void> {
  if (closed.has(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, withinMs);
    child.once("close", () => { clearTimeout(timer); resolve(); });
  });
}

/** Ends a tool and everything it started. Resolves once every member is gone. */
export async function killTree(child: ChildProcess, graceMs = 1000): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (windows) {
    await new Promise<void>((resolve) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve()));
  } else if (signalGroup(pid, "SIGTERM") && !(await groupGone(pid, graceMs))) {
    signalGroup(pid, "SIGKILL");
    await groupGone(pid, 1000);
  }
  await whenClosed(child, 1000);
}

/** The same, for process exit, where nothing asynchronous can run any more. */
export function killTreeSync(child: ChildProcess): void {
  if (!child.pid) return;
  if (windows) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else signalGroup(child.pid, "SIGKILL");
}
