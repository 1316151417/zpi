import { DatabaseSync } from "node:sqlite";
export const parentId = "session-storage-parity";
export const toolInput = { value: "parity tool payload" };
export const toolOutput = "parity tool result";
export const summary = "PARITY_SUMMARY: retain the plan and the tool result";
export const pageInputs = Array.from({ length: 48 }, (_, i) => `parity page ${i + 1}`);
export const prompts = ["parity hello", "parity tool", ...pageInputs, "parity busy", "parity queued"];
export const continued = "parity after restart";
export const answer = "parity answer";

// Query from a separate connection at the model/tool boundary to observe only committed state.
function visibleAt(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const latest = db
      .prepare("select id, data from message where session_id=? order by sequence desc limit 1")
      .get(parentId);
    if (!latest) return null;
    return {
      kind: JSON.parse(latest.data).semantics?.kind,
      parts: db
        .prepare(
          "select json_extract(data,'$.type') as type,json_extract(data,'$.state.status') as status from part where message_id=? order by sequence",
        )
        .all(latest.id),
    };
  } finally {
    db.close();
  }
}

// The two adapters keep their own model protocols and call this fixture at their real model/tool boundaries.
export function conversation(dbPath) {
  let toolNext = false;
  const checkpoints = {};
  return {
    checkpoints,
    async initialTurns(send) {
      await send(prompts[0]);
      toolNext = true;
      await send(prompts[1]);
      for (const text of pageInputs) await send(text);
    },
    async reply(messages) {
      this.messages = messages;
      checkpoints.firstModel ??= visibleAt(dbPath);
      if (this.compacting) checkpoints.compacting = visibleAt(dbPath);
      const inject = this.beforeReply;
      this.beforeReply = undefined;
      await inject?.();
      if (toolNext) {
        toolNext = false;
        return { id: "parity-call", name: "echo", input: toolInput };
      }
      return this.compacting ? summary : answer;
    },
    echo() {
      checkpoints.tool = visibleAt(dbPath);
      return toolOutput;
    },
  };
}

// Serve the zpi OpenAI-compatible endpoint for both the main conversation and its real Agent tool.
export async function zpiModel(respond) {
  const { chunk, done, fakeServer, send } = await import("../../tests/fake-server.ts");
  return fakeServer(async (body, response) => {
    const reply = await respond(body.messages);
    if (typeof reply === "string") {
      send(response, chunk({ content: reply }));
      done(response);
      return;
    }
    const call = {
      index: 0,
      id: reply.id,
      type: "function",
      function: { name: reply.name, arguments: JSON.stringify(reply.input) },
    };
    send(response, chunk({ tool_calls: [call] }));
    done(response, "tool_calls");
  });
}
