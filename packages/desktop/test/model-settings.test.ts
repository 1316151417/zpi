import { expect, it } from "vitest";
import type { ModelSettings } from "../src/shared/bridge.ts";
import { defaultPreset, mergeDiscoveredModels, modelDisplayName } from "../src/shared/config.ts";

it.each([
  { levels: ["low", "medium", "high"], expected: "medium" },
  { levels: ["medium", "high", "xhigh", "max"], expected: "medium" },
  { levels: ["中", "高", "极高"], expected: "中" },
  { levels: ["low", "high", "max"], expected: "high" },
  { levels: ["low", "high", "xhigh", "max"], expected: "high" },
  { levels: ["low", "high"], expected: "low" },
  { levels: ["high"], expected: "high" },
  { levels: ["brief", "balanced", "thorough"], expected: "balanced" },
  { levels: ["brief", "balanced", "thorough", "deep"], expected: "balanced" },
  { levels: [], expected: "none" },
])("defaults to $expected for ordered choices $levels", ({ levels, expected }) => {
  const model = {
    id: "test",
    reasoning: true,
    reasoningConfig: { levels, map: '{"reasoning_effort": reasoningLevel}' },
  };
  expect(defaultPreset(model)).toBe(expected);
});

it("chooses among actual displayed strengths and keeps non-reasoning models off", () => {
  expect(
    defaultPreset({
      id: "binary",
      reasoning: true,
      compat: { thinkingFormat: "deepseek", supportsReasoningEffort: false },
    }),
  ).toBe("none");
  expect(defaultPreset({ id: "plain", reasoning: false, defaultThinkingLevel: "high" })).toBe("none");
  for (const defaultThinkingLevel of ["low", "high"]) {
    expect(defaultPreset({ id: "gpt", reasoning: true, defaultThinkingLevel })).toBe(defaultThinkingLevel);
  }
});

it("appends only new account models and preserves manual settings, order and missing models", () => {
  const current: ModelSettings[] = [
    { id: "old", contextWindow: 1_000 },
    { id: "updated", enabled: false, displayName: "主力", contextWindow: 1_000 },
  ];
  const discovered: ModelSettings[] = [
    { id: "new", contextWindow: 8_000 },
    { id: "updated", contextWindow: 16_000 },
  ];
  expect(mergeDiscoveredModels(current, discovered)).toEqual([...current, discovered[0]]);
});

it("keeps disabled reasoning configuration intact when invalid mapping is rejected", async () => {
  const { draftModel, serializeModel } = await import("../src/renderer/ModelConfigDialog.tsx");
  const draft = draftModel({
    id: "custom",
    reasoning: false,
    reasoningConfig: { levels: [], map: "" },
  });
  const original = structuredClone(draft);
  expect(() => serializeModel(draft)).toThrow("推理等级不能为空");
  expect(draft).toEqual(original);
  const repaired = { ...draft, reasoningConfig: { levels: ["none"], map: "{}" } };
  expect(serializeModel(repaired)).toMatchObject({
    reasoning: false,
    reasoningConfig: repaired.reasoningConfig,
  });
});

it("uses the wire ID unless the user supplies a display name", () => {
  const saved = { id: "org/other-id", name: "Remote name" };
  expect(modelDisplayName(saved)).toBe(saved.id);
  expect(modelDisplayName({ ...saved, displayName: " 主力 " })).toBe("主力");
  expect(modelDisplayName({ ...saved, displayName: " " })).toBe(saved.id);
});
