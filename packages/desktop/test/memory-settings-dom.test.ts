import type { MemoryStatus } from "@zpi-dev/builtin-plugins/memory/types";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  selected: "sess_example",
  settings: { plugins: { enabled: { "zpi.memory": true } } },
}));
vi.mock("../src/renderer/store.ts", () => ({
  useStore: Object.assign((selector: (state: typeof fixture) => unknown) => selector(fixture), {
    setState: (patch: object) => Object.assign(fixture, patch),
  }),
}));

import { MemorySettings as MemorySettingsPage } from "../src/renderer/MemorySettings.tsx";

let root: Root;
let container: HTMLDivElement;
let status: MemoryStatus;
const getMemoryStatus = vi.fn(async () => ({ ok: true as const, value: status }));
const setPluginEnabled = vi.fn(async (id: string, enabled: boolean) => ({
  ok: true as const,
  value: { plugins: { enabled: { [id]: enabled } } },
}));
const openMemoryFile = vi.fn(async () => ({
  ok: true as const,
  value: { path: "/home/test/.zpi/MEMORY.md", content: "# Memory\n- [language] 中文", exists: true },
}));

const click = async (element: HTMLElement) => {
  await act(async () => element.click());
};
const button = (label: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent === label,
  );
  expect(found, label).toBeDefined();
  return found as HTMLButtonElement;
};
const toggle = (label: string) => {
  const found = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  expect(found).not.toBeNull();
  return found as HTMLInputElement;
};
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  fixture.selected = "sess_example";
  fixture.settings.plugins.enabled["zpi.memory"] = true;
  status = {
    shortFiles: [
      {
        scope: "user",
        path: "/home/test/.zpi/MEMORY.md",
        exists: false,
        count: 0,
        characters: 0,
        diagnostics: [],
      },
    ],
  };
  Object.defineProperty(window, "zpi", {
    configurable: true,
    value: {
      setPluginEnabled,
      getMemoryStatus,
      openMemoryFile,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
const render = async () => {
  await act(async () => root.render(createElement(MemorySettingsPage)));
};
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("short memory is the only switch and changes plugin enablement", async () => {
  await render();
  expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
  expect(toggle("短记忆").checked).toBe(true);
  await click(toggle("短记忆"));
  expect(setPluginEnabled).toHaveBeenLastCalledWith("zpi.memory", false);
  expect(toggle("短记忆").checked).toBe(false);
  expect(getMemoryStatus).toHaveBeenCalledTimes(1);
});

test("file viewing uses the existing read bridge and editing only follows an explicit click", async () => {
  status.shortFiles[0].diagnostics = ["超过 2,000 字符，无法完整注入"];
  await render();
  expect(container.textContent).toContain("文件异常，未自动加载");
  expect(container.textContent).not.toContain("超过 2,000 字符");
  expect(openMemoryFile).not.toHaveBeenCalled();
  await click(button("查看"));
  expect(openMemoryFile).toHaveBeenCalledWith("sess_example", "user", "view");
  expect(document.querySelector(".memory-preview pre")?.textContent).toContain("[language] 中文");
  expect(document.querySelector(".memory-preview")?.textContent).toContain("0 / 20 条");
  expect(document.querySelector(".memory-preview")?.textContent).toContain("超过 2,000 字符");
  await click(document.querySelector('[aria-label="关闭记忆文件"]') as HTMLElement);
  await click(button("编辑"));
  expect(openMemoryFile).toHaveBeenLastCalledWith("sess_example", "user", "edit");
});

test("a file opened in the previous session cannot replace the new session's preview", async () => {
  await render();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof openMemoryFile>>>();
  openMemoryFile.mockImplementationOnce(() => pending.promise);
  await click(button("查看"));
  fixture.selected = "another-session";
  await render();
  await act(async () =>
    pending.resolve({
      ok: true,
      value: { path: "/old/.zpi/MEMORY.md", content: "old project", exists: true },
    }),
  );
  expect(document.querySelector(".memory-preview")).toBeNull();
  expect(toggle("短记忆").disabled).toBe(false);
});
