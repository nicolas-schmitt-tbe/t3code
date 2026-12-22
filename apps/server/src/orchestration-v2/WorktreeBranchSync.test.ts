import { assert, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import {
  makeProviderSession,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

it.effect(
  "reconciles shared worktree branches without changing root checkouts or detached HEADs",
  () =>
    Effect.gen(function* () {
      const reconciled = yield* Deferred.make<void>();
      const quiescence = Quiescence.makeController();
      const commands: OrchestrationV2ServerCommand[] = [];
      let linkResolutions = 0;
      const now = yield* DateTime.now;

      const databaseLayer = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "worktree-branch-sync" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer, runEffectWorker: false },
      );
      const decoratedThreads = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          return ThreadManagement.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (
                  command.type === "thread.metadata.update" &&
                  command.threadId === ThreadId.make("generated")
                ) {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Thread moved before branch metadata could be applied.",
                  });
                }
                return { sequence: commands.length, storedEvents: [] };
              }),
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      const layer = Layer.mergeAll(
        baseRuntime,
        decoratedThreads,
        Layer.succeed(Quiescence.Quiescence, quiescence.tracker),
        FileSystem.layerNoop({
          // The link is retargeted to /worktree after the first event resolves it.
          realPath: (path) =>
            Effect.succeed(
              path === "/link/worktree"
                ? linkResolutions++ === 0
                  ? "/elsewhere"
                  : "/worktree"
                : path,
            ),
        }),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const seeded = [
          makeThread(ThreadId.make("generated"), now, {
            branch: "t3/unify-converter-branches",
            worktreePath: "/worktree",
            updatedAt: DateTime.add(now, { minutes: 1 }),
          }),
          makeThread(ThreadId.make("shared"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/link/worktree",
          }),
          makeThread(ThreadId.make("current"), now, {
            branch: "union",
            worktreePath: "/worktree",
          }),
          makeThread(ThreadId.make("root"), now, {
            branch: "main",
            worktreePath: null,
          }),
          makeThread(ThreadId.make("other"), now, {
            branch: "feature",
            worktreePath: "/other",
          }),
          makeThread(ThreadId.make("archived"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/worktree",
            archivedAt: now,
          }),
        ];
        yield* sink.write({
          events: seeded.map((thread) => threadCreatedEvent(`seed:${thread.id}`, thread, now)),
        });

        yield* Layer.build(
          WorktreeBranchSync.layerWith({
            currentBranch: () => Effect.succeed("union"),
            branchChanges: Stream.fromIterable([null, "t3/bfc349ae", "union"]).pipe(
              Stream.map((refName) => ({ cwd: "/worktree", refName })),
              Stream.ensuring(Deferred.succeed(reconciled, undefined)),
            ),
          }),
        );
        yield* Deferred.await(reconciled);
        yield* quiescence.awaitIdle;
        assert.deepEqual(
          commands.map((command) => {
            assert.equal(command.type, "thread.metadata.update");
            if (command.type !== "thread.metadata.update") throw new Error("Unexpected command");
            return [
              command.threadId,
              command.branch,
              command.expectedBranch,
              command.expectedWorktreePath,
            ];
          }),
          [
            ["shared", "union", "t3/bfc349ae", "/link/worktree"],
            ["generated", "union", "t3/unify-converter-branches", "/worktree"],
            ["archived", "union", "t3/bfc349ae", "/worktree"],
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "follows a provider's worktree move after the run's capture, retrying a refused move",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("moved");
      const steps = yield* Queue.unbounded<string>();
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const quiescence = Quiescence.makeController();
      let refusals = 1;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "worktree-move-follow" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const layerDecorated = Layer.mergeAll(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
            ThreadManagement.ThreadManagementService.of({
              ...threads,
              streamDomainEvents: Stream.fromQueue(events),
              dispatch: (command) =>
                Effect.gen(function* () {
                  assert.equal(command.type, "thread.metadata.update");
                  if (command.type !== "thread.metadata.update") throw new Error("Unexpected");
                  yield* Queue.offer(steps, `move:${command.worktreePath}:${command.branch}`);
                  if (refusals-- > 0) {
                    return yield* new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "This thread is still saving a checkpoint.",
                    });
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          ),
        ),
        Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, (outbox) =>
            EffectOutbox.EffectOutboxV2.of({
              ...outbox,
              awaitSettled: (effectId) => Queue.offer(steps, effectId).pipe(Effect.asVoid),
            }),
          ),
        ),
      ).pipe(Layer.provide(baseRuntime));
      const layer = Layer.mergeAll(
        baseRuntime,
        layerDecorated,
        Layer.succeed(Quiescence.Quiescence, quiescence.tracker),
        Layer.succeed(GitWorkflowService.GitWorkflowService, {
          currentBranch: () => Effect.succeed("claude-tree"),
        } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome({ workspaceRoot: "/project" }),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
          streamBranchChanges: Stream.empty,
        } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
        FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) }),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const session = makeProviderSession(ProviderSessionId.make("session:moved"), now, {
          cwd: "/tree",
          cwdChangeSource: "/project",
          capabilities: ClaudeProviderCapabilities,
        });
        const sessionEvent = {
          id: EventId.make("event:moved-session"),
          type: "provider-session.updated" as const,
          threadId,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: session,
        };
        const run = makeRun(threadId, RunId.make("run:moved"), now, { status: "completed" });
        yield* sink.write({
          events: [
            threadCreatedEvent("event:moved-thread", makeThread(threadId, now), now),
            {
              ...sessionEvent,
              id: EventId.make("event:moved-attached"),
              type: "provider-session.attached",
            },
            runEvent("event:moved-run", "run.created", run),
          ],
        });
        yield* Layer.build(WorktreeBranchSync.layer);
        const ended = runEvent("event:moved-ended", "run.updated", run);

        yield* Queue.offer(events, sessionEvent);
        assert.equal(yield* Queue.take(steps), "move:/tree:claude-tree");
        yield* Queue.offer(events, ended);
        assert.equal(yield* Queue.take(steps), "effect:checkpoint.capture:run:moved");
        assert.equal(yield* Queue.take(steps), "move:/tree:claude-tree");
        yield* quiescence.awaitIdle;
        // Followed, so a later run has nothing left to follow.
        yield* Queue.offer(events, ended);
        yield* Queue.offer(events, sessionEvent);
        assert.equal(yield* Queue.take(steps), "move:/tree:claude-tree");
      }).pipe(Effect.provide(layer));
    }),
);
