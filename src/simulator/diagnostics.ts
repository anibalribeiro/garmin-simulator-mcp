export interface Diagnostic {
  severity: "error" | "warning";
  device?: string;
  file?: string;
  line?: number;
  column?: number;
  message: string;
}

// "ERROR: fr970: /path/App.mc:12,4: message". The watch, the file and its position can each be missing.
const LINE = /^(ERROR|WARNING): (?:([a-z][a-z0-9_]*): )?(?:((?:[A-Za-z]:[\\/]|[\\/])[^:]*\.\w+)(?::(\d+)(?:,(\d+))?)?: )?(.+)$/;

/** The compiler's errors and warnings, each once. */
export function parseDiagnostics(output: string): Diagnostic[] {
  const lines = new Set(output.split(/\r?\n/).map((line) => line.trim()));
  return [...lines].flatMap((text) => {
    const match = text.match(LINE);
    if (!match) return [];
    const [, severity, device, file, line, column, message] = match;
    return [{
      severity: severity === "ERROR" ? "error" as const : "warning" as const,
      ...(device ? { device } : {}), ...(file ? { file } : {}),
      ...(line ? { line: Number(line) } : {}), ...(column ? { column: Number(column) } : {}),
      message,
    }];
  });
}
