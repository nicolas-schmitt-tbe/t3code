import { UsageDay } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ScopedThreadRef,
  UsageBucket,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface CacheMetrics {
  readonly total: number;
  readonly cached: number;
  readonly uncached: number;
  readonly rate: number;
  readonly pct: number;
  readonly savingPct: number;
  readonly scope?: "model" | "provider" | "all";
  readonly models?: readonly string[];
  readonly output?: number;
  readonly reasoning?: number;
  readonly day?: string;
}

export interface ComposerSessionStatsProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly isServerThread: boolean;
  readonly hasMoreHistory: boolean;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
}

const RING_RADIUS = 5.2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const LOCAL_DAY_POLL_MS = 60_000;
const SUMMARY_REFRESH_INTERVAL_MS = 60_000;
const NO_SUMMARY_ATOM = Atom.make(null);
const SETTLED_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function formatLocaleInt(value: number, locale: string | undefined): string {
  return value.toLocaleString(locale);
}

function calcCacheMetrics(
  inputRaw: number | null | undefined,
  cachedRaw: number | null | undefined,
): CacheMetrics | null {
  if (inputRaw == null || cachedRaw == null) return null;
  if (!Number.isFinite(inputRaw) || !Number.isFinite(cachedRaw) || inputRaw < 0 || cachedRaw < 0) {
    return null;
  }
  if (inputRaw === 0 && cachedRaw === 0) {
    return { total: 0, cached: 0, uncached: 0, rate: 0, pct: 0, savingPct: 0 };
  }
  // OpenAI/Gemini report inputTokens inclusive of cachedInputTokens (cached <= input).
  // Anthropic reports uncached inputTokens separately (cached can exceed input).
  const total = cachedRaw > inputRaw ? inputRaw + cachedRaw : inputRaw;
  const uncached = Math.max(0, total - cachedRaw);
  const rate = total > 0 ? Math.max(0, Math.min(1, cachedRaw / total)) : 0;
  return {
    total,
    cached: cachedRaw,
    uncached,
    rate,
    pct: Math.round(rate * 100),
    // Typical cache-read pricing is ~0.1x of uncached input; saved share ≈ rate * 90%.
    savingPct: Math.round(rate * 90),
  };
}

function modelMatchScore(bucketModel: string, hint: string): number {
  const bm = bucketModel.toLowerCase().trim();
  const hm = hint.toLowerCase().trim();
  if (!bm || !hm) return 0;
  if (bm === hm) return 3;
  if (bm.includes(hm) || hm.includes(bm)) return 2;
  // Match semantic model tokens across versioned IDs (e.g. "gemini-helium" <-> "gemini-4-helium").
  const hTokens = hm.split(/[-_\s/]+/).filter((t) => t.length >= 2 && !/^\d+(\.\d+)*$/.test(t));
  const bTokens = new Set(bm.split(/[-_\s/]+/).filter(Boolean));
  if (hTokens.length >= 2 && hTokens.every((t) => bTokens.has(t))) return 1;
  return 0;
}

function filterBestModelBuckets(
  list: ReadonlyArray<UsageBucket>,
  mod: string,
): ReadonlyArray<UsageBucket> {
  let bestScore = 0;
  for (const bucket of list) {
    const score = modelMatchScore(bucket.model, mod);
    if (score > bestScore) bestScore = score;
  }
  if (bestScore === 0) return [];
  return list.filter((bucket) => modelMatchScore(bucket.model, mod) === bestScore);
}

function aggregateSummaryCache(
  buckets: ReadonlyArray<UsageBucket>,
  day: string,
  providerHint: string | null,
  modelHint: string | null,
): CacheMetrics | null {
  if (buckets.length === 0) return null;
  const prov = providerHint?.toLowerCase() ?? "";
  const mod = modelHint?.toLowerCase() ?? "";
  const provKey = prov ? (prov.split(/[-_:.]/)[0] ?? "") : "";
  const hasFilter = Boolean(provKey || mod);

  let pool: ReadonlyArray<UsageBucket> = [];
  let scope: "model" | "provider" | "all" = "all";
  const provPool = provKey ? buckets.filter((b) => b.provider.toLowerCase().includes(provKey)) : [];

  if (provPool.length > 0 && mod) {
    pool = filterBestModelBuckets(provPool, mod);
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0 && provPool.length > 0) {
    pool = provPool;
    scope = "provider";
  }
  if (pool.length === 0 && mod) {
    pool = filterBestModelBuckets(buckets, mod);
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0) {
    // Do not silently substitute unrelated providers/models when a filter is active.
    if (hasFilter) return null;
    pool = buckets;
    scope = "all";
  }

  let uncached = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  const modelNames = new Set<string>();

  for (const bucket of pool) {
    // UsageTokenTotals defines total input as uncached + cache reads + cache writes.
    uncached += bucket.totals.uncachedInputTokens + bucket.totals.cacheCreationTokens;
    cached += bucket.totals.cachedInputTokens;
    output += bucket.totals.outputTokens;
    reasoning += bucket.totals.reasoningTokens;
    if (bucket.model) modelNames.add(bucket.model);
  }

  const total = uncached + cached;
  if (total <= 0) return null;
  const rate = Math.max(0, Math.min(1, cached / total));
  return {
    scope,
    models: [...modelNames].slice(0, 3),
    total,
    cached,
    uncached,
    output,
    reasoning,
    rate,
    pct: Math.round(rate * 100),
    savingPct: Math.round(rate * 90),
    day,
  };
}

function localDayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function subscribeLocalDay(onChange: () => void): () => void {
  const timer = setInterval(onChange, LOCAL_DAY_POLL_MS);
  return () => clearInterval(timer);
}

function useLocalDay(): string {
  return useSyncExternalStore(subscribeLocalDay, localDayString, localDayString);
}

function ringColorClass(pct: number | null): string {
  if (pct === null) return "stroke-muted-foreground/30";
  if (pct >= 70) return "stroke-success";
  if (pct >= 40) return "stroke-info";
  return "stroke-warning";
}

function badgeToneClass(pct: number | null): string {
  if (pct === null) return "bg-muted text-muted-foreground";
  if (pct >= 70) return "bg-success/15 text-success";
  if (pct >= 40) return "bg-info/15 text-info";
  return "bg-warning/15 text-warning";
}

function computeVisibleStats(
  runs: ReadonlyArray<OrchestrationV2Run>,
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
) {
  let userMessages = 0;
  let assistantMessages = 0;
  let steps = 0;
  let reasoningSteps = 0;

  for (const entry of visibleTurnItems) {
    const item = entry.item;
    switch (item.type) {
      case "user_message":
        userMessages += 1;
        break;
      case "assistant_message":
        assistantMessages += 1;
        break;
      case "reasoning":
        reasoningSteps += 1;
        break;
      case "checkpoint":
        break;
      default:
        steps += 1;
        break;
    }
  }

  // Derive turn count from actual loaded runs/messages rather than run.ordinal (which may have gaps).
  const turns = Math.max(runs.length, userMessages);
  return {
    turns,
    steps,
    reasoningSteps,
    userMessages,
    assistantMessages,
  };
}

function resolveLiveCache(contextWindow: ContextWindowSnapshot | null): CacheMetrics | null {
  if (!contextWindow) return null;
  const last = calcCacheMetrics(contextWindow.lastInputTokens, contextWindow.lastCachedInputTokens);
  if (last && last.total > 0) return last;
  const total = calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens);
  return total && total.total > 0 ? total : null;
}

/**
 * Compact composer footer status strip showing cache hit rate ring,
 * turns & steps count, and the context tokens the provider reports.
 */
export function ComposerSessionStats({
  environmentId,
  threadRef,
  isServerThread,
  hasMoreHistory,
  runs,
  contextWindow,
  providerInstanceId,
  model,
}: ComposerSessionStatsProps) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const visibleTurnItems = useTimelineVisibleTurnItems(threadRef);
  const stats = computeVisibleStats(runs, visibleTurnItems);

  const liveCache = resolveLiveCache(contextWindow);
  const sessionCache = contextWindow
    ? calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens)
    : null;

  const today = UsageDay.make(useLocalDay());
  const timeZone =
    (typeof Intl !== "undefined" && new Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";

  const summaryAtom = serverEnvironment.usageSummary({
    environmentId,
    input: {
      sinceDay: today,
      untilDay: today,
      timeZone,
      resolution: "day",
    },
  });
  // Reading the summary scans the machine's transcripts, so only ask when it is shown.
  const summaryResult = useAtomValue(
    liveCache === null && isServerThread ? summaryAtom : NO_SUMMARY_ATOM,
  );

  const settledRunCount = runs.reduce(
    (count, run) => (SETTLED_RUN_STATUSES.has(run.status) ? count + 1 : count),
    0,
  );
  const lastSettledCountRef = useRef(settledRunCount);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh external usage data while live cache counts are unavailable
  useEffect(() => {
    if (liveCache !== null) {
      lastSettledCountRef.current = settledRunCount;
      return;
    }
    if (settledRunCount > lastSettledCountRef.current) {
      lastSettledCountRef.current = settledRunCount;
      appAtomRegistry.refresh(summaryAtom);
      return;
    }
    lastSettledCountRef.current = settledRunCount;
  }, [liveCache, settledRunCount, summaryAtom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh external usage data while live cache counts are unavailable
  useEffect(() => {
    if (liveCache !== null || !isServerThread) return;
    const timer = setInterval(() => {
      appAtomRegistry.refresh(summaryAtom);
    }, SUMMARY_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [liveCache, isServerThread, summaryAtom]);

  const summary = summaryResult === null ? null : AsyncResult.getOrElse(summaryResult, () => null);
  const summaryCache =
    liveCache === null && summary !== null
      ? aggregateSummaryCache(
          summary.buckets,
          summary.untilDay || summary.sinceDay || today,
          providerInstanceId,
          model,
        )
      : null;

  if (!isServerThread && stats.turns === 0) return null;

  const activeCache = liveCache ?? summaryCache;
  const isSummaryFallback = liveCache === null && summaryCache !== null;
  const hasCacheData = activeCache !== null && activeCache.total > 0;
  const cachePct = hasCacheData ? activeCache.pct : null;
  const dashOffset = hasCacheData
    ? RING_CIRCUMFERENCE * (1 - activeCache.rate)
    : RING_CIRCUMFERENCE;

  const prefix = hasMoreHistory ? "≥" : "";
  const contextWindowPct =
    contextWindow?.usedTokens != null &&
    contextWindow.maxTokens != null &&
    contextWindow.maxTokens > 0
      ? Math.round(Math.min(100, (contextWindow.usedTokens / contextWindow.maxTokens) * 100))
      : null;

  return (
    <div
      data-t3-composer-stats="true"
      className="me-2 inline-flex min-w-0 shrink items-center gap-0.5 select-none whitespace-nowrap text-2xs text-muted-foreground tabular-nums"
    >
      {/* Cache Hit Rate Ring + Popover */}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="micro"
              aria-label={
                cachePct !== null
                  ? gt`Cache hit rate ${{ percent: cachePct }}%`
                  : gt`Cache hit rate unavailable`
              }
              className="shrink-0"
            />
          }
        >
          <span className={cn("inline-flex items-center gap-1", !hasCacheData && "opacity-60")}>
            <svg
              fill="none"
              strokeWidth={2.2}
              aria-hidden="true"
              className="size-3.5 shrink-0 -rotate-90"
              viewBox="0 0 14 14"
            >
              <circle
                cx={7}
                cy={7}
                r={RING_RADIUS}
                className={cn("stroke-current/20", !hasCacheData && "[stroke-dasharray:2.6_2.6]")}
              />
              {hasCacheData ? (
                <circle
                  cx={7}
                  cy={7}
                  r={RING_RADIUS}
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  strokeLinecap="round"
                  className={cn(
                    "transition-[stroke-dashoffset,stroke] duration-200",
                    ringColorClass(cachePct),
                  )}
                />
              ) : null}
            </svg>
            <span>{hasCacheData ? `${cachePct}%` : "–"}</span>
          </span>
        </PopoverTrigger>
        <PopoverPopup align="start" padding="compact" side="top" sideOffset={8} width="sm">
          <div className="text-xs">
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
              <span className="font-semibold text-foreground">
                <T>Cache Hit Rate</T>
              </span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 font-semibold text-2xs",
                  badgeToneClass(cachePct),
                )}
              >
                {hasCacheData ? `${cachePct}%` : <T>N/A</T>}
              </span>
            </div>

            {hasCacheData ? (
              <div className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {isSummaryFallback ? (
                      activeCache.scope === "model" ? (
                        <T>Today (model) cached / input</T>
                      ) : activeCache.scope === "provider" ? (
                        <T>Today (provider) cached / input</T>
                      ) : (
                        <T>Today (all providers) cached / input</T>
                      )
                    ) : (
                      <T>Cached / input</T>
                    )}
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formatCompactTokens(activeCache.cached)} /{" "}
                    {formatCompactTokens(activeCache.total)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Uncached input</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formatLocaleInt(activeCache.uncached, locale)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Est. input savings</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    ~{activeCache.savingPct}%
                  </span>
                </div>
                {isSummaryFallback && activeCache.models && activeCache.models.length > 0 ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-muted-foreground">
                      <T>Model</T>
                    </span>
                    <span className="truncate font-medium text-foreground">
                      {activeCache.models.join(", ")}
                    </span>
                  </div>
                ) : null}
                {!isSummaryFallback &&
                sessionCache &&
                contextWindow?.lastInputTokens != null &&
                sessionCache.total > 0 ? (
                  <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1">
                    <span className="text-muted-foreground">
                      <T>Session hit rate</T>
                    </span>
                    <span className="font-medium text-foreground tabular-nums">
                      {sessionCache.pct}% ({formatCompactTokens(sessionCache.cached)} /{" "}
                      {formatCompactTokens(sessionCache.total)})
                    </span>
                  </div>
                ) : null}
                {contextWindow?.usedTokens != null &&
                contextWindow.maxTokens != null &&
                contextWindowPct !== null ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      <T>Context window</T>
                    </span>
                    <span className="font-medium text-foreground tabular-nums">
                      {formatCompactTokens(contextWindow.usedTokens)} /{" "}
                      {formatCompactTokens(contextWindow.maxTokens)} ({contextWindowPct}%)
                    </span>
                  </div>
                ) : null}
                <p className="pt-1 text-2xs leading-snug text-muted-foreground/80">
                  {isSummaryFallback ? (
                    activeCache.scope === "model" ? (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s model summary (
                        <Var>{activeCache.day}</Var>).
                      </T>
                    ) : activeCache.scope === "provider" ? (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s provider
                        summary (<Var>{activeCache.day}</Var>).
                      </T>
                    ) : (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s summary across
                        all providers (<Var>{activeCache.day}</Var>).
                      </T>
                    )
                  ) : (
                    <T>Savings estimated assuming cache reads cost ~0.1x of uncached input.</T>
                  )}
                </p>
              </div>
            ) : (
              <p className="text-2xs leading-snug text-muted-foreground">
                <T>No cachedInputTokens reported by this provider yet.</T>
              </p>
            )}
          </div>
        </PopoverPopup>
      </Popover>

      <span aria-hidden="true" className="opacity-40">
        ·
      </span>

      {/* Turns & Steps Badge + Tooltip */}
      <Tooltip>
        <TooltipTrigger
          render={<Button type="button" variant="ghost-muted" size="micro" className="shrink-0" />}
        >
          <T>
            <Var>{stats.turns}</Var>t · <Var>{`${prefix}${stats.steps}`}</Var>s
          </T>
        </TooltipTrigger>
        <TooltipPopup side="top" sideOffset={8}>
          <div className="space-y-0.5 text-2xs">
            <div>
              <T>
                Turns: <Var>{formatLocaleInt(stats.turns, locale)}</Var> (
                <Var>{formatLocaleInt(stats.userMessages, locale)}</Var> user /{" "}
                <Var>{formatLocaleInt(stats.assistantMessages, locale)}</Var> assistant)
              </T>
            </div>
            <div>
              <T>
                Steps: <Var>{`${prefix}${formatLocaleInt(stats.steps, locale)}`}</Var> (
                <Var>{`${prefix}${formatLocaleInt(stats.reasoningSteps, locale)}`}</Var> reasoning)
              </T>
            </div>
          </div>
        </TooltipPopup>
      </Tooltip>

      {contextWindow?.usedTokens != null ? (
        <>
          <span aria-hidden="true" className="opacity-40">
            ·
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button type="button" variant="ghost-muted" size="micro" className="shrink-0" />
              }
            >
              {formatCompactTokens(contextWindow.usedTokens)}
            </TooltipTrigger>
            <TooltipPopup side="top" sideOffset={8}>
              <div className="text-2xs">
                <T>Reported tokens</T>
                {": "}
                {formatLocaleInt(contextWindow.usedTokens, locale)}
                {contextWindow.maxTokens != null && contextWindowPct !== null
                  ? ` / ${formatLocaleInt(contextWindow.maxTokens, locale)} (${contextWindowPct}%)`
                  : null}
              </div>
            </TooltipPopup>
          </Tooltip>
        </>
      ) : null}
    </div>
  );
}
