import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEditToolDefinition, replaceAllEdit } from "@zpi-dev/coding-agent";
import { expect, test } from "vitest";
import { directory } from "./helpers/session-fixture.ts";

test.each([
  {
    label: "preserves corresponding line endings inside a normalized multiline replacement",
    before: "head\nold\r\nmiddle\nold\rtail",
    oldText: "old\nmiddle\nold",
    newText: "new\nmiddle\nnew",
    after: "head\nnew\r\nmiddle\nnew\rtail",
  },
  {
    label: "keeps a missing final newline and a BOM during a whole-file replacement",
    before: "\ufeffold\r\nunchanged\nold",
    oldText: "old\r\nunchanged\nold",
    newText: "new\r\nunchanged\nnew",
    after: "\ufeffnew\r\nunchanged\nnew",
  },
  {
    label: "keeps mixed endings in an exact replacement that adds lines",
    replaceAll: true,
    before: "old\r\nunchanged\nold\r",
    oldText: "old\r\nunchanged\nold\r",
    newText: "new\r\nline\r\nunchanged\nnew\r\nline\r",
    after: "new\r\nline\r\nunchanged\nnew\r\nline\r",
  },
  {
    label: "honors explicitly changed endings in an exact full-file replacement",
    replaceAll: true,
    before: "a\r\nb\n",
    oldText: "a\r\nb\n",
    newText: "a\nb\n",
    after: "a\nb\n",
  },
  {
    label: "keeps the local style for a normal full-file edit with an exact CRLF input",
    before: "old\r\nmore\r\n",
    oldText: "old\r\nmore\r\n",
    newText: "new\nmore\n",
    after: "new\r\nmore\r\n",
  },
  {
    label: "retains CRLF when the old and new snippets use normalized LF",
    before: "old\r\nmore\r\n",
    oldText: "old\nmore\n",
    newText: "new\nmore\n",
    after: "new\r\nmore\r\n",
  },
  {
    label: "still adopts the source ending for lines inserted into a partial block",
    before: "head\nold\r\ntail\n",
    oldText: "old",
    newText: "new\nline",
    after: "head\nnew\r\nline\r\ntail\n",
  },
])("native edit $label", async ({ before, oldText, newText, after, replaceAll }) => {
  const cwd = await directory();
  const path = join(cwd, "sample.txt");
  await writeFile(path, before);
  const edit = replaceAll ? replaceAllEdit(oldText, newText) : { oldText, newText };
  await createEditToolDefinition(cwd).execute("replace", { path, edits: [edit] });
  expect(await readFile(path, "utf8")).toBe(after);
});

test("model-supplied properties cannot opt native edits out of uniqueness checks", async () => {
  const cwd = await directory();
  const path = join(cwd, "sample.txt");
  await writeFile(path, "old old");
  const edit = { oldText: "old", newText: "new", replace_all: true, replaceAll: true };
  await expect(createEditToolDefinition(cwd).execute("edit", { path, edits: [edit] })).rejects.toThrow(
    "2 occurrences",
  );
  expect(await readFile(path, "utf8")).toBe("old old");
});
