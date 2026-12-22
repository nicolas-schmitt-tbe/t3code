import { useMessages } from "gt-react";
import { MarkdownHighlights, selectedBlock } from "./MarkdownReviewRow";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { useState, type ComponentProps } from "react";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import {
  buildDiffReviewComment,
  buildFileReviewComment,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { formatFileCommentRange, nextFileCommentId } from "./fileCommentAnnotations";
import {
  FileSelectionToolbar,
  resolveVisibleSelectionPlacement,
  type FileLineSelectionRange,
} from "./FileSelectionToolbar";

const EMPTY_COMMENTS: readonly ReviewCommentContext[] = [];
type DiffReview = { fileDiff: FileDiffMetadata; sectionId: string; sectionTitle: string };

/** A triple-click ends its range at the start of the next block, which holds no selected text. */
function lastSelectedNode(range: Range): Node {
  const root = range.commonAncestorContainer;
  const walker = (root.ownerDocument ?? document).createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let last = range.startContainer;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node === range.endContainer && range.endOffset === 0) break;
    if (range.intersectsNode(node) && node.textContent?.trim()) last = node;
  }
  return last;
}

export function MarkdownReview({
  contents,
  composerDraftTarget,
  diff,
  ...preview
}: Pick<
  ComponentProps<typeof ChunkedMarkdown>,
  "relativePath" | "cwd" | "threadRef" | "workspaceMutationId" | "onTaskListChange"
> & {
  contents: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  diff?: DiffReview;
}) {
  const messages = useMessages();
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const markdown = splitMarkdown(contents, undefined, { math, mathHtmlBlocks: true });
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<
    (FileLineSelectionRange & { comment: ReviewCommentContext }) | null
  >(null);
  const add = useComposerDraftStore((store) => store.addReviewComment);
  const remove = useComposerDraftStore((store) => store.removeReviewComment);
  const comments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_COMMENTS,
  );
  const filePath = preview.relativePath;
  const entries = comments.flatMap((comment) => {
    if (
      comment.filePath !== filePath ||
      !comment.text ||
      comment.sectionId !== (diff?.sectionId ?? `file:${filePath}`)
    )
      return [];
    if (!diff) {
      const lines = { startLine: comment.startIndex + 1, endLine: comment.endIndex + 1 };
      const current = buildFileReviewComment({
        id: comment.id,
        filePath,
        contents,
        text: comment.text,
        ...lines,
      });
      return [{ comment, ...lines, moved: current.diff !== comment.diff }];
    }
    const range = restoreDiffReviewCommentRange(diff.fileDiff, comment);
    return range?.side === "additions" && range.endSide !== "deletions"
      ? [{ comment, startLine: range.start, endLine: range.end, moved: false }]
      : [];
  });
  // The quoted lines are elsewhere now, so nothing here is what the comment is about.
  const placed = entries.filter((entry) => !entry.moved);
  const begin = (range: FileLineSelectionRange) => {
    const base = { id: nextFileCommentId(), filePath, text: "" };
    return diff
      ? buildDiffReviewComment({
          ...base,
          ...diff,
          range: { side: "additions", start: range.startLine, end: range.endLine },
        })
      : buildFileReviewComment({ ...base, ...range, contents });
  };
  const submit = (comment: ReviewCommentContext) => {
    add(composerDraftTarget, comment);
    setDraft(null);
    container?.ownerDocument.getSelection()?.removeAllRanges();
  };
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col" ref={setContainer}>
        <MarkdownHighlights value={draft ? [...placed, draft] : placed}>
          <ChunkedMarkdown {...markdown} {...preview} />
        </MarkdownHighlights>
      </div>
      <FileSelectionToolbar
        container={container}
        disabled={draft !== null}
        resetKey={contents}
        resolveSelection={() => {
          const selection = container?.ownerDocument.getSelection();
          if (!container || !selection?.rangeCount || selection.isCollapsed) return null;
          const range = selection.getRangeAt(0);
          if (!container.contains(range.commonAncestorContainer)) return null;
          const start = selectedBlock(range.startContainer, markdown.chunks);
          const end = selectedBlock(lastSelectedNode(range), markdown.chunks);
          if (!start || !end || start.startLine > end.endLine) return null;
          const placement = resolveVisibleSelectionPlacement(
            container.getBoundingClientRect(),
            Array.from(range.getClientRects()),
          );
          return placement
            ? { placement, range: { startLine: start.startLine, endLine: end.endLine } }
            : null;
        }}
        onQuote={(range) => {
          const comment = begin(range);
          if (comment) submit(comment);
        }}
        onComment={(range) => {
          const comment = begin(range);
          if (comment) setDraft({ ...range, comment });
        }}
      />
      {entries.length > 0 && (
        <div className="max-h-[25%] overflow-auto border-t border-border">
          {entries.map(({ comment, startLine, endLine }) => (
            <div key={comment.id} className="flex items-center gap-2 px-2">
              <span className="font-mono text-xs text-muted-foreground">
                {formatFileCommentRange(startLine, endLine, messages)}
              </span>
              <div className="min-w-0 flex-1">
                <DiffCommentAnnotation
                  kind="comment"
                  rangeLabel={comment.rangeLabel}
                  text={comment.text}
                  onCancel={() => setDraft(null)}
                  onComment={() => {}}
                  onDelete={() => remove(composerDraftTarget, comment.id)}
                />
              </div>
            </div>
          ))}
        </div>
      )}
      {draft && (
        <div className="border-t border-border">
          <DiffCommentAnnotation
            kind="draft"
            environmentId={preview.threadRef.environmentId}
            rangeLabel={formatFileCommentRange(draft.startLine, draft.endLine, messages)}
            text=""
            onCancel={() => setDraft(null)}
            onComment={(text) => submit({ ...draft.comment, text })}
          />
        </div>
      )}
    </>
  );
}
