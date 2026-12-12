import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { forkSession, getSessionMessages } from "@zpi-dev/agent-sdk";
import {
  createAgentSession,
  ModelRuntime,
  openSessionDatabase,
  SessionManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { Type } from "typebox";
import { writeMessage } from "../../packages/coding-agent/src/core/session-sqlite/messages.ts";
import { fakeConfig } from "../../tests/fake-server.ts";
import { interruptUserMessage, killAfterWrite } from "./interrupt.mjs";
import { answer, continued, conversation, parentId, summary, zpiModel } from "./scenario.mjs";
import { zpiSubagent } from "./subagent.mjs";
import { verifyUpgrade } from "./upgrade.mjs";

const [phase, output] = process.argv.slice(2);
const agentDir = join(homedir(), ".zpi", "sdk");
const metaPath = join(output, "zpi-live.json");
if (phase === "crash") {
  killAfterWrite(/insert into session\s*\(/i);
  await forkSession(parentId);
  throw new Error("fork fault was not reached");
}
const manager =
  phase === "write"
    ? SessionManager.create(output, undefined, { id: parentId })
    : SessionManager.open(JSON.parse(readFileSync(metaPath, "utf8")).locator);
if (phase === "write" || phase === "resume") await zpiSubagent(phase, manager.getDatabasePath(), output);
const dbPath = manager.getDatabasePath();
if (phase === "crash-legacy-user") {
  // 0.4.7 staged the native string message outside the part transaction.
  const db = openSessionDatabase(dbPath);
  interruptUserMessage();
  writeMessage(
    db,
    parentId,
    { role: "user", content: "interrupted user", timestamp: Date.now() },
    {
      id: "legacy-interrupted",
      parentId: manager.getLastEntry().id,
      type: "message",
      timestamp: new Date().toISOString(),
    },
  );
  throw new Error("legacy user transaction fault was not reached");
}
const fixture = conversation(dbPath);
const server = await zpiModel((messages) => fixture.reply(messages));
let session;
try {
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerProvider("fake", {
    baseUrl: server.url,
    models: [fakeConfig(server.url)],
    apiKey: "test-only",
  });
  ({ session } = await createAgentSession({
    cwd: output,
    agentDir,
    homeDir: process.env.HOME,
    sessionManager: manager,
    systemPrompt: "Storage parity",
    modelRuntime,
    compaction: { enabled: false, keepRecentTokens: 10 },
    resourceLoader: new StaticResourceLoader(),
    customTools: [
      {
        name: "echo",
        label: "Echo",
        description: "Echo a test result",
        parameters: Type.Object({ value: Type.String() }),
        execute: async () => ({ content: [{ type: "text", text: fixture.echo() }], details: undefined }),
      },
    ],
  }));
  if (phase === "crash-user") {
    interruptUserMessage();
    await session.prompt("interrupted user");
    throw new Error("user transaction fault was not reached");
  }
  if (phase === "write") {
    await fixture.initialTurns((text) => session.prompt(text));
    const pageTexts = [];
    let pageCount = 0;
    for (let offset = 0; ; offset += 9) {
      const rows = await getSessionMessages(parentId, { offset, limit: 9 });
      if (!rows.length) break;
      pageCount++;
      pageTexts.push(
        ...rows
          .map((r) => r.message.content)
          .filter((c) => typeof c === "string" && c.startsWith("parity page ")),
      );
    }
    let admitted;
    assert.equal(dbPath, join(homedir(), ".zpi", "cli", "db", "db.sqlite"));
    fixture.beforeReply = () => {
      assert(session.steer("parity queued", { queueOnly: true, inputId: "parity-queue" }));
      const db = new DatabaseSync(dbPath, { readOnly: true });
      admitted = db
        .prepare(
          "select status from session_input where json_extract(payload,'$.text')='parity queued' and session_id=?",
        )
        .get(parentId)?.status;
      db.close();
    };
    await session.prompt("parity busy");
    assert.equal(admitted, "admitted");
    assert(manager.getEntries().some((e) => e.type === "message" && e.message.content === "parity queued"));
    const child = await forkSession(parentId);
    fixture.compacting = true;
    await session.compact();
    assert(manager.getEntries().some((e) => e.type === "compaction" && e.summary.includes(summary)));
    writeFileSync(
      metaPath,
      JSON.stringify({
        dbPath,
        checkpoints: fixture.checkpoints,
        locator: manager.getSessionFile(),
        child: child.sessionId,
        pageCount,
        pageTexts,
        admitted,
      }),
    );
  } else if (phase === "recover-user") {
    assert(!manager.getEntries().some((entry) => entry.id === "legacy-interrupted"));
    await session.prompt("after interrupted write");
    assert(
      manager
        .getEntries()
        .findLast((e) => e.type === "message")
        .message.content.some((p) => p.type === "text" && p.text === answer),
    );
  } else {
    await session.prompt(continued);
    assert(JSON.stringify(fixture.messages).includes(summary));
    const backup = await verifyUpgrade(
      dbPath,
      join(output, "upgrade-zpi"),
      "0002_zpi_sequence_guards",
      (path) => {
        const db = openSessionDatabase(path);
        return { db, close: () => db.close() };
      },
    );
    writeFileSync(join(output, "zpi-upgrade.json"), JSON.stringify(backup));
  }
} finally {
  session?.dispose();
  await server.close();
}
