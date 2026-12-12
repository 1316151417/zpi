import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant, type JsonObject } from "@zpi-dev/ai";
import {
  type FileChange,
  migrateSessionDirectory,
  parseSessionLocator,
  SessionManager,
  sdkChildSessionId,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, test } from "vitest";
import { deferred, fakeModel } from "../../../tests/fake-server.ts";
import { storedRows } from "../../coding-agent/test/helpers/session-database.ts";
import { messageUuids, stableUuid } from "../src/messages.ts";
import { InMemorySessionStore, projectKey, transcriptEntries } from "../src/session-store.ts";
import {
  deleteSession,
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSessions,
  listSubagents,
  openSession,
  renameSession,
  rewindFiles,
  sessionPath,
} from "../src/sessions.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zpi-sdk-sessions-")));
  roots.push(root);
  const directory = join(root, "sessions");
  const target = SessionManager.create(root, directory, { id: "target" });
  target.appendMessage({ role: "user", content: "First request", timestamp: 1 });
  target.appendSessionInfo("Target title");
  await target.appendCustomEntryAsync("sdk.tag", "tagged");
  return { root, directory, target, zpi: { agentDir: root } };
}

test("equal 256-character child IDs under different parents retain their public IDs and isolated output directories", async () => {
  const f = await fixture();
  const agentId = "a".repeat(256);
  const parents = ["p".repeat(256), "q".repeat(256)];
  const outputs = new Set<string>();
  for (const id of parents) {
    const options = { zpi: f.zpi };
    const root = await openSession({ ...options, sessionId: id }, f.root);
    const child = await openSession(options, f.root, {
      parentSessionId: id,
      agentId,
      parentToolUseId: "delegate",
    });
    try {
      expect(root.manager.getSessionId()).toBe(id);
      await mkdir(root.manager.getToolOutputDirectory(f.root), { recursive: true });
      const manager = child.manager;
      expect(manager.getHeader().id).toBe(agentId);
      const locator = sessionPath(id, f.zpi, agentId);
      expect(manager.getSessionFile()).toBe(locator);
      expect(parseSessionLocator(locator)?.sessionId).toBe(sdkChildSessionId(id, agentId));
      const directory = manager.getToolOutputDirectory(f.root);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "result"), id);
      outputs.add(directory);
      manager.appendMessage({ role: "user", content: id, timestamp: 1 });
      manager.replaceEntries(manager.getEntries());
      expect(SessionManager.open(locator).getSessionId()).toBe(agentId);
      expect(await listSubagents(id, options)).toEqual([agentId]);
      expect(await getSubagentMessages(id, agentId, options)).toMatchObject([
        { session_id: id, message: { content: id } },
      ]);
    } finally {
      await child.cleanup();
      await root.cleanup();
    }
  }
  expect(outputs.size).toBe(2);
});

test("migration and remote restore retain an older child's distinct header ID and subkey", async () => {
  const f = await fixture();
  const id = "archived",
    agentId = "worker",
    originalId = "original-fork-header";
  const parent = SessionManager.inMemory(f.root, { id });
  const child = SessionManager.inMemory(f.root, { id: originalId });
  child.appendMessage({ role: "user", content: "Archived", timestamp: 1 });
  const legacy = join(f.directory, id, "subagents");
  await mkdir(legacy, { recursive: true });
  for (const [path, manager] of [
    [join(f.directory, `${id}.jsonl`), parent],
    [join(legacy, "agent-worker.jsonl"), child],
  ] as const)
    await writeFile(
      path,
      `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
  const direct = SessionManager.open(join(legacy, "agent-worker.jsonl"));
  expect(direct.getHeader()).toEqual(child.getHeader());
  expect(direct.getSessionFile()).toBe(sessionPath(id, f.zpi, agentId));
  expect(migrateSessionDirectory(f.directory)).toBe(2);
  expect(migrateSessionDirectory(f.directory)).toBe(2);
  expect(await listSubagents(id, { zpi: f.zpi })).toEqual([agentId]);
  expect(SessionManager.open(sessionPath(id, f.zpi, agentId)).getHeader()).toEqual(child.getHeader());

  const sessionStore = new InMemorySessionStore();
  const key = { projectKey: projectKey(f.root), sessionId: id };
  await sessionStore.append(key, transcriptEntries(parent));
  await sessionStore.append({ ...key, subpath: "subagents/agent-worker" }, transcriptEntries(child));
  const opened = await openSession(
    { resume: id, sessionStore, zpi: { agentDir: join(f.root, "remote") } },
    f.root,
  );
  try {
    const dbPath = opened.manager.getDatabasePath();
    if (!dbPath) throw new Error("Missing local restore database");
    const restored = SessionManager.openById(dbPath, sdkChildSessionId(id, agentId));
    expect(restored.getHeader()).toEqual(child.getHeader());
    expect(restored.getEntries()).toEqual(child.getEntries());
    const spawned = await openSession({ sessionStore, zpi: f.zpi }, f.root, {
      parentSessionId: id,
      parentToolUseId: "next",
      agentId: "remote-child",
      databasePath: dbPath,
    });
    try {
      expect(spawned.manager.getDatabasePath()).toBe(dbPath);
      expect(spawned.manager.getHeader().id).toBe("remote-child");
      expect(spawned.manager.getEntries()[0]).toMatchObject({
        data: { parentSessionId: id, agentId: "remote-child", parentToolUseId: "next" },
      });
      expect(await listSubagents(id, { zpi: f.zpi })).toEqual([agentId]);
    } finally {
      await spawned.cleanup();
    }
  } finally {
    await opened.cleanup();
  }
});

test("ID lookup ignores list limits and unrelated corrupt histories, and never creates a missing session", async () => {
  const f = await fixture();
  await writeFile(join(f.directory, "corrupt.jsonl"), "corrupt session\n");
  expect(await getSessionInfo("target", { zpi: f.zpi, limit: 0 })).toMatchObject({
    sessionId: "target",
    summary: "Target title",
    firstPrompt: "First request",
    tag: "tagged",
    cwd: f.root,
  });
  expect(await getSessionInfo("target", { zpi: f.zpi, dir: join(f.root, "other") })).toBeUndefined();
  expect(await getSessionInfo("missing", { zpi: f.zpi })).toBeUndefined();
  await expect(readFile(join(f.directory, "missing.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(getSessionInfo("corrupt", { zpi: f.zpi })).rejects.toThrow("Corrupt session");
});

test("listing limits matching directories by recency before opening unused histories", async () => {
  const f = await fixture();
  SessionManager.create(join(f.root, "other"), f.directory, { id: "foreign" });
  const corrupt = join(f.directory, "corrupt.jsonl");
  await writeFile(corrupt, "corrupt session\n");
  const db = new DatabaseSync(f.target.getDatabasePath() as string);
  db.prepare("update session set time_updated = ? where id = ?").run(300_000, "foreign");
  db.prepare("update session set time_updated = ? where id = ?").run(200_000, "target");
  db.close();
  await utimes(corrupt, 100, 100);
  expect(await listSessions({ zpi: f.zpi, dir: f.root, limit: 1 })).toMatchObject([{ sessionId: "target" }]);
  expect(await listSessions({ zpi: f.zpi, limit: 1 })).toMatchObject([{ sessionId: "foreign" }]);
  expect(await listSessions({ zpi: f.zpi, limit: 0 })).toEqual([]);
});

test("message pages preserve public UUIDs and apply system-message inclusion before the offset", async () => {
  const f = await fixture();
  const assistant = emptyAssistant(fakeModel("https://example.test/v1"));
  assistant.content = [{ type: "text", text: "Answer" }];
  f.target.appendMessage(assistant);
  f.target.appendMessage({ role: "system", content: "System context", timestamp: 2 });
  f.target.appendCustomEntry("sdk.user", { uuid: "public-user-id", text: "Second request" });
  f.target.appendMessage({ role: "user", content: "Second request", timestamp: 3 });
  const page = await getSessionMessages("target", { zpi: f.zpi, offset: 1, limit: 2 });
  expect(page.map((message) => message.type)).toEqual(["assistant", "user"]);
  expect(page[1]).toMatchObject({ uuid: "public-user-id", message: { content: "Second request" } });
  expect(
    await getSessionMessages("target", { zpi: f.zpi, offset: 2, limit: 1, includeSystemMessages: true }),
  ).toMatchObject([{ type: "system", message: { content: "System context" } }]);
});

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function record(manager: SessionManager, change: FileChange) {
  manager.appendMessage({
    role: "toolResult",
    toolCallId: change.toolCallId,
    toolName: "Write",
    content: [{ type: "text", text: "Changed" }],
    details: { fileChange: change } as unknown as JsonObject,
    isError: false,
    timestamp: 1,
  });
}

test("file rewind rejects a broken intermediate write chain without overwriting external work", async () => {
  const f = await fixture();
  const manager = SessionManager.inMemory(f.root);
  const user = manager.appendMessage({ role: "user", content: "Change", timestamp: 1 });
  const path = join(f.root, "file.txt"),
    beforeFile = join(f.root, "before.txt");
  await writeFile(path, "final agent version");
  await writeFile(beforeFile, "original");
  record(manager, {
    path,
    toolCallId: "one",
    operation: "modified",
    beforeHash: hash("original"),
    afterHash: hash("first agent version"),
    beforeFile,
  });
  record(manager, {
    path,
    toolCallId: "two",
    operation: "modified",
    beforeHash: hash("external edit"),
    afterHash: hash("final agent version"),
  });
  expect(await rewindFiles(manager, stableUuid(user))).toMatchObject({
    canRewind: false,
    error: expect.any(String),
  });
  expect(await readFile(path, "utf8")).toBe("final agent version");
});

test("file rewind supports dry run and restores all tracked writes", async () => {
  const f = await fixture();
  const manager = SessionManager.inMemory(f.root);
  const user = manager.appendMessage({ role: "user", content: "Change", timestamp: 1 });
  const modified = join(f.root, "modified.txt"),
    created = join(f.root, "created.txt"),
    beforeFile = join(f.root, "before.txt");
  await writeFile(modified, "updated");
  await writeFile(created, "created");
  await writeFile(beforeFile, "original");
  record(manager, {
    path: modified,
    toolCallId: "one",
    operation: "modified",
    beforeHash: hash("original"),
    afterHash: hash("updated"),
    beforeFile,
  });
  record(manager, {
    path: created,
    toolCallId: "two",
    operation: "created",
    beforeHash: null,
    afterHash: hash("created"),
  });
  expect(await rewindFiles(manager, stableUuid(user), true)).toEqual({
    canRewind: true,
    filesChanged: [modified, created],
  });
  expect(await readFile(modified, "utf8")).toBe("updated");
  expect(await readFile(created, "utf8")).toBe("created");
  expect(await rewindFiles(manager, stableUuid(user))).toEqual({
    canRewind: true,
    filesChanged: [modified, created],
  });
  expect(await readFile(modified, "utf8")).toBe("original");
  await expect(readFile(created)).rejects.toMatchObject({ code: "ENOENT" });
});

test("file rewind succeeds for a known user without changes and diagnoses unknown users", async () => {
  const manager = SessionManager.inMemory();
  const user = manager.appendMessage({ role: "user", content: "No writes", timestamp: 1 });
  expect(await rewindFiles(manager, stableUuid(user))).toEqual({ canRewind: true, filesChanged: [] });
  expect(await rewindFiles(manager, "missing")).toEqual({
    canRewind: false,
    error: "User message not found",
  });
});

test("all helpers validate paging and session ownership, with explicit optional store capabilities", async () => {
  const { deleteSession, forkSession, renameSession, tagSession, listSubagents } = await import(
    "../src/sessions.ts"
  );
  const { InMemorySessionStore, projectKey, transcriptEntries } = await import("../src/session-store.ts");
  const f = await fixture();
  for (const paging of [{ limit: -1 }, { offset: -1 }, { limit: 0.5 }, { offset: Infinity }])
    await expect(getSessionMessages("target", { zpi: f.zpi, ...paging })).rejects.toThrow("Invalid session");
  for (const id of ["../target", "", "a/b"])
    await expect(getSessionMessages(id, { zpi: f.zpi })).rejects.toThrow("Invalid session ID");
  await expect(renameSession("target", "wrong", { zpi: f.zpi, dir: "/unrelated" })).rejects.toThrow(
    "does not belong",
  );
  await expect(tagSession("target", "wrong", { zpi: f.zpi, dir: "/unrelated" })).rejects.toThrow(
    "does not belong",
  );
  await deleteSession("target", { zpi: f.zpi, dir: "/unrelated" });
  expect(await getSessionInfo("target", { zpi: f.zpi })).toBeDefined();
  const memory = new InMemorySessionStore(),
    key = { projectKey: projectKey(f.root), sessionId: "target" };
  await memory.append(key, transcriptEntries(f.target));
  const store = { append: memory.append.bind(memory), load: memory.load.bind(memory) };
  const options = { dir: f.root, sessionStore: store };
  await expect(listSessions(options)).rejects.toThrow("not supported");
  await expect(deleteSession("target", options)).rejects.toThrow("not supported");
  await expect(listSubagents("target", options)).rejects.toThrow("not supported");
  await expect(forkSession("target", options)).rejects.toThrow("required");
  expect(await getSessionMessages("missing", options)).toEqual([]);
});

async function appendLiveJournal(manager: SessionManager) {
  const assistant = emptyAssistant(fakeModel(""));
  assistant.stopReason = "toolUse";
  assistant.content = [{ type: "toolCall", id: "live-call", name: "Bash", arguments: { command: "work" } }];
  await manager.appendCustomEntryAsync("zpi.streaming_tools", {
    id: "live-journal",
    anchorId: manager.getLastEntry()?.id ?? null,
    assistant,
    results: [],
  } as unknown as import("@zpi-dev/ai").JsonValue);
}
test("historical reads do not run recovery or append to a live tool journal", async () => {
  const f = await fixture();
  await appendLiveJournal(f.target);
  const before = storedRows(f.target);
  await getSessionInfo("target", { zpi: f.zpi });
  await getSessionMessages("target", { zpi: f.zpi });
  await listSessions({ zpi: f.zpi });
  expect(storedRows(f.target)).toEqual(before);
});

test.each(["zpi.run", "zpi.agent_call"])(
  "legacy %s marks a desktop session before SDK recovery",
  async (customType) => {
    const f = await fixture();
    const legacy = SessionManager.create(f.root, f.directory, { id: "legacy-desktop" });
    legacy.appendCustomEntry(customType, { phase: "start", runId: "r" });
    await appendLiveJournal(legacy);
    const before = storedRows(legacy);
    const options = { zpi: f.zpi };
    await expect(renameSession(legacy.getSessionId(), "new name", options)).rejects.toThrow("owning host");
    await expect(openSession({ ...options, resume: legacy.getSessionId() }, f.root)).rejects.toThrow(
      "owning host",
    );
    const resumed = await openSession({ ...options, continue: true }, f.root);
    try {
      expect(resumed.manager.getSessionId()).toBe("target");
    } finally {
      await resumed.cleanup();
    }
    expect(storedRows(legacy)).toEqual(before);
  },
);

async function openedHistory(options: Parameters<typeof openSession>[0], cwd: string) {
  const opened = await openSession(options, cwd);
  try {
    return {
      id: opened.manager.getSessionId(),
      cwd: opened.manager.getCwd(),
      entries: opened.manager.getEntries(),
    };
  } finally {
    await opened.cleanup();
  }
}

test.each([true, false])(
  "remote continue checks the transcript directory for a colliding key (older match=%s)",
  async (older) => {
    const f = await fixture();
    const cwd = join(f.root, "a-b"),
      other = join(f.root, "a_b");
    expect(projectKey(cwd)).toBe(projectKey(other));
    await mkdir(cwd);
    const foreign = SessionManager.inMemory(other, { id: "foreign" });
    foreign.appendMessage({ role: "user", content: "Other project", timestamp: 1 });
    const local = SessionManager.inMemory(cwd, { id: "local" });
    local.appendMessage({ role: "user", content: "Current project", timestamp: 2 });
    const loaded: string[] = [];
    const sessionStore = {
      append: async () => {},
      listSessions: async () => [
        ...(older ? [{ sessionId: "local", mtime: 1 }] : []),
        { sessionId: "foreign", mtime: 3 },
        { sessionId: "deleted", mtime: 2 },
      ],
      load: async ({ sessionId }: { sessionId: string }) => {
        loaded.push(sessionId);
        return sessionId === "deleted" ? null : transcriptEntries(sessionId === "foreign" ? foreign : local);
      },
    };
    const options = { sessionStore, zpi: f.zpi };
    const selected = await openedHistory({ ...options, continue: true }, cwd);
    expect(selected.cwd).toBe(cwd);
    expect(selected.id).not.toBe("foreign");
    expect(JSON.stringify(selected.entries)).not.toContain("Other project");
    if (older) {
      expect(selected.id).toBe("local");
      expect(JSON.stringify(selected.entries)).toContain("Current project");
    } else expect(selected.entries).toEqual([]);
    expect(loaded).toEqual(older ? ["foreign", "deleted", "local"] : ["foreign", "deleted"]);
    await expect(openedHistory({ ...options, resume: "foreign" }, cwd)).rejects.toThrow("does not belong");
  },
);

test("an explicit project key can restore a conversation from a different runtime directory", async () => {
  const f = await fixture();
  const sessionStore = new InMemorySessionStore();
  await sessionStore.append({ projectKey: "shared", sessionId: "target" }, transcriptEntries(f.target));
  const cwd = join(f.root, "runtime");
  await mkdir(cwd);
  for (const mode of [{ resume: "target" }, { continue: true }]) {
    const selected = await openedHistory(
      { ...mode, sessionStore, zpi: { ...f.zpi, projectKey: "shared" } },
      cwd,
    );
    expect(selected).toMatchObject({ id: "target", cwd });
    expect(JSON.stringify(selected.entries)).toContain("First request");
  }
});

test("remote continue reserves a candidate before loading its snapshot", async () => {
  const f = await fixture();
  const sessionStore = new InMemorySessionStore();
  await sessionStore.append(
    { projectKey: projectKey(f.root), sessionId: "target" },
    transcriptEntries(f.target),
  );
  const started = deferred(),
    release = deferred();
  const load = sessionStore.load.bind(sessionStore);
  sessionStore.load = async (key) => {
    const rows = await load(key);
    sessionStore.load = load;
    started.resolve();
    await release.promise;
    return rows;
  };
  const options = { zpi: f.zpi, sessionStore };
  const continuing = openedHistory({ ...options, continue: true }, f.root);
  await started.promise;
  try {
    await expect(deleteSession("target", { ...options, dir: f.root })).rejects.toThrow("Session is active");
  } finally {
    release.resolve();
    await continuing;
  }
  await deleteSession("target", { ...options, dir: f.root });
  expect(await getSessionInfo("target", { ...options, dir: f.root })).toBeUndefined();
});

test.each([null, [], {}, undefined])(
  "remote resume cannot recover a stale local copy on load returning %j",
  async (value) => {
    const f = await fixture();
    const sessionStore = { append: async () => {}, load: async () => value as never };
    const options = { zpi: f.zpi, resume: "target" };
    await expect(openedHistory({ ...options, sessionStore }, f.root)).rejects.toThrow(
      value === null || Array.isArray(value) ? "Session not found" : "Invalid sessionStore.load result",
    );
    const local = await openedHistory(options, f.root);
    expect(JSON.stringify(local.entries)).toContain("First request");
  },
);

test("store-backed pages hydrate only the matching sessions needed for the requested window", async () => {
  const { projectKey, transcriptEntries } = await import("../src/session-store.ts");
  const f = await fixture();
  const foreign = SessionManager.inMemory(join(f.root, "other"), { id: "foreign" });
  const older = SessionManager.inMemory(f.root, { id: "older" });
  const transcripts = new Map([
    ["foreign", transcriptEntries(foreign)],
    ["target", transcriptEntries(f.target)],
    ["older", transcriptEntries(older)],
  ]);
  const loaded: string[] = [];
  const store = {
    append: async () => {},
    listSessions: async () => [
      { sessionId: "corrupt", mtime: 1 },
      { sessionId: "target", mtime: 3 },
      { sessionId: "older", mtime: 2 },
      { sessionId: "foreign", mtime: 4 },
    ],
    load: async (key: { projectKey: string; sessionId: string }) => {
      expect(key.projectKey).toBe(projectKey(f.root));
      loaded.push(key.sessionId);
      const entries = transcripts.get(key.sessionId);
      if (!entries) throw new Error("Unused transcript must not be loaded");
      return entries;
    },
  };
  expect(await listSessions({ dir: f.root, sessionStore: store, limit: 1, offset: 1 })).toMatchObject([
    { sessionId: "older" },
  ]);
  expect(loaded).toEqual(["foreign", "target", "older"]);
});

test("message uuids prefer declared inputId over the legacy sdk.user text association", async () => {
  const f = await fixture();
  f.target.appendCustomEntry("sdk.user", { uuid: "legacy-uuid", text: "Same text" });
  f.target.appendMessage({ role: "user", content: "Same text", inputId: "declared-uuid", timestamp: 4 });
  f.target.appendMessage({ role: "user", content: "Same text", timestamp: 5 });
  const entries = f.target.getEntries();
  const ids = messageUuids(entries);
  const users = entries.filter((e) => e.type === "message" && e.message.role === "user");
  expect(users).toHaveLength(3);
  const [first, declared, repeated] = users.map((e) => ids.get(e.id));
  expect(declared).toBe("declared-uuid");
  // The declared association consumes the pending legacy record, so a later message with the
  // same text can no longer inherit the legacy uuid by content equality.
  expect(repeated).toBe(stableUuid(users[2].id));
  expect(first).toBe(stableUuid(users[0].id));
});

test("a local fork at a tool declaration can finish its own remapped call", async () => {
  const f = await fixture();
  const { forkSession } = await import("../src/sessions.ts");
  const declaration = f.target.appendMessage({
    ...emptyAssistant(fakeModel("")),
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: "provider-call", name: "inspect", arguments: {} }],
  });
  const result = {
    role: "toolResult" as const,
    toolCallId: "provider-call",
    toolName: "inspect",
    timestamp: 2,
    isError: false,
    content: [{ type: "text" as const, text: "source result" }],
  };
  f.target.appendMessage(result);
  const { sessionId } = await forkSession("target", { zpi: f.zpi, upToMessageId: stableUuid(declaration) });
  const clone = SessionManager.open(sessionPath(sessionId, f.zpi));
  const assistant = clone.getEntries().find((e) => e.type === "message" && e.message.role === "assistant");
  if (
    assistant?.type !== "message" ||
    assistant.message.role !== "assistant" ||
    assistant.message.content[0]?.type !== "toolCall"
  )
    throw new Error("Missing copied tool call");
  const callId = assistant.message.content[0].id;
  expect(callId).not.toBe("provider-call");
  clone.appendMessage({ ...result, toolCallId: callId, content: [{ type: "text", text: "fork result" }] });
  const db = new DatabaseSync(clone.getDatabasePath()!, { readOnly: true });
  try {
    expect(
      db
        .prepare(
          "select data->>'$.state.output' output from part where session_id=? and data->>'$.type'='tool'",
        )
        .all(sessionId),
    ).toEqual([{ output: "fork result" }]);
    expect(
      db
        .prepare(
          "select data->>'$.state.output' output from part where session_id=? and data->>'$.type'='tool'",
        )
        .all("target"),
    ).toEqual([{ output: "source result" }]);
  } finally {
    db.close();
  }
});
