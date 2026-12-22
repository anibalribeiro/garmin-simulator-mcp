import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { locateGarminSdk } from "../config/sdk-locator.js";
import { parseDeviceProfile } from "../metadata/device-parser.js";
import { parseDiagnostics, type Diagnostic } from "../simulator/diagnostics.js";
import { processManager } from "../simulator/process-manager.js";
import { waitForSettledScreen } from "../simulator/settle.js";
import { TAKEN_OVER, textResult, type Stopped, type ToolResult } from "./define.js";
import { handleRunApp, stopApp } from "./lifecycle.js";
import { checkSteps, createArtifactDir, runScenario, type ScenarioReport, type ScenarioStep, type StepTool } from "./scenario.js";
import { getActiveDeviceId, openWatch, pngFromPixels, setActiveDeviceId } from "./shared.js";
import { handleMemoryUsage, type MemoryUse } from "./watchface.js";

export interface DeviceResult {
  deviceId: string;
  built: boolean;
  launched: boolean;
  passed: boolean;
  crash?: string;
  memory?: MemoryUse;
  screenshotPath?: string;
  /** The scenario's report, when steps were given. */
  reportPath?: string;
  diagnostics?: Diagnostic[];
  note?: string;
  error?: string;
}

export interface DevicesInput {
  project_dir: string;
  device_ids: string[];
  steps?: ScenarioStep[];
  jungle_file?: string;
  developer_key_path?: string;
}

/** What a run needs from the compiler and the simulator. */
export interface DeviceDeps {
  directory: string;
  /** Throws if there is no such watch. */
  check(deviceId: string): void;
  build(deviceId: string, prgPath: string): Promise<{ success: boolean; output: string }>;
  run(deviceId: string, prgPath: string): Promise<{ launched: boolean; note?: string; error?: string }>;
  scenario(steps: ScenarioStep[], directory: string): Promise<ScenarioReport>;
  /** The screen once it settled, or as it was when waiting for that ended. */
  capture(deviceId: string): Promise<{ png: Buffer; settled: boolean }>;
  memory(): Promise<MemoryUse>;
  crash(): string | undefined;
  stopped?: Stopped;
}

const BUILDS_AT_ONCE = 2;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Pictures differ from watch to watch, so their paths can hold the watch's name. They start from the project. */
const forDevice = (steps: ScenarioStep[], deviceId: string, projectDir: string) => steps.map((step) => ({
  ...step,
  ...Object.fromEntries(["baseline_path", "save_path"].filter((key) => typeof step[key] === "string").map((key) => {
    const file = (step[key] as string).replaceAll("{device}", deviceId);
    return [key, path.isAbsolute(file) ? file : path.resolve(projectDir, file)];
  })),
}));

/** Builds a project for several watches, runs it on each, and puts their screens side by side. */
export async function testOnDevices(input: DevicesInput, deps: DeviceDeps): Promise<{ passed: boolean; results: DeviceResult[]; contactSheetPath: string }> {
  const stopped = deps.stopped ?? (() => undefined);
  const deviceIds = [...new Set(input.device_ids)];
  deviceIds.forEach((deviceId) => deps.check(deviceId));

  // The next watch builds while one runs.
  const free = Array.from({ length: BUILDS_AT_ONCE }, () => Promise.resolve<unknown>(undefined));
  const builds = deviceIds.map((deviceId, i) => {
    const prgPath = path.join(deps.directory, deviceId, "app.prg");
    const build = free[i % BUILDS_AT_ONCE].then(() => stopped() ? { success: false, output: "" } : deps.build(deviceId, prgPath)).catch((error) => ({ success: false, output: messageOf(error) }));
    free[i % BUILDS_AT_ONCE] = build;
    return { deviceId, prgPath, build };
  });

  const active = getActiveDeviceId();
  const results: DeviceResult[] = [];
  try {
    for (const { deviceId, prgPath, build } of builds) {
      const result: DeviceResult = { deviceId, built: false, launched: false, passed: false };
      const addNote = (...notes: Array<string | undefined>) => { result.note = [result.note, ...notes].filter(Boolean).join(" ") || undefined; };
      results.push(result);
      const { success, output } = await build;
      const reason = stopped();
      if (reason) {
        result.error = `Not tested: ${reason}`;
        continue;
      }
      if (!success) {
        result.diagnostics = parseDiagnostics(output).filter(({ severity }) => severity === "error");
        if (!result.diagnostics.length) result.error = output.trim().slice(-2000) || "The build failed without a message.";
        continue;
      }
      result.built = true;
      try {
        const { launched, note, error } = await deps.run(deviceId, prgPath);
        Object.assign(result, { launched, note, error });
        if (launched) {
          const folder = path.join(deps.directory, deviceId);
          await fs.mkdir(folder, { recursive: true });
          if (input.steps?.length) {
            const report = await deps.scenario(forDevice(input.steps, deviceId, input.project_dir), folder);
            result.reportPath = report.reportPath;
            const failed = report.steps.find((step) => !step.passed);
            if (failed) result.error = `Step ${failed.index} (${failed.action}): ${failed.error}`;
            addNote(...report.steps.filter((step) => step.note).map((step) => `Step ${step.index} (${step.action}): ${step.note}`));
          }
          const screenshotPath = path.join(folder, "screen.png");
          const { png, settled } = await deps.capture(deviceId);
          await fs.writeFile(screenshotPath, png);
          result.screenshotPath = screenshotPath;
          if (!settled) addNote("The screen was still changing.");
          await deps.memory().then((memory) => { result.memory = memory; },
            (reason) => addNote(`Memory was not read: ${messageOf(reason)}`));
        }
      } catch (error) {
        result.error ??= messageOf(error);
      }
      // What was seen while it was being stopped proves nothing.
      if (stopped()) result.error ??= `Stopped: ${stopped()}`;
      result.crash = deps.crash();
      result.passed = result.launched && !result.crash && !result.error;
    }
  } finally {
    // A failure above must not leave a compiler writing into the folder.
    await Promise.all(builds.map(({ build }) => build));
    setActiveDeviceId(active);
  }

  const contactSheetPath = path.join(deps.directory, "contact-sheet.png");
  await fs.writeFile(contactSheetPath, await contactSheet(results));
  return { passed: results.every((result) => result.passed), results, contactSheetPath };
}

const TILE = { width: 240, height: 284, picture: 216, edge: 4 };
const COLUMNS = 5;

/** One labelled tile per watch, with a green edge if it passed and a red one if not. */
async function contactSheet(results: DeviceResult[]): Promise<Buffer> {
  const columns = Math.min(COLUMNS, results.length), rows = Math.ceil(results.length / columns);
  const tiles = results.map((result, i) => ({ result, left: (i % columns) * TILE.width, top: Math.floor(i / columns) * TILE.height }));
  const pictures = await Promise.all(tiles.filter(({ result }) => result.screenshotPath).map(async ({ result, left, top }) => ({
    input: await sharp(result.screenshotPath).resize(TILE.picture, TILE.picture, { fit: "contain", background: "#202020" }).png().toBuffer(),
    left: left + (TILE.width - TILE.picture) / 2, top: top + 12,
  })));
  const labels = tiles.map(({ result, left, top }) => {
    const state = result.passed ? "passed" : !result.built ? "build failed" : !result.launched ? "did not launch" : result.crash ? "crashed" : "failed";
    const middle = left + TILE.width / 2;
    return `<rect x="${left + 4}" y="${top + 4}" width="${TILE.width - 8}" height="${TILE.height - 8}" fill="none" stroke="${result.passed ? "#2e9e4f" : "#d33a3a"}" stroke-width="${TILE.edge}"/>` +
      `<text x="${middle}" y="${top + 250}" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#ffffff">${result.deviceId}</text>` +
      `<text x="${middle}" y="${top + 268}" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#d0d0d0">${state}</text>`;
  });
  const width = columns * TILE.width, height = rows * TILE.height;
  return sharp({ create: { width, height, channels: 3, background: "#202020" } })
    .composite([...pictures, { input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${labels.join("")}</svg>`) }])
    .png().toBuffer();
}

/** Tool handler: test_on_devices */
export async function handleTestOnDevices(
  args: DevicesInput,
  { tools, root, stopped = () => undefined, simulatorRunning = () => processManager.isSimulatorPortOpen() }: {
    tools: Map<string, StepTool>; root?: string; stopped?: Stopped; simulatorRunning?: () => Promise<boolean>;
  }
): Promise<ToolResult> {
  try {
    const projectDir = path.resolve(args.project_dir);
    args.device_ids.forEach((deviceId) => parseDeviceProfile(deviceId));
    const steps = checkSteps(args.steps ?? [], tools);
    if (!await simulatorRunning()) throw new Error("The simulator is not running. Call launch_simulator first.");

    const execute = async (action: string, input: object, ending: Stopped) => {
      const tool = tools.get(action);
      if (!tool) throw new Error(`${action} is not available.`);
      return tool.handler(input, ending);
    };
    const jsonOf = (result: ToolResult) => {
      const text = (result.content[0] as { text: string }).text;
      if (!text.startsWith("{")) throw new Error(text);
      return JSON.parse(text);
    };
    const inProject = (file?: string) => file ? path.resolve(projectDir, file) : undefined;
    const sdk = locateGarminSdk();
    const directory = await createArtifactDir("devices", root);
    const summary = await testOnDevices({ ...args, project_dir: projectDir, steps }, {
      directory,
      check: (deviceId) => { parseDeviceProfile(deviceId); },
      build: async (deviceId, outputPrgPath) => {
        const { success, stdout, stderr } = await processManager.buildMonkeyCProject(sdk, {
          projectDir, deviceId, outputPrgPath, jungleFile: inProject(args.jungle_file), developerKeyPath: inProject(args.developer_key_path),
        });
        return { success, output: `${stderr}\n${stdout}` };
      },
      run: async (deviceId, prgPath) => {
        const { launched, note, fatalError, initialLogs } = jsonOf(await handleRunApp({ prg_path: prgPath, device_id: deviceId, capture_after: false }));
        return { launched, note, error: launched ? undefined : fatalError ?? (initialLogs.at(-1) || "The app did not start.") };
      },
      scenario: (list, folder) => runScenario({ name: path.basename(folder), steps: list }, { directory: folder, logs: processManager.appLogs, execute, stopped }),
      capture: async (deviceId) => {
        const watch = await openWatch(deviceId);
        if (watch.deviceId !== deviceId) throw new Error(`The simulator shows ${watch.deviceId}, not ${deviceId}.`);
        const { frame, settled } = await waitForSettledScreen(() => watch.pixels());
        return { png: await pngFromPixels(frame, watch), settled };
      },
      memory: async () => jsonOf(await handleMemoryUsage()),
      crash: () => processManager.crash,
      stopped,
    });
    // Closing the app would now close the other session's.
    if (stopped() === TAKEN_OVER) await processManager.stopActiveApp();
    else await stopApp();
    const result = textResult(JSON.stringify(summary), !summary.passed);
    result.content.push({ type: "image", data: await fs.readFile(summary.contactSheetPath, "base64"), mimeType: "image/png" });
    return result;
  } catch (error) {
    return textResult(`Failed to test on several watches: ${messageOf(error)}`, true);
  }
}
