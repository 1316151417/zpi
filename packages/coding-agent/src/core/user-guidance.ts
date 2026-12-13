import { contentText, type Message, type Model, type UserGuide, type UserMessage } from "@zpi-dev/ai";

type RequestModel = Pick<Model, "provider" | "id"> & Partial<Pick<Model, "api" | "compat">>;

export function isUserGuide(
  message: Message,
): message is UserMessage & { inputId: string; userGuide: UserGuide } {
  return message.role === "user" && !message.synthetic && Boolean(message.inputId && message.userGuide);
}

function wrapReminder(text: string): string {
  return `<system-reminder>\n${text.replace(/<\/?system-reminder\b/gi, (tag) => `&lt;${tag.slice(1)}`)}\n</system-reminder>`;
}

function userReminder(message: UserMessage, body: string): UserMessage {
  const { userGuide: _, ...user } = message;
  const text = wrapReminder(body);
  const media = Array.isArray(user.content) ? user.content.filter((part) => part.type === "image") : [];
  return { ...user, content: media.length ? [{ type: "text", text }, ...media] : text };
}

function hasAssistantOutput(message: Message, model: RequestModel): boolean {
  if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error")
    return false;
  // Empty text and thinking signatures from a different model disappear during Anthropic replay.
  const sameModel =
    message.api === model.api && message.provider === model.provider && message.model === model.id;
  return message.content.some((part) => {
    if (part.type === "toolCall") return true;
    if (part.type === "text") return part.text.trim();
    return (
      (!part.redacted && part.thinking.trim()) ||
      (sameModel && (part.redacted || part.thinkingSignature?.trim()))
    );
  });
}

function canAnchorSystem(messages: Message[]): boolean {
  const previous = messages.at(-1);
  if (previous?.role === "user") {
    return typeof previous.content === "string"
      ? !!previous.content.trim()
      : previous.content.some((part) => part.type === "image" || part.text.trim());
  }
  if (previous?.role !== "toolResult") return false;
  const caller = messages.findLast((message) => message.role === "assistant" || message.role === "user");
  return (
    caller?.role === "assistant" &&
    caller.stopReason !== "aborted" &&
    caller.stopReason !== "error" &&
    caller.content.some((part) => part.type === "toolCall" && part.id === previous.toolCallId)
  );
}

function guidesAfterToolResults(messages: Message[]): Message[] {
  const ordered: Message[] = [];
  const deferred: Message[] = [];
  for (const message of messages) {
    // A user reminder inside a batch would close the outstanding calls before their real results arrive.
    if (isUserGuide(message) && ordered.at(-1)?.role === "toolResult") {
      deferred.push(message);
      continue;
    }
    if (message.role !== "toolResult" && deferred.length) ordered.push(...deferred.splice(0));
    ordered.push(message);
  }
  return [...ordered, ...deferred];
}

/** Keep the real input in history. Project its mid-turn presentation for each model request. */
export function projectUserGuides(messages: Message[], model: RequestModel): Message[] {
  if (messages.some((message) => message.role === "assistant" && message.steered))
    messages = messages.flatMap((message): Message[] => {
      if (message.role !== "assistant" || !message.steered) return [message];
      const content = message.content.filter((block) => block.type === "toolCall");
      return content.length ? [{ ...message, content }] : [];
    });
  if (!messages.some(isUserGuide)) return messages;
  const midConversationSystem =
    model.api === "anthropic-messages" && model.compat?.supportsMidConvoSystemMessages === true;
  const output: Message[] = [];
  const pending: string[] = [];
  let lastGuide: UserMessage | undefined;
  const flush = (next?: Message) => {
    if (!lastGuide) return;
    const text = pending.join("\n\n");
    // Native mid-conversation system messages need a user/tool anchor and an assistant continuation.
    if (canAnchorSystem(output) && (!next || hasAssistantOutput(next, model))) {
      output.push({ role: "system", content: text, timestamp: lastGuide.timestamp });
    } else {
      output.push(userReminder(lastGuide, text));
    }
    pending.length = 0;
    lastGuide = undefined;
  };
  for (const message of guidesAfterToolResults(messages)) {
    if (!isUserGuide(message)) {
      // ZCode puts native reminders last in this provider user/tool batch, even after another user prompt.
      if (message.role === "system" || message.role === "assistant") flush(message);
      output.push(message);
      continue;
    }
    const body = `The user sent a new message while you were working:\n${contentText(message.content)}\n\nAddress this message as you continue the current turn.`;
    const hasMedia = Array.isArray(message.content) && message.content.some((part) => part.type === "image");
    if (midConversationSystem && !hasMedia) {
      pending.push(body);
      lastGuide = message;
    } else {
      output.push(userReminder(message, body));
    }
  }
  flush();
  return output;
}
