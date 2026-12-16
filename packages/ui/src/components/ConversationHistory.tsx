// ZCode's timeline keeps stable height estimates and a mounted live tail (Apache-2.0).
// Normal-flow placeholders keep ZPI's existing history and run navigation anchors usable.
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { conversationRunPartition } from "../conversation-run-partition.ts";
import { type ReadingAnchor, restoreReadingAnchor } from "../reading-position.ts";
import type { RunView } from "../types.ts";

const historyBuffer = 1200;
const estimatedRunHeight = 320;
const initialNeighbors = Math.ceil(historyBuffer / estimatedRunHeight);

function measuredHeight(node: HTMLElement, entries?: ResizeObserverEntry[]) {
  return entries?.[0]?.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height;
}

type JumpCheck = (viewport: Pick<DOMRect, "top" | "bottom">) => (() => void) | undefined;

// 观察器在绘制后才通知。滚动越过缓冲区时，先检查哪些占位符进入视口，再统一补绘。
function onScrollJump(scroll: HTMLElement, checks: Set<JumpCheck>) {
  let previous = scroll.scrollTop;
  const check = () => {
    const current = scroll.scrollTop;
    const distance = Math.abs(current - previous);
    previous = current;
    if (distance < historyBuffer / 2) return;
    const bounds = scroll.getBoundingClientRect();
    // 跨过整个缓冲区时同步补齐观察器即将挂载的邻行，避免下一帧上方占位符改变阅读位置。
    const viewport =
      distance >= historyBuffer
        ? { top: bounds.top - historyBuffer, bottom: bounds.bottom + historyBuffer }
        : bounds;
    const pending: (() => void)[] = [];
    for (const inspect of checks) {
      const mount = inspect(viewport);
      if (mount) pending.push(mount);
    }
    if (pending.length)
      flushSync(() => {
        for (const mount of pending) mount();
      });
  };
  scroll.addEventListener("scroll", check, { passive: true });
  return () => scroll.removeEventListener("scroll", check);
}

function onHistoryInteraction(doc: Document, update: () => void) {
  const events = ["selectionchange", "focusin", "focusout"];
  for (const event of events) doc.addEventListener(event, update);
  return () => {
    for (const event of events) doc.removeEventListener(event, update);
  };
}

type SavedNodeState = { path: number[]; tag: string; open?: boolean; top?: number; left?: number };
type SavedStates = Map<string, Map<string, SavedNodeState>>;

type Register = (id: string, node: HTMLDivElement | null, measure: () => void) => void;
interface HistoryProps {
  runs: RunView[];
  root: RefObject<HTMLDivElement | null>;
  initialRunId?: string;
  pinnedRunIds?: ReadonlySet<string>;
  renderRun(run: RunView): ReactNode;
}
interface CachedHistoryProps extends HistoryProps {
  jumpChecks: Set<JumpCheck>;
  retainedStates: SavedStates;
  measuredHeights: Map<string, number>;
  transitionRunIds?: ReadonlySet<string>;
}

function hasHistoryInteraction(node: HTMLElement, selection = node.ownerDocument.getSelection()): boolean {
  if (node.contains(node.ownerDocument.activeElement) || node.querySelector(".user-message-editor"))
    return true;
  if (selection && !selection.isCollapsed)
    for (let index = 0; index < selection.rangeCount; index++)
      if (selection.getRangeAt(index).intersectsNode(node)) return true;
  return false;
}

const HistoryRun = memo(function HistoryRun({
  run,
  mounted,
  register,
  renderRun,
  retainedStates,
  measuredHeights,
}: {
  run: RunView;
  mounted: boolean;
  register: Register;
  renderRun: HistoryProps["renderRun"];
  retainedStates: SavedStates;
  measuredHeights: Map<string, number>;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const measure = useCallback(
    (entries?: ResizeObserverEntry[]) => {
      const node = ref.current;
      if (node?.dataset.historyMounted !== "true") return;
      // 列宽连续变化时复用浏览器已测好的行高；挂载和移出窗口时仍需主动测量。
      const next = measuredHeight(node, entries);
      if (!Number.isFinite(next) || next <= 0 || measuredHeights.get(run.runId) === next) return;
      measuredHeights.set(run.runId, next);
    },
    [measuredHeights, run.runId],
  );
  const bind = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      register(run.runId, node, measure);
    },
    [run.runId, register, measure],
  );
  useLayoutEffect(() => {
    if (!mounted || !ref.current) return;
    const root = ref.current;
    for (const saved of retainedStates.get(run.runId)?.values() ?? []) {
      let node: Element | undefined = root;
      for (const index of saved.path) node = node?.children[index];
      if (!(node instanceof HTMLElement) || node.tagName !== saved.tag) continue;
      if (node instanceof HTMLDetailsElement && saved.open !== undefined) node.open = saved.open;
      if (saved.top !== undefined) node.scrollTop = saved.top;
      if (saved.left !== undefined) node.scrollLeft = saved.left;
    }
    const retain = (event: Event) => {
      const node = event.target;
      if (!(node instanceof HTMLElement) || node === root) return;
      const path: number[] = [];
      for (let current: Element | null = node; current !== root; ) {
        const parent: Element | null = current?.parentElement ?? null;
        if (!parent || !current) return;
        path.unshift(Array.prototype.indexOf.call(parent.children, current));
        current = parent;
      }
      let saved = retainedStates.get(run.runId);
      if (!saved) {
        saved = new Map();
        retainedStates.set(run.runId, saved);
      }
      saved.set(path.join("/"), {
        path,
        tag: node.tagName,
        ...(node instanceof HTMLDetailsElement
          ? { open: node.open }
          : { top: node.scrollTop, left: node.scrollLeft }),
      });
    };
    root.addEventListener("toggle", retain, true);
    root.addEventListener("scroll", retain, true);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(ref.current);
    return () => {
      observer.disconnect();
      root.removeEventListener("toggle", retain, true);
      root.removeEventListener("scroll", retain, true);
    };
  }, [mounted, measure, retainedStates, run.runId]);
  return (
    <div
      ref={bind}
      data-history-run={run.runId}
      data-history-mounted={mounted}
      style={mounted ? undefined : { height: measuredHeights.get(run.runId) ?? estimatedRunHeight }}
    >
      {mounted ? renderRun(run) : null}
    </div>
  );
});

const WindowedHistory = memo(function WindowedHistory({
  runs,
  root,
  live = true,
  jumpChecks,
  initialRunId,
  pinnedRunIds,
  renderRun,
  retainedStates,
  measuredHeights,
}: CachedHistoryProps & { live?: boolean }) {
  const ordered = useRef(runs);
  const nodes = useRef(new Map<string, { node: HTMLDivElement; measure: () => void }>());
  const observer = useRef<IntersectionObserver | null>(null);
  const intersecting = useRef(new Set<string>());
  // 首次观察在绘制后才送达。先填满书签或末尾附近，之后完全交给像素缓冲区。
  const [visible, setVisible] = useState(() => {
    const saved = initialRunId ? runs.findIndex((run) => run.runId === initialRunId) : -1;
    const index = saved >= 0 ? saved : live ? runs.length - 1 : -1;
    return new Set(
      index < 0
        ? []
        : runs
            .slice(Math.max(0, index - initialNeighbors), index + initialNeighbors + 1)
            .map((run) => run.runId),
    );
  });
  const mounted = useRef(new Set<string>());
  const register = useCallback<Register>((id, node, measure) => {
    const previous = nodes.current.get(id);
    if (previous) observer.current?.unobserve(previous.node);
    if (node) {
      nodes.current.set(id, { node, measure });
      observer.current?.observe(node);
    } else {
      nodes.current.delete(id);
      intersecting.current.delete(id);
    }
  }, []);
  const reveal = useCallback<JumpCheck>((viewport) => {
    const rows = ordered.current;
    const at = (index: number) => nodes.current.get(rows[index].runId)?.node;
    let low = 0,
      high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((at(mid)?.getBoundingClientRect().bottom ?? 0) <= viewport.top) low = mid + 1;
      else high = mid;
    }
    const missing: string[] = [];
    for (let index = low; index < rows.length; index++) {
      const node = at(index);
      if (!node || node.getBoundingClientRect().top >= viewport.bottom) break;
      if (node.dataset.historyMounted === "false") missing.push(rows[index].runId);
    }
    if (!missing.length) return;
    return () => setVisible((current) => new Set([...current, ...missing]));
  }, []);
  // 跨分块跳转时，新分块的观察器要到下一帧才能报告相交的行。
  useLayoutEffect(() => {
    const scroll = root.current;
    if (!live && scroll?.clientHeight) reveal(scroll.getBoundingClientRect())?.();
  }, [live, root, reveal]);
  useEffect(() => {
    // 父级滚动容器的 ref 在子组件 layout effect 之后才挂好，必须等提交完成再观察。
    const scroll = root.current;
    if (!scroll) return;
    let observed = false;
    const update = () => {
      if (!observed) return;
      const next = new Set(intersecting.current);
      const selection = scroll.ownerDocument.getSelection();
      for (const id of mounted.current) {
        const node = nodes.current.get(id)?.node;
        if (!node) continue;
        if (hasHistoryInteraction(node, selection)) next.add(id);
      }
      setVisible((current) =>
        current.size === next.size && [...next].every((id) => current.has(id)) ? current : next,
      );
    };
    const intersection = new IntersectionObserver(
      (entries) => {
        observed = true;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.historyRun;
          if (!id) continue;
          if (entry.isIntersecting) intersecting.current.add(id);
          else {
            nodes.current.get(id)?.measure();
            intersecting.current.delete(id);
          }
        }
        update();
      },
      { root: scroll, rootMargin: `${historyBuffer}px 0px` },
    );
    observer.current = intersection;
    for (const { node } of nodes.current.values()) intersection.observe(node);
    jumpChecks.add(reveal);
    const stopInteraction = onHistoryInteraction(scroll.ownerDocument, update);
    return () => {
      stopInteraction();
      jumpChecks.delete(reveal);
      intersection.disconnect();
      observer.current = null;
      intersecting.current.clear();
    };
  }, [root, reveal, jumpChecks]);
  // 只有最后一个分块有常驻尾轮。流式更新时其余行继续复用历史切片。
  const { history, tail } = live ? conversationRunPartition(runs) : { history: runs, tail: undefined };
  const row = useCallback(
    (run: RunView, show: boolean) => (
      <HistoryRun
        key={run.runId}
        run={run}
        mounted={show}
        register={register}
        renderRun={renderRun}
        retainedStates={retainedStates}
        measuredHeights={measuredHeights}
      />
    ),
    [register, renderRun, retainedStates, measuredHeights],
  );
  const tailId = tail?.runId;
  const { rows, retained } = useMemo(() => {
    const retained = new Set<string>();
    if (tailId) retained.add(tailId);
    // 向上翻页时在父组件恢复锚点前测出相邻新行的高度，避免下一帧占位符换成正文时跳动。
    const first = ordered.current[0]?.runId;
    const boundary =
      first && first !== history[0]?.runId && mounted.current.has(first)
        ? history.findIndex((run) => run.runId === first)
        : -1;
    const rows = history.map((run, index) => {
      const show =
        (index < boundary && index >= boundary - initialNeighbors) ||
        run.status === "running" ||
        visible.has(run.runId) ||
        pinnedRunIds?.has(run.runId) === true;
      if (show) retained.add(run.runId);
      return row(run, show);
    });
    return { rows, retained };
  }, [history, tailId, visible, pinnedRunIds, row]);
  useLayoutEffect(() => {
    ordered.current = runs;
    mounted.current = retained;
  }, [runs, retained]);
  return tail ? [...rows, row(tail, true)] : rows;
});

// Large histories retain one lightweight placeholder per chunk instead of one per run.
// Existing small histories keep their established per-run anchoring behavior.
const historyChunkSize = 64;
const chunkThreshold = 256;
type HistoryGroup = { key: string; runs: RunView[] };

export function historyChunkForRun(root: HTMLElement, index: number): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-history-chunk]")).find(
    (node) => index >= Number(node.dataset.historyStart) && index < Number(node.dataset.historyEnd),
  );
}

// Keep existing group identities when pagination prepends or a new turn appends.
// Repartitioning every group would remount selected text and focused controls.
function groupHistory(
  runs: readonly RunView[],
  previous: { runs: readonly RunView[]; groups: HistoryGroup[] },
) {
  const start = previous.runs.length ? runs.findIndex((run) => run.runId === previous.runs[0].runId) : -1;
  const extendsPrevious =
    start >= 0 && previous.runs.every((run, index) => runs[start + index]?.runId === run.runId);
  const sliceGroups = (items: readonly RunView[]) => {
    const groups: HistoryGroup[] = [];
    for (let index = 0; index < items.length; index += historyChunkSize)
      groups.push({ key: items[index].runId, runs: items.slice(index, index + historyChunkSize) });
    return groups;
  };
  if (!extendsPrevious) return sliceGroups(runs);
  let offset = start;
  const groups = previous.groups.map((group) => {
    const next = { key: group.key, runs: runs.slice(offset, offset + group.runs.length) };
    offset += group.runs.length;
    return next;
  });
  const prefix = runs.slice(0, start);
  const first = groups[0];
  const prependCount = Math.min(prefix.length, historyChunkSize - first.runs.length);
  first.runs.unshift(...prefix.slice(prefix.length - prependCount));
  const suffix = runs.slice(offset);
  const last = groups[groups.length - 1];
  const appendCount = Math.min(suffix.length, historyChunkSize - last.runs.length);
  last.runs.push(...suffix.slice(0, appendCount));
  return [
    ...sliceGroups(prefix.slice(0, prefix.length - prependCount)),
    ...groups,
    ...sliceGroups(suffix.slice(appendCount)),
  ];
}

const HistoryChunk = memo(function HistoryChunk({
  runs,
  root,
  initialRunId,
  pinnedRunIds,
  renderRun,
  index,
  start,
  live,
  jumpChecks,
  retainedStates,
  measuredHeights,
  transitionRunIds,
}: CachedHistoryProps & { index: number; start: number; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const size = useRef({ count: 0, height: 0 });
  if (size.current.count !== runs.length) {
    size.current = {
      count: runs.length,
      height: runs.reduce((total, run) => total + (measuredHeights.get(run.runId) ?? estimatedRunHeight), 0),
    };
  }
  const [observed, setObserved] = useState(false);
  const [near, setNear] = useState(false);
  const [interaction, setInteraction] = useState(false);
  const pinned = useMemo(
    () =>
      !observed && transitionRunIds ? new Set([...(pinnedRunIds ?? []), ...transitionRunIds]) : pinnedRunIds,
    [observed, transitionRunIds, pinnedRunIds],
  );
  const active =
    near ||
    interaction ||
    live ||
    runs.some((run) => run.status === "running" || run.runId === initialRunId || pinned?.has(run.runId));
  useEffect(() => {
    const node = ref.current;
    if (!node || active) return;
    const reveal: JumpCheck = (viewport) => {
      const bounds = node.getBoundingClientRect();
      if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) return () => setNear(true);
    };
    jumpChecks.add(reveal);
    return () => {
      jumpChecks.delete(reveal);
    };
  }, [jumpChecks, active]);
  useEffect(() => {
    const node = ref.current;
    const scroll = root.current;
    if (!node || !scroll) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setNear(entries.some((entry) => entry.isIntersecting));
        setObserved(true);
      },
      { root: scroll, rootMargin: `${historyBuffer}px 0px` },
    );
    observer.observe(node);
    const stopInteraction = onHistoryInteraction(node.ownerDocument, () =>
      setInteraction(hasHistoryInteraction(node)),
    );
    return () => {
      observer.disconnect();
      stopInteraction();
    };
  }, [root]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !active) return;
    const measure = (entries?: ResizeObserverEntry[]) => {
      const value = measuredHeight(node, entries);
      if (value > 0) size.current.height = value;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      measure();
      observer.disconnect();
    };
  }, [active]);
  useLayoutEffect(() => {
    root.current?.dispatchEvent(new Event("zpi-history-window"));
  }, [active, root]);
  return (
    <div
      ref={ref}
      data-history-chunk={index}
      data-history-start={start}
      data-history-end={start + runs.length}
      style={active ? undefined : { height: size.current.height, overflowAnchor: "none" }}
    >
      {active && (
        <WindowedHistory
          runs={runs}
          root={root}
          live={live}
          jumpChecks={jumpChecks}
          initialRunId={initialRunId}
          pinnedRunIds={pinned}
          renderRun={renderRun}
          retainedStates={retainedStates}
          measuredHeights={measuredHeights}
        />
      )}
    </div>
  );
});

export const ConversationHistory = memo(function ConversationHistory(props: HistoryProps) {
  const { runs } = props;
  const [layoutLocked, setLayoutLocked] = useState(false);
  const chunked = useRef(false);
  const jumpChecks = useRef(new Set<JumpCheck>()).current;
  useEffect(() => {
    const root = props.root.current;
    if (!root) return;
    const update = () => setLayoutLocked(hasHistoryInteraction(root));
    update();
    const stopJump = onScrollJump(root, jumpChecks);
    const stopInteraction = onHistoryInteraction(root.ownerDocument, update);
    return () => {
      stopJump();
      stopInteraction();
    };
  }, [props.root, jumpChecks]);
  const layoutAnchor = useRef<ReadingAnchor | null>(null);
  const nextChunked = layoutLocked ? chunked.current : runs.length >= chunkThreshold;
  if (nextChunked !== chunked.current) {
    const root = props.root.current;
    const top = root?.getBoundingClientRect().top ?? 0;
    const anchor = Array.from(
      root?.querySelectorAll<HTMLElement>('[data-history-mounted="true"]') ?? [],
    ).find((node) => node.getBoundingClientRect().bottom > top);
    layoutAnchor.current = anchor?.dataset.historyRun
      ? { runId: anchor.dataset.historyRun, offset: top - anchor.getBoundingClientRect().top }
      : null;
    chunked.current = nextChunked;
  }
  useLayoutEffect(() => {
    const root = props.root.current;
    const anchor = layoutAnchor.current;
    layoutAnchor.current = null;
    if (root && anchor) restoreReadingAnchor(root, anchor);
  });
  const savedStates = useRef<SavedStates>(new Map());
  const heights = useRef(new Map<string, number>());
  const shared = {
    ...props,
    jumpChecks,
    retainedStates: savedStates.current,
    measuredHeights: heights.current,
  };
  return chunked.current ? <ChunkedHistory {...shared} /> : <WindowedHistory {...shared} />;
});

function ChunkedHistory(props: CachedHistoryProps) {
  const partition = conversationRunPartition(props.runs);
  const transitionRunIds = useMemo(
    () =>
      new Set(
        Array.from(
          props.root.current?.querySelectorAll<HTMLElement>('[data-history-mounted="true"]') ?? [],
        ).map((node) => node.dataset.historyRun ?? ""),
      ),
    [partition.history, props.root],
  );
  const previousGroups = useRef<{ runs: readonly RunView[]; groups: HistoryGroup[] }>({
    runs: [],
    groups: [],
  });
  const historyChunks = useMemo(() => {
    const groups = groupHistory(partition.history, previousGroups.current);
    previousGroups.current = { runs: partition.history, groups };
    return groups;
  }, [partition.history]);
  const chunks = useMemo(() => {
    const groups = [...historyChunks];
    if (partition.tail) {
      if (groups.length && groups[groups.length - 1].runs.length < historyChunkSize) {
        const last = groups[groups.length - 1];
        groups[groups.length - 1] = { ...last, runs: [...last.runs, partition.tail] };
      } else groups.push({ key: partition.tail.runId, runs: [partition.tail] });
    }
    return groups;
  }, [historyChunks, partition.tail]);
  let start = 0;
  return (
    <>
      {chunks.map((group, index) => {
        const first = start;
        start += group.runs.length;
        return (
          <HistoryChunk
            {...props}
            transitionRunIds={transitionRunIds}
            key={group.key}
            runs={group.runs}
            index={index}
            start={first}
            live={index === chunks.length - 1}
          />
        );
      })}
    </>
  );
}
