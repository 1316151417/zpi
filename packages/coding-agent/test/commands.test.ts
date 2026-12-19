import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@zpi-dev/ai";
import { expect, it } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { parseInput } from "../src/index.ts";
import { fixture } from "./helpers/resource-fixture.ts";

it.each([
  "/中文读杠",
  "/",
  "/tmp/project 请检查这个目录",
  "/compact-extra",
  "/init.md",
  "/init/path",
  "/unknown task\nmore details",
  "  /中文输入\n保留空白  ",
  "$100",
  "$100 is the price",
  "$unknown task",
  "$review",
  "$review check",
  "  $review\ncheck sources  ",
  "$中文",
  "$HOME/path",
  "@hello",
  "@someone@example.com",
  "@/tmp/missing",
])("preserves ordinary input as a prompt: %j", (text) => {
  expect(parseInput(text)).toEqual({ kind: "prompt", text });
});

it.each(["init", "compact"] as const)("recognizes only the exact /%s command", (name) => {
  expect(parseInput(`/${name}`)).toEqual({ kind: name, args: "" });
  expect(parseInput(`  /${name}\t first line\nsecond line  `)).toEqual({
    kind: name,
    args: "first line\nsecond line",
  });
});

it("init targets the Git root even when nested overrides supply the instructions", async () => {
  const f = await fixture((_, r) => done(r));
  await mkdir(join(f.dir, ".git"));
  await writeFile(join(f.cwd, "AGENTS.override.md"), "local policy");
  const input = await f.session.prepareInput("/init");
  expect(input).toMatchObject({
    kind: "prompt",
    text: expect.stringContaining(`Inspect this project (${f.dir})`),
  });
  expect(input).toMatchObject({ text: expect.stringContaining("Never modify AGENTS.override.md") });
});

it("init uses the normal read/edit loop and preserves an existing project's instructions", async () => {
  const f = await fixture((_, r, index) => {
    const calls = [
      { name: "read", arguments: { path: "AGENTS.md" } },
      {
        name: "edit",
        arguments: { path: "AGENTS.md", edits: [{ oldText: "old rule", newText: "new rule" }] },
      },
    ];
    if (index < 2) {
      send(
        r,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: `init-${index}`,
              type: "function",
              function: { name: calls[index].name, arguments: JSON.stringify(calls[index].arguments) },
            },
          ],
        }),
      );
      done(r, "tool_calls");
    } else {
      send(r, chunk({ content: "updated" }));
      done(r);
    }
  });
  await writeFile(join(f.cwd, "AGENTS.md"), "Keep this paragraph.\nold rule\n");
  await f.session.submit("/init preserve rules");
  expect(await readFile(join(f.cwd, "AGENTS.md"), "utf8")).toBe("Keep this paragraph.\nnew rule\n");
  const request = JSON.stringify(f.server.requests[0]);
  expect(request).toContain("read it first");
  expect(request).toContain(`Inspect this project (${f.cwd})`);
  expect(request).toContain("Additional requirements: preserve rules");
  await f.session.prompt("next");
  expect(getCurrentSystemPrompt(f.session.messages)).toContain("new rule");
  expect(getCurrentSystemPrompt(f.session.messages)).not.toContain("old rule");
});
