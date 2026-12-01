// Exercise the checked-out TypeScript sources, including their actual SQLite migration runner.
// Some packages export dist files. Point their declared exports at the matching source files.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { interruptUserMessage, killAfterWrite } from "./interrupt.mjs";
import { answer, continued, conversation, parentId, summary } from "./scenario.mjs";
import { zcodeSubagent } from "./subagent.mjs";
import { verifyUpgrade } from "./upgrade.mjs";

const [phase, reference, output] = process.argv.slice(2);
const root = join(reference, "apps/zcode-cli");
const require = createRequire(join(reference, "package.json"));
const { createServer } = await import(pathToFileURL(require.resolve("vite")).href);
const aliases = [{ find: /^zod$/, replacement: join(reference, "node_modules/zod/index.js") }];
for (const directory of [join(reference, "packages"), join(root, "packages")]) {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const exports = typeof pkg.exports === "string" ? { ".": pkg.exports } : pkg.exports;
    for (const [subpath, target] of Object.entries(exports ?? {})) {
      const entry = typeof target === "string" ? target : (target.import ?? target.default);
      if (typeof entry !== "string" || !subpath.startsWith(".")) continue;
      const source = entry.startsWith("./dist/")
        ? entry.replace("./dist/", "./src/").replace(/\.js$/, ".ts")
        : entry;
      if (!existsSync(join(directory, name, source))) continue;
      const specifier = pkg.name + subpath.slice(1);
      aliases.push({
        find: new RegExp(`^${RegExp.escape(specifier)}$`),
        replacement: resolve(directory, name, source),
      });
    }
  }
}
const vite = await createServer({
  root,
  configFile: false,
  logLevel: "error",
  cacheDir: join(output, "vite"),
  server: { middlewareMode: true, watch: null },
  resolve: { alias: aliases },
  ssr: { noExternal: [/^@zcode\//] },
});
let store;
try {
  const load = (path) => vite.ssrLoadModule(`/packages/${path}.ts`);
  const { createSqliteSessionStore } = await load("adapters/src/storage/session-store/sqlite-session-store");
  const { createTestAgentRuntime } = await load("core/tests/test-agent-runtime");
  const { createTestSessionEventStore } = await load("core/tests/test-event-store");
  const { createToolRegistry } = await load("core/src/tool/registry");
  const dbPath = join(homedir(), ".zcode", "cli", "db", "db.sqlite");
  store = await createSqliteSessionStore();
  assert(existsSync(dbPath));
  if (phase === "write" || phase === "resume") await zcodeSubagent(phase, { load, store, dbPath, output });
  const fixture = conversation(dbPath);
  const registry = createToolRegistry();
  registry.register({
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    metadata: {
      concurrentSafe: true,
      destructive: false,
      name: "echo",
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
      description: "Echo a test result",
    },
    handler: async () => fixture.echo(),
  });
  const generateText = async (input) => {
    const reply = await fixture.reply(input.messages);
    const usage = { inputTokens: 50, outputTokens: 8, totalTokens: 58 };
    if (typeof reply !== "string") return { text: "", finishReason: "tool-calls", toolCalls: [reply], usage };
    return { text: fixture.compacting ? `<summary>${reply}</summary>` : reply, finishReason: "stop", usage };
  };
  const runtime = createTestAgentRuntime(
    parentId,
    {
      workingDirectory: output,
      modelStreaming: "off",
      mode: "yolo",
      systemPrompt: "Storage parity",
      agentName: "parity",
      titleGeneration: { enabled: false },
    },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: store,
      modelAdapter: { generateText },
      toolRegistry: registry,
    },
  );
  const messages = () => store.messages({ sessionID: parentId });
  const fork = async (sourceCommandId) => {
    const last = (await messages()).findLast(
      (m) => m.info.role === "assistant" && m.info.anchor?.boundaryMessageId,
    );
    const anchor = last.info.anchor;
    return runtime.forkStableConversationAtMessage({
      sourceCommandId,
      goalBoundary: anchor.goalBoundary,
      target: {
        orderedMessageIds: anchor.orderedMessageIds,
        boundaryMessageId: anchor.boundaryMessageId,
        transcriptTurnId: anchor.turnId,
        productTurnId: anchor.productTurnId ?? anchor.turnId,
      },
    });
  };
  if (phase === "crash-user") {
    await runtime.resumeFromStore();
    interruptUserMessage();
    await runtime.executeTurn("interrupted user");
    throw new Error("user transaction fault was not reached");
  }
  if (phase === "crash") {
    await runtime.resumeFromStore();
    killAfterWrite(/insert into session\s*\(/i);
    await fork("parity-fork-interrupted");
    throw new Error("fork fault was not reached");
  }
  if (phase === "write") {
    await fixture.initialTurns((text) => runtime.executeTurn(text));
    const { ConversationTopicPublisher } = await load(
      "bootstrap/src/zcode-protocol-v4/conversation-topic-publisher",
    );
    const { synthesizeEventsFromMessages } = await load(
      "bootstrap/src/zcode-protocol-v4/transcript-hydration",
    );
    const publisher = new ConversationTopicPublisher(parentId, "parity");
    publisher.rehydrate(synthesizeEventsFromMessages(await messages(), { sessionId: parentId }));
    const pageTexts = [];
    let beforeRowId;
    let pageCount = 0;
    while (true) {
      const page = publisher.getRowsRange({ beforeRowId, limit: 9 });
      pageCount++;
      pageTexts.unshift(
        ...page.rows
          .filter((row) => row.kind === "userInput" && row.text.startsWith("parity page "))
          .map((row) => row.text),
      );
      if (!page.hasMore) break;
      assert(page.rows.length > 0 && (beforeRowId === undefined || page.rows[0].rowId < beforeRowId));
      beforeRowId = page.rows[0].rowId;
    }
    let admitted;
    fixture.beforeReply = async () => {
      await runtime.steerTurn({ input: "parity queued", delivery: "queue" });
      admitted = await store.listSessionInputs({ sessionID: parentId });
      assert(admitted.some((row) => row.status === "admitted" && row.payload.text === "parity queued"));
    };
    await runtime.executeTurn("parity busy");
    // V4 promotes the FIFO head by scheduling a new turn carrying its durable queueItemId.
    const head = admitted.find((row) => row.status === "admitted");
    await runtime.executeTurn(head.payload.text, undefined, {
      intent: {
        queueItemId: head.id,
        sourceCommandId: head.id,
        kind: "sendText",
        requestedDelivery: "queue",
        admittedDelivery: "queue",
        admittedAt: head.time?.created ?? Date.now(),
        admissionSeq: head.admittedSequence,
      },
    });
    const afterQueue = await store.listSessionInputs({ sessionID: parentId });
    assert(afterQueue.some((row) => row.status === "promoted" && row.payload.text === "parity queued"));
    const child = await fork("parity-fork");
    fixture.compacting = true;
    await runtime.executeTurn("/compact");
    assert((await messages()).some((m) => m.parts.some((p) => p.type === "compaction")));
    writeFileSync(
      join(output, "zcode-live.json"),
      JSON.stringify({
        dbPath,
        checkpoints: fixture.checkpoints,
        pageCount,
        pageTexts,
        child: child.forkedSessionId,
      }),
    );
  } else if (phase === "recover-user") {
    await runtime.resumeFromStore();
    await runtime.executeTurn("after interrupted write");
    assert((await messages()).at(-1).parts.some((p) => p.type === "text" && p.text === answer));
  } else {
    await runtime.resumeFromStore();
    await runtime.executeTurn(continued);
    assert(JSON.stringify(fixture.messages).includes(summary));
    const backup = await verifyUpgrade(
      dbPath,
      join(output, "upgrade-zcode"),
      "0015_message_part_sequence_backfill_and_guard",
      async (path) => {
        const store = await createSqliteSessionStore({ dbPath: path });
        return { db: store.db, close: () => store.close() };
      },
    );
    writeFileSync(join(output, "zcode-upgrade.json"), JSON.stringify(backup));
  }
} finally {
  store?.close();
  await vite.close();
}
