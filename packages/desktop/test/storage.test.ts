import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopPluginIds } from "@zpi-dev/builtin-plugins";
import { afterEach, expect, it, vi } from "vitest";
import { StateStore } from "../src/main/state-store.ts";
import { SettingsStore } from "../src/main/storage.ts";
import type { InterfacePreferences } from "../src/shared/bridge.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    lstatSync: vi.fn(actual.lstatSync),
    readFileSync: vi.fn(actual.readFileSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.mocked(existsSync).mockReset();
  vi.mocked(lstatSync).mockReset();
  vi.mocked(readFileSync).mockReset();
  vi.mocked(rmSync).mockReset();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zpi-settings-sqlite-"));
  const state = new StateStore(join(dir, "state.sqlite"));
  cleanup.push(async () => {
    state.close();
    await rm(dir, { recursive: true, force: true });
  });
  let available = true;
  const encryption = {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  return {
    dir,
    state,
    encryption,
    open: () => new SettingsStore(dir, encryption, state),
    lock: () => {
      available = false;
    },
    unlock: () => {
      available = true;
    },
  };
}
const provider = {
  id: "saved",
  name: "Saved",
  baseUrl: "https://example.com/v1",
  models: [{ id: "model" }],
  apiKey: "secret",
};

it("defaults auto archive off and restores a saved policy without changing credentials", async () => {
  const f = await fixture();
  const store = f.open();
  expect(store.get().autoArchive).toEqual({ enabled: false, olderThanDays: 30 });
  store.saveProvider(provider);
  const credentials = await readFile(join(f.dir, "credentials.enc"));
  f.lock();
  const locked = f.open();
  expect(locked.updateAutoArchive({ enabled: true, olderThanDays: 7 }).autoArchive).toEqual({
    enabled: true,
    olderThanDays: 7,
  });
  expect(f.open().get().autoArchive).toEqual({ enabled: true, olderThanDays: 7 });
  expect(await readFile(join(f.dir, "credentials.enc"))).toEqual(credentials);
});

it("reads older settings without auto archive and preserves existing preferences", async () => {
  const f = await fixture();
  f.open().updatePreferences({ theme: "dark" });
  const previous = f.state.getSetting<Record<string, unknown>>("app");
  if (!previous) throw new Error("missing persisted settings");
  delete previous.autoArchive;
  f.state.setSetting("app", previous);
  const store = f.open();
  expect(store.get().autoArchive).toEqual({ enabled: false, olderThanDays: 30 });
  expect(store.get().interface.theme).toBe("dark");
  store.updateAutoArchive({ enabled: false, olderThanDays: 14 });
  expect(f.open().get().autoArchive).toEqual({ enabled: false, olderThanDays: 14 });
});

it.each([
  null,
  [],
  {},
  { enabled: "true", olderThanDays: 7 },
  { enabled: true, olderThanDays: 0 },
  { enabled: true, olderThanDays: 365 },
  { enabled: true, olderThanDays: "7" },
  { enabled: true, olderThanDays: 7, force: true },
])("rejects invalid auto archive policy %j without saving it", async (policy) => {
  const f = await fixture();
  const store = f.open();
  expect(() => store.updateAutoArchive(policy as never)).toThrow("无效自动归档设置");
  expect(store.get().autoArchive).toEqual({ enabled: false, olderThanDays: 30 });
  expect(f.state.getSetting("app")).toBeUndefined();
});

it("rejects a malformed persisted auto archive policy", async () => {
  const f = await fixture();
  f.open().updatePreferences({ theme: "dark" });
  const previous = f.state.getSetting<Record<string, unknown>>("app");
  if (!previous) throw new Error("missing persisted settings");
  f.state.setSetting("app", { ...previous, autoArchive: { enabled: true, olderThanDays: -1 } });
  expect(() => f.open()).toThrow("Invalid auto archive settings");
});

it("notification preferences and plugin settings share one persisted switch", async () => {
  const f = await fixture();
  const store = f.open();
  const id = desktopPluginIds.notifications;
  expect(store.get().interface.notificationEnabled).toBe(true);
  expect(store.updatePreferences({ notificationEnabled: false }).plugins.enabled[id]).toBe(false);
  expect(f.open().get().interface.notificationEnabled).toBe(false);
  expect(store.setPluginEnabled(id, true).interface.notificationEnabled).toBe(true);
  expect(f.open().get().plugins.enabled[id]).toBe(true);
  expect(f.state.getSetting<{ interface: object }>("app")?.interface).not.toHaveProperty(
    "notificationEnabled",
  );
  expect(store.updatePreferences({ notificationSoundEnabled: false }).plugins.enabled[id]).toBe(true);
  expect(() => store.updatePreferences({ notificationEnabled: "yes" } as never)).toThrow();
});

it("uses SQLite exclusively and never imports or rewrites legacy settings", async () => {
  const f = await fixture();
  const file = join(f.dir, "settings.json");
  await writeFile(file, "{broken old settings");
  const store = f.open();
  expect(store.get().providers).toEqual([]);
  store.updatePreferences({ theme: "dark" });
  expect(f.open().get().interface.theme).toBe("dark");
  expect(await readFile(file, "utf8")).toBe("{broken old settings");
});

it("locked credential discovery preserves public state and encrypted bytes", async () => {
  const f = await fixture();
  f.open().saveProvider(provider);
  const settings = f.state.getSetting("app");
  const credentials = await readFile(join(f.dir, "credentials.enc"));
  f.lock();
  expect(f.open().discoverEnvironment({ DEEPSEEK_API_KEY: "environment-key" })).toEqual([]);
  expect(f.state.getSetting("app")).toEqual(settings);
  expect(await readFile(join(f.dir, "credentials.enc"))).toEqual(credentials);
  f.unlock();
  expect(f.open().snapshot("saved").apiKey).toBe("secret");
});
it("persists independent notification and numeric font preferences and rejects invalid updates", async () => {
  const f = await fixture();
  const store = f.open();
  expect(store.get().interface).toMatchObject({
    notificationEnabled: true,
    notificationSoundEnabled: true,
    fontSize: 14,
  });
  store.updatePreferences({ notificationSoundEnabled: false, notificationEnabled: false, fontSize: 20 });
  store.updatePreferences({ notificationEnabled: true });
  expect(f.open().get().interface).toMatchObject({
    notificationEnabled: true,
    notificationSoundEnabled: false,
    fontSize: 20,
  });
  for (const fontSize of [11, 21, 14.5, NaN, Infinity, "large", null]) {
    expect(() => store.updatePreferences({ fontSize } as InterfacePreferences)).toThrow();
    expect(f.open().get().interface.fontSize).toBe(20);
  }
  expect(() =>
    store.updatePreferences({ notificationEnabled: "false" } as unknown as InterfacePreferences),
  ).toThrow();
  expect(() =>
    store.updatePreferences({
      askUserQuestionAutoResolutionEnabled: false,
    } as unknown as InterfacePreferences),
  ).toThrow();
});
it("rejects invalid current settings instead of applying legacy migrations", async () => {
  const f = await fixture();
  f.open().updatePreferences({ theme: "dark" });
  const data = f.state.getSetting<Record<string, unknown>>("app");
  if (!data) throw new Error("missing settings");
  for (const version of [1, 2, 3, 4, 99]) {
    f.state.setSetting("app", { ...data, version });
    expect(() => f.open()).toThrow();
  }
});
it.each([
  { capabilities: { webSearch: true } },
  { quickChat: {} },
  { shortcutDefaultsVersion: 2 },
  { webSearchEnabled: undefined },
])("rejects retired configuration fields without rewriting saved data: %j", async (patch) => {
  const f = await fixture();
  f.open().updatePreferences({ theme: "dark" });
  const data = { ...f.state.getSetting<object>("app"), ...patch };
  f.state.setSetting("app", data);
  const before = f.state.getSetting("app");
  expect(() => f.open()).toThrow();
  expect(f.state.getSetting("app")).toEqual(before);
});
it.each([
  ["short", true, true],
  ["short", false, false],
  ["long", true, false],
  ["off", true, false],
] as const)("loads legacy memory mode %s with plugin enabled %s", async (mode, enabled, expected) => {
  const f = await fixture();
  const id = desktopPluginIds.memory;
  const { plugins } = f.open().setPluginEnabled(id, enabled);
  const saved = f.state.getSetting<object>("app");
  f.state.setSetting("app", {
    ...saved,
    plugins: { ...plugins, options: { ...plugins.options, [id]: { mode } } },
  });
  const store = f.open();
  expect(store.get().plugins.enabled[id]).toBe(expected);
  expect(store.get().plugins.options[id]).toBeUndefined();
  store.setPluginEnabled(id, !expected);
  expect(f.open().get().plugins.enabled[id]).toBe(!expected);
});
function denyAccess() {
  vi.mocked(existsSync).mockReturnValueOnce(false);
  vi.mocked(lstatSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("access denied"), { code: "EACCES" });
  });
}

it.each([true, false])(
  "keeps inaccessible credentials locked across a later save with encryption=%s",
  async (available) => {
    const f = await fixture();
    const initial = f.open();
    initial.saveWebSearch({ provider: "deepseek", apiKey: "synthetic", enabled: true });
    const file = join(f.dir, "credentials.enc");
    const bytes = await readFile(file);
    const decrypt = vi.spyOn(f.encryption, "decryptString");
    if (!available) f.lock();
    denyAccess();
    const store = f.open();
    vi.mocked(lstatSync).mockReset();
    vi.mocked(existsSync).mockReset();
    f.unlock();
    expect(decrypt).not.toHaveBeenCalled();
    expect(store.get().webSearch).toMatchObject({ enabled: true, credentialsLocked: true });
    expect(() => store.saveProvider(provider)).toThrow("尚未解锁");
    expect(() => store.saveWebSearch({ provider: "deepseek", apiKey: "" })).toThrow("尚未解锁");
    store.updateAutoArchive({ enabled: true, olderThanDays: 7 });
    expect(await readFile(file)).toEqual(bytes);
    const recovered = f.open();
    expect(recovered.get().providers).toEqual([]);
    expect(recovered.getWebSearchApiKey()).toBe("synthetic");
  },
);

it("does not regenerate an existing installation ID on a temporary access failure", async () => {
  const store = (await fixture()).open();
  const id = store.getChatGPTHostId();
  denyAccess();
  expect(() => store.getChatGPTHostId()).toThrow("access denied");
  expect(store.getChatGPTHostId()).toBe(id);
});

it.skipIf(process.platform === "win32")(
  "neither follows nor replaces an indirect credential file",
  async () => {
    const f = await fixture();
    const original = f.open();
    original.saveProvider(provider);
    const file = join(f.dir, "credentials.enc");
    const saved = join(f.dir, "saved");
    await rename(file, saved);
    await symlink(saved, file);
    const decrypt = vi.spyOn(f.encryption, "decryptString");
    expect(f.open().get().webSearch.credentialsLocked).toBe(true);
    expect(decrypt).not.toHaveBeenCalled();
    expect(() => original.saveProvider({ ...provider, name: "Changed" })).toThrow();
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(f.state.getSetting("app")).toMatchObject({ providers: [{ name: "Saved" }] });
  },
);

it.each([1, 2, 3])("rejects credential format %s without rewriting the encrypted file", async (version) => {
  const f = await fixture();
  const file = join(f.dir, "credentials.enc");
  const bytes = Buffer.from(JSON.stringify({ version, providers: {} }));
  await writeFile(file, bytes);
  expect(() => f.open()).toThrow("Unsupported credential format");
  expect(await readFile(file)).toEqual(bytes);
});
it("binds restored credentials to their endpoint and keeps secrets out of SQLite", async () => {
  const f = await fixture();
  const store = f.open();
  store.saveProvider(provider);
  expect(f.open().snapshot("saved").apiKey).toBe("secret");
  const data = f.state.getSetting<{ providers: Record<string, unknown>[] }>("app");
  if (!data) throw new Error("missing settings");
  f.state.setSetting("app", {
    ...data,
    providers: data.providers.map((p) => ({ ...p, baseUrl: "https://other.example/v1" })),
  });
  expect(f.open().get().providers[0].hasApiKey).toBe(false);
  f.lock();
  store.saveProvider({ ...provider, apiKey: "memory-secret" });
  expect(store.snapshot("saved").apiKey).toBe("memory-secret");
  expect(store.get().credentialsPersisted).toBe(false);
  expect(existsSync(join(f.dir, "credentials.enc"))).toBe(false);
  f.unlock();
  expect(f.open().get().providers[0].hasApiKey).toBe(false);
  expect(JSON.stringify(f.state.getSetting("app"))).not.toContain("secret");
  for (const suffix of ["", "-wal"]) {
    const path = join(f.dir, `state.sqlite${suffix}`);
    if (existsSync(path)) expect((await readFile(path)).includes(Buffer.from("memory-secret"))).toBe(false);
  }
});
it("restores credential bytes and public state when the database commit fails", async () => {
  const f = await fixture();
  const store = f.open();
  store.saveProvider(provider);
  const previous = store.get();
  const credentials = await readFile(join(f.dir, "credentials.enc"));
  vi.spyOn(f.state, "setSetting").mockImplementation(() => {
    throw new Error("commit failed");
  });
  expect(() => store.saveProvider({ ...provider, apiKey: "replacement" })).toThrow("commit failed");
  expect(store.get()).toEqual(previous);
  expect(store.snapshot("saved").apiKey).toBe("secret");
  expect(await readFile(join(f.dir, "credentials.enc"))).toEqual(credentials);
});
it.each(["credential access", "credential removal", "database commit"])(
  "keeps settings and credential bytes in sync after losing encryption and failing %s",
  async (failure) => {
    const f = await fixture();
    const store = f.open();
    store.saveProvider(provider);
    store.saveWebSearch({ provider: "deepseek", apiKey: "web-secret", enabled: true });
    const previous = store.get();
    const data = f.state.getSetting("app");
    const path = join(f.dir, "credentials.enc");
    const bytes = await readFile(path);
    f.lock();
    if (failure === "credential access") {
      // A directory traversal error is indistinguishable from a missing file to existsSync.
      vi.mocked(existsSync).mockReturnValueOnce(false);
      vi.mocked(readFileSync).mockImplementationOnce(() => {
        throw Object.assign(new Error(failure), { code: "EACCES" });
      });
    } else if (failure === "credential removal") {
      const real = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(rmSync).mockImplementation((file, options) => {
        if (file === path) throw Object.assign(new Error(failure), { code: "EACCES" });
        return real.rmSync(file, options);
      });
    } else {
      vi.spyOn(f.state, "setSetting").mockImplementationOnce(() => {
        throw new Error(failure);
      });
    }
    expect(() =>
      store.saveProvider({
        ...provider,
        name: "Replacement",
        baseUrl: "https://other.example/v1",
        apiKey: "replacement",
      }),
    ).toThrow(failure);
    expect(store.get()).toEqual(previous);
    expect(f.state.getSetting("app")).toEqual(data);
    expect(await readFile(path)).toEqual(bytes);
    expect((await readdir(f.dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    vi.mocked(existsSync).mockReset();
    f.unlock();
    const reopened = f.open();
    expect(reopened.get()).toEqual(previous);
    expect(reopened.snapshot("saved").apiKey).toBe("secret");
    expect(reopened.getWebSearchApiKey()).toBe("web-secret");
  },
);
it("does not close an injected shared database", async () => {
  const f = await fixture();
  f.open().close();
  expect(() => f.state.setSetting("test", true)).not.toThrow();
});
it("closes only its owned connection and permits repeated disposal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-owned-settings-"));
  const store = new SettingsStore(dir, {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  });
  try {
    store.updatePreferences({ theme: "dark" });
    store.close();
    expect(() => store.state.getSetting("app")).toThrow();
    expect(() => store.close()).not.toThrow();
    const reopened = new SettingsStore(dir, {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => "",
    });
    try {
      expect(reopened.get().interface.theme).toBe("dark");
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it("allows public API and ordinary header configuration while rejecting credential fields", async () => {
  const f = await fixture();
  const publicConfig = {
    api: "openai-responses",
    headers: { "X-Client-Name": "ZPI", Accept: "application/json" },
  };
  f.state.setSetting("public-config", publicConfig);
  expect(f.state.getSetting("public-config")).toEqual(publicConfig);
  for (const secret of [
    { apiKey: "private" },
    { headers: { Authorization: "private" } },
    { refreshToken: "private" },
  ]) {
    expect(() => f.state.setSetting("public-config", secret)).toThrow("credentials");
    expect(f.state.getSetting("public-config")).toEqual(publicConfig);
  }
});

it("persists code preview preferences, accepts older settings and rejects invalid themes or sizes", async () => {
  const f = await fixture();
  const store = f.open();
  const codePreview = {
    lightTheme: "vitesse-light" as const,
    darkTheme: "min-dark" as const,
    fontSizePx: 18,
    showLineNumbers: false,
    wrapLongLines: true,
  };
  store.updatePreferences({ codePreview });
  expect(f.open().get().interface.codePreview).toEqual(codePreview);
  for (const value of [
    { ...codePreview, fontSizePx: 21 },
    { ...codePreview, lightTheme: "unknown" },
    { ...codePreview, wrapLongLines: "yes" },
    { ...codePreview, extra: true },
    null,
  ])
    expect(() => store.updatePreferences({ codePreview: value } as Partial<InterfacePreferences>)).toThrow();
  const saved = f.state.getSetting<{ interface: InterfacePreferences }>("app");
  if (!saved) throw new Error("Missing saved preferences");
  delete saved.interface.codePreview;
  f.state.setSetting("app", saved);
  expect(() => f.open()).not.toThrow();
});
