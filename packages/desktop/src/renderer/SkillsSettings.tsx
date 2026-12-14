import * as Dialog from "@radix-ui/react-dialog";
import { Package, RefreshCcw, WandSparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { SkillSettings } from "../shared/bridge.ts";
import { SettingsHelp } from "./SettingsHelp.tsx";
import { SettingsSwitch } from "./SettingsSwitch.tsx";
import { refresh, useStore } from "./store.ts";
import { unwrap } from "./unwrap.ts";
import { userErrorMessage } from "./user-error.ts";

function groupSkills(skills: SkillSettings["skills"]) {
  const installed: SkillSettings["skills"] = [];
  const plugins = new Map<string, { id: string; name: string; skills: SkillSettings["skills"] }>();
  for (const skill of skills) {
    const id = skill.pluginId;
    if (!id) {
      installed.push(skill);
      continue;
    }
    const group = plugins.get(id) ?? { id, name: skill.pluginName ?? id, skills: [] };
    group.skills.push(skill);
    plugins.set(id, group);
  }
  return { installed, plugins: [...plugins.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

export function SkillsSettings() {
  const settings = useStore((s) => s.settings);
  const [skills, setSkills] = useState<SkillSettings>(),
    [skillPath, setSkillPath] = useState(""),
    [body, setBody] = useState("");
  const [error, setError] = useState(""),
    [saving, setSaving] = useState(false),
    [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void window.zpi
      .getSkillSettings()
      .then(unwrap)
      .then((v) => {
        if (active) setSkills(v);
      })
      .catch((e) => {
        if (active) setError(userErrorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [revision, settings]);
  useEffect(() => {
    let active = true;
    setBody("");
    if (skillPath)
      void window.zpi
        .readSkill(skillPath)
        .then(unwrap)
        .then((v) => {
          if (active) setBody(v);
        })
        .catch((e) => {
          if (active) setError(userErrorMessage(e));
        });
    return () => {
      active = false;
    };
  }, [skillPath, revision]);
  const action = async (work: () => Promise<void>) => {
    setError("");
    setSaving(true);
    try {
      await work();
      setRevision((r) => r + 1);
    } catch (e) {
      setError(userErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const adopt = (value: NonNullable<typeof settings>) => {
    useStore.setState({ settings: value });
  };
  const { installed, plugins } = groupSkills(skills?.skills ?? []);
  const selected = skills?.skills.find((skill) => skill.path === skillPath);
  const renderSkill = (skill: SkillSettings["skills"][number]) => (
    <div className="skill-resource-row" key={skill.path}>
      <div className="resource-avatar" aria-hidden="true">
        {skill.source === "plugin" ? <Package size={16} /> : <WandSparkles size={16} />}
      </div>
      <button
        className="skill-resource-name"
        aria-label={`${skill.name} ${skill.source} ${skill.description}`}
        type="button"
        title={skill.path}
        onClick={() => setSkillPath(skill.path)}
      >
        <span>{skill.name}</span>
        <small>{skill.description || "暂无描述"}</small>
        {skill.overriddenBy && <small>已被覆盖：{skill.overriddenBy}</small>}
      </button>
      {skill.source !== "plugin" && (
        <SettingsSwitch
          aria-label={`启用技能 ${skill.name} ${skill.source}`}
          checked={skill.enabled}
          disabled={saving}
          onCheckedChange={(enabled) => {
            void action(async () => {
              adopt(unwrap(await window.zpi.setSkillEnabled(skill.path, enabled)));
              window.dispatchEvent(new Event("zpi:skills-changed"));
              await refresh();
            });
          }}
        />
      )}
    </div>
  );
  return (
    <div className="skill-settings">
      {error && (
        <div className="run-error" role="alert">
          {error}
        </div>
      )}
      <div className="resource-group-heading">
        <h2>
          <span className="settings-label">
            已安装{" "}
            <SettingsHelp
              label="技能"
              text={`输入框候选按当前技能目录和开关更新，已注入的会话上下文保持不变。\n插件技能按已启用的插件分组，在插件页统一管理。已有对话保留原插件配置。\n全局技能目录：${skills?.directories.join("、") || "正在读取…"}`}
            />
          </span>{" "}
          <span>{installed.length}</span>
        </h2>
        <button
          className="resource-icon-button"
          type="button"
          aria-label="刷新技能"
          title="刷新技能"
          onClick={() => {
            setRevision((r) => r + 1);
            window.dispatchEvent(new Event("zpi:skills-changed"));
          }}
        >
          <RefreshCcw size={16} />
        </button>
      </div>
      {skills?.diagnostics.map((d) => (
        <p className="run-error" key={d.path}>
          {d.path}: {userErrorMessage(d.message)}
        </p>
      ))}
      <div className="skill-resource-list">
        {installed.map(renderSkill)}
        {skills && !installed.length && <p className="resource-empty">暂无单独安装的技能</p>}
      </div>
      {plugins.map((group) => (
        <section key={group.id} aria-label={`${group.name}插件技能`}>
          <div className="resource-group-heading">
            <h2>
              {group.name} <span>{group.skills.length}</span>
            </h2>
          </div>
          <div className="skill-resource-list">{group.skills.map(renderSkill)}</div>
        </section>
      ))}
      <Dialog.Root
        open={!!skillPath}
        onOpenChange={(open) => {
          if (!open) setSkillPath("");
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="modal-backdrop skill-detail-backdrop" />
          <Dialog.Content
            className="skill-detail-dialog"
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => event.stopPropagation()}
          >
            <header>
              <Dialog.Title>{selected?.name ?? "技能详情"}</Dialog.Title>
              <Dialog.Close aria-label="关闭技能详情">
                <X size={16} />
              </Dialog.Close>
            </header>
            <div className="skill-detail-body">
              <p>{selected?.description}</p>
              <dl>
                <div>
                  <dt>来源</dt>
                  <dd>{selected?.pluginName ? `插件 · ${selected.pluginName}` : selected?.source}</dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>{selected?.enabled ? "已启用" : "未启用"}</dd>
                </div>
              </dl>
              <div className="skill-detail-path">
                <span>路径</span>
                <code>{skillPath}</code>
              </div>
              <h3>SKILL.md（只读）</h3>
              {error && <p role="alert">{error}</p>}
              <pre>{body || "正在读取…"}</pre>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
