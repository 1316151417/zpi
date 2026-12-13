import {
  type Attachment,
  type ImageAttachment,
  isImageAttachment,
  parseMentions,
} from "@zpi-dev/coding-agent/input";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ConversationSelection } from "../conversation-selections.ts";
import type { FileLocation } from "../link-target.ts";
import { draftReferenceWarningPrefix, userErrorMessage } from "../user-error.ts";
import { endImageDrag, startImageDrag } from "./attachment-drag.ts";
import { EditorHistory } from "./editor-history.ts";
import { FileIcon } from "./Reference.tsx";
export interface ComposerDraft {
  selections?: ConversationSelection[];
  selection?: [number, number];
  warnings?: string[];
  text: string;
  fileReferences: string[];
  attachments: Attachment[];
  pending: number;
  error?: string;
}
type DraftEdit = (draft: ComposerDraft) => void;
type DraftAction = { kind: "submit" | "edit"; afterEdit?: DraftEdit[] };
export class ComposerDraftStore extends Map<string, ComposerDraft> {
  private readonly submitting = new Map<string, DraftAction>();
  private readonly histories = new Map<string, EditorHistory>();
  private listeners = new Set<(id: string, persistentChange: boolean) => void>();
  private contentRevisions = new Map<string, number>();
  private errorVersions = new Map<string, number>();
  pendingAction(id: string): Pick<DraftAction, "kind"> | undefined {
    return this.submitting.get(id);
  }
  beginAction(id: string, kind: DraftAction["kind"]): DraftAction {
    const action = { kind };
    this.submitting.set(id, action);
    this.notify(id);
    return action;
  }
  finishAction(id: string, action: DraftAction): void {
    if (this.submitting.get(id) !== action) return;
    this.submitting.delete(id);
    this.notify(id);
    for (const apply of action.afterEdit ?? []) this.afterEdit(id, apply);
  }
  // A queue edit replaces an empty draft. Append outside references to its
  // result, or to the original draft if withdrawal fails.
  afterEdit(id: string, apply: DraftEdit): void {
    const action = this.submitting.get(id);
    if (action?.kind === "edit") {
      action.afterEdit ??= [];
      action.afterEdit.push(apply);
      return;
    }
    const draft = this.get(id);
    if (draft) apply(draft);
  }
  errorVersion(id: string): number {
    return this.errorVersions.get(id) ?? 0;
  }
  revision(id: string): number {
    return this.contentRevisions.get(id) ?? 0;
  }
  history(id: string): EditorHistory {
    let history = this.histories.get(id);
    if (!history) {
      history = new EditorHistory();
      this.histories.set(id, history);
    }
    return history;
  }
  private notify(id: string, persistentChange = false): void {
    for (const listener of this.listeners) listener(id, persistentChange);
  }
  subscribe(listener: (id: string, persistentChange: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  override set(id: string, draft: ComposerDraft): this {
    if (draft.selection) {
      const clamp = (offset: number) => Math.max(0, Math.min(draft.text.length, offset));
      const start = clamp(draft.selection[0]),
        end = clamp(draft.selection[1]);
      if (start !== draft.selection[0] || end !== draft.selection[1])
        draft = { ...draft, selection: [start, end] };
    }
    const previous = this.get(id);
    let mentions: ReturnType<typeof parseMentions> | undefined;
    // Restored queues and messages include paths derived from Markdown. Keep only
    // independent references here so deleting or undoing a chip follows the text.
    if (draft.fileReferences.length && draft.fileReferences !== previous?.fileReferences) {
      mentions = parseMentions(draft.text);
      const inline = new Set(mentions.filter((m) => m.kind === "file").map((m) => m.path));
      if (inline.size)
        draft = { ...draft, fileReferences: draft.fileReferences.filter((path) => !inline.has(path)) };
    }
    // Keep host diagnostics on load. Edits can remove a reference from
    // either source, including a different file with the same name.
    if (
      draft.warnings?.length &&
      previous?.warnings === draft.warnings &&
      (previous.text !== draft.text || previous.fileReferences !== draft.fileReferences)
    ) {
      let inline: Set<string> | undefined;
      const warnings = draft.warnings.filter((warning) => {
        if (!warning.startsWith(draftReferenceWarningPrefix)) return true;
        const path = warning.slice(draftReferenceWarningPrefix.length);
        if (draft.fileReferences.includes(path)) return true;
        inline ??= new Set((mentions ?? parseMentions(draft.text)).map((mention) => mention.path));
        return inline.has(path);
      });
      if (warnings.length !== draft.warnings.length) draft = { ...draft, warnings };
    }
    // Clearing and reporting an identical error can be batched into one React render.
    if (draft.error && draft.error !== previous?.error) this.errorVersions.set(id, this.errorVersion(id) + 1);
    const textChanged =
      !previous ||
      previous.text !== draft.text ||
      previous.fileReferences.length !== draft.fileReferences.length ||
      (previous.fileReferences !== draft.fileReferences &&
        previous.fileReferences.some((path, i) => path !== draft.fileReferences[i])) ||
      (previous.selections !== draft.selections &&
        JSON.stringify(previous.selections) !== JSON.stringify(draft.selections));
    if (
      textChanged ||
      // Attachments are part of the draft; late submit results must see them as a newer revision.
      previous.attachments.length !== draft.attachments.length ||
      (previous.attachments !== draft.attachments &&
        previous.attachments.some(({ id }, i) => id !== draft.attachments[i].id))
    )
      this.contentRevisions.set(id, this.revision(id) + 1);
    super.set(id, draft);
    // Notices, pending imports and attachment metadata are not part of a saved text draft.
    const persistentChange =
      textChanged ||
      previous.selection?.[0] !== draft.selection?.[0] ||
      previous.selection?.[1] !== draft.selection?.[1];
    this.notify(id, persistentChange);
    return this;
  }
  override delete(id: string): boolean {
    const deleted = super.delete(id);
    this.submitting.delete(id);
    this.histories.delete(id);
    this.contentRevisions.delete(id);
    this.errorVersions.delete(id);
    this.notify(id);
    return deleted;
  }
}
export interface ComposerContext {
  readFileChanges?(sessionId: string, runId: string): Promise<import("../types.ts").FileChangeSummary[]>;
  listSessionMentions?(sessionId: string): Promise<import("../types.ts").SessionMentionSuggestion[]>;
  searchFiles(
    sessionId: string,
    query: string,
  ): Promise<{ path: string; name: string; absolutePath: string; type: "file" | "directory" }[]>;
  pickAttachments(sessionId: string): Promise<Attachment[]>;
  importAttachment(sessionId: string, file: File): Promise<Attachment>;
  removeAttachment(sessionId: string, id: string): Promise<void>;
  readAttachment(sessionId: string, id: string): Promise<string>;
  readImage?(sessionId: string, path: string, location?: FileLocation): Promise<string>;
  readWebSourceIcon?(sessionId: string, runId: string, sourceUrl: string): Promise<string | undefined>;
  downloadImage?(src: string): Promise<void>;
}
export function AttachmentPreview({
  image,
  ...props
}: {
  sessionId: string;
  image: Attachment;
  read: ComposerContext["readAttachment"];
  remove?: () => void;
}) {
  if (isImageAttachment(image)) return <ImagePreview image={image} {...props} />;
  const dot = image.name.lastIndexOf(".");
  const type = (
    dot > 0 ? image.name.slice(dot + 1) : (image.mimeType.split("/").at(-1) ?? image.mimeType)
  ).toUpperCase();
  return (
    <div className="file-attachment" title={image.path}>
      <span className="file-attachment-icon">
        <FileIcon path={image.name} />
      </span>
      <span className="file-attachment-info">
        <strong title={image.name}>{image.name}</strong>
        <small>{type}</small>
      </span>
      {props.remove && (
        <button
          type="button"
          aria-label={`移除 ${image.name}`}
          className="chip-remove"
          onClick={props.remove}
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
}
export function ImagePreview({
  sessionId,
  image,
  read,
  remove,
}: {
  sessionId: string;
  image: ImageAttachment;
  read: ComposerContext["readAttachment"];
  remove?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let requested = false;
    const load = () => {
      if (requested) return;
      requested = true;
      void read(sessionId, image.id)
        .then((value) => {
          if (active) setSrc(value);
        })
        .catch((e) => {
          if (active) setError(userErrorMessage(e));
        });
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          load();
          observer.disconnect();
        }
      },
      { rootMargin: "100px" },
    );
    if (root.current) observer.observe(root.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [sessionId, image.id, read]);
  return (
    <div
      ref={root}
      className="image-chip"
      title={`${image.name} · ${image.width}×${image.height}${image.warning ? ` · ${image.warning}` : ""}`}
    >
      <button type="button" aria-label={`预览 ${image.name}`} onClick={() => setExpanded(true)}>
        {src ? (
          <img
            src={src}
            alt={image.name}
            data-zpi-copy-image=""
            onDragStart={(event) => startImageDrag(event, image.name)}
            onDragEnd={endImageDrag}
          />
        ) : (
          <span>{error || "加载图片…"}</span>
        )}
      </button>
      {remove && (
        <button type="button" aria-label={`移除 ${image.name}`} className="chip-remove" onClick={remove}>
          <X size={12} />
        </button>
      )}
      {expanded && (
        <dialog
          ref={(element) => {
            if (element && !element.open) element.showModal();
          }}
          className="image-lightbox"
          aria-label="图片预览"
          onClick={(event) => {
            if (event.target === event.currentTarget) setExpanded(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setExpanded(false);
            }
          }}
          onCancel={(event) => {
            event.preventDefault();
            setExpanded(false);
          }}
        >
          <button
            type="button"
            ref={(element) => element?.focus()}
            aria-label="关闭图片预览"
            onClick={() => setExpanded(false)}
          >
            <X size={20} />
          </button>
          {src && <img src={src} alt={image.name} data-zpi-copy-image="" />}
          <span>
            {image.name}
            {error}
          </span>
        </dialog>
      )}
    </div>
  );
}
