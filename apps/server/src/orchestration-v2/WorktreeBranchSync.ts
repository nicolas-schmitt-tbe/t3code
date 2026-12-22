import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface WorktreeBranchSyncDependencies {
  readonly currentBranch: GitWorkflowService.GitWorkflowService["Service"]["currentBranch"];
  readonly branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>;
}

const makeReconcileWith = Effect.fn("WorktreeBranchSync.makeReconcileWith")(function* (
  currentBranch: WorktreeBranchSyncDependencies["currentBranch"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const opts = { concurrency: 16 };
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const matchingPaths = new Set<string>();
    yield* Effect.forEach(
      new Set(paths.map((thread) => thread.worktreePath)),
      // Per-path loop; reconcile owns the span.
      Effect.fnUntraced(function* (worktreePath) {
        const realPath =
          worktreePath === input.cwd
            ? worktreePath
            : yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null));
        if (realPath === input.cwd) matchingPaths.add(worktreePath);
      }),
      opts,
    );
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const rows = yield* Effect.forEach(matchingThreads.keys(), projections.findThread, opts);
    const live = rows.flatMap((t) => (t !== null && t.deletedAt === null ? [t] : []));
    const sharing = live.filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
    );
    // Same order as the shell snapshot: each update stamps updatedAt, so this keeps recency order.
    sharing.sort(
      (a, b) =>
        Number(a.archivedAt !== null) - Number(b.archivedAt !== null) ||
        DateTime.toEpochMillis(a.updatedAt) - DateTime.toEpochMillis(b.updatedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* currentBranch(input.cwd)) !== input.refName) return;
    for (const thread of sharing) {
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: thread.id,
          branch: input.refName,
          expectedBranch: thread.branch,
          expectedWorktreePath: thread.worktreePath,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (cause) =>
              Effect.logWarning("Worktree branch update was rejected", {
                threadId: thread.id,
                cause,
              }),
          }),
        );
    }
  });
});

export const makeReconcile = Effect.flatMap(GitWorkflowService.GitWorkflowService, (git) =>
  makeReconcileWith((cwd) => git.currentBranch(cwd)),
);

// A provider that moved itself (Claude's EnterWorktree/ExitWorktree) reports where it went on
// its session. Adopting that location detaches the session, so wait until the thread is idle.
// Succeeds with false while the move is still to be followed.
const makeFollowSessionMove = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("WorktreeBranchSync.followSessionMove")(function* (threadId: ThreadId) {
    const thread = yield* projections.getThreadShell(threadId);
    if (thread === null || thread.deletedAt !== null) return true;
    if (thread.activeRunId !== null) return false;
    const { providerSessions } = yield* projections.getThreadProviderContext(threadId);
    const moved = providerSessions.filter(
      (session) =>
        session.cwdChangeSource !== undefined &&
        session.status !== "stopped" &&
        session.status !== "error" &&
        !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
    );
    const session = moved.length === 1 ? moved[0] : undefined;
    if (session === undefined) return true;
    const project = yield* projects.getById(thread.projectId);
    if (Option.isNone(project)) return true;
    const { workspaceRoot } = project.value;
    // A move observed from another checkout is stale once the thread was re-pointed.
    if (session.cwdChangeSource !== (thread.worktreePath ?? workspaceRoot)) return true;
    const resolve = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path));
    const location = yield* resolve(session.cwd);
    if (location === (yield* resolve(session.cwdChangeSource))) return true;
    const worktreePath = location === (yield* resolve(workspaceRoot)) ? null : session.cwd;
    return yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(yield* randomUuidV4),
        threadId,
        worktreePath,
        branch: yield* git.currentBranch(location),
        expectedBranch: thread.branch,
        expectedWorktreePath: thread.worktreePath,
        // The reads above race a follow-up turn, which this update's detach would end.
        expectedIdle: true,
      })
      .pipe(
        Effect.as(true),
        Effect.catchTags({
          OrchestratorDispatchError: (cause) =>
            Effect.logWarning("Worktree move update was rejected", { threadId, cause }).pipe(
              Effect.as(false),
            ),
        }),
      );
  });
});

export const layerWith = (dependencies: WorktreeBranchSyncDependencies) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const reconcile = yield* makeReconcileWith(dependencies.currentBranch);
      // Each update waits on its thread's lock, so a busy thread delays only its own worktree.
      const worktrees = yield* KeyedLock.makeRunner<string>();
      yield* forkParked(
        Stream.runForEach(dependencies.branchChanges, (input) =>
          worktrees.run(
            input.cwd,
            reconcile(input).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to reconcile worktree branch", { cwd: input.cwd, cause }),
              ),
            ),
          ),
        ),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const git = yield* GitWorkflowService.GitWorkflowService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const followSessionMove = yield* makeFollowSessionMove;
    const pendingMoves = new Set<ThreadId>();
    // The run's checkpoint capture blocks the move, so following waits for it off the event stream.
    const followers = yield* KeyedLock.makeRunner<ThreadId>();
    const follow = (threadId: ThreadId, endedRunId: RunId | null) =>
      followers.run(
        threadId,
        Effect.gen(function* () {
          if (!pendingMoves.has(threadId)) return;
          if (endedRunId !== null) {
            yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${endedRunId}`);
          }
          if (yield* followSessionMove(threadId)) pendingMoves.delete(threadId);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to follow a provider worktree move", { threadId, cause }),
          ),
        ),
      );
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) => {
        if (
          event.type === "provider-session.updated" &&
          event.payload.cwdChangeSource !== undefined
        ) {
          pendingMoves.add(event.threadId);
          return follow(event.threadId, null);
        }
        return event.type === "run.updated" &&
          ["completed", "interrupted", "failed", "cancelled"].includes(event.payload.status) &&
          pendingMoves.has(event.threadId)
          ? follow(event.threadId, event.payload.id)
          : Effect.void;
      }),
    );
    return layerWith({
      currentBranch: (cwd) => git.currentBranch(cwd),
      branchChanges: broadcaster.streamBranchChanges,
    });
  }),
);
