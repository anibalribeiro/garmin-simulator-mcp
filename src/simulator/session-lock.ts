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
/** A change to the lock takes about a millisecond, so a claim this old was left by a session that died. */
const CLAIM_MS = 2000;

/** Deletes a file if it can. One that stays behind is dealt with when it is old. */
function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true, maxRetries: 3, retryDelay: 5 });
  } catch {
    // Windows can refuse while another process has it open.
  }
}

function ageOf(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0; // Just deleted.
  }
}

/** Waits without giving other work of this process a turn. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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
    return this.alone(() => {
      const holder = this.holder();
      if (holder && !takeOver && this.isActive(holder)) return { ok: false, holder };
      const time = new Date(this.now()).toISOString();
      this.write({ pid: process.pid, project: process.cwd(), since: holder?.pid === process.pid ? holder.since : time, lastUsed: time });
      // If the file could not be replaced, whoever it names still has the simulator.
      const kept = this.holder();
      return kept && kept.pid !== process.pid ? { ok: false, holder: kept } : { ok: true };
    });
  }

  /** Marks the simulator as still in use, during long work. */
  touch(): void {
    if (this.isMine()) this.acquire();
  }

  release(): void {
    this.alone(() => { if (this.isMine()) remove(this.file); });
  }

  /**
   * Looks at the lock and changes it with no other session in between. Otherwise several sessions
   * that find the same dead lock would each replace it and each believe they have the simulator.
   */
  private alone<T>(work: () => T): T {
    const claim = `${this.file}.claim`;
    const until = Date.now() + 2 * CLAIM_MS;
    let claimed = false;
    for (let failures = 0; !claimed && failures < 5 && Date.now() < until; ) {
      try {
        fs.closeSync(fs.openSync(claim, "wx", 0o600));
        claimed = true;
      } catch (error) {
        // Windows also refuses for a moment while the last claim is being deleted. A folder that
        // cannot be written refuses for good, and must not stop the tools: there is just no protection.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") failures++;
        else if (ageOf(claim) > CLAIM_MS) remove(claim);
        pause(2);
      }
    }
    try {
      return work();
    } finally {
      if (claimed) remove(claim);
    }
  }

  private isActive(holder: LockInfo): boolean {
    return holder.pid !== process.pid && isAlive(holder.pid) && this.now() - Date.parse(holder.lastUsed) < this.idleMs;
  }

  /** Writes a whole file at once, so nobody reads half of it. */
  private write(info: LockInfo): void {
    const temporary = `${this.file}.${process.pid}`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(info), { mode: 0o600 });
      for (let attempt = 1; ; attempt++) {
        try {
          fs.renameSync(temporary, this.file);
          break;
        } catch (error) {
          // Windows refuses while another session reads the file, which takes no time at all.
          if (attempt === 5) throw error;
          pause(2);
        }
      }
    } catch {
      // As above: no protection is better than no tools.
    } finally {
      remove(temporary);
    }
  }
}
