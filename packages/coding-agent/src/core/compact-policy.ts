// Context budgeting adapted from ZCode a4b44451, Apache-2.0.
import type { MicrocompactConfig } from "./microcompact.ts";

export function compactOutputReserve(contextWindow: number, maxOutputTokens?: number): number {
  return Math.min(maxOutputTokens || 32000, Math.max(21000, Math.floor(contextWindow * 0.08)));
}

export function compactThreshold(contextWindow: number, settings: CompactionSettings): number {
  return Math.max(0, contextWindow - settings.reserveTokens - (settings.bufferTokens ?? 0));
}

export interface CompactionSettings {
  bufferTokens?: number;
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

export interface CompactionOptions {
  microcompact?: MicrocompactConfig;
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
  bufferTokens?: number;
  modelOverrides?: Record<
    string,
    { reserveTokens?: number; bufferTokens?: number; keepRecentTokens?: number }
  >;
}
