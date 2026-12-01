// Drive the real Agent tool in each product. The local model delegates once and returns fixed text.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zpiModel } from "./scenario.mjs";

const parent = "subagent-storage-parity";
const delegate = "parity-delegate";
const prompt = "Delegate the storage check.";
const answer = "Confirmed child storage.";
const input = {
  description: "Check storage",
  prompt: "Check child storage.",
  subagent_type: "general-purpose",
};
const childMarker = "You are the storage parity worker.";
const parentAnswer = "Received child findings.";

export async function zcodeSubagent(phase, { load, store, dbPath, output }) {
  if (phase === "write") {
    const { createTestAgentRuntime } = await load("core/tests/test-agent-runtime");
    const { createTestModelFactory } = await load("core/tests/test-runtime-model");
    const { createTestSessionEventStore } = await load("core/tests/test-event-store");
    const usage = { inputTokens: 12, outputTokens: 3, totalTokens: 15 };
    let delegated = false;
    const runtime = createTestAgentRuntime(
      parent,
      {
        mode: "build",
        workingDirectory: output,
        modelStreaming: "off",
        subagents: { alwaysBackground: false, outputRootDir: join(output, "zcode-worker-output") },
        titleGeneration: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: store,
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            if (observation.invocationContext?.metadata?.querySource === "subagent")
              return { text: answer, finishReason: "stop", usage };
            if (delegated) return { text: parentAnswer, finishReason: "stop", usage };
            delegated = true;
            return {
              text: "",
              finishReason: "tool-calls",
              toolCalls: [{ id: delegate, name: "Agent", input }],
              usage,
            };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn(prompt);
    } finally {
      await runtime.close();
    }
  }
  const parentMessages = await store.messages({ sessionID: parent });
  const part = parentMessages.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.callID === delegate);
  assert.equal(part?.state.status, "completed", JSON.stringify(part));
  const id = part.metadata.childSessionId;
  const messages = await store.messages({ sessionID: id });
  assert(messages.some((m) => m.parts.some((p) => p.type === "text" && p.text === input.prompt)));
  assert(messages.some((m) => m.parts.some((p) => p.type === "text" && p.text === answer)));
  checkRows("zcode", phase, dbPath, output, id);
}

export async function zpiSubagent(phase, dbPath, output) {
  const { query, listSubagents, getSubagentMessages } = await import("@zpi-dev/agent-sdk");
  if (phase === "write") {
    const { fakeConfig } = await import("../../tests/fake-server.ts");
    let delegated = false;
    const server = await zpiModel((messages) => {
      if (JSON.stringify(messages).includes(childMarker)) return answer;
      if (delegated) return parentAnswer;
      delegated = true;
      return { id: delegate, name: "Agent", input };
    });
    try {
      const model = fakeConfig(server.url);
      const options = {
        sessionId: parent,
        cwd: output,
        model: model.id,
        tools: ["Agent"],
        agents: { "general-purpose": { description: "Check storage", prompt: childMarker, tools: [] } },
        zpi: { providers: { fixture: { apiKey: "fixture", baseUrl: server.url, models: [model] } } },
      };
      let result;
      for await (const message of query({ prompt, options })) if (message.type === "result") result = message;
      assert.equal(result?.subtype, "success", JSON.stringify(result));
    } finally {
      await server.close();
    }
  }
  const ids = await listSubagents(parent);
  assert.equal(ids.length, 1);
  const messages = await getSubagentMessages(parent, ids[0]);
  assert(messages.every((m) => m.parent_tool_use_id === delegate));
  assert(messages.some((m) => m.message.content === input.prompt));
  assert(
    messages.some(
      (m) => Array.isArray(m.message.content) && m.message.content.some((p) => p.text === answer),
    ),
  );
  checkRows("zpi", phase, dbPath, output);
}

function checkRows(product, phase, path, output, expectedId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const children = db
      .prepare("select id,parent_id,task_type from session where parent_id=? and task_type='subagent_child'")
      .all(parent);
    assert.equal(children.length, 1);
    const { id, ...session } = children[0];
    if (expectedId !== undefined) assert.equal(id, expectedId);
    const rows = db
      .prepare(`select m.sequence as msg_seq, json_extract(m.data,'$.role') as role,
      json_extract(m.data,'$.semantics.kind') as kind, p.sequence as seq,
      json_extract(p.data,'$.type') as type, json_extract(p.data,'$.text') as text
      from message m left join part p on p.message_id=m.id where m.session_id=? order by m.sequence,p.sequence`)
      .all(id);
    const conversation = rows
      .filter((r) => ["user_prompt", "assistant_response"].includes(r.kind))
      .map(({ msg_seq, ...row }) => row);
    assert.deepEqual(
      conversation.map((r) => [r.role, r.seq, r.type, r.text]),
      [
        ["user", 0, "text", input.prompt],
        ["assistant", 0, "step-start", null],
        ["assistant", 1, "text", answer],
        ["assistant", 2, "step-finish", null],
      ],
    );
    const messages = db.prepare("select * from message where session_id=? order by sequence").all(id);
    const parts = db
      .prepare(
        "select p.* from part p join message m on m.id=p.message_id where m.session_id=? order by m.sequence,p.sequence",
      )
      .all(id);
    const user = messages.find((m) => JSON.parse(m.data).semantics.kind === "user_prompt");
    const reply = messages.find((m) => JSON.parse(m.data).semantics.kind === "assistant_response");
    assert.equal(JSON.parse(reply.data).parentID, user.id);
    assert(parts.every((p) => p.session_id === id));
    const evidence = { id, session, rows, conversation, messages, parts };
    const filename = join(output, `${product}-subagent.json`);
    if (phase === "write") writeFileSync(filename, JSON.stringify(evidence));
    else assert.deepEqual(JSON.parse(JSON.stringify(evidence)), JSON.parse(readFileSync(filename, "utf8")));
  } finally {
    db.close();
  }
}
