import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { JsonObject } from "@zpi-dev/ai";
import { chunk, done, send } from "../fake-server.ts";

export function writeVisualizations(
  body: JsonObject,
  response: ServerResponse,
  fragments: string[],
  titles?: string[],
) {
  const messages = body.messages as { content: string }[];
  const match = messages
    .flatMap(({ content }) =>
      typeof content === "string"
        ? [...content.matchAll(/Visualization directory: ("(?:[^"\\]|\\.)*")/gu)]
        : [],
    )
    .at(-1);
  if (!match) throw new Error("Missing visualization directory");
  const paths = fragments.map((_, i) => join(JSON.parse(match[1]), `figure-${i + 1}.html`));
  send(
    response,
    chunk({
      tool_calls: fragments.map((content, index) => ({
        index,
        id: `figure-${index}`,
        type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: paths[index], content }) },
      })),
    }),
  );
  done(response, "tool_calls");
  return paths.map((path, i) => ({
    path,
    marker: `::visualize${JSON.stringify({ path, title: titles?.[i] ?? `组件 ${i + 1}` })}`,
  }));
}
