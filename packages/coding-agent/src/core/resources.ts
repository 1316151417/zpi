import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { JsonObject } from "@zpi-dev/ai";
import { matchMarkdownFrontmatter, parseMarkdownFrontmatter } from "./markdown.ts";
import { readFileBounded } from "./read-file-bounded.ts";
import { maxSessionEntryBytes } from "./record-validation.ts";
import type { ResourceDiagnostic, ResourceLoader } from "./types.ts";

export interface SkillMetadata {
  name: string;
  description: string;
  path: string;
  baseDir: string;
  source: "user" | "project" | "plugin";
}
export interface DiscoveredSkill extends SkillMetadata {
  enabled: boolean;
  overriddenBy?: string;
}
export interface SkillPolicyOptions {
  projectDir: string;
  homeDir?: string;
  projectResources?: boolean;
  isSkillEnabled?: (path: string) => boolean;
}
export interface SkillList {
  skills: SkillMetadata[];
  diagnostics: ResourceDiagnostic[];
}
export interface LoadedSkill extends SkillMetadata {
  body: string;
}
function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
/** Live resource bodies share the size ceiling of a persisted session entry. */
export async function readResourceText(path: string): Promise<string> {
  if (!(await stat(path)).isFile()) throw new Error(`${basename(path)} must be a regular file`);
  return (await readFileBounded(path, maxSessionEntryBytes)).toString("utf8");
}
async function metadataText(path: string): Promise<string> {
  // Skip devices and pipes before opening: a FIFO without a writer blocks discovery indefinitely.
  if (!(await stat(path)).isFile()) throw new Error("SKILL.md must be a regular file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("SKILL.md must be a regular file");
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const buffer = Buffer.alloc(1024);
    let offset = 0;
    while (offset < 65536) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, 65536 - offset), offset);
      offset += bytesRead;
      text += decoder.decode(buffer.subarray(0, bytesRead), { stream: bytesRead !== 0 });
      if (matchMarkdownFrontmatter(text)) return text;
      if (bytesRead === 0) break;
    }
    throw new Error("Missing or oversized YAML frontmatter (limit 64 KiB)");
  } finally {
    await file.close();
  }
}
function skillMarkdown(text: string) {
  const parsed = parseMarkdownFrontmatter(text);
  if (!parsed) throw new Error("SKILL.md requires closed YAML frontmatter");
  return parsed;
}
function parseMetadata(path: string, source: SkillMetadata["source"], fields: JsonObject): SkillMetadata {
  const { description } = fields;
  const name = basename(dirname(path));
  if (typeof description !== "string" || !description.trim() || description.length > 1024)
    throw new Error("Skill description must contain 1–1024 characters");
  return { name, description: description.trim(), path, baseDir: dirname(path), source };
}
export class SkillCatalog {
  private discovered: DiscoveredSkill[] = [];
  private winners: SkillMetadata[] = [];
  private catalog: SkillList = { skills: [], diagnostics: [] };
  constructor(privateOptions: SkillPolicyOptions) {
    this.options = privateOptions;
  }
  private options: SkillPolicyOptions;
  async reload(): Promise<void> {
    const skills = new Map<string, SkillMetadata>();
    const discovered: SkillMetadata[] = [];
    const diagnostics: ResourceDiagnostic[] = [];
    const roots: { path: string; source: SkillMetadata["source"] }[] = [
      { path: join(this.options.homeDir ?? homedir(), ".agents", "skills"), source: "user" },
      { path: join(this.options.homeDir ?? homedir(), ".zpi", "skills"), source: "user" },
      ...(this.options.projectResources === false
        ? []
        : [
            { path: join(this.options.projectDir, ".agents", "skills"), source: "project" as const },
            { path: join(this.options.projectDir, ".zpi", "skills"), source: "project" as const },
          ]),
    ];
    for (const root of roots) {
      try {
        const entries = await readdir(root.path, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const path = join(root.path, entry.name, "SKILL.md");
          try {
            const skill = parseMetadata(path, root.source, skillMarkdown(await metadataText(path)).fields);
            skill.path = await realpath(skill.path);
            discovered.push(skill);
            skills.set(skill.name, skill);
          } catch (e) {
            if (!missing(e)) diagnostics.push({ path, message: String(e) });
          }
        }
      } catch (e) {
        if (!missing(e)) diagnostics.push({ path: root.path, message: String(e) });
      }
    }
    this.winners = [...skills.values()];
    const lastByPath = new Map(discovered.map((skill, index) => [skill.path, index]));
    this.discovered = discovered
      .filter((skill, index) => lastByPath.get(skill.path) === index)
      .map((skill) => ({
        ...skill,
        enabled: this.options.isSkillEnabled?.(skill.path) !== false,
        ...(skills.get(skill.name)?.path !== skill.path
          ? { overriddenBy: skills.get(skill.name)?.path }
          : {}),
      }));
    this.catalog = {
      skills: this.winners.filter((skill) => this.options.isSkillEnabled?.(skill.path) !== false),
      diagnostics,
    };
  }
  listSkills(): SkillList {
    return structuredClone(this.catalog);
  }
  listDiscoveredSkills(): DiscoveredSkill[] {
    return structuredClone(this.discovered);
  }
  async loadSkill(name: string): Promise<LoadedSkill> {
    const winner = this.winners.find((s) => s.name === name);
    if (winner && !this.catalog.skills.some((s) => s.path === winner.path))
      throw new Error(`invalid_input: Skill disabled: ${name}`);
    const skill = this.catalog.skills.find((s) => s.name === name);
    if (!skill) throw new Error(`invalid_input: Skill not found: ${name}`);
    return loadSkillFile(skill);
  }
}
/** Read only this catalog entry's current file; does not rediscover skills or refresh policy. */
export async function loadSkillFile(skill: SkillMetadata): Promise<LoadedSkill> {
  const text = await readResourceText(skill.path);
  const parsed = skillMarkdown(text);
  const current = parseMetadata(skill.path, skill.source, parsed.fields);
  return { ...current, name: skill.name, body: parsed.body };
}

const userCandidates = [
  ".zpi/AGENTS.override.md",
  ".zpi/AGENTS.md",
  ".agents/AGENTS.override.md",
  ".agents/AGENTS.md",
];
const projectCandidates = [...userCandidates, "AGENTS.override.md", "AGENTS.md"];

export async function instructionRoot(cwd: string): Promise<string> {
  const start = resolve(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    try {
      // Linked worktrees have a .git file rather than a directory.
      const marker = await stat(join(dir, ".git"));
      if (marker.isDirectory() || marker.isFile()) return dir;
    } catch (error) {
      if (!missing(error)) return start;
    }
    if (dir === dirname(dir)) return start;
  }
}

export async function discoverInstructions(homeDir?: string, projectDir?: string) {
  const diagnostics: ResourceDiagnostic[] = [];
  const blocks: string[] = [];
  let remaining = 32 * 1024;
  let userPath: string | undefined;
  const load = async (dir: string, project: boolean) => {
    for (const candidate of project ? projectCandidates : userCandidates) {
      const path = join(dir, candidate);
      if (path === userPath) return;
      try {
        if (!(await stat(path)).isFile()) throw new Error(`${basename(path)} must be a regular file`);
        const bytes = await readFileBounded(path, project ? remaining : maxSessionEntryBytes, {
          truncate: project,
        });
        let text = bytes.toString("utf8");
        if (!text.trim()) continue;
        if (project) remaining -= bytes.length;
        else userPath = path;
        // A cut-off first character exhausts the budget; it must not select a fallback file.
        if (!remaining) {
          text = new TextDecoder().decode(bytes, { stream: true });
          if (!text.trim()) return;
        }
        blocks.push(`<project_instructions path="${xml(path)}">\n${text}\n</project_instructions>`);
        return;
      } catch (error) {
        if (!missing(error)) diagnostics.push({ path, message: String(error) });
      }
    }
  };
  if (homeDir) await load(resolve(homeDir), false);
  if (projectDir) {
    const root = await instructionRoot(projectDir);
    const dirs = [resolve(projectDir)];
    while (dirs[0] !== root) dirs.unshift(dirname(dirs[0]));
    for (const dir of dirs) {
      if (!remaining) break;
      await load(dir, true);
    }
  }
  const instructions = blocks.length
    ? [
        `<project_context>\nProject-specific instructions and guidelines. Later instructions override earlier ones when they conflict:\n\n${blocks.join("\n\n")}\n</project_context>`,
      ]
    : [];
  return { instructions, diagnostics };
}

export class FileResourceLoader implements ResourceLoader {
  private options: SkillPolicyOptions;
  private catalog: SkillCatalog;
  private instructions: string[] = [];
  private diagnostics: ResourceDiagnostic[] = [];
  constructor(options: SkillPolicyOptions) {
    this.options = options;
    this.catalog = new SkillCatalog(options);
  }
  getBaseInstructions(): undefined {
    return undefined;
  }
  getInstructions(): string[] {
    return [...this.instructions];
  }

  async reload(): Promise<void> {
    const [{ instructions, diagnostics }] = await Promise.all([
      discoverInstructions(
        this.options.homeDir ?? homedir(),
        this.options.projectResources === false ? undefined : this.options.projectDir,
      ),
      this.catalog.reload(),
    ]);
    const skills = this.catalog.listSkills();
    if (skills.skills.length) instructions.push(formatSkillsForPrompt(skills.skills));
    this.instructions = instructions;
    this.diagnostics = [...diagnostics, ...skills.diagnostics];
  }
  listSkills(): SkillList {
    return this.catalog.listSkills();
  }
  listDiscoveredSkills(): DiscoveredSkill[] {
    return this.catalog.listDiscoveredSkills();
  }
  loadSkill(name: string): Promise<LoadedSkill> {
    return this.catalog.loadSkill(name);
  }
  getDiagnostics(): ResourceDiagnostic[] {
    return structuredClone(this.diagnostics);
  }
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
export function formatSkillsForPrompt(
  skills: SkillMetadata[],
  tool: "read" | "bash" | "Read" | "Bash" | "Skill" = "read",
): string {
  return [
    "<skills>",
    "The following skills provide specialized instructions for specific tasks.",
    tool === "Skill"
      ? "Use the Skill tool with the skill name to load its instructions when the task matches its description."
      : `Use the ${tool} tool to load a skill's file when the task matches its description.`,
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    "<available_skills>",
    ...skills.flatMap((s) => [
      "  <skill>",
      `    <name>${xml(s.name)}</name>`,
      `    <description>${xml(s.description)}</description>`,
      `    <location>${xml(s.path)}</location>`,
      "  </skill>",
    ]),
    "</available_skills>",
    "</skills>",
  ].join("\n");
}
