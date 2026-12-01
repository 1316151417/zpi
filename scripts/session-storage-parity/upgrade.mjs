import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Re-run each product's sequence-backfill migration on a copy with committed messages.
export async function verifyUpgrade(source, directory, migrationId, open) {
  mkdirSync(directory);
  const path = join(directory, "db.sqlite");
  const before = new DatabaseSync(source, { readOnly: true });
  before.prepare("vacuum into ?").run(path);
  before.close();
  const previous = new DatabaseSync(path);
  const migrations = previous.prepare("select count(*) n from schema_migration").get().n;
  const messages = previous.prepare("select * from message order by id").all();
  const parts = previous.prepare("select * from part order by id").all();
  previous.exec("drop trigger message_sequence_autofill; drop trigger part_sequence_autofill");
  assert.equal(previous.prepare("delete from schema_migration where id=?").run(migrationId).changes, 1);
  const latest = previous
    .prepare(
      "select id from message where session_id='session-storage-parity' order by sequence desc limit 1",
    )
    .get().id;
  previous.prepare("update message set sequence=null where id=?").run(latest);
  previous
    .prepare(
      "update part set sequence=null where id=(select id from part where message_id=? order by sequence desc limit 1)",
    )
    .run(latest);
  previous.close();

  const writer = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {DatabaseSync} from "node:sqlite";
    const db=new DatabaseSync(process.argv[1]);
    db.exec("begin immediate");
    process.send("locked");
    process.once("message",()=>setTimeout(()=>{db.exec("commit");db.close();process.disconnect()},250));
  `,
      path,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(writer, "exit");
  await once(writer, "message");
  const start = performance.now();
  writer.send("release after 250ms");
  const { db, close } = await open(path);
  try {
    assert(performance.now() - start >= 200);
    assert.equal(db.prepare("pragma foreign_keys").get().foreign_keys, 1);
    assert.equal(db.prepare("pragma journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("pragma busy_timeout").get().timeout, 5000);
    assert.equal(db.prepare("select count(*) n from schema_migration").get().n, migrations);
    for (const trigger of ["message_sequence_autofill", "part_sequence_autofill"])
      assert(db.prepare("select 1 from sqlite_schema where name=?").get(trigger));
    assert.deepEqual(db.prepare("select * from part order by id").all(), parts);
    assert.deepEqual(db.prepare("select * from message order by id").all(), messages);
  } finally {
    close();
  }
  await exited;
  const backups = readdirSync(join(directory, "backup"));
  assert.equal(backups.length, 1);
  const backup = JSON.parse(readFileSync(join(directory, "backup", backups[0], "backup.json"), "utf8"));
  assert.equal(backup.database, "cli");
  assert.deepEqual(backup.migrations, [migrationId]);
  assert.deepEqual(
    backup.tables.map((table) => table.name),
    ["message", "part"],
  );
  return backup;
}
