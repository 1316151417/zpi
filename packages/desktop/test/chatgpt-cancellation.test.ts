import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatGPTCredential } from "@zpi-dev/ai/auth/openai-chatgpt";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/fake-server.ts";
import { ChatGPTAuth } from "../src/main/chatgpt-auth.ts";
import { SettingsStore } from "../src/main/storage.ts";

const login = vi.hoisted(() => ({ wait: vi.fn(), cancel: vi.fn() }));
vi.mock("@zpi-dev/ai/auth/openai-chatgpt", async (original) => ({
  ...(await original<typeof import("@zpi-dev/ai/auth/openai-chatgpt")>()),
  beginChatGPTLogin: async () => ({ ...login, url: "https://example.invalid/login" }),
}));
const codec = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.clearAllMocks();
});
const credential = (suffix: string): ChatGPTCredential => ({
  access: `synthetic-access-${suffix}`,
  refresh: `synthetic-refresh-${suffix}`,
  expires: Date.now() + 3600000,
  clientId: "oaiapp_test",
  subject: "test-user",
  idToken: `synthetic-id-${suffix}`,
  scopes: ["chatgpt.tokens.use.direct"],
});

it("re-login replaces credentials without rediscovering models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-auth-returning-"));
  directories.push(dir);
  const settings = new SettingsStore(dir, codec);
  const models = [{ id: "original", reasoning: false }];
  settings.saveProvider(
    {
      id: "chatgpt",
      preset: "openai-chatgpt",
      name: "ChatGPT",
      baseUrl: "https://api.openai.com/v1",
      models,
    },
    credential("old"),
  );
  login.wait.mockResolvedValue(credential("new"));
  const fetcher = vi.fn(async () => Response.json({ models: [{ slug: "added", visibility: "list" }] }));
  const auth = new ChatGPTAuth(settings, fetcher);
  const attempt = await auth.begin("chatgpt");
  const result = await auth.complete(attempt.loginId);
  expect(fetcher).not.toHaveBeenCalled();
  expect(result.settings.providers[0].models).toEqual(models);
  expect(settings.getChatGPTCredential("chatgpt")?.access).toBe("synthetic-access-new");
  expect(await auth.models("chatgpt")).toMatchObject([{ id: "added" }]);
  expect(fetcher).toHaveBeenCalledOnce();
  auth.close();
});

it.each([false, true])("cancelled first discovery cannot commit login (failure=%s)", async (failure) => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-auth-cancel-"));
  directories.push(dir);
  const settings = new SettingsStore(dir, codec);
  const entered = deferred<void>();
  const response = deferred<Response>();
  login.wait.mockResolvedValue(credential("new"));
  const auth = new ChatGPTAuth(settings, async () => {
    entered.resolve();
    return response.promise;
  });
  const attempt = await auth.begin(null);
  const completing = auth.complete(attempt.loginId);
  await entered.promise;
  auth.cancel(attempt.loginId);
  const rejection = expect(completing).rejects.toThrow("登录已取消");
  response.resolve(
    failure
      ? new Response(null, { status: 500 })
      : Response.json({ models: [{ slug: "new-model", visibility: "list" }] }),
  );
  await rejection;
  const reopened = new SettingsStore(dir, codec);
  expect(reopened.get().providers).toEqual([]);
  auth.close();
});

it("still commits a completed login when optional model discovery fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-auth-discovery-failed-"));
  directories.push(dir);
  const settings = new SettingsStore(dir, codec);
  login.wait.mockResolvedValue(credential("new"));
  const auth = new ChatGPTAuth(settings, async () => new Response(null, { status: 500 }));
  const attempt = await auth.begin(null);
  const result = await auth.complete(attempt.loginId);
  expect(result.warning).toContain("模型列表获取失败");
  expect(new SettingsStore(dir, codec).get().providers[0].chatgptAccount?.connected).toBe(true);
  auth.close();
});

it.each([false, true])(
  "failed credential persistence leaves no partial login, including on retry (returning=%s)",
  async (returning) => {
    const dir = await mkdtemp(join(tmpdir(), "zpi-auth-persist-failed-"));
    directories.push(dir);
    let fail = false;
    const settings = new SettingsStore(dir, {
      ...codec,
      encryptString: (value) => {
        if (fail && value.includes("synthetic-access-new")) throw new Error("Synthetic encryption failure");
        return codec.encryptString(value);
      },
    });
    if (returning) {
      settings.saveProvider({
        id: "chatgpt",
        preset: "openai-chatgpt",
        name: "ChatGPT",
        baseUrl: "https://api.openai.com/v1",
        models: [{ id: "original", reasoning: false }],
      });
      settings.saveChatGPTCredential("chatgpt", credential("old"));
    }
    const files = ["credentials.enc"].map((file) => join(dir, file));
    const before = await Promise.all(files.map((file) => (existsSync(file) ? readFile(file) : undefined)));
    const previous = settings.get();
    const publicState = settings.state.getSetting("app");
    fail = true;
    login.wait.mockResolvedValue(credential("new"));
    const auth = new ChatGPTAuth(settings, async () =>
      Response.json({ models: [{ slug: "new-model", visibility: "list" }] }),
    );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const pending = await auth.begin(returning ? "chatgpt" : null);
        await expect(auth.complete(pending.loginId)).rejects.toThrow("Synthetic encryption failure");
        expect(settings.get()).toEqual(previous);
        expect(settings.state.getSetting("app")).toEqual(publicState);
        expect(new SettingsStore(dir, codec).get()).toEqual(previous);
        expect(
          await Promise.all(files.map((file) => (existsSync(file) ? readFile(file) : undefined))),
        ).toEqual(before);
      }
    } finally {
      auth.close();
    }
  },
);
