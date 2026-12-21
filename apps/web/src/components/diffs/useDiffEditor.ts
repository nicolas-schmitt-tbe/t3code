import { RegistryContext } from "@effect/atom-react";
import {
  hydratePartialDiff,
  parseDiffFromFile,
  type FileDiffMetadata,
  type FileDiffContentsLoader,
} from "@pierre/diffs";
import type { CodeViewProps } from "@pierre/diffs/react";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";
import { resolveDiffPathForWorkspace } from "~/diffFileActions";
import { resolveFileDiffPath } from "~/lib/diffRendering";
import { toastManager } from "~/components/ui/toast";
import {
  changeFileSaveSession,
  handleFileSaveShortcut,
  useFileSaveSession,
  type FileSaveTarget,
} from "../files/fileSaveSessions";
import {
  getProjectFileQueryAtom,
  getUnsavedProjectFile,
  setProjectFileQueryData,
} from "../files/projectFilesQueryState";
import type { StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

export interface DiffEditTarget extends Omit<FileSaveTarget, "relativePath"> {
  repositoryRoot: string | undefined;
  load: FileDiffContentsLoader;
  refresh: () => void;
}

function clickedColumn(line: HTMLElement, event: PointerEvent) {
  const root = line.getRootNode();
  const doc = line.ownerDocument;
  const point = doc.caretPositionFromPoint?.(event.clientX, event.clientY, {
    shadowRoots: root instanceof ShadowRoot ? [root] : [],
  });
  if (!point || !line.contains(point.offsetNode)) return line.textContent.length;
  const range = doc.createRange();
  range.setStart(line, 0);
  range.setEnd(point.offsetNode, point.offset);
  return range.toString().length;
}

export function useDiffEditor<A>(target: DiffEditTarget | null) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [session, setSession] = useState<{
    id: string;
    document: Document;
    refresh: () => void;
    file: FileSaveTarget;
    diff: FileDiffMetadata;
    position: { line: number; character: number };
  } | null>(null);
  const shown = useRef("");
  const request = useRef<AbortController | null>(null);
  const active =
    session &&
    target?.cwd === session.file.cwd &&
    target.environmentId === session.file.environmentId
      ? session
      : null;
  const onPendingChange = (_path: string, pending: boolean) => {
    if (!pending) active?.refresh();
  };
  useFileSaveSession(active?.file ?? null, onPendingChange, false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel pending file reads on navigation and bind Save only while editing.
  useEffect(() => {
    const save = (event: KeyboardEvent) => {
      if (active) handleFileSaveShortcut(event, active.file);
    };
    active?.document.addEventListener("keydown", save, true);
    return () => {
      request.current?.abort();
      active?.document.removeEventListener("keydown", save, true);
    };
  }, [active]);

  const onLineClick: NonNullable<StyledDiffCodeViewOptions<A>["onLineClick"]> = (
    props,
    { item },
  ) => {
    if (
      !target ||
      item.type !== "diff" ||
      item.edit ||
      props.type !== "diff-line" ||
      props.annotationSide !== "additions" ||
      props.numberColumn ||
      props.event.shiftKey ||
      props.event.metaKey ||
      props.event.ctrlKey ||
      props.event.altKey ||
      props.lineElement.ownerDocument.getSelection()?.isCollapsed === false
    )
      return;
    const { fileDiff, id } = item;
    const { environmentId, cwd, repositoryRoot, load } = target;
    const relativePath = resolveDiffPathForWorkspace({
      filePath: resolveFileDiffPath(fileDiff),
      workspaceRoot: cwd,
      repositoryRoot,
    });
    if (!relativePath || fileDiff.type === "deleted") return;
    const position = {
      line: props.lineNumber - 1,
      character: clickedColumn(props.lineElement, props.event),
    };
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const doc = props.lineElement.ownerDocument;
    // A slow remote read must not take focus back after the user moves elsewhere.
    doc.addEventListener("pointerdown", () => controller.abort(), { capture: true, signal });
    doc.addEventListener("keydown", () => controller.abort(), { capture: true, signal });
    const atom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
    registry.refresh(atom);
    void Promise.all([
      load(fileDiff),
      Effect.runPromise(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }), {
        signal,
      }),
    ])
      .then(([files, disk]) => {
        if (signal.aborted || !props.lineElement.isConnected) return;
        // Git can transform working-tree bytes (e.g. ident). Never save a transformed or partial copy.
        const diff =
          fileDiff.type === "new"
            ? parseDiffFromFile({ name: fileDiff.name, contents: "" }, files.newFile)
            : fileDiff.isPartial
              ? hydratePartialDiff("clone", fileDiff, files)
              : fileDiff;
        if (
          disk.truncated ||
          disk.readOnly ||
          disk.exists === false ||
          disk.contents !== diff.additionLines.join("") ||
          getUnsavedProjectFile(environmentId, cwd, relativePath)
        ) {
          toastManager.add({
            type: "error",
            title:
              disk.readOnly || disk.truncated
                ? gt`Read-only`
                : gt`This file changed since the diff was loaded. Refresh the diff to expand it.`,
          });
          return;
        }
        shown.current = disk.contents;
        setSession({
          id,
          document: doc,
          refresh: target.refresh,
          file: { environmentId, cwd, relativePath },
          diff,
          position,
        });
      })
      .catch(() => {
        if (!signal.aborted)
          toastManager.add({
            type: "error",
            title: gt`Diff file contents are unavailable for this selection.`,
          });
      })
      .finally(() => controller.abort());
  };
  const editorOptions: CodeViewProps<A, undefined>["editorOptions"] = {
    onAttach(editor) {
      if (!active) return;
      editor.setSelections([{ start: active.position, end: active.position, direction: "none" }]);
      editor.focus();
    },
    onBlur: () => setSession(null),
    onComplete: () => setSession((current) => (current === active ? null : current)),
  };
  const onItemEditChange: CodeViewProps<A, undefined>["onItemEditChange"] = ({ file }, item) => {
    if (!active || active.id !== item.id) return;
    const { environmentId, cwd, relativePath } = active.file;
    setProjectFileQueryData(environmentId, cwd, relativePath, file.contents, shown.current);
    shown.current = file.contents;
    changeFileSaveSession(active.file, file.contents);
  };
  return { active, onLineClick, editorOptions, onItemEditChange };
}
