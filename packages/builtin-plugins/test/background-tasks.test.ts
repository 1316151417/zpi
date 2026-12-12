import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolUpdateCallback } from "@zpi-dev/agent";
import { BackgroundTasks } from "@zpi-dev/builtin-plugins/background/tasks";
import { SessionManager } from "@zpi-dev/coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-background-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const port = { publish: vi.fn(), notify: vi.fn(async () => {}), error: vi.fn() };
  const runtime = new BackgroundTasks(dir, port);
  cleanup.push(() => runtime.close());
  const invoke = (params: unknown, signal?: AbortSignal, cwd = dir, update?: AgentToolUpdateCallback) =>
    runtime.tool("owner", cwd).execute("call", params, signal, update, {
      cwd,
      model: fakeModel(""),
      sessionManager: SessionManager.inMemory(),
      isIdle: () => false,
      getSystemPrompt: () => "",
    });
  const launch = async (command = "echo ready; sleep 30") => {
    await invoke({ command, description: "Service", run_in_background: true });
    const task = runtime.list("owner").at(-1);
    if (!task) throw new Error("Missing background task");
    return task;
  };
  return { dir, runtime, port, invoke, launch, logs: join(dir, "agent", "tool-output", "owner") };
}

test.skipIf(process.platform === "win32")(
  "tracks foreground shell descendants after their root exits and stops them on close",
  async () => {
    const f = await fixture();
    const result = await f.invoke({ command: "sleep 30 & echo $!" });
    const task = f.runtime.list("owner")[0];
    expect(task).toMatchObject({ status: "running", autoBackgrounded: true });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(task.taskId) });
    const pid = Number((await f.runtime.read("owner", task.taskId)).output.trim());
    expect(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid).toBe(true);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(alive()).toBe(true);
      await f.runtime.close();
      expect(alive()).toBe(false);
      expect(f.runtime.list("owner")[0].status).toBe("cancelled");
    } finally {
      if (alive()) process.kill(pid, "SIGTERM");
    }
  },
);

test("background launch detaches from turn abort and timeout; owner can read and stop the process tree", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const result = await f.invoke(
    { command: "echo ready; sleep 30 & echo $!; wait", timeout: 10, run_in_background: true },
    abort.signal,
  );
  const task = f.runtime.list("owner")[0];
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining(task.taskId) });
  abort.abort();
  await expect.poll(async () => (await f.runtime.read("owner", task.taskId)).output).toContain("ready");
  const pid = Number((await readFile(task.outputPath, "utf8")).trim().split("\n").at(-1));
  expect(task.status).toBe("running");
  await expect(f.runtime.stop("other", task.taskId)).rejects.toThrow("不存在");
  await expect(f.runtime.read("other", task.taskId)).rejects.toThrow("不存在");
  await f.runtime.stop("owner", task.taskId);
  expect(f.runtime.list("owner")[0].status).toBe("cancelled");
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
  await f.runtime.stop("owner", task.taskId);
  await expect(f.runtime.stop("owner", task.taskId, true)).rejects.toThrow("not running");
  expect(f.port.notify).not.toHaveBeenCalled();
});

test("foreground commands return output and failures; eligible deadline hands off the same process", async () => {
  const f = await fixture();
  expect(await f.invoke({ command: "printf hello" })).toMatchObject({
    isError: false,
    content: [{ text: "hello" }],
  });
  expect(await f.invoke({ command: "echo bad >&2; exit 7" })).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("exit code 7") }],
  });
  expect(f.runtime.list("owner")).toHaveLength(0);
  await f.invoke({ command: "echo once; sleep 0.15; echo done", timeout: 10 });
  const task = f.runtime.list("owner")[0];
  expect(task.autoBackgrounded).toBe(true);
  const result = await f.runtime.output("owner", { task_id: task.taskId, timeout: 1000 });
  expect(result.details).toMatchObject({
    retrieval_status: "success",
    task: { output: "once\ndone\n", exitCode: 0 },
  });
  expect(f.port.notify).not.toHaveBeenCalled();
  expect(f.port.error).not.toHaveBeenCalled();
});

test("sleep deadlines and foreground cancellation terminate instead of backgrounding", async () => {
  const f = await fixture();
  expect(await f.invoke({ command: "sleep 30", timeout: 10 })).toMatchObject({ isError: true });
  const abort = new AbortController();
  const run = f.invoke({ command: "echo running; sleep 30" }, abort.signal);
  setTimeout(() => abort.abort(), 30);
  await expect(run).rejects.toThrow();
  expect(f.runtime.list("owner")).toHaveLength(0);
  expect(await readdir(f.logs)).toEqual([]);
});

test.each(["configuration", "abort", "spawn"])(
  "Bash discards an unpublished log after %s failure",
  async (stage) => {
    const f = await fixture();
    const sessionManager = SessionManager.inMemory();
    const abort = new AbortController();
    vi.spyOn(sessionManager, "getSessionFile").mockImplementation(() => {
      if (stage === "configuration") throw new Error("configuration failed");
      if (stage === "abort") abort.abort();
      return undefined;
    });
    const cwd = stage === "spawn" ? `${f.dir}\0` : f.dir;
    await expect(
      f.runtime.tool("owner", cwd).execute("call", { command: "echo hello" }, abort.signal, undefined, {
        cwd,
        model: fakeModel(""),
        sessionManager,
        isIdle: () => false,
        getSystemPrompt: () => "",
      }),
    ).rejects.toThrow();
    expect(f.port.publish).not.toHaveBeenCalled();
    expect(f.port.error).not.toHaveBeenCalled();
    expect(await readdir(f.logs)).toEqual([]);
  },
);

test("discarding a cancelled foreground log leaves a same-name replacement alone", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const run = f.invoke({ command: "echo ready; sleep 30" }, abort.signal);
  try {
    await expect.poll(async () => readdir(f.logs)).toHaveLength(1);
    const path = join(f.logs, (await readdir(f.logs))[0]);
    await expect.poll(async () => readFile(path, "utf8")).toContain("ready");
    await rename(path, `${path}.old`);
    await writeFile(path, "unrelated");
    abort.abort();
    await expect(run).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("unrelated");
  } finally {
    abort.abort();
    await run.catch(() => {});
  }
});

test("close waits for foreground cancellation to release its log", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const run = f.invoke({ command: "echo ready; sleep 30" }, abort.signal);
  const cancelled = expect(run).rejects.toThrow();
  await expect
    .poll(async () => readFile(join(f.logs, (await readdir(f.logs))[0]), "utf8"))
    .toContain("ready");
  abort.abort();
  await f.runtime.close();
  const logs = await readdir(f.logs);
  await cancelled;
  expect(logs).toEqual([]);
});

test("foreground commands publish previews and retain turn cancellation", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const update = vi.fn<AgentToolUpdateCallback>(() => abort.abort());
  await expect(f.invoke({ command: "echo ready; sleep 30" }, abort.signal, f.dir, update)).rejects.toThrow();
  expect(update).toHaveBeenCalledWith({
    content: [{ type: "text", text: "ready\n" }],
    details: undefined,
    isError: false,
  });
  expect(f.runtime.list("owner")).toHaveLength(0);
  expect(f.port.error).not.toHaveBeenCalled();
  expect(await readdir(f.logs)).toEqual([]);
});

test.each([false, true])(
  "background handoff stops turn previews with run_in_background=%s",
  async (background) => {
    const f = await fixture();
    const abort = new AbortController();
    const update = vi.fn<AgentToolUpdateCallback>();
    await f.invoke(
      { command: "echo ready; sleep 30", timeout: 10, run_in_background: background },
      abort.signal,
      f.dir,
      update,
    );
    const task = f.runtime.list("owner")[0];
    abort.abort();
    const result = await f.runtime.output("owner", { task_id: task.taskId, timeout: 1200 });
    expect(result.details.retrieval_status).toBe("timeout");
    expect(result.details.task.output).toBe("ready\n");
    await f.runtime.stop("owner", task.taskId);
    expect(update).not.toHaveBeenCalled();
    expect(f.port.error).not.toHaveBeenCalled();
  },
);

test("TaskOutput supports nonblocking reads, timed waits and aborts without stopping the task", async () => {
  const f = await fixture();
  const task = await f.launch();
  expect(
    (await f.runtime.output("owner", { task_id: task.taskId, block: false })).details.retrieval_status,
  ).toBe("not_ready");
  expect(
    (await f.runtime.output("owner", { task_id: task.taskId, timeout: 5 })).details.retrieval_status,
  ).toBe("timeout");
  const abort = new AbortController();
  const wait = f.runtime.output("owner", { task_id: task.taskId }, abort.signal);
  abort.abort();
  await expect(wait).rejects.toThrow();
  expect(f.runtime.list("owner")[0].status).toBe("running");
});

test("unclaimed completion notifies exactly once, including failed background commands", async () => {
  const f = await fixture();
  const task = await f.launch("echo failure >&2; exit 6");
  await expect.poll(() => f.port.notify.mock.calls.length).toBe(1);
  expect(f.port.notify).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", exitCode: 6 }));
  const result = await f.runtime.output("owner", { task_id: task.taskId });
  expect(result.details.task.output).toBe("failure\n");
  expect(f.port.notify).toHaveBeenCalledTimes(1);
});

test("aborted output wait does not consume later completion notification", async () => {
  const f = await fixture();
  const task = await f.launch("sleep 0.15; echo done");
  const abort = new AbortController();
  const waiting = f.runtime.output("owner", { task_id: task.taskId }, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toThrow();
  await expect.poll(() => f.port.notify.mock.calls.length).toBe(1);
});

test("retains descendants after their launching shell exits and stops them on shutdown", async () => {
  const f = await fixture();
  const task = await f.launch("sleep 30 & echo $!");
  await expect.poll(async () => (await f.runtime.read("owner", task.taskId)).output.trim()).toMatch(/^\d+$/);
  expect(f.runtime.list("owner")[0].status).toBe("running");
  const pid = Number((await f.runtime.read("owner", task.taskId)).output.trim());
  await f.runtime.close();
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
  expect(f.runtime.list("owner")[0].status).toBe("cancelled");
});

test("large output uses running prefix and bounded UI tail, retaining a complete file", async () => {
  const f = await fixture();
  const task = await f.launch();
  await expect.poll(async () => (await f.runtime.read("owner", task.taskId)).output).toContain("ready");
  await writeFile(task.outputPath, `HEAD${"x".repeat(100000)}TAIL`);
  const preview = await f.runtime.read("owner", task.taskId);
  expect(preview.output).toHaveLength(65536);
  expect(preview.output).toMatch(/TAIL$/);
  expect(preview.truncated).toBe(true);
  const output = await f.runtime.output("owner", { task_id: task.taskId, block: false });
  expect(output.details.task.output).toMatch(/^HEAD/);
  expect(output.details.task.output).toContain("Output truncated");
  expect(output.details.task.output).not.toContain("TAIL");
  expect((await readFile(task.outputPath)).length).toBe(100008);
});

test("running and settled Bash readers reject same-name log replacements", async () => {
  const f = await fixture();
  const task = await f.launch();
  await expect.poll(async () => (await f.runtime.read("owner", task.taskId)).output).toContain("ready");
  await rename(task.outputPath, `${task.outputPath}.old`);
  await writeFile(task.outputPath, "unrelated");
  await expect(f.runtime.read("owner", task.taskId)).rejects.toThrow();
  await f.runtime.stop("owner", task.taskId);
  await expect(f.runtime.output("owner", { task_id: task.taskId })).rejects.toThrow();
  expect(await readFile(task.outputPath, "utf8")).toBe("unrelated");
});

test.skipIf(process.platform === "win32")(
  "the Bash watchdog measures the file held by the process",
  async () => {
    const f = await fixture();
    const task = await f.launch();
    const moved = `${task.outputPath}.old`;
    await rename(task.outputPath, moved);
    await writeFile(task.outputPath, "unrelated");
    await truncate(moved, 5 * 1024 ** 3 + 1);
    expect((await stat(moved)).blocks * 512).toBeLessThan(1024 ** 2);
    await expect.poll(() => f.runtime.list("owner")[0].status, { timeout: 4000 }).toBe("failed");
    expect(f.runtime.list("owner")[0].error).toBe("Command output exceeded 5 GiB.");
    expect(await readFile(task.outputPath, "utf8")).toBe("unrelated");
  },
);

test.skipIf(process.platform === "win32")("restored Bash logs do not follow symlinks", async () => {
  const f = await fixture();
  const outputPath = join(f.dir, "old.log");
  const target = join(f.dir, "unrelated.txt");
  await writeFile(target, "unrelated");
  await symlink(target, outputPath);
  f.runtime.restore({
    taskId: "exec_old",
    sessionId: "owner",
    toolCallId: "call",
    command: "true",
    description: "Old",
    status: "completed",
    startedAt: 1,
    outputPath,
  });
  await expect(f.runtime.read("owner", "exec_old")).rejects.toThrow();
});

test.skipIf(process.platform === "win32")("restored Bash logs reject a FIFO without a writer", async () => {
  const f = await fixture();
  const path = join(f.dir, "old.log");
  expect(spawnSync("mkfifo", [path]).status).toBe(0);
  const source = new URL("../src/background/tasks.ts", import.meta.url).href;
  // Bound a blocking regression without leaving a Vitest worker stuck on open().
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { BackgroundTasks } from ${JSON.stringify(source)};
    const runtime = new BackgroundTasks(process.argv[1], {});
    runtime.restore({taskId:"old",sessionId:"owner",status:"completed",outputPath:process.argv[2]});
    try { await runtime.read("owner", "old"); } catch { console.log("refused"); }
  `,
      f.dir,
      path,
    ],
    { timeout: 3000, encoding: "utf8" },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("refused");
});

test("missing cwd is a foreground spawn failure and restored PIDs cannot be stopped", async () => {
  const f = await fixture();
  expect(
    await f.invoke({ command: "true", run_in_background: true }, undefined, join(f.dir, "missing")),
  ).toMatchObject({ isError: true });
  expect(f.runtime.list("owner")).toHaveLength(0);
  f.runtime.restore({
    taskId: "exec_old",
    sessionId: "owner",
    toolCallId: "old",
    command: "sleep 30",
    description: "Old",
    status: "running",
    pid: process.pid,
    startedAt: 1,
    outputPath: join(f.dir, "old.log"),
  });
  expect(f.runtime.list("owner")[0].status).toBe("lost");
  await f.runtime.stop("owner", "exec_old");
  expect(process.kill(process.pid, 0)).toBe(true);
});

test("stopping lets services flush cleanup output before forcefully terminating an unresponsive tree", async () => {
  const f = await fixture();
  const task = await f.launch("trap 'echo cleaned; exit 0' TERM; echo ready; while :; do sleep 1; done");
  await expect.poll(async () => (await f.runtime.read("owner", task.taskId)).output).toContain("ready");
  await f.runtime.stop("owner", task.taskId);
  expect((await f.runtime.read("owner", task.taskId)).output).toContain("cleaned");
  const stubborn = await f.launch("trap '' TERM; echo ready; while :; do sleep 1; done");
  await expect.poll(async () => (await f.runtime.read("owner", stubborn.taskId)).output).toContain("ready");
  await f.runtime.stop("owner", stubborn.taskId);
  expect(f.runtime.list("owner").at(-1)?.status).toBe("cancelled");
  expect(f.port.error).not.toHaveBeenCalled();
});

test("truncated foreground output retains the full log and gives its path", async () => {
  const f = await fixture();
  const result = await f.invoke({ command: "head -c 70000 /dev/zero | tr '\\0' x; printf END" });
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  expect(text).toContain("END");
  const path = /Full output: (.+)\]/.exec(text)?.[1];
  if (!path) throw new Error("Missing output artifact");
  expect((await readFile(path)).length).toBe(70003);
});

test.each([70000, 8 * 1024 ** 2 + 1024])(
  "completed TaskOutput retains final errors when the log contains %i padding bytes",
  async (paddingBytes) => {
    const f = await fixture();
    const outputPath = join(f.dir, "completed.log");
    await writeFile(outputPath, `HEAD${"x".repeat(paddingBytes)}\nFINAL_ERROR: compiler failed\n`);
    f.runtime.restore({
      taskId: "exec_completed",
      sessionId: "owner",
      toolCallId: "call",
      command: "build",
      description: "Build",
      status: "failed",
      startedAt: 1,
      endedAt: 2,
      exitCode: 7,
      outputPath,
    });
    const result = await f.runtime.output("owner", { task_id: "exec_completed" });
    expect(result.details.retrieval_status).toBe("success");
    expect(result.details.task.output).not.toContain("HEAD");
    expect(result.details.task.output).toContain("FINAL_ERROR: compiler failed\n");
    expect(result.details.task.output).toContain(`Full output: ${outputPath}`);
    expect(result.details.task.output.length).toBeLessThan(33000);
    expect(result.content[0].text).toContain("FINAL_ERROR: compiler failed\n");
  },
);

// POSIX truncate extends the file with holes, so this tests the real limit without writing 5 GiB.
test.skipIf(process.platform === "win32").each([false, true])(
  "the output limit stops the process tree with run_in_background=%s",
  async (background) => {
    const f = await fixture();
    const run = f.invoke({
      command: "echo $$ > shell.pid; sleep 30 & echo $! > child.pid; wait",
      run_in_background: background,
    });
    await expect.poll(() => readFile(join(f.dir, "child.pid"), "utf8")).toMatch(/^\d+\n$/);
    const pids = await Promise.all(
      ["shell.pid", "child.pid"].map(async (name) => Number(await readFile(join(f.dir, name), "utf8"))),
    );
    const directory = join(f.dir, "agent", "tool-output", "owner");
    const [name] = await readdir(directory);
    const outputPath = join(directory, name);
    await truncate(outputPath, 5 * 1024 ** 3 + 1);
    expect((await stat(outputPath)).blocks * 512).toBeLessThan(1024 ** 2);

    if (background) {
      await run;
      await expect.poll(() => f.runtime.list("owner")[0].status, { timeout: 5000 }).toBe("failed");
      expect(f.runtime.list("owner")[0].error).toBe("Command output exceeded 5 GiB.");
    } else {
      expect(await run).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("Command output exceeded 5 GiB.") }],
      });
      expect(f.runtime.list("owner")).toHaveLength(0);
    }
    for (const pid of pids) {
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        })
        .toBe(false);
    }
    expect(f.port.error).not.toHaveBeenCalled();
  },
);
