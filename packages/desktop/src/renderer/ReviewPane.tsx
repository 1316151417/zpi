// UI adapted from ZCode GitPane / GitPaneChangeCard (Apache-2.0).
import * as Context from "@radix-ui/react-context-menu";
import * as Select from "@radix-ui/react-select";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  defaultCodePreview,
  FileIcon,
  type FindRequest,
  type FindState,
  type ReviewDiffData,
  ReviewDiffViewer,
  reviewFindTargets,
  useTextFind,
} from "@zpi-dev/ui";
import { Check, ChevronDown, ChevronUp, Copy, FileText, FolderOpen, ListTree, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DiffItem } from "../shared/bridge.ts";
import { type ReviewSnapshot, type ReviewSource, reviewSources } from "../shared/review.ts";
import { openFileManager, paneTask } from "./pane-store.ts";
import { report, useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { useChangeRevision } from "./use-change-revision.ts";
import { useWorkspace } from "./use-workspace.ts";
import { userErrorMessage } from "./user-error.ts";
import { getWorkspaceFileRelativePath } from "./workspace-file-tree/model.ts";
import "./review-pane.css";

const emptyTargets: ReturnType<typeof reviewFindTargets> = [];

export function ReviewPane({
  sessionId,
  visible,
  source,
  onSourceChange,
  findRequest,
  onFindStateChange,
}: {
  sessionId: string;
  visible: boolean;
  source: ReviewSource;
  onSourceChange: (source: ReviewSource) => void;
  findRequest?: FindRequest;
  onFindStateChange?: (state: FindState) => void;
}) {
  const workspace = useWorkspace(sessionId);
  const codePreview = useStore((state) => state.settings?.interface.codePreview ?? defaultCodePreview);
  const scope = JSON.stringify([sessionId, workspace?.cwd, source]);
  const { revision, refresh } = useChangeRevision(visible, sessionId);
  const [result, setResult] = useState<{
    scope: string;
    snapshot?: ReviewSnapshot;
    loading: boolean;
    error?: string;
  }>();
  const current = result?.scope === scope ? result : undefined;
  const loading = !current || current.loading;
  useEffect(() => {
    if (!visible) return;
    let active = true;
    setResult((previous) => ({
      ...(previous?.scope === scope ? previous : { scope }),
      loading: true,
      error: undefined,
    }));
    void window.zpi
      .getReview(sessionId, source)
      .then(unwrap)
      .then((snapshot) => {
        if (active) setResult({ scope, snapshot, loading: false });
      })
      .catch((error) => {
        if (active) setResult({ scope, error: userErrorMessage(error), loading: false });
      });
    return () => {
      active = false;
    };
  }, [scope, sessionId, source, visible, revision]);
  const snapshot = current?.snapshot;
  const watchSignature = JSON.stringify(snapshot?.watchPaths ?? []);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const registrations: { id: string; dispose: () => void }[] = [];
    for (const path of JSON.parse(watchSignature) as string[]) {
      void window.zpi
        .watchReviewDirectory(sessionId, path)
        .then(unwrap)
        .then(({ id }) => {
          if (!active) {
            void window.zpi.unwatchWorkspaceDirectory(id);
            return;
          }
          const dispose = window.zpi.onWorkspaceDirectoryChange(id, () => {
            // ZCode useGitAutoRefresh：批量写入完成后 60 秒防抖，避免反复扫描整个仓库。
            clearTimeout(timer);
            timer = setTimeout(refresh, 60_000);
          });
          registrations.push({ id, dispose });
        })
        .catch(report);
    }
    return () => {
      active = false;
      clearTimeout(timer);
      for (const { id, dispose } of registrations) {
        dispose();
        void window.zpi.unwatchWorkspaceDirectory(id).then(unwrap).catch(report);
      }
    };
  }, [watchSignature, sessionId, visible, refresh]);
  const entries = snapshot?.entries ?? [];
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<{ scope: string; path: string | null; focusKey?: string }>();
  const expandedPath = expanded?.scope === scope ? expanded.path : null;
  useEffect(() => {
    setExpanded({ scope, path: null });
  }, [scope]);
  const [loaded, setLoaded] = useState<{
    snapshot: ReviewSnapshot;
    values: Record<string, ReviewDiffData>;
  }>();
  const diffs = loaded?.snapshot === snapshot ? (loaded?.values ?? {}) : {};
  const requests = useRef<{
    snapshot: ReviewSnapshot | undefined;
    jobs: Map<string, Promise<ReviewDiffData>>;
  }>({ snapshot: undefined, jobs: new Map() });
  if (requests.current.snapshot !== snapshot) requests.current = { snapshot, jobs: new Map() };
  const load = useCallback(
    (entry: DiffItem) => {
      if (!snapshot) return Promise.resolve();
      const holder = requests.current;
      const existing = holder.jobs.get(entry.id);
      if (existing) return existing;
      const job = window.zpi
        .readReviewDiff(sessionId, source, entry.path, snapshot.runId)
        .then(unwrap)
        .catch(
          (error): ReviewDiffData => ({
            path: entry.path,
            availability: "unavailable",
            patch: null,
            beforeContent: null,
            afterContent: null,
            summary: userErrorMessage(error),
          }),
        )
        .then((diff) => {
          if (requests.current === holder)
            setLoaded((current) => ({
              snapshot,
              values: { ...(current?.snapshot === snapshot ? current.values : {}), [entry.id]: diff },
            }));
          return diff;
        });
      holder.jobs.set(entry.id, job);
      return job;
    },
    [snapshot, sessionId, source],
  );
  useEffect(() => {
    const entry = entries.find((entry) => entry.path === expandedPath);
    if (entry) void load(entry);
    else if (expandedPath) setExpanded({ scope, path: null });
  }, [entries, expandedPath, load, scope]);
  const searching = Boolean(visible && findRequest?.query.trim());
  const [search, setSearch] = useState<{
    snapshot: ReviewSnapshot;
    targets: ReturnType<typeof reviewFindTargets>;
  }>();
  useEffect(() => {
    if (!searching || !snapshot) {
      setSearch(undefined);
      return;
    }
    let active = true;
    void (async () => {
      let targets: ReturnType<typeof reviewFindTargets> = [];
      for (let index = 0; index < entries.length; index += 4) {
        const batch = entries.slice(index, index + 4);
        const results = await Promise.all(batch.map(load));
        if (!active) return;
        // 按文件列表顺序追加，每个补丁只建一次索引。
        targets = targets.concat(
          results.flatMap((diff, i) => (diff ? reviewFindTargets(batch[i].id, diff) : [])),
        );
        setSearch({ snapshot, targets });
      }
    })();
    return () => {
      active = false;
    };
  }, [searching, snapshot, entries, load]);
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scroll.current,
    getItemKey: (index) => entries[index].id,
    estimateSize: () => 32,
    overscan: 14,
  });
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, expandedPath, scope]);
  const navigate = useCallback(
    (match: { path?: string; key: string }, range?: Range) => {
      if (!match.path) return;
      setExpanded({ scope, path: match.path, focusKey: match.key });
      const index = entries.findIndex((entry) => entry.path === match.path);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "center" });
      range?.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
    },
    [scope, entries, virtualizer],
  );
  useTextFind({
    rootRef: root,
    request: visible ? findRequest : undefined,
    content: diffs,
    scopeKey: scope,
    targets: search && search.snapshot === snapshot ? search.targets : emptyTargets,
    highlightScope: "changes",
    onStateChange: onFindStateChange,
    onNavigate: navigate,
  });
  const row = useCallback(
    (entry: DiffItem, expanded: boolean, toggle: () => void) => {
      const path = getWorkspaceFileRelativePath(workspace?.cwd ?? "", entry.path);
      const slash = path.lastIndexOf("/");
      const { added = 0, removed = 0 } = entry;
      const action = (action: "reveal" | "copy-absolute" | "copy-relative") => {
        void window.zpi.fileAction(sessionId, entry.path, action).then(unwrap).catch(report);
      };
      return (
        <Context.Root>
          <Context.Trigger asChild>
            <button type="button" className="review-file-row" aria-expanded={expanded} onClick={toggle}>
              <span className="review-file-label">
                <FileIcon path={path} size={16} />
                <span className="review-file-name">{path.slice(slash + 1)}</span>
                {slash >= 0 && <span className="review-file-directory">{path.slice(0, slash + 1)}</span>}
              </span>
              <span className="review-file-stats">
                <span>+{added}</span>
                <span>-{removed}</span>
              </span>
              <ChevronDown size={16} className="review-file-chevron" />
            </button>
          </Context.Trigger>
          <Context.Portal>
            <Context.Content className="parity-menu review-context-menu">
              <Context.Item
                className="parity-menu-item"
                disabled={entry.status === "deleted"}
                onSelect={() => action("reveal")}
              >
                <FolderOpen size={16} />
                在文件管理器中打开
              </Context.Item>
              <Context.Item className="parity-menu-item" onSelect={() => action("copy-absolute")}>
                <Copy size={16} />
                复制绝对路径
              </Context.Item>
              <Context.Item className="parity-menu-item" onSelect={() => action("copy-relative")}>
                <Copy size={16} />
                复制相对路径
              </Context.Item>
              <Context.Separator className="parity-menu-separator" />
              <Context.Item
                className="parity-menu-item"
                onSelect={() => paneTask(openFileManager(sessionId, entry.path))}
              >
                <ListTree size={16} />
                在文件树中显示
              </Context.Item>
            </Context.Content>
          </Context.Portal>
        </Context.Root>
      );
    },
    [sessionId, workspace?.cwd],
  );
  const empty =
    source === "last-turn"
      ? ["当前任务还没有上一轮文件改动", "当 agent 产生文件写入后，这里会优先复用现有 task 快照做只读审阅。"]
      : loading
        ? ["加载中...", "正在读取当前工作区的 Git 状态和文件改动。"]
        : current?.error
          ? ["无法加载 Git 改动", `Git 返回错误：${current.error}`]
          : snapshot?.isGitAvailable === false
            ? ["当前环境没有可用的 Git", "请先安装 Git，或确认当前运行环境里可以执行 git 命令。"]
            : snapshot && !snapshot.isRepository
              ? [
                  "当前 workspace 不在 Git 仓库中",
                  "打开一个 Git 仓库目录后，这里会展示当前 workspace 作用域内的改动。",
                ]
              : [
                  "当前来源下没有可展示的改动",
                  "可以切换其它来源，或等当前 workspace 产生新的 Git 改动后再查看。",
                ];
  return (
    <section ref={root} className="review-pane" aria-label="审查">
      <div className="review-toolbar">
        <Select.Root value={source} onValueChange={(value) => onSourceChange(value as ReviewSource)}>
          <Select.Trigger className="review-source" aria-label="审查来源">
            <Select.Value />
            <Select.Icon asChild>
              <ChevronDown size={14} />
            </Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Content className="review-source-menu" align="start">
              <Select.ScrollUpButton className="review-source-scroll">
                <ChevronUp size={14} />
              </Select.ScrollUpButton>
              <Select.Viewport className="review-source-options">
                {Object.entries(reviewSources).map(([id, label]) => (
                  <Select.Item className="review-source-option" value={id} key={id}>
                    <Select.ItemText>{label}</Select.ItemText>
                    <Select.ItemIndicator>
                      <Check size={16} />
                    </Select.ItemIndicator>
                  </Select.Item>
                ))}
              </Select.Viewport>
              <Select.ScrollDownButton className="review-source-scroll">
                <ChevronDown size={14} />
              </Select.ScrollDownButton>
            </Select.Content>
          </Select.Portal>
        </Select.Root>
        <button type="button" className="review-refresh" disabled={loading} onClick={refresh}>
          <RefreshCw size={14} className={loading ? "review-spinning" : undefined} />
          刷新
        </button>
      </div>
      {entries.length ? (
        <div ref={scroll} className="review-change-list">
          <div className="review-virtual-list" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const entry = entries[item.index];
              const isExpanded = expandedPath === entry.path;
              const diff = diffs[entry.id];
              return (
                <div
                  key={item.key}
                  ref={virtualizer.measureElement}
                  data-index={item.index}
                  data-diff-id={entry.id}
                  className="review-change"
                  style={{ top: item.start }}
                >
                  {row(entry, isExpanded, () => setExpanded({ scope, path: isExpanded ? null : entry.path }))}
                  {isExpanded && (
                    <div className="review-change-content">
                      {diff ? (
                        <ReviewDiffViewer
                          diff={diff}
                          id={entry.id}
                          searching={searching}
                          focusKey={searching ? expanded?.focusKey : undefined}
                          codePreview={codePreview}
                        />
                      ) : (
                        <div className="review-diff-loading">加载中...</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="review-empty" role={current?.error ? "alert" : "status"}>
          <FileText size={32} />
          <p>{empty[0]}</p>
          <p>{empty[1]}</p>
        </div>
      )}
    </section>
  );
}
