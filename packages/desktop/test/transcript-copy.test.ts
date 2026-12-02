import { closeSync, existsSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionReferenceTranscriptReverse } from "@zpi-dev/builtin-plugins/transcripts";
import { maxSessionEntryBytes, type SessionEntry } from "@zpi-dev/coding-agent";
import { expect, test, vi } from "vitest";
import { readTranscriptEntries, stageTranscript } from "../src/main/transcript-copy.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, closeSync: vi.fn(fs.closeSync) };
});

const spools = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    mkdtemp: vi.fn(async (prefix: string) => {
      const path = await fs.mkdtemp(prefix);
      spools.push(path);
      return path;
    }),
  };
});

function message(content: string): SessionEntry {
  return {
    id: "entry",
    parentId: null,
    timestamp: "2026-10-14T00:00:00Z",
    type: "message",
    message: { role: "user", content, timestamp: 0 },
  };
}

function spoolDirectory(): string {
  return spools.at(-1) as string;
}

test("spool reads preserve split UTF-8, multiple lines and large records across reused chunks", async () => {
  const prefix = JSON.stringify(message("")).indexOf('"content":"') + '"content":"'.length;
  // Place the first byte of a three-byte character at the last byte of a read buffer.
  const split = message(`${"x".repeat(64 * 1024 - prefix - 1)}中后续`);
  const large = message("中文".repeat(300_000));
  const entries = [split, message("small one"), message("small two"), large, message("last")];
  const staged = await stageTranscript(entries);
  const directory = spoolDirectory();
  try {
    expect([...readTranscriptEntries(staged.path)]).toEqual(entries);
    expect([...readTranscriptEntries(staged.path)]).toEqual(entries);
  } finally {
    await staged.close();
  }
  expect(existsSync(directory)).toBe(false);
});

test.each([
  ["unterminated", "storage: 复制记录不完整"],
  ["oversize", "storage: 复制记录超过大小限制"],
  ["invalid", "Unexpected"],
])("spool closes its reader after %s records and remains removable", async (kind, error) => {
  const staged = await stageTranscript([message("original")]);
  const directory = spoolDirectory();
  const path = join(directory, "entries.spool");
  if (kind === "unterminated") truncateSync(path, statSync(path).size - 1);
  else if (kind === "oversize") writeFileSync(path, "x".repeat(maxSessionEntryBytes + 1));
  else writeFileSync(path, "invalid JSON\n");
  const closes = vi.mocked(closeSync).mock.calls.length;
  try {
    expect(() => [...readTranscriptEntries(staged.path)]).toThrow(error);
    expect(vi.mocked(closeSync).mock.calls.length).toBe(closes + 1);
  } finally {
    await staged.close();
  }
  expect(existsSync(directory)).toBe(false);
});

test("spool closes an abandoned iterator and removes staging files after source failure", async () => {
  const staged = await stageTranscript([message("one"), message("two")]);
  const directory = spoolDirectory();
  const closes = vi.mocked(closeSync).mock.calls.length;
  try {
    for (const _entry of readTranscriptEntries(staged.path)) break;
    expect(vi.mocked(closeSync).mock.calls.length).toBe(closes + 1);
  } finally {
    await staged.close();
  }
  expect(existsSync(directory)).toBe(false);
  function* brokenSource() {
    yield message("one");
    throw new Error("source failed");
  }
  await expect(stageTranscript(brokenSource())).rejects.toThrow("source failed");
  expect(existsSync(spoolDirectory())).toBe(false);
});

test("spool readers can independently iterate a single-use source", async () => {
  function* source() {
    yield message("first");
    yield message("second");
  }
  const staged = await stageTranscript(source());
  try {
    const first = readTranscriptEntries(staged.path)[Symbol.iterator]();
    try {
      expect(first.next().value).toEqual(message("first"));
      expect([...readTranscriptEntries(staged.path)]).toEqual([message("first"), message("second")]);
      expect(first.next().value).toEqual(message("second"));
    } finally {
      first.return?.();
    }
  } finally {
    await staged.close();
  }
});
test("reference export stops consuming history after its visible text budget", () => {
  let consumed = 0;
  const source = function* (): Iterable<SessionEntry> {
    for (let i = 0; i < 10000; i++) {
      consumed++;
      yield {
        id: String(i),
        parentId: null,
        timestamp: "2026-10-14T00:00:00Z",
        type: "custom",
        customType: "zpi.run",
        data: { phase: "start", text: "x".repeat(16000) },
      };
    }
  };
  const result = sessionReferenceTranscriptReverse("test", "task", source());
  expect(result).toContain("Earlier history omitted");
  expect(consumed).toBeLessThan(10);
});
