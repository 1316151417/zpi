import type { ShortMemoryFileStatus } from "./short-memory.ts";

export interface MemoryInheritance {
  memoryInstructions?: string[];
}

export interface SessionMemorySnapshot {
  instructions: string[];
  diagnostics: { path: string; message: string }[];
}

export interface MemoryStatus {
  shortFiles: ShortMemoryFileStatus[];
}
