import { DatabaseSync } from "node:sqlite";

// Instrument the actual writer in this child process. The parent process uses a fresh connection.
function onWrite(callback) {
  const probe = new DatabaseSync(":memory:");
  const statement = Object.getPrototypeOf(probe.prepare("select 1"));
  probe.close();
  const run = statement.run;
  statement.run = function (...args) {
    callback("before", this.sourceSQL, args);
    const result = run.apply(this, args);
    callback("after", this.sourceSQL, args);
    return result;
  };
}
export function killAfterWrite(sql) {
  onWrite((stage, statement) => {
    if (stage === "after" && sql.test(statement)) process.kill(process.pid, "SIGKILL");
  });
}
export function interruptUserMessage() {
  let seenUser = false;
  onWrite((stage, sql, args) => {
    if (stage === "after" && /insert into message\s*\(/i.test(sql)) {
      seenUser = args.some((a) => typeof a === "string" && a.includes('"kind":"user_prompt"'));
    }
    if (stage === "before" && seenUser && /insert into part\s*\(/i.test(sql))
      process.kill(process.pid, "SIGKILL");
  });
}
