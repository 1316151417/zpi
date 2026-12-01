import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SessionManager } from "@zpi-dev/coding-agent";
import { killAfterWrite } from "./interrupt.mjs";

const [phase, file] = process.argv.slice(2);
if (phase === "crash") killAfterWrite(/insert into part\s*\(/i);
const manager = SessionManager.open(file);
const [header, ...entries] = readFileSync(file, "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.deepEqual(manager.getHeader(), header);
assert.deepEqual(manager.getEntries(), entries);
assert.deepEqual(SessionManager.open(manager.getSessionFile()).getEntries(), entries);
