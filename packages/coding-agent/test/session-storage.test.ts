import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAgentSession, ModelRuntime, readTranscriptLines, SessionManager } from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { demoServer, fakeConfig, fakeModel } from "../../../tests/fake-server.ts";
import { storedRows } from "./helpers/session-database.ts";
import { cleanup, directory } from "./helpers/session-fixture.ts";

it("lowercase session names roundtrip metadata and system sections without rewriting the transcript", async () => {
  const cwd = await directory();
  const manager = SessionManager.create(cwd, cwd);
  manager.appendCustomEntry("zpi.title", { state: "manual" });
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { "zpi.instructions": "instructions", "external.note": "unchanged" },
    timestamp: 1,
  });
  const file = manager.getSessionFile() as string;
  const original = storedRows(manager);
  expect(manager.getHeader().format).toBe("zpi");
  const restored = SessionManager.open(file);
  expect(restored.getEntries()[0]).toMatchObject({ customType: "zpi.title" });
  expect(restored.getEntries()[1]).toMatchObject({
    message: { sections: { "zpi.instructions": "instructions", "external.note": "unchanged" } },
  });
  expect(storedRows(manager)).toEqual(original);
  restored.appendCustomEntry("zpi.attention", { unreadAt: 1 });
  expect(SessionManager.open(file).getEntries().at(-1)).toMatchObject({ customType: "zpi.attention" });
});

it("session loading rejects a noncanonical format instead of converting its casing", async () => {
  const cwd = await directory();
  const header = SessionManager.inMemory(cwd).getHeader();
  const file = join(cwd, "legacy.jsonl");
  for (const format of ["zpi".toUpperCase(), "Zpi", "other"]) {
    await writeFile(file, `${JSON.stringify({ ...header, format })}\n`);
    expect(() => SessionManager.open(file)).toThrow("Unsupported session header");
  }
});

it("transcript replacement rekeys compaction boundaries, persists a valid chain and rejects invalid replacement atomically", async () => {
  const cwd = await directory();
  const source = SessionManager.inMemory(cwd);
  source.appendMessage({ role: "user", content: "compacted", timestamp: 1 });
  const kept = source.appendMessage({ role: "user", content: "kept", timestamp: 2 });
  source.appendCompaction("summary", kept);
  const target = SessionManager.create(cwd, join(cwd, "sessions"));
  target.replaceEntries(source.getEntries());
  expect(target.getEntries().map((entry) => entry.id)).not.toContain(kept);
  const file = target.getSessionFile() as string;
  const restored = SessionManager.open(file);
  expect(restored.buildSessionContext()).toEqual(source.buildSessionContext());
  const before = storedRows(target),
    entries = target.getEntries();
  expect(() => target.replaceEntries([entries[0], entries[0]])).toThrow("Duplicate");
  expect(() => target.replaceEntries(entries.slice(-1))).toThrow("boundary");
  expect(storedRows(target)).toEqual(before);
  expect(target.getEntries()).toEqual(entries);
});

it.each(["memory", "sqlite"])(
  "rekeys tool journal anchors and rejects dangling anchors in %s forks",
  async (kind) => {
    const cwd = await directory();
    const source = SessionManager.inMemory(cwd);
    const anchorId = source.appendMessage({ role: "user", content: "run a tool", timestamp: 1 });
    source.appendCustomEntry("zpi.streaming_tools", { anchorId });
    const target = kind === "memory" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, cwd);
    target.replaceEntries(source.getEntries());
    const fork = target.getEntries();
    expect(fork[0].id).not.toBe(anchorId);
    expect(fork[1]).toMatchObject({ data: { anchorId: fork[0].id } });
    expect(() => target.replaceEntries(source.getEntries().slice(1))).toThrow("Invalid tool journal anchor");
    expect(target.getEntries()).toEqual(fork);
    // Historical journals may refer to an entry that appears later in the copied sequence.
    target.replaceEntries(source.getEntries().reverse());
    const forward = target.getEntries();
    expect(forward[0]).toMatchObject({ data: { anchorId: forward[1].id } });
  },
);

it("rejects a source replaced after its header was read", async () => {
  const cwd = await directory();
  const path = join(cwd, "replaced.jsonl");
  const replacement = join(cwd, "replacement.jsonl");
  await writeFile(path, "1\n2\n");
  await writeFile(replacement, "3\n4\n");
  const lines = readTranscriptLines(path);
  expect(lines.next().value).toEqual({ text: "1", terminated: true });
  await rename(replacement, path);
  expect(() => Array.from(lines)).toThrow("Session changed during migration");
});

it("legacy import preserves a truncated tail, rejects middle damage and recovers an unpaired call without executing", async () => {
  const cwd = await directory();
  const m = SessionManager.inMemory(cwd, { id: "old" });
  m.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "old", name: "write", arguments: { path: "danger", content: "bad" } }],
    ...fakeModel("http://localhost"),
    model: "fake",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
  });
  const file = join(cwd, "old.jsonl");
  const raw = `${[m.getHeader(), ...m.getEntries()].map((row) => JSON.stringify(row)).join("\n")}\n{"type":`;
  await writeFile(file, raw);
  const reopened = SessionManager.open(file);
  const runtime = await ModelRuntime.create();
  runtime.registerProvider("fake", { models: [fakeConfig("http://localhost")], apiKey: "local" });
  const { session } = await createAgentSession({
    homeDir: join(cwd, "home"),
    modelRuntime: runtime,
    sessionManager: reopened,
  });
  expect(session.messages.find((m) => m.role === "toolResult")).toMatchObject({
    role: "toolResult",
    toolCallId: "old",
    isError: true,
  });
  await expect(readFile(join(cwd, "danger"))).rejects.toThrow();
  session.dispose();
  expect(await readFile(file, "utf8")).toBe(raw);
  const corrupt = join(cwd, "corrupt.jsonl");
  await writeFile(corrupt, `${JSON.stringify({ ...m.getHeader(), id: "corrupt" })}\nbad\n{}\n`);
  expect(() => SessionManager.open(corrupt)).toThrow("Corrupt");
});

it("storage failure rejects prompt, settles once, blocks further runs", async () => {
  const cwd = await directory();
  const s = await demoServer();
  cleanup.push(s.close);
  const runtime = await ModelRuntime.create();
  runtime.registerProvider("fake", { models: [fakeConfig(s.url)], baseUrl: s.url, apiKey: "local" });
  const m = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({
    homeDir: join(cwd, "home"),
    modelRuntime: runtime,
    sessionManager: m,
  });
  let settled = 0;
  session.subscribe((e) => {
    if (e.type === "agent_settled") settled++;
  });
  const db = new DatabaseSync(m.getDatabasePath() as string);
  db.exec(
    "create trigger simulate_write_failure before insert on message begin select raise(abort, 'disk full'); end",
  );
  db.close();
  await expect(session.prompt("go")).rejects.toThrow("storage");
  expect(settled).toBe(1);
  expect(session.isIdle).toBe(true);
  await expect(session.prompt("again")).rejects.toThrow("storage");
});
