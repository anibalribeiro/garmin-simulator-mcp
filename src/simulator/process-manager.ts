import * as net from "node:net";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { spawn, execFile, ChildProcess } from "node:child_process";
import type { GarminSdkPaths } from "../types.js";
import { killTree, killTreeSync, spawnSdkTool } from "./child-process.js";
import { formatLogEntry, LineDecoder, LogBuffer } from "./log-buffer.js";
import { parseUnitTestOutput, type UnitTestSummary } from "./unit-results.js";

export interface BuildProjectOptions {
  projectDir: string;
  deviceId: string;
  jungleFile?: string;
  developerKeyPath?: string;
  outputPrgPath?: string;
  extraArgs?: string[];
}

export interface BuildResult {
  success: boolean;
  exitCode: number;
  outputPrgPath: string;
  stdout: string;
  stderr: string;
}

export interface RunAppOptions {
  prgPath: string;
  deviceId: string;
  waitMs?: number;
  /** Watches for the app to show, which ends the wait early. Must stop once `cancelled`. */
  appeared?: (cancelled: () => boolean) => Promise<boolean>;
}

export interface RunAppResult {
  launched: boolean;
  /** True only when the app was seen on screen, or the SDK printed a deviceStarted/appStarted marker. */
  startupConfirmed?: boolean;
  activeDeviceId: string;
  initialLogs: string[];
  fatalError?: string;
}

export interface RunUnitTestsOptions {
  prgPath: string;
  deviceId: string;
  testName?: string;
  timeoutMs?: number;
}

export interface RunUnitTestsResult {
  passed: boolean;
  exitCode: number;
  output: string;
  summary: UnitTestSummary;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  exitCodeWarning?: string;
}

export interface GetLogsOptions {
  lines?: number;
  clear?: boolean;
}

export interface ActiveApp {
  running: boolean;
  prgPath?: string;
  deviceId?: string;
  crash?: string;
}

/** `killed` only says a signal was sent, not that the process ended. */
const isRunning = (child: ChildProcess | null) => child !== null && child.exitCode === null && child.signalCode === null;

export const CRASH = /Encountered an app crash|Unhandled Exception/i;

export class SimulatorProcessManager {
  /** What the app and its launcher print. */
  public readonly appLogs: LogBuffer;
  /** Compiler output, kept apart so a long build cannot push out app lines. */
  public readonly buildLogs = new LogBuffer(2_000);
  /** The first crash line since the last app launch. */
  public crash?: string;
  private activePrgPath?: string;
  private currentDeviceId?: string;
  private activeProcess: ChildProcess | null = null;
  private testProcess: ChildProcess | null = null;
  /** Every SDK tool still running, so none outlives the server. */
  private readonly children = new Set<ChildProcess>();
  private starting: Promise<unknown> = Promise.resolve();

  constructor(maxBufferSize = 10_000) {
    this.appLogs = new LogBuffer(maxBufferSize);
  }

  /** Adds text to the app log, one entry per line. */
  public appendLog(source: string, text: string): void {
    this.appLogs.add(source, text);
  }

  /** The newest `lines` app log lines (default all), formatted. `clear` empties the log afterwards. */
  public getLogs(options?: GetLogsOptions): string[] {
    const result = this.appLogs.read({ lines: options?.lines }).entries.map(formatLogEntry);
    if (options?.clear) this.clearLogs();
    return result;
  }

  public clearLogs(): void {
    this.appLogs.clear();
  }

  /** The app started last by this server, and whether its launcher is still running. */
  public get activeApp(): ActiveApp {
    const app = this.activePrgPath === undefined ? {} : { prgPath: this.activePrgPath, deviceId: this.currentDeviceId };
    return { running: this.isAppRunning(), ...app, ...(this.crash ? { crash: this.crash } : {}) };
  }

  /**
   * Returns the most recently pushed device ID.
   */
  public getCurrentDeviceId(): string | undefined {
    return this.currentDeviceId;
  }

  /**
   * Returns whether an app process is currently active.
   */
  public isAppRunning(): boolean {
    return isRunning(this.activeProcess);
  }

  /** Whether an app or unit-test launcher is running. */
  public isBusy(): boolean {
    return isRunning(this.activeProcess) || isRunning(this.testProcess);
  }

  /**
   * Returns the active child process if any.
   */
  public getActiveProcess(): ChildProcess | null {
    return this.activeProcess;
  }

  private start(tool: string, args: string[], options?: { cwd?: string }): ChildProcess {
    const child = spawnSdkTool(tool, args, options);
    this.children.add(child);
    const forget = () => this.children.delete(child);
    child.once("close", forget);
    child.once("error", forget);
    return child;
  }

  /** Copies a tool's output into a log line by line. Returns the lines still being written. */
  private follow(child: ChildProcess, log: LogBuffer, onLine?: (source: "stdout" | "stderr", line: string) => void): () => Array<["stdout" | "stderr", string]> {
    const streams = (["stdout", "stderr"] as const).map((source) => {
      const decoder = new LineDecoder();
      const take = (lines: string[]) => {
        for (const line of lines) {
          log.add(source, line);
          onLine?.(source, line.trimEnd());
        }
      };
      child[source]?.on("data", (chunk: Buffer) => take(decoder.push(chunk)));
      child[source]?.once("end", () => take(decoder.flush()));
      return { source, decoder };
    });
    return () => streams.map(({ source, decoder }) => [source, decoder.pending.trimEnd()]);
  }

  /** Ends every running SDK tool at once. For process exit; use stopActiveApp() otherwise. */
  public dispose(): void {
    for (const child of this.children) killTreeSync(child);
    this.children.clear();
  }

  /**
   * Checks whether the Connect IQ simulator TCP port (default 1234) is open and accepting connections.
   */
  public isSimulatorPortOpen(
    port = 1234,
    host = "127.0.0.1",
    timeoutMs = 800
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      let settled = false;

      const cleanup = (isOpen: boolean) => {
        if (!settled) {
          settled = true;
          socket.removeAllListeners();
          socket.destroy();
          resolve(isOpen);
        }
      };

      socket.setTimeout(timeoutMs);
      socket.once("connect", () => cleanup(true));
      socket.once("timeout", () => cleanup(false));
      socket.once("error", () => cleanup(false));
      socket.once("close", () => cleanup(false));

      try {
        socket.connect(port, host);
      } catch {
        cleanup(false);
      }
    });
  }

  /**
   * Launches ConnectIQ.app if not already running and waits for TCP port 1234 to be ready.
   */
  public async launchSimulatorApp(
    sdkPaths: GarminSdkPaths,
    waitTimeoutMs = 15000
  ): Promise<{ started: boolean; portOpen: boolean }> {
    const alreadyOpen = await this.isSimulatorPortOpen(1234);
    if (alreadyOpen) {
      this.appendLog("system", "ConnectIQ simulator is already running on port 1234.");
      return { started: true, portOpen: true };
    }

    this.appendLog("system", `Launching ConnectIQ simulator from ${sdkPaths.simulatorAppPath}...`);

    try {
      if (process.platform === "win32") {
        const child = spawn(sdkPaths.simulatorAppPath, [], { detached: true, stdio: "ignore" });
        await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        child.unref();
      } else {
      await new Promise<void>((resolve, reject) => {
        execFile("open", ["-a", sdkPaths.simulatorAppPath], (err) => {
          if (err) {
            this.appendLog("system", `Failed to run open -a: ${err.message}`);
            reject(err);
          } else {
            resolve();
          }
        });
      });
      }
    } catch (err: any) {
      this.appendLog("stderr", `Could not launch simulator application: ${err?.message || err}`);
      return { started: false, portOpen: false };
    }

    const startTime = Date.now();
    const pollIntervalMs = 400;

    while (Date.now() - startTime < waitTimeoutMs) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const isOpen = await this.isSimulatorPortOpen(1234);
      if (isOpen) {
        this.appendLog("system", "ConnectIQ simulator port 1234 is ready.");
        return { started: true, portOpen: true };
      }
    }

    this.appendLog("system", `ConnectIQ simulator did not open port 1234 within ${waitTimeoutMs}ms.`);
    return { started: true, portOpen: false };
  }

  /**
   * Resolves developer key by searching:
   * 1. Explicitly provided developerKeyPath
   * 2. projectDir (developer_key.der, developer_key, developer_key.pem, key.der)
   * 3. sdkmanager-config.ini in connectIqRoot or standard macOS path
   * 4. connectIqRoot (developer_key.der, developer_key)
   * 5. User home directory (~/.garmin/developer_key.der, ~/developer_key.der)
   */
  public async resolveDeveloperKey(
    customKeyPath?: string,
    projectDir?: string,
    connectIqRoot?: string
  ): Promise<string | undefined> {
    if (customKeyPath) {
      const resolved = projectDir && !path.isAbsolute(customKeyPath)
        ? path.resolve(projectDir, customKeyPath)
        : path.resolve(customKeyPath);
      if (fs.existsSync(resolved)) {
        return resolved;
      }
      return customKeyPath;
    }

    // Check projectDir
    if (projectDir) {
      const candidates = [
        path.join(projectDir, "developer_key.der"),
        path.join(projectDir, "developer_key"),
        path.join(projectDir, "developer_key.pem"),
        path.join(projectDir, "key.der"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }

    const shared = process.env.GARMIN_DEVELOPER_KEY;
    if (shared) {
      if (!fs.existsSync(shared)) throw new Error(`GARMIN_DEVELOPER_KEY names "${shared}", which does not exist.`);
      return path.resolve(shared);
    }

    // Check sdkmanager-config.ini
    const configDirs = [
      connectIqRoot,
      path.join(os.homedir(), "Library", "Application Support", "Garmin", "ConnectIQ"),
    ].filter(Boolean) as string[];

    for (const dir of configDirs) {
      const configPath = path.join(dir, "sdkmanager-config.ini");
      if (fs.existsSync(configPath)) {
        try {
          const content = await fs.promises.readFile(configPath, "utf-8");
          const lines = content.split(/\r?\n/);
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith("#") || trimmed.startsWith("[")) continue;
            const match = trimmed.match(/^(?:developer[-_]?key|key|signing[-_]?key)\s*=\s*(.*)$/i);
            if (match && match[1]) {
              const cleaned = match[1].trim().replace(/^["']|["']$/g, "");
              if (cleaned && fs.existsSync(cleaned)) {
                return cleaned;
              }
            }
          }
        } catch {
          // Ignore read error
        }
      }
    }

    // Check connectIqRoot
    for (const dir of configDirs) {
      const candidates = [
        path.join(dir, "developer_key.der"),
        path.join(dir, "developer_key"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }

    // Check ~/.garmin or ~/
    const homeCandidates = [
      path.join(os.homedir(), ".garmin", "developer_key.der"),
      path.join(os.homedir(), "developer_key.der"),
    ];
    for (const candidate of homeCandidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return undefined;
  }

  /**
   * Helper to construct arguments for monkeyc.
   */
  public buildMonkeyCArgs(options: {
    deviceId: string;
    jungleFile: string;
    outputPrgPath: string;
    developerKeyPath?: string;
    extraArgs?: string[];
  }): string[] {
    const args: string[] = [
      "-d", options.deviceId,
      "-f", options.jungleFile,
      "-o", options.outputPrgPath,
    ];
    if (options.developerKeyPath) {
      args.push("-y", options.developerKeyPath);
    }
    args.push("-w");
    if (options.extraArgs && options.extraArgs.length > 0) {
      args.push(...options.extraArgs);
    }
    return args;
  }

  /**
   * Builds a Monkey C project using `monkeyc`.
   */
  public async buildMonkeyCProject(
    sdkPaths: GarminSdkPaths,
    options: BuildProjectOptions
  ): Promise<BuildResult> {
    const jungleFile = options.jungleFile ?? path.join(options.projectDir, "monkey.jungle");
    const outputPrgPath = options.outputPrgPath ?? path.join(options.projectDir, "bin", "app.prg");
    const devKey = await this.resolveDeveloperKey(
      options.developerKeyPath,
      options.projectDir,
      sdkPaths.connectIqRoot
    );

    await fs.promises.mkdir(path.dirname(outputPrgPath), { recursive: true });

    const args = this.buildMonkeyCArgs({
      deviceId: options.deviceId,
      jungleFile,
      outputPrgPath,
      developerKeyPath: devKey,
      extraArgs: options.extraArgs,
    });

    this.buildLogs.add("system", `Compiling project: ${sdkPaths.monkeycPath} ${args.join(" ")}`);

    return new Promise<BuildResult>((resolve) => {
      const child = this.start(sdkPaths.monkeycPath, args, {
        cwd: options.projectDir,
      });

      this.follow(child, this.buildLogs);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.on("error", (err: Error) => {
        const errorMsg = `Error executing monkeyc: ${err.message}`;
        this.buildLogs.add("stderr", errorMsg);
        resolve({
          success: false,
          exitCode: 1,
          outputPrgPath,
          stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
          stderr: Buffer.concat(stderrChunks).toString("utf-8") + "\n" + errorMsg,
        });
      });

      child.on("close", (code: number | null) => {
        const exitCode = code ?? -1;
        const stdoutStr = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderrStr = Buffer.concat(stderrChunks).toString("utf-8");
        const success = exitCode === 0;

        if (success) {
          this.buildLogs.add("system", `monkeyc build succeeded: ${outputPrgPath}`);
        } else {
          this.buildLogs.add("system", `monkeyc build failed with exit code ${exitCode}`);
        }

        resolve({
          success,
          exitCode,
          outputPrgPath,
          stdout: stdoutStr,
          stderr: stderrStr,
        });
      });
    });
  }

  /**
   * Helper to construct arguments for monkeydo.
   */
  public buildMonkeyDoArgs(
    prgPath: string,
    deviceId: string,
    options?: { test?: boolean; testName?: string }
  ): string[] {
    const args = [prgPath, deviceId];
    if (options?.test) {
      args.push("-t");
      if (options.testName) {
        args.push(options.testName);
      }
    }
    return args;
  }

  /**
   * Runs an app in the Connect IQ simulator via `monkeydo`.
   * Kills any previously running monkeydo process before starting a new one.
   * Streams stdout and stderr lines into the log ring buffer.
   * Waits until deviceStarted / appStarted is detected or waitMs elapses.
   * Launches happen one after another: two at once would leave a launcher nobody tracks.
   */
  public runAppInSimulator(
    sdkPaths: GarminSdkPaths,
    options: RunAppOptions
  ): Promise<RunAppResult> {
    const result = this.starting.then(() => this.launchApp(sdkPaths, options));
    this.starting = result.catch(() => {});
    return result;
  }

  private async launchApp(
    sdkPaths: GarminSdkPaths,
    options: RunAppOptions
  ): Promise<RunAppResult> {
    await this.stopActiveApp();

    this.currentDeviceId = options.deviceId;
    this.crash = undefined;
    const waitMs = options.waitMs ?? 2500;

    if (!fs.existsSync(options.prgPath)) {
      const err = `Executable .prg file not found at ${options.prgPath}`;
      this.appendLog("stderr", err);
      return {
        launched: false,
        activeDeviceId: options.deviceId,
        initialLogs: [err],
      };
    }

    const args = this.buildMonkeyDoArgs(options.prgPath, options.deviceId);
    this.appendLog("system", `Running app with monkeydo: ${sdkPaths.monkeydoPath} ${args.join(" ")}`);

    return new Promise<RunAppResult>((resolve) => {
      let settled = false;
      const initialLogs: string[] = [];
      // monkeydo consumes its deviceStarted/appStarted protocol messages internally and
      // normally prints nothing, so a marker alone cannot decide success.
      const triggerRegex = /deviceStarted|appStarted/i;
      const fatalRegex = /Unable to connect to simulator|Unable to launch|not properly signed|Encountered an app crash|Unable to find given PRG|Invalid PRG file|MonkeyDoDeuxException|Unhandled Exception/i;
      let fatal: string | undefined;

      const child = this.start(sdkPaths.monkeydoPath, args);
      this.activeProcess = child;
      this.activePrgPath = options.prgPath;

      const finish = (launched: boolean, startupConfirmed = false) => {
        if (!settled) {
          settled = true;
          if (waitTimer) {
            clearTimeout(waitTimer);
          }
          resolve({
            launched,
            startupConfirmed,
            activeDeviceId: options.deviceId,
            initialLogs: [...initialLogs],
            fatalError: fatal,
          });
        }
      };

      const stopChild = () => {
        if (this.activeProcess === child) this.activeProcess = null;
        void killTree(child);
      };

      const conclude = (seen: boolean) => {
        if (settled) return;
        // A last line without a line break counts too.
        for (const [source, line] of unfinished()) judge(source, line);
        if (settled) return;
        // Alive means the OS process has not exited; `killed` only tracks our own kill.
        const alive = this.activeProcess === child && child.exitCode === null && child.signalCode === null;
        this.appendLog("system", alive
          ? seen ? "App is on screen." : `App startup inferred after ${waitMs}ms (process alive, no fatal output).`
          : `App failed to start within ${waitMs}ms.`);
        finish(alive, alive && seen);
      };
      const waitTimer = setTimeout(() => conclude(false), waitMs);

      const judge = (source: "stdout" | "stderr", line: string) => {
        if (!line) return;
        // Crashes matter long after startup; the rest only decides whether the app launched.
        if (this.activeProcess === child && CRASH.test(line)) this.crash ??= line;
        if (settled) return;
        initialLogs.push(`[${source}] ${line}`);
        if (fatalRegex.test(line)) {
          fatal = line;
          this.appendLog("stderr", `Fatal launcher output: ${line}`);
          stopChild();
          finish(false);
        } else if (triggerRegex.test(line)) {
          this.appendLog("system", `Startup trigger detected: "${line}"`);
          finish(true, true);
        }
      };
      const unfinished = this.follow(child, this.appLogs, judge);
      options.appeared?.(() => settled).then((seen) => { if (seen) conclude(true); }, () => {});

      child.on("error", (err: Error) => {
        const errorMsg = `Failed to spawn monkeydo: ${err.message}`;
        this.appendLog("stderr", errorMsg);
        initialLogs.push(`[error] ${errorMsg}`);
        if (this.activeProcess === child) {
          this.activeProcess = null;
        }
        finish(false);
      });

      child.on("close", (code: number | null) => {
        if (this.activeProcess === child) {
          this.activeProcess = null;
        }
        this.appendLog("system", `monkeydo process exited with code ${code}`);
        if (!settled) {
          finish(false); // A launcher exit, even zero, is not proof of app startup.
        }
      });
    });
  }

  /**
   * Ends the app's launcher and any running unit tests, including everything they started.
   */
  public async stopActiveApp(): Promise<{ stopped: boolean }> {
    this.activePrgPath = undefined;
    const running = [this.activeProcess, this.testProcess].filter((child) => child !== null);
    this.activeProcess = null;
    this.testProcess = null;
    if (!running.length) return { stopped: false };
    await Promise.all(running.map((child) => killTree(child)));
    this.appendLog("system", "Active app session stopped.");
    return { stopped: true };
  }

  /**
   * Runs unit tests on a compiled PRG using `monkeydo -t [testName]`.
   * Waits for completion up to `timeoutMs` (default 30000ms) and parses pass/fail results.
   */
  public async runUnitTests(
    sdkPaths: GarminSdkPaths,
    options: RunUnitTestsOptions
  ): Promise<RunUnitTestsResult> {
    const timeoutMs = options.timeoutMs ?? 30000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error("timeoutMs must be a positive finite number.");
    }
    const args = this.buildMonkeyDoArgs(options.prgPath, options.deviceId, {
      test: true,
      testName: options.testName,
    });

    // The simulator serves one launcher at a time.
    await this.stopActiveApp();
    this.appendLog("system", `Running unit tests: ${sdkPaths.monkeydoPath} ${args.join(" ")}`);

    return new Promise<RunUnitTestsResult>((resolve) => {
      let settled = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const child = this.start(sdkPaths.monkeydoPath, args);

      this.testProcess = child;
      this.follow(child, this.appLogs);

      const finish = (result: RunUnitTestsResult) => {
        if (!settled) {
          settled = true;
          if (this.testProcess === child) this.testProcess = null;
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
          }
          resolve(result);
        }
      };

      const timeoutTimer = setTimeout(() => {
        this.appendLog("system", `Unit tests timed out after ${timeoutMs}ms.`);
        const ended = killTree(child, 0);
        const currentOutput = [Buffer.concat(stdoutChunks), Buffer.concat(stderrChunks)]
          .map((buffer) => buffer.toString("utf-8")).filter(Boolean).join("\n");
        settled = true;
        if (this.testProcess === child) this.testProcess = null;
        void ended.then(() => resolve({
          passed: false,
          exitCode: -1,
          output: currentOutput + `\n[TEST TIMEOUT: Exceeded ${timeoutMs}ms]`,
          summary: parseUnitTestOutput(currentOutput),
          timedOut: true,
        }));
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.on("error", (err: Error) => {
        const errorMsg = `Failed to spawn test runner: ${err.message}`;
        this.appendLog("stderr", errorMsg);
        finish({
          passed: false,
          exitCode: 1,
          output: errorMsg,
          summary: parseUnitTestOutput(errorMsg),
        });
      });

      child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        const exitCode = code ?? -1;
        const stdoutStr = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderrStr = Buffer.concat(stderrChunks).toString("utf-8");
        const combinedOutput = [stdoutStr, stderrStr].filter(Boolean).join("\n");

        const summary = parseUnitTestOutput(combinedOutput);
        const fatalRunnerOutput = /Encountered an app crash|Unable to communicate with the simulator|Unable to launch|MonkeyDoDeuxException/i.test(combinedOutput);
        // SDK 9.3.0's monkeydo wrapper exits 1 even on a complete PASSED summary.
        // Accept only that specific quirk; any other status or fatal output fails.
        const exitAcceptable = exitCode === 0 || exitCode === 1;
        const passed = !signal && exitAcceptable && !fatalRunnerOutput && summary.complete &&
          summary.executed > 0 && summary.failed === 0 && summary.errors === 0;
        const exitCodeWarning = passed && exitCode !== 0
          ? `SDK runner exited ${exitCode} despite a complete PASSED summary.` : undefined;

        this.appendLog(
          "system",
          `Unit tests completed with exitCode=${exitCode}, passed=${passed}`
        );

        finish({
          passed,
          exitCode,
          output: combinedOutput,
          summary,
          signal,
          exitCodeWarning,
        });
      });
    });
  }
}

export const processManager = new SimulatorProcessManager();
export function getProcessManager(): SimulatorProcessManager {
  return processManager;
}
