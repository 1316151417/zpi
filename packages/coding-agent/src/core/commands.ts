const systemCommands = [
  { name: "init", description: "检查项目并创建或编辑 AGENTS.md" },
  { name: "compact", description: "摘要旧对话，保留完整历史" },
] as const;

export function listCommands() {
  return systemCommands.map((command) => ({ ...command }));
}

export type ParsedInput = { kind: "prompt"; text: string } | { kind: "compact"; args: string };

export function parseInput(text: string): ParsedInput | { kind: "init"; args: string } {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const command = match && systemCommands.find(({ name }) => name === match[1]);
  if (!command) return { kind: "prompt", text };
  return { kind: command.name, args: match[2]?.trim() ?? "" };
}

export function initPrompt(root: string, args: string): string {
  return `Inspect this project (${root}) and create or edit ONLY its root AGENTS.md. If it exists, read it first and use precise edits to preserve existing rules; do not overwrite it wholesale. Derive concise instructions from the actual project. Never modify AGENTS.override.md or the user-level AGENTS.md. Additional requirements: ${args}`;
}
