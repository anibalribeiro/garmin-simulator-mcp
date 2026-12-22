import type { ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import { LineDecoder } from "./log-buffer.js";

/**
 * Talks to a long-lived native helper, so each call skips starting a process
 * (and, on Windows, compiling types). One request and one response per line, each
 * the base64 of UTF-8 JSON, which no console code page can damage.
 *
 * Calls run one at a time. If the helper dies or hangs, only the call in progress
 * fails; the next one starts a new helper.
 */
export class NativeHelper {
  private child?: ChildProcess;
  private current?: { id: number; settle: (error?: Error, result?: any) => void };
  private queue: Promise<unknown> = Promise.resolve();
  private lastId = 0;

  /** `startupMs` is extra time for the first call to a new process. */
  constructor(private readonly start: () => ChildProcess, private readonly startupMs = 15_000) {}

  call(args: string[], timeoutMs = 15_000, simulatorPath?: string): Promise<any> {
    const result = this.queue.then(() => this.send(args, timeoutMs, simulatorPath));
    this.queue = result.catch(() => {});
    return result;
  }

  /** Lets a running command finish, so a held mouse button is always released. */
  dispose(): void {
    const child = this.child;
    this.child = undefined;
    child?.stdin?.end();
    if (child) setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    this.current?.settle(new Error("The native helper stopped."));
  }

  private send(args: string[], timeoutMs: number, simulatorPath?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const limit = timeoutMs + (this.child ? 0 : this.startupMs);
      const child = this.child ?? this.open();
      const id = ++this.lastId;
      const timer = setTimeout(() => {
        this.child = undefined;
        child.kill("SIGKILL");
        this.current?.settle(new Error(`The native helper timed out after ${limit} ms on "${args[0]}".`));
      }, limit);
      this.current = {
        id,
        settle: (error, result) => {
          clearTimeout(timer);
          this.current = undefined;
          if (error) reject(error); else resolve(result);
        },
      };
      child.stdin!.write(Buffer.from(JSON.stringify({ id, args, simulatorPath })).toString("base64") + "\n");
    });
  }

  private open(): ChildProcess {
    const child = this.start();
    const lines = new LineDecoder();
    let errors = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      for (const line of lines.push(chunk)) {
        let response: { id?: number; result?: unknown };
        try {
          response = JSON.parse(Buffer.from(line, "base64").toString("utf8"));
        } catch {
          continue; // Not ours, such as a warning from the shell.
        }
        if (this.current && response.id === this.current.id) this.current.settle(undefined, response.result);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString("utf8")).slice(-2000); });
    const gone = (reason: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.current?.settle(new Error(`The native helper stopped (${reason}). ${errors.trim()}`.trim()));
    };
    child.once("error", (error) => gone(error.message));
    child.once("close", (code, signal) => gone(signal ?? `exit code ${code}`));
    child.stdin!.on("error", () => {}); // "close" reports it.
    // An idle helper must not keep the server alive; a call in progress does, through its timer.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as Socket | null)?.unref?.();
    this.child = child;
    return child;
  }
}
