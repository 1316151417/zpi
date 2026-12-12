import { visualizationReply } from "@zpi-dev/builtin-plugins/visualization-references";
import type { RunView, ViewBlock } from "../types.ts";
import { isVisualizationBlock, visualizationIntro } from "./tool-input-preview.ts";
import type { ToolView } from "./tool-presentation.ts";

type Prose = Extract<ViewBlock, { text: string }>;
export type VisualizationItem =
  | { kind: "card"; block: ToolView }
  | { kind: "text"; text: string; index: number; streaming: boolean };

interface Card {
  block: ToolView;
  before?: string;
  commentary?: Prose;
}

// Resolve references against successful calls in this turn only. Keep the tool
// block as the card's identity throughout preview, execution and final placement.
export function visualizationLayout(run: RunView, reply?: Prose) {
  const running = run.status === "running";
  const cards: Card[] = [];
  const available = new Map<string, Card>();
  let previous: Prose | undefined;
  for (const block of run.orderedBlocks) {
    if (block.type === "thinking") continue;
    if (block.type === "text") {
      previous = block;
      continue;
    }
    const hint = previous;
    previous = undefined;
    if (!isVisualizationBlock(block)) continue;
    const card: Card = { block, before: visualizationIntro(block) };
    if (
      running &&
      !card.before &&
      hint?.commentary &&
      !hint.interrupted &&
      hint.messageId === block.messageId
    )
      card.commentary = hint;
    cards.push(card);
    if (block.visualization && block.status === "completed" && !block.isError)
      available.set(block.visualization.id, card);
  }

  const parsed = reply && visualizationReply(reply.text, Boolean(reply.streaming || reply.interrupted));
  const placed: { card: Card; prose: string }[] = [];
  let tail = parsed ? "" : (reply?.text ?? "");
  for (const part of parsed?.parts ?? []) {
    if (part.kind === "text") {
      tail = tail ? `${tail}\n\n${part.text}` : part.text;
      continue;
    }
    const card = available.get(part.id);
    if (!card) continue;
    available.delete(part.id);
    placed.push({ card, prose: tail });
    tail = "";
  }

  const parts: VisualizationItem[] = [];
  const paragraphs: string[] = [];
  const transient = new Set<string>();
  function appendText(text: string, streaming = false) {
    if (!text.trim()) return;
    parts.push({ kind: "text", text, index: paragraphs.length, streaming });
    paragraphs.push(text);
  }
  function appendCard({ block, before, commentary }: Card, prose?: string, streaming = false) {
    if (prose) {
      // Keep distinct extra prose without repeating an echoed opening.
      appendText(before && !prose.startsWith(before) ? `${before}\n\n${prose}` : prose, streaming);
    } else if (before)
      appendText(
        before,
        running && block.status === "preparing" && !block.argsText.includes('"widget_code"'),
      );
    else if (commentary) {
      transient.add(commentary.id);
      appendText(commentary.text);
    }
    parts.push({ kind: "card", block });
  }

  // While references arrive left-to-right, keep the as-yet unreferenced
  // cards in their original slots. Older replies may explicitly reorder them
  // or leave some unreferenced; those keep the historical fallback at the top.
  const inOrder = placed.every(({ card }, index) => card === cards[index]);
  if (inOrder && (running || cards.some((card) => card.before))) {
    for (const { card, prose } of placed) appendCard(card, prose);
    const remaining = cards.slice(placed.length);
    const next = remaining[0];
    // Older models emit the actual paragraphs only in the last message.
    // Replace the matching progress hint as soon as its paragraph starts.
    if (running && next?.before && tail && next.before.startsWith(tail.trimEnd())) {
      // A model may echo the paragraph before sending its reference.
      tail = "";
    } else if (
      running &&
      next &&
      tail &&
      !next.before &&
      (placed.length || (next.commentary && cards.length > 1))
    ) {
      appendCard(next, tail, reply?.streaming);
      tail = "";
      remaining.shift();
    }
    for (const card of remaining) appendCard(card);
  } else {
    const referenced = new Set(placed.map(({ card }) => card));
    for (const card of cards) if (!referenced.has(card)) appendCard(card);
    for (const { card, prose } of placed) appendCard(card, prose);
  }
  appendText(tail, reply?.streaming);
  return { parts, text: paragraphs.join("\n\n"), transient };
}
