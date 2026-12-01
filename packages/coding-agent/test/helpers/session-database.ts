import { DatabaseSync } from "node:sqlite";
import { SessionManager } from "@zpi-dev/coding-agent";

/** Read durable rows on a second connection without invoking runtime crash recovery. */
export function storedRows(manager: SessionManager) {
  const db = new DatabaseSync(manager.getDatabasePath() as string, { readOnly: true });
  try {
    const id = manager.getSessionId();
    return ["session", "message", "part", "session_entry", "session_input"].map((table) =>
      db
        .prepare(
          `select * from ${table} where ${table === "session" ? "id" : "session_id"} = ? order by rowid`,
        )
        .all(id),
    );
  } finally {
    db.close();
  }
}

/** A point-in-time copy including committed WAL frames. Recovery must only mutate the copy. */
export function copySession(manager: SessionManager, destination: string) {
  const db = new DatabaseSync(manager.getDatabasePath() as string, { readOnly: true });
  try {
    db.prepare("vacuum into ?").run(destination);
  } finally {
    db.close();
  }
  return SessionManager.openById(destination, manager.getSessionId());
}
