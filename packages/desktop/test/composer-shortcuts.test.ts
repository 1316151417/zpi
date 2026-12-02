import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerShortcutCommand } from "../src/renderer/composer-shortcuts.ts";
import { defaultShortcuts } from "../src/shared/shortcuts.ts";

const querySelectorAll = vi.fn(() => [] as unknown[]);
function event(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key: "Enter",
    code: "Enter",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    keyCode: 13,
    ...overrides,
  } as KeyboardEvent;
}

describe("composer shortcut routing", () => {
  beforeEach(() => {
    querySelectorAll.mockClear().mockReturnValue([]);
    vi.stubGlobal("document", { querySelectorAll });
    vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("uses the configured platform shortcut and ignores app-wide commands", () => {
    expect(composerShortcutCommand(event(), "linux", defaultShortcuts("linux"))).toBe("send-next");
    expect(
      composerShortcutCommand(event({ ctrlKey: false, metaKey: true }), "darwin", defaultShortcuts("darwin")),
    ).toBe("send-next");
    expect(
      composerShortcutCommand(event({ key: "l", code: "KeyL" }), "linux", defaultShortcuts("linux")),
    ).toBe("select-model");
    expect(
      composerShortcutCommand(event({ key: "j", code: "KeyJ" }), "linux", defaultShortcuts("linux")),
    ).toBe("configure-environment");
    for (const key of ["[", "]", "k", "i", "n", "f", "1"])
      expect(
        composerShortcutCommand(event({ key, code: undefined }), "linux", defaultShortcuts("linux")),
      ).toBeUndefined();
  });

  it.each(["darwin", "linux"])("routes alternate send locally and consumes held keys on %s", (platform) => {
    const settings = defaultShortcuts(platform);
    const shifted = event({
      ctrlKey: platform !== "darwin",
      metaKey: platform === "darwin",
      shiftKey: true,
    });
    expect(composerShortcutCommand(shifted, platform, settings)).toBe("send-alternate");
    expect(composerShortcutCommand({ ...shifted, repeat: true }, platform, settings)).toBe("send-alternate");
    expect(composerShortcutCommand(shifted, platform, { ...settings, enabled: false })).toBeUndefined();
    expect(
      composerShortcutCommand({ ...shifted, ctrlKey: false, metaKey: false }, platform, settings),
    ).toBeUndefined();
  });

  it.each(["darwin", "linux"])("keeps model selection local and repeat-safe on %s", (platform) => {
    const settings = defaultShortcuts(platform);
    const modelEvent = event({
      key: "L",
      code: "KeyL",
      keyCode: 76,
      ctrlKey: platform !== "darwin",
      metaKey: platform === "darwin",
    });
    expect(composerShortcutCommand(modelEvent, platform, settings)).toBe("select-model");
    expect(composerShortcutCommand({ ...modelEvent, repeat: true }, platform, settings)).toBe("select-model");
    expect(composerShortcutCommand({ ...modelEvent, isComposing: true }, platform, settings)).toBeUndefined();
    expect(composerShortcutCommand({ ...modelEvent, shiftKey: true }, platform, settings)).toBe(
      "toggle-fast-mode",
    );
  });

  it("does not scan overlay layout for ordinary, disabled, or unmatched input", () => {
    const settings = defaultShortcuts("linux");
    expect(
      composerShortcutCommand(event({ key: "a", code: "KeyA", ctrlKey: false }), "linux", settings),
    ).toBeUndefined();
    expect(composerShortcutCommand(event(), "linux", { ...settings, enabled: false })).toBeUndefined();
    expect(composerShortcutCommand(event({ key: "b", code: "KeyB" }), "linux", settings)).toBeUndefined();
    expect(querySelectorAll).not.toHaveBeenCalled();
  });

  it("respects clearing, remapping and disabling the acceleration shortcut", () => {
    const settings = defaultShortcuts("linux");
    const toggle = event({ key: "L", code: "KeyL", shiftKey: true });
    expect(composerShortcutCommand(toggle, "linux", settings)).toBe("toggle-fast-mode");
    settings.bindings["toggle-fast-mode"] = null;
    expect(composerShortcutCommand(toggle, "linux", settings)).toBeUndefined();
    settings.bindings["toggle-fast-mode"] = "Control+Shift+B";
    expect(composerShortcutCommand(toggle, "linux", settings)).toBeUndefined();
    expect(composerShortcutCommand({ ...toggle, key: "B", code: "KeyB" }, "linux", settings)).toBe(
      "toggle-fast-mode",
    );
    expect(
      composerShortcutCommand({ ...toggle, key: "B", code: "KeyB" }, "linux", {
        ...settings,
        enabled: false,
      }),
    ).toBeUndefined();
  });

  it("recognizes repeats for consumption without allowing them to fall through as normal Enter", () => {
    expect(composerShortcutCommand(event({ repeat: true }), "linux", defaultShortcuts("linux"))).toBe(
      "send-next",
    );
  });

  it.each([{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }])(
    "leaves composition and already handled events alone: %j",
    (overrides) => {
      expect(composerShortcutCommand(event(overrides), "linux", defaultShortcuts("linux"))).toBeUndefined();
    },
  );

  it("does not steal commands from dialogs, menus, listboxes, or settings", () => {
    querySelectorAll.mockReturnValue([{ closest: () => null, getClientRects: () => [{}] }]);
    expect(composerShortcutCommand(event(), "linux", defaultShortcuts("linux"))).toBeUndefined();
    expect(querySelectorAll).toHaveBeenCalledWith(
      'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .command-panel, .settings-screen, [data-shortcut-recording="true"]',
    );
  });

  it("applies disabled, unbound, and remapped settings immediately", () => {
    const settings = defaultShortcuts("linux");
    expect(composerShortcutCommand(event(), "linux", undefined)).toBeUndefined();
    expect(composerShortcutCommand(event(), "linux", { ...settings, enabled: false })).toBeUndefined();
    settings.bindings["send-next"] = null;
    expect(composerShortcutCommand(event(), "linux", settings)).toBeUndefined();
    settings.bindings["send-alternate"] = null;
    settings.bindings["send-next"] = "Control+Shift+Enter";
    expect(composerShortcutCommand(event(), "linux", settings)).toBeUndefined();
    expect(composerShortcutCommand(event({ shiftKey: true }), "linux", settings)).toBe("send-next");
  });
});
