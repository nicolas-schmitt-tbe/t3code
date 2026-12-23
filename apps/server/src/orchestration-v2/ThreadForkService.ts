import {
  GitRefName,
  ContextTransferId,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  sideChatContextThreadId,
  ThreadGroup,
  ThreadId,
} from "@t3tools/contracts";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface ThreadForkPlanV2 {
  readonly targetThread: OrchestrationV2AppThread;
  readonly transfer: OrchestrationV2ContextTransfer;
}

export class ThreadForkPlanError extends Schema.TaggedError<ThreadForkPlanError>()(
  "ThreadForkPlanError",
  {
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class ThreadForkWorktreeError extends Schema.TaggedError<ThreadForkWorktreeError>()(
  "ThreadForkWorktreeError",
  { sourceThreadId: ThreadId, reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ForkWorktree {
  readonly path: string;
  readonly refName: typeof GitRefName.Type;
  /** Where the source thread worked when its HEAD was read. */
  readonly sourceCwd: string;
}

/** The worktree already made for the isolated fork being dispatched. */
export class PreparedForkWorktree extends Context.Reference<ForkWorktree | null>(
  "t3/orchestration-v2/ThreadForkService/PreparedForkWorktree",
  { defaultValue: () => null },
) {}

/** waiting means provider-finished with checkpoint capture pending. */
export function isForkableSourceRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "waiting" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function forkableSourceRunStatusError(
  run: Pick<OrchestrationV2Run, "id" | "status">,
): string {
  return `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.`;
}

export interface ThreadForkServiceV2Shape {
  /** A new worktree at the source checkout's HEAD. Slow, so it runs before any thread lock. */
  readonly createWorktree: (input: {
    readonly source: OrchestrationV2AppThread;
    readonly workspaceRoot: string;
    readonly createdBy: OrchestrationV2Actor;
  }) => Effect.Effect<ForkWorktree, ThreadForkWorktreeError>;
  /** Removes a worktree whose fork was not created. Failures are logged. */
  readonly removeWorktree: (input: {
    readonly workspaceRoot: string;
    readonly worktree: ForkWorktree;
  }) => Effect.Effect<void>;
  readonly plan: (input: {
    readonly sourceProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** Null only for a side chat whose parent has no stable run yet. */
    readonly sourceRun: OrchestrationV2Run | null;
    readonly sourceProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly sourceTokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
    readonly canonicalSourcePoint: OrchestrationV2ContextSourcePoint;
    readonly transferId: ContextTransferId;
    readonly targetThreadId: ThreadId;
    readonly title?: string;
    readonly sideChat?: boolean;
    readonly worktree?: ForkWorktree;
    /** The group the fork joins: its source's, or one made for both. Not for a side chat. */
    readonly group?: ThreadGroup;
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<ThreadForkPlanV2, ThreadForkPlanError>;
}

export class ThreadForkServiceV2 extends Context.Service<
  ThreadForkServiceV2,
  ThreadForkServiceV2Shape
>()("t3/orchestration-v2/ThreadForkService/ThreadForkServiceV2") {}

const makeLayer = (
  worktrees: Pick<ThreadForkServiceV2Shape, "createWorktree" | "removeWorktree">,
) => {
  const service = ThreadForkServiceV2.of({
    ...worktrees,
    plan: Effect.fn("ThreadForkService.plan")(function* (input) {
      const { sourceRun } = input;
      const sourceLineage = input.sourceProjection.thread.lineage;
      // A task a linked environment delegated here is a subagent of a remote thread.
      if (
        input.sideChat &&
        (sourceLineage.sideChat ||
          sourceLineage.relationshipToParent === "subagent" ||
          input.sourceProjection.thread.delegatedFrom !== undefined)
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: sourceLineage.sideChat
            ? "A side chat cannot start another side chat."
            : "A subagent cannot start a side chat.",
        });
      }
      if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: forkableSourceRunStatusError(sourceRun),
        });
      }
      // The remote parent delegated the source thread, not its forks.
      // Nor is a fork a step of the run its source was one of, or part of its move.
      const {
        delegatedFrom: _delegatedFrom,
        workflowRun: _workflowRun,
        handoff: _handoff,
        movedSubagentBranches: _movedSubagentBranches,
        // The source's rewind is not the fork's to wait on.
        rollbackRequestId: _rollbackRequestId,
        // A side chat or a hidden fork joins no group, and no fork does while Thread groups is off.
        group: _group,
        ...inherited
      } = input.sourceProjection.thread;
      const contextThreadId = input.sideChat ? null : sideChatContextThreadId(sourceLineage);
      const targetThread: OrchestrationV2AppThread = {
        ...inherited,
        ...(input.worktree
          ? { worktreePath: input.worktree.path, branch: input.worktree.refName }
          : {}),
        ...(input.group === undefined ? {} : { group: input.group }),
        // PR context follows the conversation; watches and review ownership stay with the source.
        pullRequests: input.sourceProjection.thread.pullRequests?.map(
          ({ watch: _watch, endedWatch: _endedWatch, reviewTarget: _reviewTarget, ...link }) =>
            link,
        ),
        createdBy: input.createdBy,
        creationSource: input.creationSource,
        id: input.targetThreadId,
        title: input.title ?? `${input.sourceProjection.thread.title} fork`,
        // The source's title job and rename stay with the source thread.
        titleRegeneration: null,
        lastTitleRegeneration: null,
        titleRenamed: false,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.sourceProjection.thread.id,
          relationshipToParent: "fork",
          rootThreadId: sourceLineage.rootThreadId,
          ...(contextThreadId === null ? {} : { sideChatContextThreadId: contextThreadId }),
          ...(input.sideChat ? { sideChat: true } : {}),
        },
        forkedFrom:
          sourceRun === null
            ? null
            : { type: "run", threadId: input.sourceProjection.thread.id, runId: sourceRun.id },
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: null,
        limitRecovery: null,
        rollbackFailure: null,
        rollbackUnrestored: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        autoSettleDisabledAt: null,
        // A guest link belongs to the thread it was made for.
        guestShare: null,
        lastVisitedAt: null,
        // A fork is a new thread; it does not inherit how often the source was opened.
        opens: null,
        deletedAt: null,
      };
      const transfer: OrchestrationV2ContextTransfer = {
        id: input.transferId,
        type: "fork",
        sourceThreadId: input.sourceProjection.thread.id,
        targetThreadId: input.targetThreadId,
        sourcePoint: input.canonicalSourcePoint,
        basePoint: null,
        sourceProviderInstanceId:
          sourceRun?.providerInstanceId ?? input.sourceProjection.thread.providerInstanceId,
        // Only native forks retain this context; portable handoffs rebuild it.
        sourceTokenUsage:
          (sourceRun?.status === "completed" || sourceRun?.status === "waiting") &&
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? input.sourceTokenUsage
            : undefined,
        targetProviderInstanceId: null,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: input.createdBy,
        error:
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? null
            : "Source provider thread does not expose a strong native thread ref.",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        consumedAt: null,
      };
      return { targetThread, transfer };
    }),
  });
  return Layer.succeed(ThreadForkServiceV2, service);
};

export const layer = makeLayer({
  createWorktree: ({ source }) =>
    Effect.fail(
      new ThreadForkWorktreeError({
        sourceThreadId: source.id,
        reason: "Worktree creation is unavailable.",
      }),
    ),
  removeWorktree: () => Effect.void,
});

export const layerWithWorktrees = Layer.unwrap(
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const random = yield* SecureRandom.SecureRandom;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const maxRuntimeMode = settingsService.managedPolicy?.limits?.maxRuntimeMode;

    const createWorktree: ThreadForkServiceV2Shape["createWorktree"] = Effect.fn(
      "ThreadForkService.createWorktree",
    )(
      function* ({ source, workspaceRoot, createdBy }) {
        // Each repository of a task folder has its own HEAD; one worktree would drop the others.
        if ((yield* taskFolders.plan({ projectId: source.projectId })) !== null) {
          return yield* new ThreadForkWorktreeError({
            sourceThreadId: source.id,
            reason:
              "This project tracks several repositories, so its threads cannot be forked into a new worktree.",
          });
        }
        const settings = yield* settingsService.getSettings;
        const uuid = yield* random.uuidV4();
        const sourceCwd = source.worktreePath ?? workspaceRoot;
        const head = yield* git.execute({
          operation: "ThreadForkService.createWorktree.head",
          cwd: sourceCwd,
          args: ["rev-parse", "--verify", "HEAD^{commit}"],
        });
        const projectCommands =
          createdBy === "agent"
            ? TaskFolders.projectCommandsForAgent(source.linkOrigin, source, maxRuntimeMode)
            : TaskFolders.projectCommandsForLink(source.linkOrigin);
        const created = yield* git
          .createWorktree(
            {
              // The project folder places the worktree, even for a source in a worktree of its own.
              cwd: workspaceRoot,
              refName: GitRefName.make(head.stdout.trim()),
              newRefName: GitRefName.make(
                buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", "")),
              ),
              ...(source.branch ? { baseRefName: GitRefName.make(source.branch) } : {}),
              path: null,
            },
            {
              worktreesDirectory: settings.worktreesDirectory,
              worktreePlacement: settings.worktreePlacement,
              fastCheckout: settings.fastWorktreeCheckout,
              submodules: resolveProjectSettings(settings, source.projectId).settings
                .worktreeSubmodules,
            },
          )
          .pipe(
            Effect.provideService(
              GitVcsDriver.RepositoryHooks,
              projectCommands === "permitted" ? { _tag: "all" } : { _tag: "none" },
            ),
          );
        // The fork's first turn runs the project's setup script.
        if (projectCommands === "permitted") {
          yield* worktreeRestore.markSetupPending(created.worktree.path);
        }
        return {
          path: created.worktree.path,
          refName: GitRefName.make(created.worktree.refName),
          sourceCwd,
        };
      },
      (effect, { source }) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ThreadForkWorktreeError"
              ? cause
              : new ThreadForkWorktreeError({
                  sourceThreadId: source.id,
                  reason: cause.message,
                  cause,
                }),
          ),
        ),
    );

    const removeWorktree: ThreadForkServiceV2Shape["removeWorktree"] = Effect.fn(
      "ThreadForkService.removeWorktree",
    )(function* ({ workspaceRoot, worktree }) {
      yield* git.removeWorktree({ cwd: workspaceRoot, path: worktree.path, force: true }).pipe(
        Effect.andThen(
          git.deleteLocalBranch({ cwd: workspaceRoot, refName: worktree.refName, force: true }),
        ),
        Effect.andThen(worktreeRestore.setupDone(worktree.path)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not remove the worktree of a fork that was not created", {
            worktreePath: worktree.path,
            cause,
          }),
        ),
      );
    });

    return makeLayer({ createWorktree, removeWorktree });
  }),
);
