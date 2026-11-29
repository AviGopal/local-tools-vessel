import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installIdentity } from "./base-cache.js";
import { agentWritableDir } from "./shell-privilege.js";
import type { Made } from "./walk-rows.js";

export const tsErrors = (out: string): string[] => out.split("\n").map((l) => l.trimEnd()).filter((l) => /\berror TS\d+:/.test(l));
const errorKey = (e: string): string => e.replace(/\(\d+,\d+\)/, "");
export function addedErrors(base: string[], change: string[]): string[] {
  const left = new Map<string, number>(), out: string[] = [];
  for (const e of base) left.set(errorKey(e), (left.get(errorKey(e)) ?? 0) + 1);
  for (const e of change) { const n = left.get(errorKey(e)) ?? 0; if (n > 0) left.set(errorKey(e), n - 1); else out.push(e); }
  return out;
}
export type Sh = (cmd: string, cwd: string) => Promise<{ stdout: string; stderr: string; exit_code: number }>;
export type BaseTypecheck = { errors: string[]; exit_code: number };
const DONE = "__typecheck_base_done__", q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`, kept = new Map<string, Promise<BaseTypecheck | { why: string }>>();

export function baseTypecheck(made: Made, bunCmd: string, script: string, sh: Sh, work = tmpdir()): Promise<BaseTypecheck | { why: string }> {
  const modules = join(made.cwd, "node_modules"), key = JSON.stringify([made.repo, made.base, existsSync(modules) ? installIdentity(realpathSync(modules)) : "", Bun.version, bunCmd, script]);
  const held = kept.get(key);
  if (held !== undefined) return held;
  const run = (async (): Promise<BaseTypecheck | { why: string }> => {
    const parent = mkdtempSync(join(work, "typecheck-base-"));
    try {
      chmodSync(parent, 0o711);
      const dir = agentWritableDir(join(parent, "base"));
      const r = await sh([`set -o pipefail; git archive --format=tar ${q(made.base)} | tar -x -C ${q(dir)} || exit 90`, `if [ -e node_modules ]; then ln -s "$(pwd -P)/node_modules" ${q(join(dir, "node_modules"))}; fi`, `cd ${q(dir)} && ${bunCmd} run ${script}; echo "${DONE} $?"`].join("\n"), made.cwd);
      const done = new RegExp(`^${DONE} (\\d+)$`, "m").exec(r.stdout);
      if (done === null) return { why: r.exit_code === 90 ? "the base could not be written out of the clone" : `the base's typecheck did not end (exit ${r.exit_code})` };
      return { errors: tsErrors(`${r.stdout}\n${r.stderr}`), exit_code: Number(done[1]) };
    } finally { try { rmSync(parent, { recursive: true, force: true }); } catch {} }
  })();
  run.then((r) => { if ("why" in r && kept.get(key) === run) kept.delete(key); }, () => { if (kept.get(key) === run) kept.delete(key); });
  for (const other of [...kept.keys()]) if (JSON.parse(other)[0] === made.repo) kept.delete(other);
  kept.set(key, run);
  return run;
}

export async function errorsAgainstBase(out: string, made: Made | { error: string } | null, bunCmd: string, script: string, sh: Sh, work?: string): Promise<{ base_error_count: number; added_error_count: number; base: string } | { base_why: string }> {
  if (made === null || "error" in made) return { base_why: made === null ? "cwd is not a clone the walk made: there is no base to compare with" : made.error };
  const b = await baseTypecheck(made, bunCmd, script, sh, work).catch((e: unknown) => ({ why: String(e) }));
  return "why" in b ? { base_why: b.why } : { base_error_count: b.errors.length, added_error_count: addedErrors(b.errors, tsErrors(out)).length, base: made.base };
}
