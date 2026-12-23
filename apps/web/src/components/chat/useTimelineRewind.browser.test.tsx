import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  RunId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { openRevertConfirm, RevertConfirmHost } from "./ChatOverlayHosts";
import { useTimelineRewind } from "./useTimelineRewind";

const mocks = vi.hoisted(() => ({
  waitForThreadShell: vi.fn<(threadRef: ScopedThreadRef) => Promise<boolean>>(),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  waitForThreadShell: mocks.waitForThreadShell,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));

const environmentId = EnvironmentId.make("fork-environment");
const sourceThreadId = ThreadId.make("source");
const otherThreadId = ThreadId.make("other");
const sourcePath = `/${environmentId}/${sourceThreadId}`;

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

const messageId = MessageId.make("sent");
const activeRunId = RunId.make("started-while-typing");

function ForkButton({ onFinished }: { onFinished: () => void }) {
  // Like ChatView, the rendered thread follows the committed match, not a pending navigation.
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const routeThreadRef = {
    environmentId,
    threadId: pathname === sourcePath ? sourceThreadId : otherThreadId,
  };
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  const { onForkFromRunStable, onConfirmRevertStable } = useTimelineRewind({
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread: makeThreadFixture({ ...routeThreadRef, title: "Source chat" }),
    serverProjection: null,
    timelineMessages: [
      { id: messageId, role: "user", text: "Original", streaming: false, createdAt: "" },
    ] as never,
    activeRunId,
    phase: "running",
    isSendBusy: false,
    isRevertingCheckpoint: false,
    supportsConversationRollback: true,
    activeEnvironmentUnavailable: false,
    activeEnvironmentUnavailableLabel: null,
    promptRef: { current: "" },
    composerRef: { current: null },
    composerDraftTarget: routeThreadRef,
    setThreadError: () => {},
  });
  return (
    <>
      <button
        type="button"
        onClick={() =>
          void onForkFromRunStable({ sourceThreadId, runId: RunId.make("reply") }).then(onFinished)
        }
      >
        Fork from this response
      </button>
      <button
        type="button"
        onClick={() =>
          openRevertConfirm(routeThreadKey, {
            turnCount: 0,
            messageId,
            edit: { runId: RunId.make("ended"), text: "Original" },
          })
        }
      >
        Edit
      </button>
      <RevertConfirmHost
        threadKey={routeThreadKey}
        environmentId={environmentId}
        taskFolderPath={null}
        projection={null}
        worktreePath={null}
        onConfirm={onConfirmRevertStable}
      />
    </>
  );
}

it("keeps the rewritten message when another run started while it was typed", async () => {
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <ForkButton onFinished={() => {}} />
    </RegistryContext>,
    { router: sourcePath },
  );
  await screen.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("textbox").fill("Rewritten");
  await page.getByRole("button", { name: "Revert and keep changes" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The thread has changed. Select a message to rewind again.");
  await expect.element(page.getByRole("textbox")).toHaveValue("Rewritten");
});

it("opens the response fork when the user stays in its source chat", async () => {
  const finished = Promise.withResolvers<void>();
  mocks.waitForThreadShell.mockResolvedValue(true);
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await finished.promise;

  const [forkRef] = mocks.waitForThreadShell.mock.lastCall!;
  expect(screen.router!.state.location.pathname).toBe(
    `/${forkRef.environmentId}/${forkRef.threadId}`,
  );
});
