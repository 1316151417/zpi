import type { DiffItem } from "./bridge.ts";

export type { ReviewDiffData } from "@zpi-dev/ui";

export const reviewSources = {
  unstaged: "未暂存",
  staged: "已暂存",
  branch: "全部分支更改",
  "last-turn": "上一轮更改",
} as const;
export type ReviewSource = keyof typeof reviewSources;
export interface ReviewSnapshot {
  entries: DiffItem[];
  isRepository: boolean;
  isGitAvailable?: boolean;
  runId?: string;
  watchPaths?: string[];
}
