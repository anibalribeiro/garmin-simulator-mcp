import { formatLogEntry, type LogBuffer } from "../simulator/log-buffer.js";
import { processManager } from "../simulator/process-manager.js";
import { waitForSettledScreen } from "../simulator/settle.js";
import { textResult, type Stopped, type ToolResult } from "./define.js";
import { frameContent, openWatch } from "./shared.js";

export interface WaitForArgs {
  for: "log" | "screen_change" | "screen_stable";
  text?: string;
  after?: number;
  timeout_ms?: number;
  device_id?: string;
}

/** Longer than after an input, so a hand that moves in small steps is not taken for a still screen. */
const STABLE_MS = 500;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Tool handler: wait_for */
export async function handleWaitFor(
  args: WaitForArgs,
  { log = processManager.appLogs, open = openWatch, stopped = () => undefined }: { log?: LogBuffer; open?: typeof openWatch; stopped?: Stopped } = {}
): Promise<ToolResult> {
  const started = performance.now();
  const timeout = args.timeout_ms ?? 10_000;
  const waited = () => Math.round(performance.now() - started);
  try {
    if (args.for === "log") {
      if (!args.text) return textResult("Pass text: the log text to wait for.", true);
      // Without a cursor only new lines count, or a line from an earlier step would end the wait at once.
      const after = args.after ?? log.cursor;
      const earlier = args.after === undefined ? log.read({ contains: args.text, lines: 1 }).entries[0] : undefined;
      for (;;) {
        const [line] = log.read({ after, contains: args.text }).entries;
        if (line) return textResult(JSON.stringify({ matched: true, waitedMs: waited(), line: formatLogEntry(line), cursor: line.id }));
        if (stopped()) throw new Error(`Stopped: ${stopped()}`);
        if (waited() >= timeout) break;
        await sleep(Math.min(50, timeout));
      }
      return textResult(JSON.stringify({
        matched: false, waitedMs: waited(), cursor: log.cursor,
        note: earlier && `The text was logged before this call (${formatLogEntry(earlier)}). To accept that line, pass after: ${earlier.id - 1}.`,
      }), true);
    }

    const watch = await open(args.device_id);
    let matched: boolean, frame: Buffer;
    if (args.for === "screen_stable") {
      ({ settled: matched, frame } = await waitForSettledScreen(() => watch.pixels(), { minMs: 0, maxMs: timeout, quietMs: STABLE_MS, stopped }));
    } else {
      const first = await watch.pixels();
      do {
        await sleep(30);
        frame = await watch.pixels();
        matched = !frame.equals(first);
      } while (!matched && waited() < timeout && !stopped());
    }
    if (!matched && stopped()) throw new Error(`Stopped: ${stopped()}`);
    const waitedMs = waited();
    const result = textResult(JSON.stringify({ matched, waitedMs }), !matched);
    result.content.push(...await frameContent(watch, frame));
    return result;
  } catch (error) {
    return textResult(`Failed to wait: ${error instanceof Error ? error.message : error}`, true);
  }
}
