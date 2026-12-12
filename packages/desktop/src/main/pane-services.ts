import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  type BrowserWindow,
  type Event as ElectronEvent,
  type Input,
  session,
  type WebContents,
  type WebPreferences,
  webContents,
} from "electron";
import type { IDisposable, IPty } from "node-pty";
import type { BrowserState, PaneEvent } from "../shared/bridge.ts";
import type { ShortcutKeyEvent } from "../shared/shortcuts.ts";
import { browserUrl } from "./browser-url.ts";
import { isPathInside } from "./path-bounds.ts";
import type { ShortcutModifier } from "./shortcut-modifier.ts";
import { readTerminalProfile } from "./terminal-profile.ts";
import { terminalShell } from "./terminal-shell.ts";

interface TerminalEntry {
  pty: IPty;
  cwd: string;
  epoch: number;
  data?: IDisposable;
  exit?: IDisposable;
}
interface BrowserEntry {
  epoch: number;
  content?: WebContents;
  url: string;
  visible: boolean;
  error?: string;
  navigation?: { url: string; fromLoadURL?: boolean };
  detach?: () => void;
}

// Native close can synchronously emit events. Suppress them, but keep a failed
// handle under the original ID so explicit close and window teardown can retry.
function closeNative<T>(entries: Map<string, T>, id: string, close: (entry: T) => void) {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  try {
    close(entry);
    return entry;
  } catch (error) {
    entries.set(id, entry);
    throw error;
  }
}

export class PaneServices {
  private disposed = false;
  private epoch = 0;
  private terminals = new Map<string, TerminalEntry>();
  private browsers = new Map<string, BrowserEntry>();
  private window: BrowserWindow;
  private emit: (event: PaneEvent) => void;
  private shortcut: (event: ShortcutKeyEvent) => boolean;
  private modifier?: ShortcutModifier;
  private report: (error: unknown) => void;
  constructor(
    window: BrowserWindow,
    emit: (event: PaneEvent) => void,
    shortcut: (event: ShortcutKeyEvent) => boolean = () => false,
    modifier?: ShortcutModifier,
    report: (error: unknown) => void = console.error,
  ) {
    this.window = window;
    this.emit = emit;
    this.shortcut = shortcut;
    this.modifier = modifier;
    this.report = report;
  }
  async createTerminal(cwd: string) {
    const epoch = this.epoch;
    if (this.disposed) throw new Error("not_found: 窗口已关闭");
    if (this.terminals.size >= 12) throw new Error("busy: 请先关闭部分终端");
    const [{ spawn }, profile] = await Promise.all([import("node-pty"), readTerminalProfile()]);
    if (this.disposed || epoch !== this.epoch) throw new Error("not_found: 窗口已关闭或重载");
    if (this.terminals.size >= 12) throw new Error("busy: 请先关闭部分终端");
    const { shell, args } = terminalShell();
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    delete env.ELECTRON_RUN_AS_NODE;
    const pty = spawn(shell, args, {
      name: "xterm-256color",
      cwd,
      cols: 80,
      rows: 24,
      env: { ...env, TERM: "xterm-256color" },
    });
    const id = randomUUID();
    const entry: TerminalEntry = { pty, cwd, epoch };
    this.terminals.set(id, entry);
    entry.data = pty.onData((data) => {
      if (epoch === this.epoch && this.terminals.has(id)) this.emit({ type: "terminal", id, data });
    });
    entry.exit = pty.onExit(({ exitCode }) => {
      if (!this.terminals.delete(id)) return;
      this.releaseTerminal(entry);
      if (epoch !== this.epoch) return;
      this.emit({ type: "terminal", id, data: `\r\n[终端已退出 ${exitCode}]\r\n`, exited: true });
    });
    return { id, shell: basename(shell), profile };
  }
  terminalInput(id: string, data: string) {
    if (typeof data !== "string" || Buffer.byteLength(data) > 1024 * 1024)
      throw new Error("invalid_input: 终端输入超限");
    const entry = this.terminals.get(id);
    if (!entry || entry.epoch !== this.epoch) throw new Error("not_found: 终端已关闭");
    entry.pty.write(data);
  }
  resizeTerminal(id: string, cols: number, rows: number) {
    if (
      !Number.isSafeInteger(cols) ||
      !Number.isSafeInteger(rows) ||
      cols < 2 ||
      rows < 1 ||
      cols > 1000 ||
      rows > 1000
    )
      throw new Error("invalid_input: 终端尺寸无效");
    const entry = this.terminals.get(id);
    if (entry?.epoch === this.epoch) entry.pty.resize(cols, rows);
  }
  closeTerminal(id: string) {
    const entry = closeNative(this.terminals, id, ({ pty }) => pty.kill());
    if (entry) this.releaseTerminal(entry);
  }
  private releaseTerminal(entry: TerminalEntry) {
    this.cleanup(() => entry.data?.dispose());
    this.cleanup(() => entry.exit?.dispose());
  }
  hasTerminalInDirectory(directory: string): boolean {
    return [...this.terminals.values()].some(({ cwd }) => isPathInside(directory, cwd));
  }
  createBrowser(input: string): BrowserState {
    if (this.disposed) throw new Error("not_found: 窗口已关闭");
    const url = input === "" ? "" : browserUrl(input);
    if (this.browsers.size >= 12) throw new Error("busy: 请先关闭部分浏览器标签");
    const id = randomUUID();
    this.browsers.set(id, { url, visible: false, epoch: this.epoch });
    return this.browserState(id);
  }
  prepareBrowserGuest(preferences: WebPreferences, params: Record<string, string>): boolean {
    if (this.disposed || params.src !== "about:blank" || params.partition !== "persist:zpi-browser")
      return false;
    const isolated = session.fromPartition("persist:zpi-browser");
    isolated.setPermissionRequestHandler((_, __, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    // webview 参与 DOM 合成，菜单不再需要移除整页；guest 仍不能继承宿主的特权配置。
    delete preferences.preload;
    delete params.preload;
    delete params.nodeintegration;
    delete params.nodeintegrationinsubframes;
    delete params.disablewebsecurity;
    Object.assign(preferences, {
      session: isolated,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      ...(process.env.ZPI_TEST_MODE === "1"
        ? {
            devTools: false,
            disableDialogs: true,
            disableHtmlFullscreenWindowResize: true,
            backgroundThrottling: false,
          }
        : {}),
    });
    return true;
  }
  attachBrowserGuest(id: string, webContentsId: number, visible: boolean) {
    const entry = this.browser(id);
    if (!Number.isSafeInteger(webContentsId) || typeof visible !== "boolean")
      throw new Error("invalid_input: 浏览器 guest 无效");
    const content = webContents.fromId(webContentsId);
    if (
      !content ||
      content.isDestroyed() ||
      content.getType() !== "webview" ||
      content.hostWebContents !== this.window.webContents ||
      content.session !== session.fromPartition("persist:zpi-browser") ||
      (entry.content && entry.content !== content) ||
      [...this.browsers.values()].some((other) => other !== entry && other.content === content)
    )
      throw new Error("invalid_input: 浏览器 guest 不属于此标签或窗口");
    entry.visible = visible;
    if (!visible) this.modifier?.resetFor(content);
    // dom-ready 会随导航重复发生，只绑定一次，不能重复导航或丢失网页状态。
    if (entry.content === content) return;
    entry.content = content;
    const disposeModifier = this.modifier?.observe(content);
    const beforeInput = (event: ElectronEvent, input: Input) => {
      if (input.type !== "keyDown") return;
      if (
        this.shortcut({
          key: input.key,
          code: input.code,
          ctrlKey: input.control,
          metaKey: input.meta,
          altKey: input.alt,
          shiftKey: input.shift,
          repeat: input.isAutoRepeat,
          isComposing: input.isComposing,
        })
      )
        event.preventDefault();
    };
    content.on("before-input-event", beforeInput);
    content.on("will-navigate", (event, target) => {
      try {
        browserUrl(target);
      } catch {
        event.preventDefault();
      }
    });
    content.on("will-redirect", (event, target) => {
      try {
        browserUrl(target);
      } catch {
        event.preventDefault();
      }
    });
    content.setWindowOpenHandler(({ url }) => {
      if (entry.epoch !== this.epoch || !this.browsers.has(id)) return { action: "deny" };
      try {
        const target = browserUrl(url);
        void this.navigate(id, target);
      } catch {
        /* Unsupported scheme. */
      }
      return { action: "deny" };
    });
    const update = () => {
      if (entry.epoch === this.epoch && this.browsers.has(id) && !content.isDestroyed())
        this.emit({ type: "browser", state: this.browserState(id) });
    };
    const started = ({
      isMainFrame,
      isSameDocument,
      url,
    }: Electron.WebContentsDidStartNavigationEventParams) => {
      if (!isMainFrame || isSameDocument) return;
      if (entry.navigation?.url !== url) entry.navigation = { url };
      entry.error = undefined;
    };
    const redirected = ({ isMainFrame, url }: Electron.WebContentsDidRedirectNavigationEventParams) => {
      if (isMainFrame && entry.navigation) entry.navigation.url = url;
    };
    const committed = (_: unknown, url: string) => {
      const navigation = entry.navigation;
      if (navigation && navigation.url === url && !navigation.fromLoadURL) entry.navigation = undefined;
      entry.error = undefined;
      update();
    };
    const failed = (_: unknown, code: number, description: string, url: string, mainFrame: boolean) => {
      // Programmatic navigation has a request-specific promise. The event only
      // identifies a URL, so it cannot distinguish two loads of the same page.
      const navigation = entry.navigation;
      if (!mainFrame || code === -3 || !navigation || navigation.fromLoadURL || navigation.url !== url)
        return;
      entry.navigation = undefined;
      entry.error = description;
      update();
    };
    const gone = () => {
      entry.navigation = undefined;
      entry.error = "页面进程已退出，请刷新";
      update();
    };
    content.on("did-start-navigation", started);
    content.on("did-redirect-navigation", redirected);
    content.on("did-start-loading", update);
    content.on("did-stop-loading", update);
    content.on("did-navigate", committed);
    content.on("did-navigate-in-page", update);
    content.on("page-title-updated", update);
    content.on("did-fail-load", failed);
    content.on("render-process-gone", gone);
    entry.detach = () => {
      // If native close fails, keep the navigation guards but stop forwarding into a new renderer.
      content.removeListener("before-input-event", beforeInput);
      content.removeListener("did-start-navigation", started);
      content.removeListener("did-redirect-navigation", redirected);
      content.removeListener("did-start-loading", update);
      content.removeListener("did-stop-loading", update);
      content.removeListener("did-navigate", committed);
      content.removeListener("did-navigate-in-page", update);
      content.removeListener("page-title-updated", update);
      content.removeListener("did-fail-load", failed);
      content.removeListener("render-process-gone", gone);
      disposeModifier?.();
    };
    if (entry.url) void this.navigate(id, entry.url);
  }
  private browser(id: string) {
    const entry = this.browsers.get(id);
    if (!entry || entry.epoch !== this.epoch) throw new Error("not_found: 浏览器标签已关闭");
    return entry;
  }
  private browserState(id: string): BrowserState {
    const { content, url, error } = this.browser(id);
    const live = content && !content.isDestroyed() ? content : undefined;
    const currentUrl = live?.getURL();
    return {
      id,
      url: currentUrl && currentUrl !== "about:blank" ? currentUrl : url,
      title: live?.getTitle() ?? "",
      loading: live?.isLoading() ?? false,
      back: (live?.navigationHistory.getActiveIndex() ?? 0) > 0,
      forward: live
        ? live.navigationHistory.getActiveIndex() + 1 < live.navigationHistory.getAllEntries().length
        : false,
      error,
    };
  }
  private async navigate(id: string, url: string) {
    const target = browserUrl(url),
      entry = this.browser(id);
    entry.error = undefined;
    entry.url = target;
    if (!entry.content) {
      this.emit({ type: "browser", state: this.browserState(id) });
      return;
    }
    // A same-URL retry is still a distinct load. Electron may also deliver a
    // did-fail-load for the previous navigation after a new document commits.
    const navigation = { url: target, fromLoadURL: true };
    entry.navigation = navigation;
    try {
      await entry.content.loadURL(target);
      if (entry.navigation === navigation) entry.navigation = undefined;
    } catch (error) {
      if (entry.navigation !== navigation) return;
      entry.navigation = undefined;
      if (String(error).includes("ERR_ABORTED")) return;
      if (entry.epoch === this.epoch && this.browsers.has(id) && !entry.content.isDestroyed()) {
        entry.error = String(error);
        this.emit({ type: "browser", state: this.browserState(id) });
      }
    }
  }
  action(id: string, action: string, url?: string) {
    const entry = this.browser(id);
    if (
      !["navigate", "back", "forward", "reload", "stop"].includes(action) ||
      (action === "navigate" && typeof url !== "string")
    )
      throw new Error("invalid_input: 浏览器操作无效");
    if (action === "navigate" && typeof url === "string") {
      const target = browserUrl(url);
      void this.navigate(id, target);
      return;
    }
    const content = entry.content;
    if (!content) return;
    if (content.isDestroyed()) throw new Error("not_found: 浏览器标签已关闭");
    if (action === "back" || action === "forward") {
      const index = content.navigationHistory.getActiveIndex() + (action === "back" ? -1 : 1);
      if (index < 0 || (action === "forward" && index >= content.navigationHistory.getAllEntries().length))
        return;
      entry.navigation = undefined;
      content.navigationHistory.goToIndex(index);
    } else {
      entry.navigation = undefined;
      if (action === "reload") content.reload();
      else content.stop();
    }
  }
  hasFocusedBrowser(): boolean {
    return [...this.browsers.values()].some(
      ({ content, visible, epoch }) =>
        epoch === this.epoch && visible && content && !content.isDestroyed() && content.isFocused(),
    );
  }
  closeBrowser(id: string) {
    const entry = closeNative(this.browsers, id, ({ content }) => {
      if (content && !content.isDestroyed()) content.close({ waitForBeforeUnload: false });
    });
    if (entry?.detach) this.cleanup(entry.detach);
  }
  private cleanup(release: () => void) {
    try {
      release();
    } catch (error) {
      this.report(error);
    }
  }
  reset() {
    this.epoch++;
    // Keep failed handles within the existing limits for a later close/reset.
    // A surviving PTY must still protect its worktree until it actually exits.
    for (const [id, entry] of [...this.terminals]) {
      this.cleanup(() => entry.data?.dispose());
      entry.data = undefined;
      this.cleanup(() => this.closeTerminal(id));
    }
    for (const [id, entry] of [...this.browsers]) {
      if (entry.detach) this.cleanup(entry.detach);
      entry.detach = undefined;
      this.cleanup(() => this.closeBrowser(id));
    }
  }
  close() {
    this.disposed = true;
    this.reset();
  }
}
