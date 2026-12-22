import { StringDecoder } from "node:string_decoder";

export interface LogEntry {
  id: number;
  time: string;
  source: string;
  text: string;
}

export interface LogQuery {
  /** Only entries newer than this cursor. */
  after?: number;
  /** Only entries containing this text, ignoring case. */
  contains?: string;
  source?: string;
  /** At most this many entries, the newest. */
  lines?: number;
}

/** Turns one output stream into whole lines, however its chunks split lines or characters. */
export class LineDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private rest = "";

  push(chunk: Buffer): string[] {
    const lines = (this.rest + this.decoder.write(chunk)).split(/\r?\n/);
    this.rest = lines.pop() ?? "";
    return lines;
  }

  /** The line still being written. */
  get pending(): string {
    return this.rest;
  }

  /** Call when the stream ends, for a last line without a line break. */
  flush(): string[] {
    const last = this.rest + this.decoder.end();
    this.rest = "";
    return last ? [last] : [];
  }
}

/** Keeps the newest lines. Ids only grow, so a caller can ask for what is new since a cursor. */
export class LogBuffer {
  private entries: LogEntry[] = [];
  private lastId = 0;

  constructor(private readonly capacity: number) {}

  /** The id of the newest line ever added. */
  get cursor(): number {
    return this.lastId;
  }

  add(source: string, text: string): void {
    const time = new Date().toISOString();
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (line) this.entries.push({ id: ++this.lastId, time, source, text: line });
    }
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
  }

  read(query: LogQuery = {}): { entries: LogEntry[]; cursor: number; lost: boolean } {
    // A cursor beyond the newest line came from an earlier run of this server.
    const stale = query.after !== undefined && query.after > this.lastId;
    const after = stale ? 0 : query.after ?? 0;
    const oldest = this.entries[0]?.id ?? this.lastId + 1;
    const wanted = query.contains?.toLowerCase();
    const entries = this.entries.filter((entry) => entry.id > after &&
      (query.source === undefined || entry.source === query.source) &&
      (wanted === undefined || entry.text.toLowerCase().includes(wanted)));
    return {
      entries: query.lines !== undefined && query.lines > 0 ? entries.slice(-query.lines) : entries,
      cursor: this.lastId,
      lost: stale || (query.after !== undefined && after < oldest - 1),
    };
  }

  clear(): void {
    this.entries = [];
  }
}

export function formatLogEntry(entry: LogEntry): string {
  return `[${entry.time}] [${entry.source}] ${entry.text}`;
}
