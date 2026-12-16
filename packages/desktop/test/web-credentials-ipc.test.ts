import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { Result } from "../src/shared/bridge.ts";
import { methods } from "../src/shared/bridge.ts";

type CallHandler = (event: unknown, method: unknown, args: unknown) => Promise<Result<unknown>>;
const fake = vi.hoisted(() => {
  const webContents = {
    mainFrame: {},
    on: vi.fn(),
    once: vi.fn(),
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  };
  return {
    window: { webContents, on: vi.fn() },
    blocker: { start: vi.fn(() => 17), stop: vi.fn() },
    handle: vi.fn(),
    fetch: vi.fn(() => {
      throw new Error("Network is forbidden in credential reveal tests");
    }),
    writeError: vi.fn(),
    loadRenderer: vi.fn(),
    settings: {
      get: vi.fn(() => ({
        interface: { theme: "light" },
        shortcuts: { enabled: false },
        providers: [],
      })),
      getWebSearchCredentials: vi.fn(),
      getProviderCredentials: vi.fn(),
    },
  };
});
const appEvents = new EventEmitter();
vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    commandLine: { appendSwitch: vi.fn() },
    setName: vi.fn(),
    setPath: vi.fn(),
    getPath: () => "/unit-test-only",
    on: appEvents.on.bind(appEvents),
    once: appEvents.once.bind(appEvents),
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    quit: vi.fn(),
  },
  clipboard: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: fake.handle, on: vi.fn() },
  Menu: { setApplicationMenu: vi.fn() },
  nativeTheme: { themeSource: "light", on: vi.fn() },
  net: { fetch: fake.fetch },
  safeStorage: {},
  powerMonitor: new EventEmitter(),
  powerSaveBlocker: fake.blocker,
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  systemPreferences: { registerDefaults: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  shell: {},
}));
vi.mock("../src/main/automation.ts", () => ({
  createDesktopWindow: () => fake.window,
  testMode: true,
  hiddenTestMode: true,
}));
vi.mock("../src/main/storage.ts", () => ({
  SettingsStore: class {
    get = fake.settings.get;
    updatePreferences = fake.settings.get;
    getWebSearchCredentials = fake.settings.getWebSearchCredentials;
    getProviderCredentials = fake.settings.getProviderCredentials;
  },
}));
vi.mock("../src/main/state-store.ts", () => ({
  StateStore: class {
    close() {}
  },
}));
vi.mock("../src/main/storage-generation.ts", () => ({
  openStorageGeneration: () => ({ directory: "/unit-test-only", close: vi.fn() }),
}));
vi.mock("../src/main/error-log.ts", () => ({
  ErrorLog: class {
    write = fake.writeError;
  },
}));
vi.mock("../src/main/session-host.ts", () => ({
  SessionHost: class {
    automations = { start: vi.fn(), tick: vi.fn() };
    assistant = { reconcileModel: vi.fn(), automations: { start: vi.fn(), tick: vi.fn() } };
    async init() {}
    onTasksChanged() {}
    setWorkspaceInUse() {}
    subscribe() {}
    setNotificationSink() {}
    async refreshPluginSettings() {}
  },
}));
vi.mock("../src/main/chatgpt-auth.ts", () => ({ ChatGPTAuth: class {} }));
vi.mock("../src/main/pane-services.ts", () => ({ PaneServices: class {} }));
vi.mock("../src/main/preview-pdf-export.ts", () => ({ PreviewPdfExporter: class {}, previewPdfOptions: {} }));
vi.mock("../src/main/task-notifications.ts", () => ({ TaskNotifications: class {} }));
vi.mock("../src/main/web-source-icons.ts", () => ({ WebSourceIcons: class {} }));
vi.mock("../src/main/shortcut-modifier.ts", () => ({
  ShortcutModifier: class {
    observe() {}
    reset() {}
  },
}));
vi.mock("../src/main/shortcut-controller.ts", () => ({
  ShortcutController: class {
    initialize() {}
    dispose() {}
  },
  forwardBrowserShortcut: vi.fn(),
  setWindowMenuShortcutsIgnored: vi.fn(),
  toggleShortcutWindow: vi.fn(),
}));
vi.mock("../src/main/load-renderer.ts", () => ({ loadRenderer: fake.loadRenderer }));

const processEvents = ["uncaughtExceptionMonitor", "unhandledRejection", "SIGTERM", "SIGINT"] as const;
const processEmitter: EventEmitter = process;
const originalListeners = new Map(
  processEvents.map((event) => [event, new Set(processEmitter.listeners(event))]),
);
let call: CallHandler;
const authorized = { sender: fake.window.webContents, senderFrame: fake.window.webContents.mainFrame };
beforeAll(async () => {
  await import("../src/main/index.ts");
  await vi.waitFor(() => expect(fake.loadRenderer).toHaveBeenCalledOnce());
  expect(fake.writeError).not.toHaveBeenCalled();
  expect(fake.handle.mock.calls.map(([channel]) => channel)).toEqual(["zpi:call"]);
  call = fake.handle.mock.calls.find(([channel]) => channel === "zpi:call")?.[1] as CallHandler;
  expect(fake.fetch).not.toHaveBeenCalled();
});
afterAll(() => {
  appEvents.emit("will-quit");
  for (const event of processEvents) {
    for (const listener of processEmitter.listeners(event)) {
      if (!originalListeners.get(event)?.has(listener))
        processEmitter.removeListener(event, listener as (...args: unknown[]) => void);
    }
  }
});
beforeEach(() => {
  vi.clearAllMocks();
  fake.settings.getWebSearchCredentials.mockReset();
});

test.each(["web-ipc-fake-key", ""])(
  "returns only explicit saved credentials without side effects: %s",
  async (apiKey) => {
    fake.settings.getWebSearchCredentials.mockReturnValueOnce({ apiKey });
    await expect(call(authorized, "getWebSearchCredentials", [])).resolves.toEqual({
      ok: true,
      value: { apiKey },
    });
    expect(fake.settings.getWebSearchCredentials).toHaveBeenCalledExactlyOnceWith();
    expect(fake.settings.getProviderCredentials).not.toHaveBeenCalled();
    expect(fake.settings.get).not.toHaveBeenCalled();
    expect(fake.window.webContents.send).not.toHaveBeenCalled();
    expect(fake.writeError).not.toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
  },
);

test.each([
  { sender: {}, senderFrame: fake.window.webContents.mainFrame },
  { sender: fake.window.webContents, senderFrame: {} },
  { sender: fake.window.webContents, senderFrame: null },
])("rejects non-owner windows and child frames before accessing credentials", async (event) => {
  await expect(call(event, "getWebSearchCredentials", [])).resolves.toEqual({
    ok: false,
    error: { code: "invalid_input", message: "invalid_input: 未授权的 IPC sender" },
  });
  expect(fake.settings.getWebSearchCredentials).not.toHaveBeenCalled();
  expect(fake.fetch).not.toHaveBeenCalled();
});

test.each([
  { args: ["unexpected-fake-key"], message: "invalid_input: 参数数量无效" },
  { args: [{ apiKey: "unexpected-fake-key" }], message: "invalid_input: 参数数量无效" },
  { args: null, message: "invalid_input: 未知 IPC 方法" },
])("rejects arguments without logging their contents: %j", async ({ args, message }) => {
  await expect(call(authorized, "getWebSearchCredentials", args)).resolves.toEqual({
    ok: false,
    error: { code: "invalid_input", message },
  });
  expect(fake.settings.getWebSearchCredentials).not.toHaveBeenCalled();
  expect(JSON.stringify(fake.writeError.mock.calls)).not.toContain("unexpected-fake-key");
  expect(fake.writeError.mock.calls.map((args) => args.map(String).join(" ")).join(" ")).not.toContain(
    "unexpected-fake-key",
  );
  expect(fake.fetch).not.toHaveBeenCalled();
});

test("keeps the execution credential getter outside the public IPC allowlist", async () => {
  expect(methods).not.toContain("getWebSearchApiKey");
  await expect(call(authorized, "getWebSearchApiKey", [])).resolves.toEqual({
    ok: false,
    error: { code: "invalid_input", message: "invalid_input: 未知 IPC 方法" },
  });
  expect(fake.settings.getWebSearchCredentials).not.toHaveBeenCalled();
});

test("returns a controlled locked error without credentials, broadcasts or network access", async () => {
  const message = "configuration: 保存的联网搜索凭据尚未解锁";
  fake.settings.getWebSearchCredentials.mockImplementationOnce(() => {
    throw new Error(message);
  });
  await expect(call(authorized, "getWebSearchCredentials", [])).resolves.toEqual({
    ok: false,
    error: { code: "configuration", message },
  });
  expect(fake.writeError).toHaveBeenCalledExactlyOnceWith("ipc", new Error(message), {
    method: "getWebSearchCredentials",
  });
  expect(fake.window.webContents.send).not.toHaveBeenCalled();
  expect(fake.fetch).not.toHaveBeenCalled();
});

test("the keep-awake setting acquires one desktop blocker and releases it when switched off", async () => {
  let enabled = true;
  fake.settings.get.mockImplementation(() => ({
    interface: { theme: "light", keepAwakeWhileRunning: enabled },
    shortcuts: { enabled: false },
    providers: [],
  }));
  try {
    const update = () => call(authorized, "updatePreferences", [{ keepAwakeWhileRunning: enabled }]);
    await update();
    await update();
    expect(fake.blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
    expect(fake.blocker.stop).not.toHaveBeenCalled();
    enabled = false;
    await update();
    expect(fake.blocker.stop).toHaveBeenCalledExactlyOnceWith(17);
  } finally {
    fake.settings.get.mockRestore();
  }
});
