import { spawnSync } from "node:child_process";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ResponsesSession } from "@zpi-dev/ai/api/responses-session";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorLog, maxErrorLogBytes } from "../src/main/error-log.ts";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-error-log-"));
  directories.push(dir);
  return dir;
}

it("appends JSON records beside sessions and preserves earlier errors across restarts", async () => {
  const dir = await directory();
  const log = new ErrorLog(dir, { version: "0.1.17" });
  expect(log.path).toBe(join(dir, "agent", "logs", "error.log"));
  const error = new Error("storage failed\nsecond line");
  log.write("agent.run", error, { sessionId: "session-1", runId: "run-1" });
  new ErrorLog(dir).write("main.startup", "failed again");
  const records = (await readFile(log.path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records).toHaveLength(2);
  expect(records[0]).toMatchObject({
    source: "agent.run",
    version: "0.1.17",
    sessionId: "session-1",
    runId: "run-1",
    message: error.message,
    stack: error.stack,
    pid: process.pid,
  });
  expect(Number.isNaN(Date.parse(records[0].time))).toBe(false);
  expect(records[1]).toMatchObject({ source: "main.startup", message: "failed again" });
  expect((await stat(log.path)).mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === "win32").each([
  ["startup", "symbolic"],
  ["startup", "hard"],
  ["append", "symbolic"],
  ["append", "hard"],
  ["rotation", "symbolic"],
  ["rotation", "hard"],
])("error log %s does not change an unrelated %s link", async (stage, type) => {
  const dir = await directory();
  const target = join(dir, "unrelated");
  const path = join(dir, "agent", "logs", "error.log");
  const linked = stage === "rotation" ? `${path}.1` : path;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const active = stage === "startup" ? undefined : new ErrorLog(dir);
  await mkdir(dirname(path), { recursive: true });
  if (stage === "append") await rm(path);
  if (stage === "rotation") await writeFile(path, "x".repeat(maxErrorLogBytes));
  await writeFile(target, "untouched");
  await (type === "hard" ? link : symlink)(target, linked);
  const log = active ?? new ErrorLog(dir);
  log.write("main", "one");
  log.write("main", "two");
  expect(await readFile(target, "utf8")).toBe("untouched");
  expect((await lstat(linked)).isSymbolicLink()).toBe(type === "symbolic");
  expect((await stat(linked)).ino).toBe((await stat(target)).ino);
  if (stage === "rotation") expect((await stat(path)).size).toBe(maxErrorLogBytes);
  expect(stderr).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform === "win32")(
  "startup and error logging never wait for a FIFO reader",
  async () => {
    const dir = await directory();
    const path = join(dir, "agent", "logs", "error.log");
    await mkdir(dirname(path), { recursive: true });
    expect(spawnSync("mkfifo", [path]).status).toBe(0);
    const source = new URL("../src/main/error-log.ts", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { ErrorLog } from ${JSON.stringify(source)};
    new ErrorLog(process.argv[1]).write("main","synthetic");
  `,
        dir,
      ],
      { timeout: 3000, encoding: "utf8" },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr.match(/could not write the error log/g)).toHaveLength(1);
    expect((await lstat(path)).isFIFO()).toBe(true);
  },
);

it("redacts common credentials from error messages, stacks and diagnostic context", async () => {
  const log = new ErrorLog(await directory());
  const secrets = [
    "bearer-secret",
    "sk-test123456789",
    "key-secret",
    "access-secret",
    "refresh-secret",
    "oauth-code",
    "eyJabcd.eyJefgh.signature",
  ];
  log.write(
    "provider",
    new Error(
      `Bearer ${secrets[0]} ${secrets[1]} apiKey="${secrets[2]}" access_token=${secrets[3]} refresh_token='${secrets[4]}' ${secrets[6]}`,
    ),
    {
      file: `http://localhost/callback?code=${secrets[5]}&state=state-secret`,
    },
  );
  const contents = await readFile(log.path, "utf8");
  for (const secret of [...secrets, "state-secret"]) expect(contents).not.toContain(secret);
  expect(contents).toContain("[REDACTED]");
  log.write(
    "provider",
    "Authorization: Basic basic-secret; API key provided: provided-secret; token=query-secret",
  );
  const additional = await readFile(log.path, "utf8");
  for (const secret of ["basic-secret", "provided-secret", "query-secret"])
    expect(additional).not.toContain(secret);
  log.write(
    "renderer.console",
    "Loading 'data:font/woff2;base64,BINARY_PAYLOAD' failed at https://user:password-secret@example.com",
  );
  const binary = await readFile(log.path, "utf8");
  expect(binary).not.toContain("BINARY_PAYLOAD");
  expect(binary).not.toContain("password-secret");
  expect(binary).toContain("data:font/woff2;base64,[OMITTED]");
});

it("redacts complete cookie and authorization lines and preserves adjacent diagnostics", async () => {
  const log = new ErrorLog(await directory());
  const error = new Error(
    [
      "Request failed",
      "Authorization: Token synthetic-private-auth",
      "cOoKiE: a=synthetic-private-first; b=synthetic-private-second",
      "Set-Cookie: sid=synthetic-private-id; extra=synthetic-private-extra",
      "Proxy-Authorization: Digest realm=synthetic-private-realm, response=synthetic-private-response",
      "Trace: keep-here",
    ].join("\r\n"),
  );
  log.write("provider.headers", error, {
    headers: "request cookie=a=synthetic-private-a; b=synthetic-private-b\nstatus=403",
  });
  const text = await readFile(log.path, "utf8");
  expect(text).not.toContain("synthetic-private-");
  const entry = JSON.parse(text);
  expect(entry.message).toContain("Request failed");
  expect(entry.message).toContain("Trace: keep-here");
  expect(entry.stack).toContain("Trace: keep-here");
  expect(entry.headers).toContain("status=403");
});

it("redacts sensitive header context keys and escaped header values in serialized diagnostics", async () => {
  const log = new ErrorLog(await directory(), { AUTHORIZATION: "Token synthetic-private-auth" });
  log.write("provider.context", "failure", {
    Cookie: "a=synthetic-private-cookie; b=synthetic-private-cookie2",
    "Set-Cookie": "session=synthetic-private-session",
    "Proxy-Authorization": "Negotiate synthetic-private-proxy",
    apiKey: "synthetic-private-apikey",
    "X-API-Key": "synthetic-private-x",
    accessToken: "synthetic-private-token",
    refresh_token: "synthetic-private-refresh",
    clientSecret: "synthetic-private-client",
    password: "synthetic-private-password",
    apiKeyLength: 18,
    headers: JSON.stringify({
      Authorization: 'Digest realm="synthetic-private-name", response="synthetic-private-reply"',
      Cookie: "id=synthetic-private-1; id2=synthetic-private-2",
      trace: "visible",
    }),
    status: 403,
  });
  const text = await readFile(log.path, "utf8");
  expect(text).not.toContain("synthetic-private-");
  const entry = JSON.parse(text);
  expect(entry.headers).toContain('"trace":"visible"');
  expect(entry.status).toBe(403);
  expect(entry.apiKeyLength).toBe(18);
});

it("redacts JSON embedded in errors and preserves adjacent traces", async () => {
  const log = new ErrorLog(await directory());
  const details = JSON.stringify({
    Cookie: "sid=synthetic-private-cookie; other=synthetic-private-extra",
    apiKey: "synthetic-private-key",
    Authorization: 'Digest realm="synthetic-private-name", response="synthetic-private-response"',
    trace: "retain",
  });
  const message = JSON.stringify({ cause: details });
  log.write("provider", new Error(message), {
    nested: JSON.stringify({ error: message }),
    header: JSON.stringify({
      cause: 'Authorization: Digest realm="quoted\\nInfo: synthetic-private-token"\r\nTrace: retain',
    }),
  });
  const text = await readFile(log.path, "utf8");
  expect(text).not.toContain("synthetic-private-");
  const entry = JSON.parse(text);
  for (const value of [entry.message, entry.stack, entry.nested, entry.header]) {
    expect(value).toContain("retain");
  }
});

it("redacts truncated and repeatedly encoded credential values", async () => {
  const log = new ErrorLog(await directory());
  let message = JSON.stringify({ Cookie: "a=synthetic-private-first; b=synthetic-private-second" });
  const partial = message.slice(0, -2);
  const truncated = JSON.stringify({ cause: message }).slice(0, -5);
  for (let i = 0; i < 8; i++) message = JSON.stringify({ cause: message });
  log.write("provider", new Error(truncated), { partial, nested: message });
  const text = await readFile(log.path, "utf8");
  expect(text).not.toContain("synthetic-private-");
  expect(JSON.parse(text).message).toContain("[REDACTED]");
});

it("rotates a full log and retains only the most recent backup", async () => {
  const log = new ErrorLog(await directory());
  await writeFile(log.path, "a".repeat(maxErrorLogBytes));
  log.write("main", "first rollover");
  expect((await stat(`${log.path}.1`)).size).toBe(maxErrorLogBytes);
  expect(JSON.parse(await readFile(log.path, "utf8")).message).toBe("first rollover");
  await writeFile(log.path, "b".repeat(maxErrorLogBytes));
  log.write("main", "second rollover");
  expect((await readFile(`${log.path}.1`, "utf8"))[0]).toBe("b");
  expect(await readdir(dirname(log.path))).toEqual(["error.log", "error.log.1"]);
  log.write("main", "x".repeat(maxErrorLogBytes));
  expect((await stat(log.path)).size).toBeLessThan(maxErrorLogBytes);
});

it("never throws when the log directory cannot be written, and warns once", async () => {
  const dir = await directory();
  const file = join(dir, "not-a-directory");
  await writeFile(file, "existing file");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const log = new ErrorLog(file);
  expect(() => log.write("main", new Error("original failure"))).not.toThrow();
  log.write("main", "another failure");
  expect(stderr).toHaveBeenCalledTimes(1);
  expect(await readFile(file, "utf8")).toBe("existing file");
});

it("persists all media omission fields and the originating session ID without media data", async () => {
  const log = new ErrorLog(await directory());
  log.mediaProjection(
    {
      omittedMediaCount: 3,
      projectedMediaBytes: 40,
      retainedMediaCount: 2,
      totalMediaBytes: 80,
      evictionFrontier: { messageIndex: 4, blockIndex: 1 },
    },
    { sessionId: "media-session", provider: "fake", modelId: "fake" },
  );
  const record = JSON.parse(await readFile(log.path, "utf8"));
  expect(record).toMatchObject({
    source: "model.media_projection",
    sessionId: "media-session",
    provider: "fake",
    modelId: "fake",
    omittedMediaCount: 3,
    projectedMediaBytes: 40,
    retainedMediaCount: 2,
    totalMediaBytes: 80,
    evictionFrontier: { messageIndex: 4, blockIndex: 1 },
  });
  expect(record).not.toHaveProperty("data");
});

it("persists Responses transport counters and recovery reasons with session context", async () => {
  const log = new ErrorLog(await directory());
  const session = new ResponsesSession();
  log.responsesTransport(
    {
      event: "reconnect",
      transport: "websocket",
      warmup: false,
      reason: "connection_limit",
      stats: { ...session.diagnostics, connectionsCreated: 2, deltaRequests: 3, reconnects: 1 },
    },
    { sessionId: "session", provider: "openai", modelId: "gpt-6.1-terra" },
  );
  session.dispose();
  const record = JSON.parse(await readFile(log.path, "utf8"));
  expect(record).toMatchObject({
    source: "model.responses_transport",
    sessionId: "session",
    provider: "openai",
    modelId: "gpt-6.1-terra",
    event: "reconnect",
    transport: "websocket",
    reason: "connection_limit",
    connectionsCreated: 2,
    deltaRequests: 3,
    reconnects: 1,
  });
  expect(record).not.toHaveProperty("stats");
});
