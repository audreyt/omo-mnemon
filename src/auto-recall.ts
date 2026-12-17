import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionHandler,
} from "@earendil-works/pi-coding-agent";
import { type MnemonCli, MnemonCliError } from "./cli.ts";
import { formatRecallInjection, parseRecallRows, type RecallRow, selectSilentRows } from "./recall.ts";
import { createShadowObserver, type ShadowObserver } from "./shadow.ts";
import { focusQuery, isSubstantivePrompt } from "./text.ts";

export const RECALL_MESSAGE_TYPE = "mnemon-recall";

const QUERY_CHARS = 300;
const CANDIDATES = 10;
const INJECTED_ROWS = 3;
const MIN_SCORE = 0.65;
// Rows under 0.5 embedding similarity were mostly unrelated: generic prompts reach them through
// shared common-word entities, which lifts the blended score without any semantic match.
const MIN_SIMILARITY = 0.5;
const TIMEOUT_MS = 5_000;
// A cold recall reloads the embedding model and pages in the store: about 4s on a 6k-memory store,
// too close to TIMEOUT_MS. The session's first recall, and the first after mnemon's 30-minute
// Ollama keep_alive lapses, therefore gets a cold budget instead.
const COLD_TIMEOUT_MS = 6_000;
const IDLE_MS = 30 * 60_000;

const EXTRA_SENTENCES = 2;

export type AutoRecallHandler = ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;

export type AutoRecallOptions = {
  readonly minScore?: number;
  readonly shadow?: ShadowObserver;
};

// MIN_SCORE is tuned for released mnemon, whose entity index lets common words inflate scores.
// A build that keeps them out (mnemon-dev/mnemon#160) scores lower, so OMO_MNEMON_MIN_SCORE can
// lower the floor there. Anything but a number from 0 to 1 keeps the default.
export function minScoreFromEnv(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return MIN_SCORE;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : MIN_SCORE;
}

// Formatting instructions ("Reply with only the number.") dilute a whole-prompt query below
// mnemon's high-confidence band, so the longest sentences are also recalled on their own.
export function recallQueries(prompt: string): readonly string[] {
  const whole = focusQuery(prompt, QUERY_CHARS);
  const sentences = whole
    .split(/(?<=[.?!;。？！；])\s*/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== whole && isSubstantivePrompt(sentence))
    .sort((a, b) => b.length - a.length)
    .slice(0, EXTRA_SENTENCES);
  return [whole, ...new Set(sentences)];
}

function rank(row: RecallRow): number {
  const band = row.confidence === "high" ? 2 : row.confidence === "medium" ? 1 : 0;
  return band * 10 + (row.score ?? 0);
}

export function mergeByBestScore(rows: readonly RecallRow[]): readonly RecallRow[] {
  const best = new Map<string, RecallRow>();
  for (const row of rows) {
    const current = best.get(row.id);
    if (current === undefined || rank(row) > rank(current)) best.set(row.id, row);
  }
  return [...best.values()].sort((a, b) => rank(b) - rank(a));
}

export function createAutoRecall(cli: MnemonCli, options: AutoRecallOptions = {}): AutoRecallHandler {
  const minScore = options.minScore ?? MIN_SCORE;
  const shadow = options.shadow ?? createShadowObserver(cli);
  // One handler per extension instance, and the host builds a fresh instance per session.
  const injected = new Set<string>();
  let warned = false;
  let lastSuccess: number | undefined;
  // After a cold budget runs out, turns use the warm budget until a recall succeeds, so a hung
  // store stalls at most one turn by COLD_TIMEOUT_MS.
  let coldTimedOut = false;

  return async (event, ctx) => {
    if (event.preview === true || event.trigger !== "prompt" || !isSubstantivePrompt(event.prompt)) {
      return undefined;
    }
    const cold = lastSuccess === undefined || Date.now() - lastSuccess > IDLE_MS;
    const timeoutMs = cold && !coldTimedOut ? COLD_TIMEOUT_MS : TIMEOUT_MS;
    let payloads: readonly unknown[];
    try {
      // Flags precede "--" and the query comes last: a query starting with "-" (a calendar
      // delimiter, a CLI flag the user pasted) is otherwise parsed as mnemon flags and the
      // recall exits 1. Settled, not all: one bad extra-sentence query must not discard the
      // whole-prompt recall.
      const settled = await Promise.allSettled(
        recallQueries(event.prompt).map((query) =>
          cli.runJson(["recall", "--limit", String(CANDIDATES), "--verbose", "--", query], {
            readonly: true,
            timeoutMs,
          }),
        ),
      );
      payloads = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      if (payloads.length === 0) {
        const failure = settled.find((result) => result.status === "rejected");
        throw failure?.status === "rejected" ? failure.reason : new Error("mnemon recall failed");
      }
      lastSuccess = Date.now();
      coldTimedOut = false;
    } catch (error) {
      // Recall is an optimization: a turn must never fail or stall because memory is unavailable.
      if (error instanceof MnemonCliError && error.kind === "no_store") return undefined;
      if (error instanceof MnemonCliError && error.kind === "timeout" && timeoutMs === COLD_TIMEOUT_MS) {
        coldTimedOut = true;
      }
      if (!warned) {
        warned = true;
        const reason = error instanceof Error ? error.message : "unknown error";
        if (ctx.hasUI) ctx.ui.notify(`mnemon auto-recall unavailable: ${reason}`, "warning");
      }
      return undefined;
    }
    const rows = selectSilentRows(mergeByBestScore(payloads.flatMap(parseRecallRows)), {
      limit: INJECTED_ROWS,
      minScore,
      minSimilarity: MIN_SIMILARITY,
      exclude: injected,
    });
    if (rows.length === 0) return undefined;
    for (const row of rows) injected.add(row.id);
    shadow.observe("auto", rows);
    return {
      message: { customType: RECALL_MESSAGE_TYPE, content: formatRecallInjection(rows), display: false },
    };
  };
}
