import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { createAutoRecall } from "../src/auto-recall.ts";
import { createMnemonCli, type Env, type MnemonCli, MnemonCliError } from "../src/cli.ts";
import omoMnemon, { type MnemonHost } from "../src/index.ts";
import {
  createShadowObserver,
  isShadowEnabled,
  MAX_SHADOW_IDS,
  MAX_SHADOW_IN_FLIGHT,
  SHADOW_TIMEOUT_MS,
  selectShadowIds,
  shadowMarkerPath,
} from "../src/shadow.ts";
import { registerMnemonTools } from "../src/tools.ts";
import { type TempStore, tempStore } from "./helpers.ts";

type FakeCtx = { readonly hasUI: boolean; readonly ui: { notify(message: string, type?: string): void } };
type ToolRec = { execute(id: string, p: unknown, s: undefined, u: undefined, c: object): unknown };
type AutoRec = { run(event: BeforeAgentStartEvent, ctx: FakeCtx): unknown };
type Loaded = { readonly tools: Map<string, ToolRec>; readonly recalls: AutoRec[] };

const PROMPT = "Did Project Falcon migrate order storage from PostgreSQL to SQLite?";
const CLEARED = [
  "OMO_MNEMON_AUTO_RECALL",
  "OMO_MNEMON_MIN_SCORE",
  "OMO_MNEMON_SHADOW",
  "SENPI_TASK_RPC_CHILD",
  "SENPI_CLI_ISOLATED_CHILD",
];
const VERBOSE_PAYLOAD = {
  results: [
    {
      insight: { id: "auto-1", content: "Falcon moved to SQLite", category: "fact", importance: 4 },
      score: 0.85,
      signals: { similarity: 0.7 },
    },
    {
      insight: { id: "drop-sim", content: "Unrelated match", category: "fact", importance: 4 },
      score: 0.9,
      signals: { similarity: 0.2 },
    },
    {
      insight: { id: "drop-stale", content: "Old note", category: "fact", importance: 4 },
      score: 0.95,
      signals: { similarity: 0.9 },
      superseded: true,
    },
  ],
};

let store: TempStore;
let savedEnv: Readonly<Record<string, string | undefined>>;

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const k of Object.keys(process.env))
    if (k.startsWith("MNEMON_")) Reflect.deleteProperty(process.env, k);
  store = tempStore();
  process.env["MNEMON_DATA_DIR"] = store.env["MNEMON_DATA_DIR"];
  process.env["HOME"] = store.env["HOME"];
  for (const k of CLEARED) Reflect.deleteProperty(process.env, k);
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, savedEnv);
  store.cleanup();
});

const dataDir = (): string => {
  const dir = store.env["MNEMON_DATA_DIR"];
  if (!dir) throw new Error("missing temp data dir");
  return dir;
};

const enableMarker = (root: string): void => {
  mkdirSync(join(root, "shadow"), { recursive: true });
  writeFileSync(join(root, "shadow", "enabled"), "");
};

const writeFakeCli = (body: string): string => {
  const path = join(store.root, "fake-mnemon");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

const load = (): Loaded => {
  const loaded: Loaded = { tools: new Map(), recalls: [] };
  const host: MnemonHost = {
    sessionKind: "interactive",
    registerTool: (tool) => loaded.tools.set(tool.name, tool),
    registerCommand: () => undefined,
    on: (_event, handler) => loaded.recalls.push({ run: handler }),
  };
  omoMnemon(host);
  return loaded;
};

const promptEvent = (): BeforeAgentStartEvent => ({
  type: "before_agent_start",
  prompt: PROMPT,
  trigger: "prompt",
  systemPrompt: "",
  systemPromptOptions: { cwd: store.root },
});

const fakeUi = (): { readonly ctx: FakeCtx; readonly notices: string[] } => {
  const notices: string[] = [];
  return { ctx: { hasUI: true, ui: { notify: (m) => notices.push(m) } }, notices };
};

const watchFile = (dir: string, name: string) => {
  const target = join(dir, name);
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    watcher?.close();
  };
  const promise = new Promise<void>((resolve, reject) => {
    const settle = (err?: Error) => {
      if (done) return;
      done = true;
      cancel();
      if (err) reject(err);
      else resolve();
    };
    watcher = watch(dir, (_k, f) => {
      if ((f === name || f === null) && existsSync(target)) settle();
    });
    timer = setTimeout(() => settle(new Error(`timed out waiting for ${name}`)), 3_000);
    if (existsSync(target)) settle();
  });
  return { promise, cancel };
};

const installMockCli = (payload: unknown, shadowCmd = "printf '%s\\n' '{\"recorded\":true}'") => {
  const payloadFile = join(store.root, "payload.json");
  const recallLog = join(store.root, "recall.log");
  const shadowLog = join(store.root, "shadow.log");
  writeFileSync(payloadFile, JSON.stringify(payload));
  process.env["MNEMON_CLI_PATH"] = writeFakeCli(`
if [ "$1" = "--readonly" ] && [ "$2" = "shadow" ]; then
  { printf 'CLIENT=%s\\n' "$MNEMON_SHADOW_CLIENT"; for a in "$@"; do printf '%s\\n' "$a"; done; } > "${shadowLog}.tmp"
  mv "${shadowLog}.tmp" "${shadowLog}"
  ${shadowCmd}
  exit $?
fi
printf 'CLIENT=%s ARGS=%s\\n' "$MNEMON_SHADOW_CLIENT" "$*" >> "${recallLog}"
cat "${payloadFile}"
`);
  return { recallLog, shadowLog };
};

const runRecall = async (loaded: Loaded, query: string): Promise<unknown> => {
  const tool = loaded.tools.get("mnemon_recall");
  if (!tool) throw new Error("missing mnemon_recall");
  const result = await tool.execute("call-1", { query }, undefined, undefined, {});
  return typeof result === "object" && result !== null ? Reflect.get(result, "details") : undefined;
};

const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n");

test("child processes receive MNEMON_SHADOW_CLIENT=omo without mutating caller or global env", async () => {
  // Given a mock mnemon printing MNEMON_SHADOW_CLIENT and first arg, plus an explicit caller env
  const script = writeFakeCli('printf \'{"client":"%s","first":"%s"}\\n\' "$MNEMON_SHADOW_CLIENT" "$1"');
  const callerEnv: Record<string, string | undefined> = {
    ...store.env,
    MNEMON_CLI_PATH: script,
    MNEMON_SHADOW_CLIENT: "other",
  };
  const cli = createMnemonCli({ env: callerEnv });
  // When writable recall and readonly shadow observe run through MnemonCli
  const writable = await cli.runJson(["recall", "--limit", "1", "--", "q"]);
  const readonly = await cli.runJson(["shadow", "observe", "--source", "manual", "--", "id-1"], {
    readonly: true,
    timeoutMs: SHADOW_TIMEOUT_MS,
  });
  // Then children see MNEMON_SHADOW_CLIENT=omo while caller and global env stay untouched
  expect(writable).toEqual({ client: "omo", first: "recall" });
  expect(readonly).toEqual({ client: "omo", first: "--readonly" });
  expect(callerEnv["MNEMON_SHADOW_CLIENT"]).toBe("other");
  expect(process.env["MNEMON_SHADOW_CLIENT"]).toBeUndefined();
});

test("shadow enablement resolves MNEMON_DATA_DIR or HOME without touching real home", () => {
  // Given isolated temp roots, directory marker and opt-out env
  const enabledData = join(store.root, "data-on");
  const enabledHome = join(store.root, "home-on");
  const dirMarker = join(store.root, "dir-marker");
  enableMarker(enabledData);
  enableMarker(join(enabledHome, ".mnemon"));
  mkdirSync(join(dirMarker, "shadow", "enabled"), { recursive: true });
  const cases: readonly (readonly [Env, boolean])[] = [
    [{ MNEMON_DATA_DIR: enabledData }, true],
    [{ MNEMON_DATA_DIR: join(store.root, "data-off"), HOME: enabledHome }, false],
    [{ HOME: enabledHome }, true],
    [{ MNEMON_DATA_DIR: "  ", HOME: enabledHome }, true],
    [{}, false],
    [{ MNEMON_DATA_DIR: dirMarker }, false],
    [{ MNEMON_DATA_DIR: enabledData, OMO_MNEMON_SHADOW: "0" }, false],
  ];
  // When each environment is checked
  // Then marker precedence, directory rejection, opt-out and empty-env safety hold
  expect(shadowMarkerPath({})).toBeUndefined();
  expect(cases.map(([env]) => isShadowEnabled(env))).toEqual(cases.map(([, expected]) => expected));
});

test("selectShadowIds preserves non-superseded order, deduplicates and caps at 128", () => {
  // Given active, superseded, duplicate, blank, dash-leading and >128 unique candidates
  const rows = [
    { id: "  ", superseded: false },
    { id: "-dash-1" },
    { id: "stale-1", superseded: true },
    { id: "-dash-1" },
    ...Array.from({ length: 140 }, (_, i) => ({ id: `mem-${i}` })),
  ];
  // When shadow IDs are selected
  const ids = selectShadowIds(rows);
  // Then ordering, deduplication, superseded filtering and the 128-ID cap hold
  expect(ids).toHaveLength(MAX_SHADOW_IDS);
  expect([ids[0], ids[1], ids[MAX_SHADOW_IDS - 1]]).toEqual(["-dash-1", "mem-0", "mem-126"]);
  expect(ids).not.toContain("stale-1");
});

test("manual mnemon_recall keeps output unchanged and observes non-superseded IDs only when enabled", async () => {
  // Given active and superseded rows in an isolated temp store
  const { recallLog, shadowLog } = installMockCli({
    results: [
      { id: "id-a", content: "secret content", category: "fact", score: 0.9 },
      { id: "id-stale", content: "old fact", category: "fact", superseded: true },
      { id: "id-b", content: "second fact", category: "decision", score: 0.8 },
    ],
  });
  const loaded = load();
  // When mnemon_recall runs disabled, then enabled, then with OMO_MNEMON_SHADOW=0
  const disabledResult = await runRecall(loaded, "Project Falcon secret query");
  const spawnedDisabled = existsSync(shadowLog);
  enableMarker(dataDir());
  const ready = watchFile(store.root, "shadow.log");
  const enabledResult = await runRecall(loaded, "Project Falcon secret query");
  await ready.promise;
  const observed = lines(shadowLog);
  rmSync(shadowLog, { force: true });
  process.env["OMO_MNEMON_SHADOW"] = "0";
  const optOutResult = await runRecall(loaded, "Project Falcon secret query");
  // Then output stays identical, recall carried client env, and shadow ran only when enabled with IDs only
  expect(spawnedDisabled).toBe(false);
  expect(enabledResult).toEqual(disabledResult);
  expect(optOutResult).toEqual(disabledResult);
  expect(existsSync(shadowLog)).toBe(false);
  expect(readFileSync(recallLog, "utf8")).toContain("CLIENT=omo");
  expect(observed).toEqual([
    "CLIENT=omo",
    "--readonly",
    "shadow",
    "observe",
    "--source",
    "manual",
    "--",
    "id-a",
    "id-b",
  ]);
});

test("manual mnemon_recall skips shadow observe for superseded-only results", async () => {
  // Given an enabled marker and a recall returning only a superseded row
  enableMarker(dataDir());
  const { shadowLog } = installMockCli({
    results: [{ id: "only-stale", content: "old", category: "fact", superseded: true }],
  });
  // When mnemon_recall runs
  const details = await runRecall(load(), "anything");
  // Then the superseded row still returns to OmO and shadow observe never spawns
  expect(details).toMatchObject({
    results: [expect.objectContaining({ id: "only-stale", superseded: true })],
  });
  expect(existsSync(shadowLog)).toBe(false);
});

test("auto-recall keeps injection unchanged, observes final subset once and skips empty turns", async () => {
  // Given verbose rows mixing kept, low-similarity and superseded items
  const { shadowLog } = installMockCli(VERBOSE_PAYLOAD);
  const disabledResult = await load().recalls[0]?.run(promptEvent(), fakeUi().ctx);
  const spawnedDisabled = existsSync(shadowLog);
  enableMarker(dataDir());
  const loaded = load();
  const ready = watchFile(store.root, "shadow.log");
  // When auto-recall runs enabled and then repeats the same prompt
  const enabledResult = await loaded.recalls[0]?.run(promptEvent(), fakeUi().ctx);
  await ready.promise;
  const observed = lines(shadowLog);
  rmSync(shadowLog, { force: true });
  const repeatResult = await loaded.recalls[0]?.run(promptEvent(), fakeUi().ctx);
  // Then injection matches disabled output, shadow received only kept IDs, and repeat did not spawn
  expect(spawnedDisabled).toBe(false);
  expect(enabledResult).toEqual(disabledResult);
  expect(repeatResult).toBeUndefined();
  expect(existsSync(shadowLog)).toBe(false);
  expect(observed).toEqual([
    "CLIENT=omo",
    "--readonly",
    "shadow",
    "observe",
    "--source",
    "auto",
    "--",
    "auto-1",
  ]);
});

test("shadow observe is non-blocking, uses readonly 2s budget and enforces in-flight cap", async () => {
  // Given an enabled observer backed by a deferred mock CLI whose shadow calls stay pending
  enableMarker(dataDir());
  const pending: { readonly done: Promise<unknown>; readonly release: () => void }[] = [];
  const shadowCalls: { readonly args: readonly string[]; readonly options: unknown }[] = [];
  const cli: MnemonCli = {
    runText: async () => "",
    runJson: (args, options) => {
      if (args[0] !== "shadow") return Promise.resolve(VERBOSE_PAYLOAD);
      shadowCalls.push({ args, options });
      let release: () => void = () => undefined;
      const done = new Promise<unknown>((resolve) => {
        release = () => resolve({ recorded: true });
      });
      pending.push({ done, release });
      return done;
    },
    capabilities: async () => ({ edgeTypes: [] }),
  };
  const shadow = createShadowObserver(cli, { env: store.env });
  const tools = new Map<string, ToolRec>();
  registerMnemonTools({ registerTool: (tool) => tools.set(tool.name, tool) }, cli, { shadow });
  const auto: AutoRec = { run: createAutoRecall(cli, { shadow }) };
  // When auto-recall and manual recall finish while shadow calls stay pending, then burst exceeds cap
  const autoResult = await auto.run(promptEvent(), fakeUi().ctx);
  const manualResult = await tools
    .get("mnemon_recall")
    ?.execute("1", { query: "Falcon" }, undefined, undefined, {});
  for (let i = 0; i < MAX_SHADOW_IN_FLIGHT + 2; i += 1) shadow.observe("manual", [{ id: `burst-${i}` }]);
  // Then recalls resolved non-blocking with exact options and bounded concurrency
  expect(autoResult).toBeDefined();
  expect(manualResult).toBeDefined();
  expect(shadowCalls).toHaveLength(MAX_SHADOW_IN_FLIGHT);
  expect(shadowCalls[0]).toEqual({
    args: ["shadow", "observe", "--source", "auto", "--", "auto-1"],
    options: { readonly: true, timeoutMs: SHADOW_TIMEOUT_MS },
  });
  expect(shadowCalls[1]).toEqual({
    args: ["shadow", "observe", "--source", "manual", "--", "auto-1", "drop-sim"],
    options: { readonly: true, timeoutMs: SHADOW_TIMEOUT_MS },
  });
  const first = pending.shift();
  first?.release();
  await first?.done;
  await Promise.resolve();
  shadow.observe("manual", [{ id: "after-release" }]);
  expect(shadowCalls).toHaveLength(MAX_SHADOW_IN_FLIGHT + 1);
  for (const item of pending.splice(0)) item.release();
});

test("shadow observe bypasses the serialized write queue via readonly", async () => {
  // Given a FIFO-gated writable remember holding the write queue and an enabled shadow observer
  enableMarker(dataDir());
  const gate = join(store.root, "write.fifo");
  const started = join(store.root, "write.started");
  const done = join(store.root, "shadow.done");
  expect(spawnSync("mkfifo", [gate]).status).toBe(0);
  const script = writeFakeCli(`
if [ "$1" = "remember" ]; then
  : > "${started}.tmp" && mv "${started}.tmp" "${started}"
  cat "${gate}" > /dev/null
  printf '{"id":"r1","action":"added"}\\n'; exit 0
fi
if [ "$1" = "--readonly" ] && [ "$2" = "shadow" ]; then
  printf '%s\\n' "$*" > "${done}.tmp" && mv "${done}.tmp" "${done}"
  printf '{"recorded":true}\\n'; exit 0
fi
printf '{}\\n'
`);
  const cli = createMnemonCli({ env: { ...store.env, MNEMON_CLI_PATH: script } });
  const startedWatch = watchFile(store.root, "write.started");
  const doneWatch = watchFile(store.root, "shadow.done");
  // When remember blocks the write queue and shadow.observe fires concurrently
  const writePromise = cli.runJson(["remember", "--cat", "fact", "--", "hold"]);
  try {
    await startedWatch.promise;
    createShadowObserver(cli, { env: store.env }).observe("manual", [{ id: "m-bypass" }]);
    await doneWatch.promise;
  } finally {
    writeFileSync(gate, "go\n");
    startedWatch.cancel();
    doneWatch.cancel();
  }
  await writePromise;
  // Then shadow observe completed while the write queue was blocked
  expect(readFileSync(done, "utf8").trim()).toBe("--readonly shadow observe --source manual -- m-bypass");
});

test("shadow failures never alter results, warn users or write to console", async () => {
  // Given an enabled marker, a failing shadow subcommand and a synchronously throwing mock CLI
  enableMarker(dataDir());
  const errSpy = spyOn(console, "error");
  const warnSpy = spyOn(console, "warn");
  try {
    const { shadowLog } = installMockCli(VERBOSE_PAYLOAD, "echo 'Error: unknown command shadow' >&2; exit 1");
    const ui = fakeUi();
    const loaded = load();
    const autoDone = watchFile(store.root, "shadow.log");
    // When auto-recall and mnemon_recall run against failing subprocess and sync-throwing CLI
    const autoSub = await loaded.recalls[0]?.run(promptEvent(), ui.ctx);
    await autoDone.promise;
    rmSync(shadowLog, { force: true });
    const manualDone = watchFile(store.root, "shadow.log");
    const manualSub = await runRecall(loaded, "Falcon");
    await manualDone.promise;

    const throwingCli: MnemonCli = {
      runText: async () => "",
      runJson: (args) => {
        if (args[0] === "shadow") throw new MnemonCliError("exit", "boom", 1);
        return Promise.resolve(VERBOSE_PAYLOAD);
      },
      capabilities: async () => ({ edgeTypes: [] }),
    };
    const throwingShadow = createShadowObserver(throwingCli, { env: store.env });
    const tools = new Map<string, ToolRec>();
    registerMnemonTools({ registerTool: (tool) => tools.set(tool.name, tool) }, throwingCli, {
      shadow: throwingShadow,
    });
    const autoSyncHandler: AutoRec = { run: createAutoRecall(throwingCli, { shadow: throwingShadow }) };
    const autoSync = await autoSyncHandler.run(promptEvent(), ui.ctx);
    const manualSync = await tools
      .get("mnemon_recall")
      ?.execute("1", { query: "Falcon" }, undefined, undefined, {});
    // Then every recall succeeds unchanged with zero UI notices or console error/warn calls
    expect(autoSub).toBeDefined();
    expect(manualSub).toMatchObject({
      results: expect.arrayContaining([expect.objectContaining({ id: "auto-1" })]),
    });
    expect(autoSync).toBeDefined();
    expect(manualSync).toBeDefined();
    expect(ui.notices).toEqual([]);
    expect(errSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  } finally {
    errSpy.mockRestore();
    warnSpy.mockRestore();
  }
});
