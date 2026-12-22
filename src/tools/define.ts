import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ActionQueue } from "../simulator/action-queue.js";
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
  handler: (args: z.infer<z.ZodObject<Schema>>) => Promise<ToolResult>
): void {
  const guarded = async (args: z.infer<z.ZodObject<Schema>>): Promise<ToolResult> => {
    const claim = lock.acquire((args as { take_over?: boolean }).take_over);
    if (!claim.ok) return textResult(refusal(claim.holder), true);
    // Long work must not look idle to other sessions.
    const busy = setInterval(() => lock.touch(), 60_000);
    try {
      return await handler(args);
    } finally {
      clearInterval(busy);
    }
  };
  const run = { read: handler, interrupt: guarded, simulator: (args: z.infer<z.ZodObject<Schema>>) => queue.run(() => guarded(args)) }[tool.mode];
  const callback = async (args: z.infer<z.ZodObject<Schema>>) => {
    try {
      return await run(args);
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
