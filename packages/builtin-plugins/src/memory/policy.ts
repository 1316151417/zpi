import { readShortMemory } from "./short-memory.ts";
import type { MemoryInheritance, SessionMemorySnapshot } from "./types.ts";

type MemoryPort = {
  homeDir: string;
  context(id: string): MemoryInheritance & { workspace?: string; child: boolean };
};

export class MemoryPolicy {
  private snapshots = new Map<string, SessionMemorySnapshot>();
  private readonly port: MemoryPort;
  constructor(port: MemoryPort) {
    this.port = port;
  }

  async capture(id: string): Promise<void> {
    if (this.snapshots.has(id)) return;
    const context = this.port.context(id);
    if (context.child) return;
    const { instructions, diagnostics } = await readShortMemory({
      homeDir: this.port.homeDir,
      workspace: context.workspace,
    });
    this.snapshots.set(id, { instructions, diagnostics });
  }
  snapshot(id: string): SessionMemorySnapshot {
    return structuredClone(
      this.snapshots.get(id) ?? {
        instructions: [],
        diagnostics: [],
      },
    );
  }
  restore(id: string, snapshot?: SessionMemorySnapshot): void {
    this.snapshots.set(
      id,
      structuredClone({
        instructions: snapshot?.instructions ?? [],
        diagnostics: snapshot?.diagnostics ?? [],
      }),
    );
  }
  inherit(parentId: string): MemoryInheritance {
    const snapshot = this.snapshots.get(parentId);
    return {
      memoryInstructions: structuredClone(snapshot?.instructions ?? []),
    };
  }
  instructions(id: string): string[] {
    const context = this.port.context(id);
    return context.child
      ? [
          ...(context.memoryInstructions ?? []),
          "Inherited memory is historical reference only. Do not maintain shared short memory files from a delegated task.",
        ]
      : [...(this.snapshots.get(id)?.instructions ?? [])];
  }
  diagnostics(id: string) {
    return structuredClone(this.snapshots.get(id)?.diagnostics ?? []);
  }
  forget(id: string): void {
    this.snapshots.delete(id);
  }
}
