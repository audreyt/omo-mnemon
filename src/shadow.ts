import { statSync } from "node:fs";
import { join } from "node:path";
import type { Env, MnemonCli } from "./cli.ts";

export type ShadowSource = "auto" | "manual";

export type ShadowCandidate = {
  readonly id: string;
  readonly superseded?: boolean;
};

export type ShadowObserver = {
  observe(source: ShadowSource, rows: readonly ShadowCandidate[]): void;
};

export type ShadowObserverOptions = {
  readonly env?: Env;
};

export const SHADOW_TIMEOUT_MS = 2_000;
export const MAX_SHADOW_IDS = 128;
// Shadow runs bypass the serialized write queue via --readonly, so cap concurrent background
// children to prevent unbounded spawns during bursts or slow stores.
export const MAX_SHADOW_IN_FLIGHT = 4;

export function shadowMarkerPath(env: Env): string | undefined {
  const dataDir = env["MNEMON_DATA_DIR"]?.trim();
  if (dataDir) return join(dataDir, "shadow", "enabled");
  const home = env["HOME"]?.trim() || (process.platform === "win32" ? env["USERPROFILE"]?.trim() : undefined);
  if (home) return join(home, ".mnemon", "shadow", "enabled");
  return undefined;
}

function hasMarkerFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

export function isShadowEnabled(env: Env): boolean {
  if (env["OMO_MNEMON_SHADOW"] === "0") return false;
  const marker = shadowMarkerPath(env);
  return marker !== undefined && hasMarkerFile(marker);
}

export function selectShadowIds(rows: readonly ShadowCandidate[]): readonly string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const row of rows) {
    if (row.superseded === true) continue;
    const id = row.id.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_SHADOW_IDS) break;
  }
  return ids;
}

export function createShadowObserver(cli: MnemonCli, options: ShadowObserverOptions = {}): ShadowObserver {
  const env = options.env ?? process.env;
  let inFlight = 0;

  const observe = (source: ShadowSource, rows: readonly ShadowCandidate[]): void => {
    if (inFlight >= MAX_SHADOW_IN_FLIGHT) return;
    const ids = selectShadowIds(rows);
    if (ids.length === 0 || !isShadowEnabled(env)) return;
    inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight -= 1;
    };
    try {
      cli
        .runJson(["shadow", "observe", "--source", source, "--", ...ids], {
          readonly: true,
          timeoutMs: SHADOW_TIMEOUT_MS,
        })
        .then(release, release);
    } catch {
      // no-excuse-ok: catch
      release();
    }
  };

  return { observe };
}
