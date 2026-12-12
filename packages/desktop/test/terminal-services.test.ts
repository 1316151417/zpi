import { spawn } from "node-pty";
import { beforeEach, expect, it, vi } from "vitest";
import { PaneServices } from "../src/main/pane-services.ts";
import { readTerminalProfile } from "../src/main/terminal-profile.ts";
import type { TerminalProfile } from "../src/shared/bridge.ts";

vi.mock("electron", () => ({ session: {}, webContents: {} }));
vi.mock("node-pty", () => ({ spawn: vi.fn() }));
vi.mock("../src/main/terminal-profile.ts", () => ({ readTerminalProfile: vi.fn() }));
vi.mock("../src/main/terminal-shell.ts", () => ({
  terminalShell: () => ({ shell: "/bin/zsh", args: ["-l"] }),
}));

const pty = { onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(spawn).mockReturnValue(pty as unknown as ReturnType<typeof spawn>);
});

it("returns the inherited profile without changing PTY creation, environment, events or teardown", async () => {
  const profile: TerminalProfile = { fontFamily: "Menlo", fontSize: 14, theme: { red: "#ff0000" } };
  vi.mocked(readTerminalProfile).mockResolvedValue(profile);
  vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
  const emit = vi.fn();
  const services = new PaneServices({} as never, emit);
  const result = await services.createTerminal("/mock-workspace");
  expect(result).toEqual({ id: expect.any(String), shell: "zsh", profile });
  expect(spawn).toHaveBeenCalledWith("/bin/zsh", ["-l"], {
    cwd: "/mock-workspace",
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    env: expect.objectContaining({ TERM: "xterm-256color" }),
  });
  expect(vi.mocked(spawn).mock.calls[0][2]?.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  const data = pty.onData.mock.calls[0][0] as (data: string) => void;
  data("prompt");
  expect(emit).toHaveBeenLastCalledWith({ type: "terminal", id: result.id, data: "prompt" });
  services.terminalInput(result.id, "pwd\r");
  services.resizeTerminal(result.id, 100, 40);
  expect(pty.write).toHaveBeenCalledWith("pwd\r");
  expect(pty.resize).toHaveBeenCalledWith(100, 40);
  services.closeTerminal(result.id);
  expect(pty.kill).toHaveBeenCalledOnce();
  data("ignored after close");
  expect(emit).toHaveBeenCalledOnce();
});

it("protects the worktree containing a terminal in a dot-prefixed directory until it closes", async () => {
  const services = new PaneServices({} as never, vi.fn());
  const { id } = await services.createTerminal("/workspace/..draft");
  expect(services.hasTerminalInDirectory("/workspace")).toBe(true);
  expect(services.hasTerminalInDirectory("/workspace/..draft")).toBe(true);
  expect(services.hasTerminalInDirectory("/workspace/sibling")).toBe(false);
  services.closeTerminal(id);
  expect(services.hasTerminalInDirectory("/workspace")).toBe(false);
});

it("keeps a terminal and its worktree protected if an explicit close fails, then allows a retry", async () => {
  const services = new PaneServices({} as never, vi.fn());
  const { id } = await services.createTerminal("/workspace");
  pty.kill.mockImplementationOnce(() => {
    throw new Error("kill failed");
  });
  expect(() => services.closeTerminal(id)).toThrow("kill failed");
  expect(services.hasTerminalInDirectory("/workspace")).toBe(true);
  services.closeTerminal(id);
  expect(pty.kill).toHaveBeenCalledTimes(2);
  expect(services.hasTerminalInDirectory("/workspace")).toBe(false);
});

it("retains worktree protection after a failed kill until the actual exit releases the PTY", async () => {
  const emit = vi.fn();
  const services = new PaneServices({} as never, emit);
  const data = { dispose: vi.fn() };
  const exit = { dispose: vi.fn() };
  pty.onData.mockReturnValueOnce(data);
  pty.onExit.mockReturnValueOnce(exit);
  const { id } = await services.createTerminal("/workspace");
  pty.kill.mockImplementationOnce(() => {
    throw new Error("kill failed");
  });
  expect(() => services.closeTerminal(id)).toThrow("kill failed");
  expect(services.hasTerminalInDirectory("/workspace")).toBe(true);
  const output = pty.onData.mock.calls[0][0] as (data: string) => void;
  const exited = pty.onExit.mock.calls[0][0] as (event: { exitCode: number }) => void;
  output("still live");
  expect(emit).toHaveBeenLastCalledWith({ type: "terminal", id, data: "still live" });
  exited({ exitCode: 0 });
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ type: "terminal", id, exited: true }));
  expect(services.hasTerminalInDirectory("/workspace")).toBe(false);
  expect(data.dispose).toHaveBeenCalledOnce();
  expect(exit.dispose).toHaveBeenCalledOnce();
  services.close();
  expect(pty.kill).toHaveBeenCalledOnce();
});

it("does not publish output or exit synchronously triggered by an explicit PTY close", async () => {
  const emit = vi.fn();
  const services = new PaneServices({} as never, emit);
  const { id } = await services.createTerminal("/workspace");
  const data = pty.onData.mock.calls[0][0] as (text: string) => void;
  const exit = pty.onExit.mock.calls[0][0] as (event: { exitCode: number }) => void;
  pty.kill.mockImplementationOnce(() => {
    data("closing");
    exit({ exitCode: 0 });
  });
  services.closeTerminal(id);
  expect(emit).not.toHaveBeenCalled();
  expect(services.hasTerminalInDirectory("/workspace")).toBe(false);
});

it("resets every PTY, isolating failed handles from the next renderer until cleanup succeeds", async () => {
  const emit = vi.fn();
  const report = vi.fn();
  const failed = new Error("cannot terminate shell");
  const kill = vi
    .fn()
    .mockImplementationOnce(() => {
      throw failed;
    })
    .mockImplementationOnce(() => {
      throw failed;
    });
  const data = { dispose: vi.fn() };
  const exit = { dispose: vi.fn() };
  pty.onData.mockReturnValueOnce(data);
  pty.onExit.mockReturnValueOnce(exit);
  vi.mocked(spawn).mockReturnValueOnce({ ...pty, kill } as unknown as ReturnType<typeof spawn>);
  const services = new PaneServices({} as never, emit, undefined, undefined, report);
  const first = await services.createTerminal("/first");
  await services.createTerminal("/second");
  const lateOutput = pty.onData.mock.calls[0][0] as (text: string) => void;
  expect(() => services.reset()).not.toThrow();
  expect(report).toHaveBeenCalledExactlyOnceWith(failed);
  expect(pty.kill).toHaveBeenCalledOnce();
  expect(services.hasTerminalInDirectory("/second")).toBe(false);
  expect(services.hasTerminalInDirectory("/first")).toBe(true);
  expect(() => services.terminalInput(first.id, "x")).toThrow("not_found");
  services.resizeTerminal(first.id, 80, 24);
  expect(pty.resize).not.toHaveBeenCalled();
  lateOutput("previous window");
  expect(emit).not.toHaveBeenCalled();
  expect(data.dispose).toHaveBeenCalledOnce();
  services.reset();
  expect(report).toHaveBeenCalledTimes(2);
  expect(data.dispose).toHaveBeenCalledOnce();
  services.close();
  services.close();
  expect(kill).toHaveBeenCalledTimes(3);
  expect(pty.kill).toHaveBeenCalledOnce();
  expect(exit.dispose).toHaveBeenCalledOnce();
  expect(services.hasTerminalInDirectory("/first")).toBe(false);
});

it("releases a failed PTY on natural exit without emitting into the replacement renderer", async () => {
  const emit = vi.fn();
  const services = new PaneServices({} as never, emit, undefined, undefined, vi.fn());
  await services.createTerminal("/workspace");
  pty.kill.mockImplementationOnce(() => {
    throw new Error("kill failed");
  });
  services.reset();
  const exit = pty.onExit.mock.calls[0][0] as (event: { exitCode: number }) => void;
  exit({ exitCode: 0 });
  expect(services.hasTerminalInDirectory("/workspace")).toBe(false);
  expect(emit).not.toHaveBeenCalled();
  services.close();
  expect(pty.kill).toHaveBeenCalledOnce();
});

it("waits for profile detection before starting a PTY and preserves the terminal limit across concurrent opens", async () => {
  const pending = Promise.withResolvers<TerminalProfile | undefined>();
  vi.mocked(readTerminalProfile).mockReturnValue(pending.promise);
  const services = new PaneServices({} as never, vi.fn());
  const opens: ReturnType<PaneServices["createTerminal"]>[] = [];
  for (let index = 0; index < 13; index += 1) {
    opens.push(services.createTerminal("/mock-workspace"));
    await vi.dynamicImportSettled();
  }
  expect(spawn).not.toHaveBeenCalled();
  pending.resolve(undefined);
  const results = await Promise.allSettled(opens);
  expect(results.filter((result) => result.status === "rejected").map((result) => result.reason)).toEqual([
    expect.objectContaining({ message: "busy: 请先关闭部分终端" }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(12);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(spawn).toHaveBeenCalledTimes(12);
});

it("preserves exit events when no native profile exists", async () => {
  vi.mocked(readTerminalProfile).mockResolvedValue(undefined);
  const emit = vi.fn();
  const services = new PaneServices({} as never, emit);
  const result = await services.createTerminal("/mock-workspace");
  expect(result.profile).toBeUndefined();
  const exit = pty.onExit.mock.calls[0][0] as (event: { exitCode: number }) => void;
  exit({ exitCode: 0 });
  expect(emit).toHaveBeenLastCalledWith({
    type: "terminal",
    id: result.id,
    data: "\r\n[终端已退出 0]\r\n",
    exited: true,
  });
  services.closeTerminal(result.id);
  expect(pty.kill).not.toHaveBeenCalled();
});

it("does not create an orphan PTY if the window closes during profile detection", async () => {
  const pending = Promise.withResolvers<TerminalProfile | undefined>();
  vi.mocked(readTerminalProfile).mockReturnValue(pending.promise);
  const services = new PaneServices({} as never, vi.fn());
  const opening = services.createTerminal("/mock-workspace");
  await vi.dynamicImportSettled();
  services.close();
  pending.resolve({ fontFamily: "Menlo", fontSize: 13 });
  await expect(opening).rejects.toThrow("not_found: 窗口已关闭");
  expect(spawn).not.toHaveBeenCalled();
  expect(pty.onData).not.toHaveBeenCalled();
  expect(pty.onExit).not.toHaveBeenCalled();
});

it("rejects terminal creation after disposal before loading a profile or spawning", async () => {
  const services = new PaneServices({} as never, vi.fn());
  services.close();
  await expect(services.createTerminal("/mock-workspace")).rejects.toThrow("not_found: 窗口已关闭");
  expect(readTerminalProfile).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});
