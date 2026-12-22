import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ActionQueue, type Stopped } from "../simulator/action-queue.js";
import { SessionLock, type LockInfo } from "../simulator/session-lock.js";
import type { McpToolContent } from "./shared.js";

// Shared limits, so no call can hold the mouse down or block the simulator for minutes.
export const holdMs = z.number().int().min(1).max(10_000);
export const waitMs = z.number().int().min(0).max(30_000);
export const timeoutMs = z.number().int().min(1).max(120_000);

/**
 * - `read` changes nothing in the simulator, so it always runs, at once.
 * - `simulator` drives it: one at a time, and only for the session that holds it.
 * - `interrupt` needs the session but not its turn, so it can stop what is running.
 */
export type ToolMode = "read" | "simulator" | "interrupt";

export type { Stopped };
export const TAKEN_OVER = "Another session took over the simulator.";
const CANCELLED = "The client cancelled the call.";

export type ToolResult = {
  content: McpToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Which session drives the simulator, and its actions in order. */
export interface Session {
  lock: SessionLock;
  queue: ActionQueue;
}

export const defaultSession: Session = { lock: new SessionLock(), queue: new ActionQueue() };

export const textResult = (text: string, isError = false): ToolResult =>
  ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });

export function refusal({ pid, project, lastUsed }: LockInfo): string {
  return `The simulator is in use by another session (pid ${pid}, ${project}), last active ${lastUsed}. ` +
    "Wait, or call launch_simulator with take_over: true.";
}

/** Registers a tool with the lock and the queue its mode calls for. */
export function defineTool<Schema extends z.ZodRawShape>(
  server: McpServer,
  { lock, queue }: Session,
  tool: { name: string; description: string; schema: Schema; mode: ToolMode; annotations?: ToolAnnotations },
  handler: (args: z.infer<z.ZodObject<Schema>>, stopped: Stopped) => Promise<ToolResult>
): void {
  type Args = z.infer<z.ZodObject<Schema>>;
  const guarded = async (args: Args, asked: Stopped): Promise<ToolResult> => {
    const claim = lock.acquire((args as { take_over?: boolean }).take_over);
    if (!claim.ok) return textResult(refusal(claim.holder), true);
    if (tool.mode === "interrupt") queue.interrupt(`${tool.name} was called.`);
    const stopped = () => {
      const holder = lock.holder();
      return asked() ?? (holder && holder.pid !== process.pid ? TAKEN_OVER : undefined);
    };
    // Long work must not look idle to other sessions.
    const busy = setInterval(() => lock.touch(), 60_000);
    try {
      return await handler(args, stopped);
    } finally {
      clearInterval(busy);
    }
  };
  // A client that gave up waiting must not leave its call behind, driving the simulator or first in line for it.
  const queued = (args: Args, cancelled: Stopped) => queue.run(async (interrupted) =>
    cancelled() ? textResult(CANCELLED, true) : guarded(args, () => interrupted() ?? cancelled()));
  const run = { read: handler, interrupt: guarded, simulator: queued }[tool.mode];
  const callback = async (args: Args, { signal }: { signal: AbortSignal }) => {
    try {
      return await run(args, () => signal.aborted ? CANCELLED : undefined);
    } catch (error) {
      return textResult(error instanceof Error ? error.message : String(error), true);
    }
  };
  server.registerTool(tool.name, {
    description: tool.description,
    inputSchema: tool.schema,
    annotations: { readOnlyHint: tool.mode === "read", openWorldHint: false, ...tool.annotations },
  }, callback as never);
}
