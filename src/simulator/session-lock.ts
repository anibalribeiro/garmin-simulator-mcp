import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LockInfo {
  pid: number;
  project: string;
  since: string;
  lastUsed: string;
}

const IDLE_MS = 300_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One simulator, many sessions: a small file says which server is driving it. A session that
 * ended, or has not used the simulator for a while, loses its claim. Reading is always allowed.
 */
export class SessionLock {
  private readonly file: string;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(options: { file?: string; idleMs?: number; now?: () => number } = {}) {
    const configured = Number(process.env.GARMIN_SIMULATOR_LOCK_IDLE_MS || Number.NaN);
    this.file = options.file ?? path.join(os.tmpdir(), "garmin-simulator-mcp.lock");
    this.idleMs = options.idleMs ?? (configured >= 0 ? configured : IDLE_MS);
    this.now = options.now ?? Date.now;
  }

  /** Who holds the simulator, if anyone does. A damaged file counts as nobody. */
  holder(): LockInfo | undefined {
    try {
      const info = JSON.parse(fs.readFileSync(this.file, "utf8")) as LockInfo;
      return Number.isInteger(info.pid) && Number.isFinite(Date.parse(info.lastUsed)) ? info : undefined;
    } catch {
      return undefined;
    }
  }

  isMine(): boolean {
    return this.holder()?.pid === process.pid;
  }

  /** The session driving the simulator now, this one included. */
  activeHolder(): LockInfo | undefined {
    const holder = this.holder();
    return holder && (holder.pid === process.pid || this.isActive(holder)) ? holder : undefined;
  }

  acquire(takeOver = false): { ok: true } | { ok: false; holder: LockInfo } {
    const holder = this.holder();
    if (holder && !takeOver && this.isActive(holder)) return { ok: false, holder };
    const time = new Date(this.now()).toISOString();
    this.write({ pid: process.pid, project: process.cwd(), since: holder?.pid === process.pid ? holder.since : time, lastUsed: time }, holder);
    // Another session may have written at the same moment: whoever the file names has it.
    const winner = this.holder();
    return winner && winner.pid !== process.pid ? { ok: false, holder: winner } : { ok: true };
  }

  /** Marks the simulator as still in use, during long work. */
  touch(): void {
    if (this.isMine()) this.acquire();
  }

  release(): void {
    if (this.isMine()) fs.rmSync(this.file, { force: true });
  }

  private isActive(holder: LockInfo): boolean {
    return holder.pid !== process.pid && isAlive(holder.pid) && this.now() - Date.parse(holder.lastUsed) < this.idleMs;
  }

  /** Writes a whole file at once, so nobody reads half of it. A free lock is only created, never replaced. */
  private write(info: LockInfo, previous: LockInfo | undefined): void {
    const temporary = `${this.file}.${process.pid}`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(info), { mode: 0o600 });
      if (previous || !this.create(temporary)) fs.renameSync(temporary, this.file);
    } catch {
      // A folder that cannot be written must not stop the tools; there is just no protection.
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  /** True once the lock exists, ours or a faster session's. False for a damaged file. */
  private create(temporary: string): boolean {
    try {
      fs.linkSync(temporary, this.file);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST" && this.holder() !== undefined;
    }
  }
}
