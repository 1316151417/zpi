import { expect, test, vi } from "vitest";
import { type DesktopBridge, methods } from "../src/shared/bridge.ts";

const fake = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", () => ({
  ipcRenderer: { invoke: fake.invoke, on: vi.fn() },
  contextBridge: { exposeInMainWorld: fake.expose },
  webUtils: {},
}));

test("preload reveals credentials only when explicitly called, through the zero-argument allowlisted method", async () => {
  await import("../src/preload/index.ts");
  expect(fake.expose).toHaveBeenCalledExactlyOnceWith("zpi", expect.any(Object));
  const bridge = fake.expose.mock.calls[0][1] as DesktopBridge;
  expect(methods).toContain("getWebSearchCredentials");
  expect(fake.invoke).not.toHaveBeenCalled();
  const response = { ok: true, value: { apiKey: "web-ipc-fake-key" } };
  fake.invoke.mockResolvedValueOnce(response);
  await expect(bridge.getWebSearchCredentials()).resolves.toEqual(response);
  expect(fake.invoke).toHaveBeenCalledExactlyOnceWith("zpi:call", "getWebSearchCredentials", []);
});
