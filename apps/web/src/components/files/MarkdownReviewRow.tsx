import { markdownReviewBlocks, type MarkdownChunk } from "@t3tools/shared/markdownChunks";
import { createContext, use, type ReactNode } from "react";
import type { FileLineSelectionRange } from "./FileSelectionToolbar";

export const MarkdownHighlights = createContext<readonly FileLineSelectionRange[]>([]);
const parsed = new WeakMap<MarkdownChunk, ReturnType<typeof markdownReviewBlocks>>();

const selectors: Record<string, string> = {
  paragraph: "p",
  listItem: "li",
  tableRow: "tr",
  code: ".chat-markdown-codeblock",
};

function blocks(row: HTMLElement, chunk: MarkdownChunk, offset: number) {
  let spans = parsed.get(chunk);
  if (!spans) {
    spans = markdownReviewBlocks(chunk.text);
    parsed.set(chunk, spans);
  }
  const result = new Map<Element, FileLineSelectionRange>();
  for (const [kind, ranges] of spans) {
    const selector = selectors[kind] ?? kind;
    const nodes = Array.from(row.querySelectorAll(selector)).filter(
      (node) =>
        (selector !== "p" || !node.closest("li")) &&
        !node.parentElement?.closest(".chat-markdown-codeblock"),
    );
    // Raw HTML or a renderer extension can introduce extra elements. Never guess their ordinal.
    if (nodes.length !== ranges.length) continue;
    nodes.forEach((node, index) => {
      const range = ranges[index]!;
      result.set(node, { startLine: range.startLine + offset, endLine: range.endLine + offset });
    });
  }
  return result;
}

export function MarkdownReviewRow({
  chunk,
  index,
  offset,
  children,
}: {
  chunk: MarkdownChunk;
  index: number;
  offset: number;
  children: ReactNode;
}) {
  const ranges = use(MarkdownHighlights);
  return (
    <div
      className="pb-5 [&_[data-review-mark]]:bg-primary/10"
      data-markdown-find-row={index}
      data-review-offset={offset}
      ref={(row) => {
        if (!row || !ranges.some((r) => r.endLine > offset && r.startLine <= offset + chunk.lines))
          return;
        const marked: Element[] = [];
        for (const [element, span] of blocks(row, chunk, offset)) {
          if (ranges.some((r) => r.startLine <= span.endLine && r.endLine >= span.startLine)) {
            element.setAttribute("data-review-mark", "");
            marked.push(element);
          }
        }
        return () => {
          for (const element of marked) element.removeAttribute("data-review-mark");
        };
      }}
    >
      {children}
    </div>
  );
}

export function selectedBlock(node: Node, chunks: readonly MarkdownChunk[]) {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const row = element?.closest<HTMLElement>("[data-markdown-find-row]");
  const index = Number(row?.dataset.markdownFindRow);
  const chunk = chunks[index];
  if (!row || !chunk || row.dataset.reviewOffset === undefined) return null;
  const offset = Number(row.dataset.reviewOffset);
  const ranges = blocks(row, chunk, offset);
  for (let current = element; current && current !== row; current = current.parentElement) {
    const range = ranges.get(current);
    if (range) return range;
  }
  return null;
}
