import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { formatLogEntry, type LogBuffer } from "../simulator/log-buffer.js";
import { sleep } from "../simulator/dialogs.js";
import { CRASH, processManager } from "../simulator/process-manager.js";
import { textResult, waitMs, type Stopped, type ToolResult } from "./define.js";

/** Tools a step can call, with the arguments that tool takes. */
export const TOOL_ACTIONS = [
  "press_button", "press_button_sequence", "send_key", "tap_screen", "swipe_screen", "hold_screen", "trigger_menu_action",
  "set_simulator_settings", "edit_simulator_dialog", "trigger_background_event",
  "check_always_on", "wait_for", "compare_screenshot", "get_screenshot",
] as const;
const contains = z.string().min(1);
/** Steps that exist only in scenarios. */
const OWN_ACTIONS = {
  wait: { ms: waitMs },
  assert_logs: { contains },
  assert_no_errors: {},
  assert_text: { contains },
  assert_memory_below: { kb: z.number().positive() },
};

export const scenarioStep = z.looseObject({ action: z.enum([...TOOL_ACTIONS, ...Object.keys(OWN_ACTIONS) as Array<keyof typeof OWN_ACTIONS>]) });
export type ScenarioStep = z.infer<typeof scenarioStep>;
export interface Scenario {
  name: string;
  steps: ScenarioStep[];
  timeout_ms?: number;
}

export interface StepReport {
  /** Counted from 1. */
  index: number;
  action: string;
  passed: boolean;
  durationMs: number;
  screenshot?: string;
  note?: string;
  error?: string;
}
export interface ScenarioReport {
  name: string;
  passed: boolean;
  failedStep?: number;
  durationMs: number;
  steps: StepReport[];
  reportPath: string;
}

export interface StepTool {
  schema: z.ZodRawShape;
  handler: (args: any, stopped: Stopped) => Promise<ToolResult>;
}

const textOf = (result: ToolResult) => result.content.map((item) => item.type === "text" ? item.text : "").filter(Boolean).join(" ");
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A new folder for one run's evidence, under GARMIN_ARTIFACT_DIR or the system's temporary folder. */
export async function createArtifactDir(kind: string, root = process.env.GARMIN_ARTIFACT_DIR || path.join(os.tmpdir(), "garmin-simulator-mcp")): Promise<string> {
  const directory = path.resolve(root, kind, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

/** Checks every step's arguments, so a typo in the last step shows before the first one runs. */
export function checkSteps(steps: ScenarioStep[], tools: Map<string, StepTool>): ScenarioStep[] {
  return steps.map(({ action, ...args }, i) => {
    const schema = action in OWN_ACTIONS ? OWN_ACTIONS[action as keyof typeof OWN_ACTIONS] : tools.get(action)?.schema;
    if (!schema) throw new Error(`Step ${i + 1} (${action}) is not available.`);
    const checked = z.strictObject(schema).safeParse(args);
    if (!checked.success) throw new Error(`Step ${i + 1} (${action}): ${z.prettifyError(checked.error)}`);
    return { action, ...checked.data };
  });
}

/** Steps that change nothing, so what the action before them caused still counts for a wait that follows. */
const isLook = (action: string) => action in OWN_ACTIONS || ["wait_for", "compare_screenshot", "get_screenshot"].includes(action);
const awaitsChange = (step: ScenarioStep) => step.action === "wait_for" && step.for === "screen_change";

const APP_ERROR = /Encountered an app crash|Unhandled Exception|^Error: /i;

/** Runs steps in order until one fails. Everything it saw is kept in `directory`. */
export async function runScenario(
  { name, steps, timeout_ms: timeout = 60_000 }: Scenario,
  { directory, logs, execute, stopped = () => undefined }: {
    directory: string; logs: LogBuffer; stopped?: Stopped; execute(action: string, args: object, ending: Stopped): Promise<ToolResult>;
  }
): Promise<ScenarioReport> {
  const started = performance.now();
  const remaining = () => timeout - (performance.now() - started);
  const ranOut = `The scenario's ${timeout} ms ran out.`;
  /** Tells tools that take long when to end. */
  const ending = () => stopped() ?? (remaining() <= 0 ? ranOut : undefined);
  const firstLine = logs.cursor;
  let actedAt = firstLine;
  let pictureBefore: string | undefined;
  const call = async (action: string, args: object) => {
    const result = await execute(action, args, ending);
    if (result.isError) throw new Error(textOf(result));
    return result;
  };

  const checkStopped = () => { const reason = stopped(); if (reason) throw new Error(`Stopped: ${reason}`); };
  const picture = async () => (await execute("get_screenshot", {}, ending).catch(() => undefined))?.content.find((item) => item.type === "image")?.data;

  /** Does one step. Throws if it fails. `following` are the steps after it. */
  const perform = async ({ action, ...args }: ScenarioStep, file: (suffix: string) => string, following: ScenarioStep[]): Promise<Pick<StepReport, "screenshot" | "note">> => {
    checkStopped();
    if (remaining() <= 0) throw new Error(ranOut);
    const seen = () => logs.read({ after: firstLine });
    switch (action) {
      case "wait": {
        const wanted = args.ms as number, allowed = remaining();
        const until = performance.now() + Math.min(wanted, allowed);
        for (let left = until - performance.now(); left > 0; left = until - performance.now()) {
          await sleep(Math.min(left, 100));
          checkStopped();
        }
        if (wanted > allowed) throw new Error(ranOut);
        return {};
      }
      case "assert_logs": {
        const wanted = args.contains as string;
        if (!logs.read({ after: firstLine, contains: wanted }).entries.length) throw new Error(`No log line since the scenario began contains "${wanted}".`);
        return {};
      }
      case "assert_no_errors": {
        const { entries, lost } = seen();
        const error = entries.find((entry) => APP_ERROR.test(entry.text));
        if (error) throw new Error(`The app logged an error: ${error.text}`);
        if (lost) throw new Error("Some log lines were lost, so errors cannot be ruled out.");
        return {};
      }
      case "assert_text": {
        const screenshot = file(action);
        await call("get_screenshot", { save_path: screenshot });
        const found = (JSON.parse(textOf(await call("recognize_image_text", { image_path: screenshot }))).lines as Array<{ text: string }>).map((line) => line.text);
        const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
        if (!plain(found.join(" ")).includes(plain(args.contains as string))) throw new Error(`The screen does not show "${args.contains}". Text found: ${found.join(" | ") || "none"}.`);
        return { screenshot };
      }
      case "assert_memory_below": {
        const { peakKb } = JSON.parse(textOf(await call("get_memory_usage", {})));
        if (!(peakKb < (args.kb as number))) throw new Error(`Peak memory is ${peakKb} kB, not below ${args.kb} kB.`);
        return {};
      }
    }

    let input: Record<string, unknown> = args;
    if (awaitsChange({ action, ...args }) && pictureBefore) {
      // The last action waited for the screen to settle, so its change is already over.
      const now = await picture(), before = pictureBefore;
      pictureBefore = undefined;
      if (now && now !== before) {
        const screenshot = file(action);
        await fs.writeFile(screenshot, Buffer.from(now, "base64"));
        return { screenshot };
      }
    }
    if (action === "wait_for") {
      // A line the last action already logged counts: it can come before this step begins.
      input = { after: args.for === "log" ? actedAt : undefined, ...args, timeout_ms: Math.max(1, Math.round(Math.min(args.timeout_ms as number ?? 10_000, remaining()))) };
    } else if (!isLook(action)) {
      const next = following.findIndex((step) => !isLook(step.action));
      pictureBefore = following.slice(0, next < 0 ? undefined : next).some(awaitsChange) ? await picture() : undefined;
      actedAt = logs.cursor;
    }
    const result = await call(action, input);
    const shown = result.content.find((item) => item.type === "image");
    let screenshot = args.save_path as string | undefined;
    if (shown && !screenshot) {
      screenshot = file(action);
      await fs.writeFile(screenshot, Buffer.from(shown.data, "base64"));
    }
    if (action === "check_always_on") {
      const text = result.content.find((item) => item.type === "text")!.text;
      const { supported, passed, reason } = JSON.parse(text);
      if (supported && passed !== true) throw new Error(text);
      if (!supported) return { screenshot, note: reason };
    }
    return { screenshot };
  };

  const reports: StepReport[] = [];
  for (const [i, step] of steps.entries()) {
    const index = i + 1, begun = performance.now();
    const file = (suffix: string) => path.join(directory, `${String(index).padStart(2, "0")}-${suffix}.png`);
    const report = { index, action: step.action };
    const durationMs = () => Math.round(performance.now() - begun);
    try {
      const evidence = await perform(step, file, steps.slice(index));
      const errors = logs.read({ after: firstLine }).entries.map((entry) => entry.text).filter((text) => APP_ERROR.test(text));
      if (errors.some((text) => CRASH.test(text))) throw new Error(`The app crashed: ${errors.join(" ")}`);
      if (remaining() <= 0) throw new Error(ranOut);
      reports.push({ ...report, passed: true, durationMs: durationMs(), ...evidence });
    } catch (error) {
      const took = durationMs(), screenshot = file("failed");
      const shown = !stopped() && await call("get_screenshot", { save_path: screenshot }).then(() => true, () => false);
      reports.push({ ...report, passed: false, durationMs: took, ...(shown ? { screenshot } : {}), error: messageOf(error) });
      break;
    }
  }

  const failed = reports.find((step) => !step.passed);
  const report: ScenarioReport = {
    name, passed: !failed, failedStep: failed?.index, durationMs: Math.round(performance.now() - started),
    steps: reports, reportPath: path.join(directory, "report.json"),
  };
  await fs.writeFile(path.join(directory, "app.log"), logs.read({ after: firstLine }).entries.map((entry) => formatLogEntry(entry) + "\n").join(""));
  await fs.writeFile(report.reportPath, JSON.stringify(report, null, 2) + "\n");
  return report;
}

/** Tool handler: run_test_scenario */
export async function handleRunScenario(
  args: Scenario,
  { tools, logs = processManager.appLogs, root, stopped = () => undefined }: { tools: Map<string, StepTool>; logs?: LogBuffer; root?: string; stopped?: Stopped }
): Promise<ToolResult> {
  try {
    const steps = checkSteps(args.steps, tools);
    const report = await runScenario({ ...args, steps }, {
      directory: await createArtifactDir("scenarios", root), logs, stopped,
      execute: async (action, input, ending) => {
        const tool = tools.get(action);
        if (!tool) throw new Error(`${action} is not available.`);
        return tool.handler(input, ending);
      },
    });
    const result = textResult(JSON.stringify(report), !report.passed);
    const picture = report.steps.find((step) => !step.passed)?.screenshot;
    const data = picture && await fs.readFile(picture, "base64").catch(() => undefined);
    if (data) result.content.push({ type: "image", data, mimeType: "image/png" });
    return result;
  } catch (error) {
    return textResult(`Failed to run the scenario: ${messageOf(error)}`, true);
  }
}
