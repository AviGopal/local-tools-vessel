import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export type BaseRun = { passed: Set<string> | null; failed: Map<string, string>; exit_code: number; signalled: boolean; killed: boolean; out: string; not_runnable?: boolean };

export function installIdentity(modules: string): string {
  const h = createHash("sha256");
  const stamp = (rel: string): void => { try { const s = statSync(join(modules, rel)); h.update(`${rel}\0${s.ino}\0${s.mtimeMs}\0`); } catch { h.update(`${rel}\0-\0`); } };
  const list = (rel: string): string[] => { try { return readdirSync(join(modules, rel)).sort(); } catch { return []; } };
  stamp("");
  for (const n of list("")) { stamp(n); if (n.startsWith("@")) for (const m of list(n)) stamp(join(n, m)); }
  return h.digest("hex");
}

export const BASE_OUT_KEPT = 4 * 1024;
type Entry = { run: Promise<BaseRun>; settled: boolean };
const runs = new Map<string, Entry>();

export async function baseRun(key: readonly unknown[], run: () => Promise<BaseRun>, fresh = false): Promise<BaseRun> {
  const k = JSON.stringify(key), held = runs.get(k);
  if (held !== undefined && !(fresh && held.settled)) return held.run;
  const entry: Entry = { run: Promise.resolve(null as never), settled: false };
  entry.run = run().then((r) => {
    if (runs.get(k) !== entry) return r;
    if (r.killed || r.passed === null) runs.delete(k);
    else runs.set(k, { run: Promise.resolve({ passed: r.passed, failed: r.failed, exit_code: r.exit_code, signalled: r.signalled, killed: false, out: r.out.slice(-BASE_OUT_KEPT) }), settled: true });
    return r;
  }, (e: unknown) => { if (runs.get(k) === entry) runs.delete(k); throw e; });
  for (const other of [...runs.keys()]) if (other !== k && JSON.parse(other)[0] === key[0]) runs.delete(other);
  runs.set(k, entry);
  return entry.run;
}
export const baseHeld = (key: readonly unknown[]): boolean => runs.has(JSON.stringify(key));
