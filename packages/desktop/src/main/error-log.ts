import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { MediaBudgetStats, ResponsesSessionDiagnostic } from "@zpi-dev/ai";

export const maxErrorLogBytes = 5 * 1024 * 1024;
type Context = Record<string, string | number | boolean | undefined | MediaBudgetStats["evictionFrontier"]>;

const sensitiveField =
  /^(?:(?:proxy-)?authorization|(?:set-)?cookie|(?:x-)?api[_ -]?key|(?:access|refresh|id)?[_-]?token|password|client[_-]?secret)$/i;

function redact(value: string): string {
  // Cookie pairs and authorization schemes can span several tokens on a single line.
  return value
    .replace(/(\b(?:authorization|cookie)[ \t]*[:=][ \t]*)[^\r\n]*/gi, "$1[REDACTED]")
    .replace(/(data:[\w.+/-]+(?:;[\w=.+-]+)*,)[^\s"'<>)]*/gi, "$1[OMITTED]")
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[REDACTED]")
    .replace(
      /(["']?(?:api[_ -]?key(?: provided)?|access[_-]?token|refresh[_-]?token|id[_-]?token|token|authorization|cookie|password|client[_-]?secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/([?&](?:code|state)=)[^&#\s]+/gi, "$1[REDACTED]")
    .slice(0, 32_000);
}

function logFile(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1n)) throw new Error("Unexpected error log target");
  return file;
}

function appendLog(path: string, entry: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let expected = logFile(path);
  if (
    entry &&
    expected?.size &&
    expected.size + BigInt(Buffer.byteLength(entry)) > BigInt(maxErrorLogBytes)
  ) {
    const backup = `${path}.1`;
    logFile(backup);
    renameSync(path, backup);
    expected = undefined;
  }
  // Never block startup on a pipe or redirect a diagnostic into another file.
  const flags =
    constants.O_WRONLY |
    constants.O_APPEND |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOFOLLOW ?? 0) |
    (expected ? 0 : constants.O_CREAT | constants.O_EXCL);
  const fd = openSync(path, flags, 0o600);
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (
      !actual.isFile() ||
      actual.nlink !== 1n ||
      (expected && (expected.dev !== actual.dev || expected.ino !== actual.ino))
    )
      throw new Error("Error log target changed");
    if (entry) appendFileSync(fd, entry);
  } finally {
    closeSync(fd);
  }
}

/** Synchronous, best-effort writes also retain errors immediately before a process exits. */
export class ErrorLog {
  readonly path: string;
  private reportedFailure = false;
  private context: Context;

  constructor(dataDir: string, context: Context = {}) {
    this.path = join(dataDir, "agent", "logs", "error.log");
    this.context = context;
    this.safely(() => appendLog(this.path, ""));
  }

  write(source: string, error: unknown, context: Context = {}): void {
    this.safely(() => {
      const details =
        error && typeof error === "object" ? (error as { message?: unknown; stack?: unknown }) : undefined;
      const message = typeof details?.message === "string" ? details.message : String(error);
      const fields = Object.fromEntries(
        Object.entries({ ...this.context, ...context }).map(([key, value]) => [
          key,
          sensitiveField.test(key.trim()) ? "[REDACTED]" : typeof value === "string" ? redact(value) : value,
        ]),
      );
      const entry = `${JSON.stringify({
        time: new Date().toISOString(),
        source: redact(source),
        ...fields,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        message: redact(message),
        ...(typeof details?.stack === "string" ? { stack: redact(details.stack) } : {}),
      })}\n`;
      appendLog(this.path, entry);
    });
  }

  mediaProjection(
    stats: MediaBudgetStats,
    context: { sessionId?: string; provider?: string; modelId?: string },
  ): void {
    this.write("model.media_projection", "Media omitted from provider request", {
      level: "debug",
      ...context,
      ...stats,
    });
  }

  responsesTransport(
    diagnostic: ResponsesSessionDiagnostic,
    context: { sessionId?: string; provider?: string; modelId?: string },
  ): void {
    const { stats, ...details } = diagnostic;
    this.write("model.responses_transport", "Responses transport diagnostic", {
      level: "debug",
      ...context,
      ...details,
      ...stats,
    });
  }

  private safely(action: () => void): void {
    try {
      action();
    } catch {
      if (this.reportedFailure) return;
      this.reportedFailure = true;
      try {
        process.stderr.write(`ZPI could not write the error log: ${this.path}\n`);
      } catch {
        // Logging must never cause another application failure.
      }
    }
  }
}
