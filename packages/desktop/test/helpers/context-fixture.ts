import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptTemplate } from "@zpi-dev/coding-agent";
import sharp from "sharp";
import { afterEach } from "vitest";
import { chunk, done, fakeServer, send } from "../../../../tests/fake-server.ts";
import { runCleanup } from "../../../../tests/helpers/cleanup.ts";
import { SessionHost } from "../../src/main/session-host.ts";
import { SettingsStore } from "../../src/main/storage.ts";
export const codec = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
export const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await runCleanup(cleanup);
});
export async function fixture(
  handler: Parameters<typeof fakeServer>[0] = (_, r) => {
    send(r, chunk({ content: "ok" }));
    done(r);
  },
  legacyTemplate?: PromptTemplate,
) {
  const dir = await mkdtemp(join(tmpdir(), "zpi-context-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const server = await fakeServer(handler);
  cleanup.push(server.close);
  let settings = new SettingsStore(dir, codec);
  settings.saveProvider({
    id: "p",
    name: "Provider",
    baseUrl: server.url,
    apiKey: "",
    models: [
      { id: "vision", input: ["text", "image"], reasoning: false },
      { id: "plain", input: ["text"], reasoning: false },
    ],
  });
  settings.rememberSelection({ provider: "p", modelId: "vision", reasoning: "none" });
  if (legacyTemplate) {
    const data = settings.state.getSetting<Record<string, unknown>>("app");
    settings.state.setSetting("app", {
      ...data,
      templates: [legacyTemplate],
      selectedTemplateId: legacyTemplate.id,
    });
    settings = new SettingsStore(dir, codec);
  }
  const workspace = join(dir, "workspace"),
    resources = join(dir, "resources"),
    host = new SessionHost(dir, settings, resources, workspace, undefined);
  cleanup.push(() => host.close());
  await host.init();
  const session = await host.createSession(null, { cwd: workspace });
  return {
    dir,
    workspace,
    resources,
    host,
    session,
    settings,
    server,
  };
}
export async function png() {
  return sharp({ create: { width: 3, height: 2, channels: 3, background: "red" } })
    .png()
    .toBuffer();
}
export async function run(
  f: Awaited<ReturnType<typeof fixture>>,
  text: string,
  extra: { attachments?: string[]; fileReferences?: string[] } = {},
) {
  await f.host.startRun({ sessionId: f.session.id, text, ...extra });
  await f.host.activeRuns.get(f.session.id)?.done;
}
