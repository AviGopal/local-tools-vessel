/** local-tools-vessel: deterministic shell/file/git resolver vessel (port 8230). */
import { ActivityExecutor, ExecutionRuntime, VesselDaemon } from "@avigopal/ias-executor-ts";
import type { ResolverHandler } from "@avigopal/ias-executor-ts";
import { acquireTestSlotOrWait, isTestClassCommand } from "./test-exec-slots.js";
import { agentShellEnv } from "./agent-shell-env.js";
import { agentShellSpawn, agentWritableDir } from "./shell-privilege.js";
import { SHAPE_ANSWERS, SHAPE_CONSUMES, SHAPE_DESCRIPTIONS, SHAPE_INPUTS, WRITE_IN_CLONE, wrapsClone } from "./shape-inputs.js";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { configuredToolRoots, OUTSIDE_ROOTS_ERROR, toolPathWithin } from "./tool-roots.js";
import { containWrite, WRITE_CONTAINMENT_ERROR, WRITE_GRANT_FIELD } from "./write-containment.js";
import { containShell } from "./shell-containment.js";
import { runAllowlistedScript } from "./script-runner.js";
import { commitInClone } from "./git-commit.js";
import { linkRuntimeNodeModules, makeWorktree, runtimeNodeEnv, walkTreesDir } from "./git-worktree.js";
import { reclaimWalkTrees } from "./walk-trees-reclaim.js";
import { detect } from "./walk-failure-detect.js";
import { traceCompile } from "./trace-compile.js";
import { posteriorDriftCheck } from "./posterior-drift.js";
import { checkRefOf, diffMade, gapCheckAt, gapOf, isGapCheckFile, landClone, recheckGap } from "./git-land.js";
import { madeClone, readRows } from "./walk-rows.js";
import { behind, cloneOf, editedClone } from "./clone-freshness.js";
import { cmdRef, openShProbe } from "./sh-instrument.js";
import { errorsAgainstBase } from "./typecheck-base.js";
import { runBounded } from "./bounded-run.js";

const PORT = Number(process.env.PORT ?? 8230), VESSEL_ID = "local-tools-vessel";
const DISCOVERY = process.env.DISCOVERY_ENDPOINT ?? "http://127.0.0.1:8100";
const API_KEY = process.env.METABOB_API_KEY ?? "";
const DEFAULT_CWD = process.env.WORKSPACE_ROOT ?? "/workspace";
const RUNTIME_ROOT = process.env.MITOSIS_RUNTIME_DIR ?? "/vessels";

export function mapPath(p: string | undefined): string | undefined {
  if (!p) return p;
  const target = p.startsWith("repos/") ? `${RUNTIME_ROOT}/${p.slice("repos/".length)}` : p.startsWith("/") ? p : `${DEFAULT_CWD}/${p}`;
  const confined = toolPathWithin(target, TOOL_ROOTS);
  if (confined === null) throw new Error(OUTSIDE_ROOTS_ERROR);
  return confined ?? target;
}

const TOOL_ROOTS = configuredToolRoots(process.env, tmpdir());
const toolPath = (raw: string | undefined): string | undefined | null => toolPathWithin(mapPath(raw), TOOL_ROOTS);
const pointerField = (ctx: { body: unknown }, key: string): unknown => {
  const b = ctx.body as Record<string, any> | undefined;
  return b?.impulse?.pointer?.[key] ?? b?.[key];
};
export function writePath(ctx: { body: unknown }, rawPath: string | undefined): { path: string | undefined } | { refused: string } {
  let path: string | undefined | null;
  try { path = toolPath(rawPath); } catch (e) { return { refused: `${(e as Error).message}: ${rawPath}; ${WRITE_IN_CLONE}` }; }
  if (path === null) return { refused: `${OUTSIDE_ROOTS_ERROR}: ${rawPath}; ${WRITE_IN_CLONE}` };
  if (!path) return { path: undefined };
  const v = containWrite(path, { env: process.env, raw: rawPath, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!v.ok) { console.error(`[local-tools] ${v.reason} (requested ${JSON.stringify(rawPath)})`); return { refused: `${v.reason}; ${WRITE_IN_CLONE}` }; }
  return { path };
}

function str(o: unknown, ...keys: string[]): string | undefined {
  let v: unknown = o;
  for (const k of keys) v = (typeof v === "object" && v !== null) ? (v as Record<string, unknown>)[k] : undefined;
  return typeof v === "string" ? v : undefined;
}
const pstr = (ctx: { body: unknown }, key: string): string | undefined => str(ctx.body, "impulse", "pointer", key) ?? str(ctx.body, key);

export function groupBounded(command: string, timeoutSec: number): string {
  return `set -m
{
( ${command} ) 2>&3 3>&- &
__cpid=$!
__killtree() {
  local __t="$1" __d __s __r
  for __d in /proc/[0-9]*; do
    __d=\${__d#/proc/}
    read -r __s < "/proc/$__d/stat" 2>/dev/null || continue
    __r=\${__s##*) }; __r=\${__r#* }
    [ "\${__r%% *}" = "$__t" ] && __killtree "$__d"
  done
  kill -9 "$__t" 2>/dev/null
}
( sleep ${timeoutSec}; trap '' TERM; kill -0 $__cpid && __killtree $__cpid; kill -9 -$__cpid 2>/dev/null ) >/dev/null 2>&1 3>&- &
__wpid=$!
wait $__cpid; __rc=$?
kill -TERM -$__wpid 2>/dev/null
exit $__rc
} 3>&2 2>/dev/null`;
}

const refusal = (message: string): Error => Object.assign(new Error(message), { status: 422 });
const transientErr = (message: string): Error => Object.assign(new Error(message), { status: 503 });
const throwIfTransient = <T>(v: T): T => {
  if (v && typeof v === "object" && "error" in v && (v as { transient?: unknown }).transient === true) {
    throw transientErr(String((v as { error: unknown }).error));
  }
  return v;
};
const refusedOrError = (e: unknown): { error: string } => { if (typeof (e as { status?: unknown } | null)?.status === "number") throw e; return { error: (e as Error).message }; };
const readPath = (rawPath: string | undefined): string | undefined => {
  let path: string | undefined | null;
  try { path = toolPath(rawPath); } catch { path = null; }
  if (path === null) throw refusal(`${OUTSIDE_ROOTS_ERROR}: ${rawPath}`);
  return path;
};
const SCOPE_UNREADABLE = "autonomy scope unreadable";
export const refusedWrite = (refused: string, rawPath: string | undefined): { error: string; path: string | undefined } => {
  if (refused.includes(SCOPE_UNREADABLE)) return { error: refused, path: rawPath };
  throw refusal(refused);
};
export function runDir(cwd: string | undefined): string {
  const dir = resolvePath(DEFAULT_CWD, cwd ?? DEFAULT_CWD);
  if (!existsSync(dir)) throw refusal(`no such directory: ${cwd ?? dir} (resolved to ${dir})`);
  return dir;
}

export async function sh(cmd: string, cwd = DEFAULT_CWD, timeoutSec?: number, extraEnv?: Record<string, string>, callerTag?: string) {
  const MAX_TIMEOUT_SEC = 900;
  const requestTimeoutSec = typeof timeoutSec === "number" && Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.min(Math.floor(timeoutSec), MAX_TIMEOUT_SEC) : 30;
  const testClass = isTestClassCommand(cmd);
  const probe = openShProbe({ cmd, requestedTimeoutSec: timeoutSec, effectiveTimeoutSec: requestTimeoutSec, testClass, executionId: extraEnv?.SUBSTRATE_EXECUTION_ID, callerTag });
  let aborted = false, proc: { signalCode: unknown } | undefined, result: { stdout: string; stderr: string; exit_code: number } | undefined, threw = false;
  try {
    const slot = testClass ? await acquireTestSlotOrWait(cmd.slice(0, 80)) : null;
    probe.slotAcquired();
    let done = (): Promise<void> => Promise.resolve();
    try {
      cwd = runDir(cwd);
      const run = agentShellSpawn(["bash", "-c", groupBounded(cmd, requestTimeoutSec)], agentShellEnv(process.env, extraEnv), tmpdir());
      done = run.done;
      const r = await runBounded(run.argv, { cwd, env: run.env, stepMs: (requestTimeoutSec + 5) * 1000, hooks: { spawned: probe.spawned, exited: probe.exited, eof: probe.eof } });
      aborted = r.killed; proc = { signalCode: r.signal }; result = { stdout: r.stdout, stderr: r.stderr, exit_code: r.exit_code };
      return result;
    } finally { void done(); if (slot) await slot.release(); }
  } catch (e) { threw = true; throw e; }
  finally { probe.done({ result, threw, aborted, signal: proc?.signalCode == null ? null : String(proc.signalCode) }); }
}

const dispatch_id: ResolverHandler = async (ctx) => ({ shape: "dispatch_id", dispatch_id: str(ctx.body, "dispatch_id") ?? str(ctx.body, "impulse", "pointer", "dispatch_id") });

const shell: ResolverHandler = async (ctx) => {
  const command = pstr(ctx, "command");
  if (!command) return { error: "command is required" };
  const rawTimeout = pointerField(ctx, "timeout_sec");
  const timeoutSec = typeof rawTimeout === "number" ? rawTimeout : Number(rawTimeout);
  const execution_id = pstr(ctx, "execution_id");
  const rawCwd = pstr(ctx, "cwd");
  const sv = containShell(command, rawCwd ? resolvePath(rawCwd) : resolvePath(DEFAULT_CWD), { env: process.env, rawCwd: rawCwd ?? DEFAULT_CWD, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!sv.ok) { console.error(`[local-tools] shell ${sv.reason} (${cmdRef(command)})`); return { error: sv.reason, cwd: rawCwd ?? DEFAULT_CWD }; }
  if (!execution_id) console.log(`[local-tools] shell request WITHOUT execution_id — body keys=${JSON.stringify(Object.keys((ctx.body as object) ?? {}))} pointer keys=${JSON.stringify(Object.keys(((ctx.body as any)?.impulse?.pointer as object) ?? {}))} ${cmdRef(command)}`);
  return sh(command, rawCwd, Number.isFinite(timeoutSec) ? timeoutSec : undefined, execution_id ? { SUBSTRATE_EXECUTION_ID: execution_id } : undefined, pstr(ctx, "caller_tag")).then(r => ({ shape: "shellResult", ...r })).catch(refusedOrError);
};

const absent = (path: string): Error => Object.assign(new Error(`no such file: ${path}`), { status: 404 });
const fsRead: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), path = readPath(rawPath);
  if (!path) return { error: "path is required" };
  for (let attempt = 0; ; attempt++) {
    try { const content = await Bun.file(path).text(); return { shape: "fileContent", path, content, bytes: Buffer.byteLength(content) }; }
    catch (e) {
      const msg = (e as Error)?.message ?? "", missing = /ENOENT|no such file/i.test(msg);
      if (attempt < 5 && missing) { await new Promise((r) => setTimeout(r, 80)); continue; }
      if (missing) throw absent(rawPath ?? path);
      return { error: msg };
    }
  }
};

const fsWrite: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const content = str(ctx.body, "impulse", "pointer", "content") ?? str(ctx.body, "content");
  if (!path || content === undefined) return { error: "path and content are required" };
  try {
    const existing = Bun.file(path);
    if (await existing.exists()) {
      const prevSize = existing.size;
      if (prevSize > 1000 && content.length * 10 < prevSize) {
        const detail = `fs_write refused: ${path} exists at ${prevSize} bytes and the write would truncate it to ${content.length}. A whole-file write that discards >90% of a substantial file is corruption, not authoring — use fs_edit with a verbatim anchor.`;
        console.error(`[local-tools] ${detail}`);
        return { error: detail, path };
      }
    }
  } catch {}
  return Bun.write(path, content).then(async () => ({ shape: "fileWriteResult", path, ok: true, after: await afterOf(path) })).catch(refusedOrError);
};

const CURRENT_MAX = 800;
function inRepo(path: string): string {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) if (existsSync(join(dir, ".git"))) return relative(dir, path);
  return path;
}
const afterOf = async (path: string): Promise<string> => new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");

const fsEdit: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const old_string = str(ctx.body, "impulse", "pointer", "old_string") ?? str(ctx.body, "old_string");
  const new_string = str(ctx.body, "impulse", "pointer", "new_string") ?? str(ctx.body, "new_string");
  if (!path || !old_string || new_string === undefined) return { error: "path, old_string, and new_string are required" };
  if (old_string.length === 0) return { error: "old_string must be a non-empty verbatim anchor — an empty anchor prepends to byte 0 rather than editing", path };
  if (old_string === new_string) return { error: "old_string and new_string are identical — this op is a no-op, not an edit", path };
  const gap = await gapOf(readRows, str(ctx.body, "impulse", "pointer", "selection_ref") ?? str(ctx.body, "selection_ref")).catch(() => null);
  if (gap && !("error" in gap)) {
    const rel = inRepo(path);
    if (isGapCheckFile(rel, gap)) return { error: `${rel} is the gap's check, so it is not changed: edit the source it tests${gap.lever ? ` (${gap.lever})` : ""}`, path, refused: "gap_check" };
  }
  try {
    const text = await Bun.file(path).text();
    if (text.includes(old_string)) { await Bun.write(path, text.replace(old_string, () => new_string)); return { shape: "fileEditResult", path, ok: true, after: await afterOf(path) }; }
    const normU = (s: string): string => s.replace(/[\u2012\u2013\u2014\u2015\u2212]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u00a0/g, " ");
    const nText = normU(text), nOld = normU(old_string), oi = nText.indexOf(nOld);
    if (oi !== -1 && nOld.length > 0 && nText.indexOf(nOld, oi + 1) === -1) {
      await Bun.write(path, text.slice(0, oi) + new_string + text.slice(oi + nOld.length));
      return { shape: "fileEditResult", path, ok: true, normalized_match: true, after: await afterOf(path) };
    }
    if (new_string.trim().length > 0 && text.split(new_string).length === 2) {
      return { shape: "fileEditResult", path, ok: true, applied: false, why: "this edit is already in the file: its new_string is there and its old_string is not", after: await afterOf(path) };
    }
    const lines = text.split("\n"), firstAnchorLine = old_string.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
    let idx = firstAnchorLine ? lines.findIndex((l) => l.includes(firstAnchorLine)) : -1;
    if (idx === -1 && firstAnchorLine) {
      const toks = [...new Set(firstAnchorLine.match(/[A-Za-z_$][\w$]{3,}/g) ?? [])];
      let bestScore = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trimStart().startsWith("import ")) continue;
        let score = 0;
        for (const t of toks) if (line.includes(t)) score++;
        if (score > bestScore) { bestScore = score; idx = i; }
      }
      if (bestScore < 2) idx = -1;
    }
    if (idx === -1) return { error: `old_string not found in file. NOTHING resembling your anchor occurs in this ${lines.length}-line file — you are editing from memory, not from the file. Call fs_read on ${path} and copy an EXACT substring.`, path, class: "no_resemblance" };
    const from = Math.max(0, idx - 2), want = Math.min(lines.length, idx + old_string.split("\n").length + 2);
    let to = from + 1;
    while (to < want && JSON.stringify(lines.slice(from, to + 1).join("\n")).length <= CURRENT_MAX) to++;
    return { current: lines.slice(from, to).join("\n"), error: `old_string not found in file. current is lines ${from + 1}-${to} of ${lines.length} of ${path} as they are now, verbatim: copy old_string from it exactly, including indentation.`, path, class: "anchor_mismatch" };
  } catch (e) { return { error: (e as Error).message }; }
};

const boundedShellResolver: ResolverHandler = async (ctx) => {
  const command = str(ctx.body, "impulse", "pointer", "command") ?? str(ctx.body, "command");
  if (!command) return { error: "command is required" };
  const timeoutSec = Number((ctx.body as Record<string, unknown>)?.timeout ?? 10);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return { error: "timeout must be a positive number" };
  const cwd = runDir(str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd") ?? ((): string => { const d = join(tmpdir(), "bounded-shell"); try { if (!existsSync(dirname(d))) mkdirSync(dirname(d), { recursive: true, mode: 0o755 }); agentWritableDir(d); } catch {} return d; })());
  const rawCwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd"), sv = containShell(command, resolvePath(cwd), { env: process.env, rawCwd: rawCwd ?? cwd, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!sv.ok) { console.error(`[local-tools] bounded_shell ${sv.reason} (${cmdRef(command)})`); return { error: sv.reason, cwd }; }
  const testClass = isTestClassCommand(command), slot = testClass ? await acquireTestSlotOrWait(command.slice(0, 80)) : null;
  let done = (): Promise<void> => Promise.resolve();
  try {
    const execId = str(ctx.body, "impulse", "pointer", "execution_id") ?? str(ctx.body, "execution_id");
    if (!execId) console.log(`[local-tools] bounded_shell request WITHOUT execution_id — body keys=${JSON.stringify(Object.keys((ctx.body as object) ?? {}))} pointer keys=${JSON.stringify(Object.keys(((ctx.body as any)?.impulse?.pointer as object) ?? {}))} ${cmdRef(command)}`);
    const treesDir = walkTreesDir(process.env);
    let wtNodeEnv: Record<string, string> = {};
    if (cwd.startsWith(treesDir + "/")) {
      const seg = cwd.slice(treesDir.length + 1).split("/")[0] ?? "";
      const repoMatch = seg.match(/^([a-z0-9][a-z0-9-]*?)-[a-z0-9]+-[0-9a-f]{8}$/);
      if (repoMatch?.[1]) wtNodeEnv = runtimeNodeEnv(RUNTIME_ROOT, repoMatch[1], process.env.PATH ?? "");
    }
    const run = agentShellSpawn(["bash", "-c", groupBounded(command, timeoutSec)], agentShellEnv(process.env, { ...wtNodeEnv, ...(execId ? { SUBSTRATE_EXECUTION_ID: execId } : {}) }), tmpdir());
    done = run.done;
    const { stdout, stderr, exit_code } = await runBounded(run.argv, { cwd, env: run.env, stepMs: (timeoutSec + 5) * 1000 });
    return { shape: "boundedShellResult", command, cwd, exit_code, stdout, stderr };
  } finally { void done(); if (slot) await slot.release(); }
};

const scriptRun: ResolverHandler = async (ctx) => {
  const b = ctx.body as Record<string, unknown> | undefined;
  const pointer = ((b?.impulse as Record<string, unknown> | undefined)?.pointer ?? b ?? {}) as Record<string, unknown>;
  return runAllowlistedScript(pointer).catch((e) => ({ error: `script runner failed: ${(e as Error)?.name ?? "error"}` }));
};

const gitStatus: ResolverHandler = async (ctx) => {
  const cwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  return sh("git status --porcelain", cwd).then(r => ({ shape: "gitStatus", ...(cwd ? { cwd } : {}), ...r }))
    .catch(refusedOrError);
};

const gitDiff: ResolverHandler = async (ctx) => {
  const cwd = pstr(ctx, "cwd");
  if (cwd) {
    runDir(cwd);
    const resolved = resolvePath(DEFAULT_CWD, cwd);
    const isWalkClone = cloneOf({ cwd: resolved }, process.env) !== null;
    const made = await madeClone(resolved);
    if (!("error" in made)) {
      const gap = throwIfTransient(await checkRefOf(readRows, pstr(ctx, "selection_ref")).catch((e) => ({ error: String(e) })));
      return diffMade(made, gap).then(throwIfTransient).catch(refusedOrError);
    }
    if (isWalkClone) return throwIfTransient(made);
  }
  const staged = (ctx.body as Record<string, unknown>)?.staged === true;
  return sh(staged ? "git diff --staged" : "git diff", cwd).then(r => ({ shape: "gitDiff", ...(cwd ? { cwd } : {}), ...r })).catch(refusedOrError);
};

const gitCommit: ResolverHandler = async (ctx) => {
  const message = pstr(ctx, "message");
  if (!message) return { error: "message is required" };
  const cwd = pstr(ctx, "cwd");
  if (cwd) runDir(cwd);
  const cv = containWrite(resolvePath(DEFAULT_CWD, cwd ?? "."), { env: process.env, raw: cwd ?? DEFAULT_CWD });
  if (!cv.ok) {
    const reason = cv.zone && cv.zone !== "secret" ? `${WRITE_CONTAINMENT_ERROR}: git_commit is not grantable in a protected zone (${cv.zone}: ${cv.real}); commits there are made only by the lane's own landing, never through this tool` : cv.reason;
    console.error(`[local-tools] git_commit ${reason}`);
    return { error: reason, cwd: cwd ?? DEFAULT_CWD };
  }
  const id = pstr(ctx, "execution_id");
  return commitInClone(resolvePath(DEFAULT_CWD, cwd ?? "."), message, id ? { SUBSTRATE_EXECUTION_ID: id } : undefined, (c) => madeClone(c)).then(throwIfTransient).catch(refusedOrError);
};

const pointerOf = (ctx: { body?: unknown }): Record<string, unknown> => {
  const b = (ctx.body ?? {}) as Record<string, unknown>, p = (b.impulse as { pointer?: Record<string, unknown> } | undefined)?.pointer;
  return { ...b, ...(typeof p === "object" && p !== null ? p : {}) };
};
const walkTreesReclaim: ResolverHandler = async (ctx) => reclaimWalkTrees(process.env, undefined, 5_000, pointerOf(ctx).prune_closed === true).catch(refusedOrError);
const walkFailureDetect: ResolverHandler = async () => detect().catch(refusedOrError);
const traceCompileResolver: ResolverHandler = async (ctx) => traceCompile(pointerOf(ctx)).catch(refusedOrError);
const posteriorDriftResolver: ResolverHandler = async (ctx) => posteriorDriftCheck(pointerOf(ctx)).catch(refusedOrError);

const gitLand: ResolverHandler = async (ctx) => {
  const cwd = pstr(ctx, "cwd");
  if (!cwd) return { error: "cwd is required" };
  runDir(cwd);
  const callId = pstr(ctx, "call_id");
  const out = await landClone(resolvePath(DEFAULT_CWD, cwd), { find: (c) => madeClone(c) }).then(throwIfTransient).catch(refusedOrError);
  if (callId && out && typeof out === "object" && "shape" in out && out.shape === "gitLand") return { ...out, call_id: callId };
  return out;
};

const gapRecheck: ResolverHandler = async (ctx) => {
  const callId = pstr(ctx, "call_id");
  if (!callId) return { error: "call_id is required" };
  return recheckGap(callId, pstr(ctx, "selection_ref")).then(throwIfTransient).catch(refusedOrError);
};

export const gapCheckVia = (opts: Parameters<typeof gapCheckAt>[1] = {}): ResolverHandler => async (ctx) => {
  const p = pointerOf(ctx);
  return gapCheckAt({ repo: String(p.repo ?? ""), ref: String(p.ref ?? ""), branch: String(p.branch ?? ""),
    test_file: String(p.test_file ?? ""), only_tests: (Array.isArray(p.only_tests) ? p.only_tests : []) as string[] }, opts).catch(refusedOrError);
};
const gapCheck = gapCheckVia();

const gitWorktree: ResolverHandler = async (ctx) => {
  const repo = pstr(ctx, "repo");
  const fromCwd = pstr(ctx, "from_cwd");
  return repo ? makeWorktree(repo, process.env, fromCwd || undefined).catch(refusedOrError) : { error: "repo is required" };
};

function lineNumber(text: string, idx: number): number {
  let n = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const codeSearch: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath), pattern = str(ctx.body, "impulse", "pointer", "pattern") ?? str(ctx.body, "pattern");
  const flags = str(ctx.body, "impulse", "pointer", "flags") ?? str(ctx.body, "flags") ?? "g";
  const limit = Number((ctx.body as Record<string, unknown>)?.limit ?? 50);
  if (!path || !pattern) return { error: "path and pattern are required" };
  try {
    const text = await Bun.file(path).text(), lines = text.split("\n");
    const re = new RegExp(pattern, flags.includes("g") ? flags : flags + "g");
    const matches: Array<{ line: number; col: number; capture: string; line_text: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null && matches.length < limit) {
      const ln = lineNumber(text, m.index);
      matches.push({ line: ln, col: m.index - text.lastIndexOf("\n", m.index - 1), capture: m[0], line_text: lines[ln - 1] ?? "" });
      if (m.index === re.lastIndex) re.lastIndex++;
    }
    let line_count = 0;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) line_count++;
    return { shape: "codeSearchResult", path, pattern, total_lines: lines.length, line_count, match_count: matches.length, matches };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeFindFunction: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), path = readPath(rawPath), name = pstr(ctx, "name");
  if (!path || !name) return { error: "path and name are required" };
  try {
    const lines = (await Bun.file(path).text()).split("\n"), esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:function|=\\s*function|=\\s*\\(|=\\s*async\\s*\\(|async\\s+function)\\s*\\*?\\s*${esc}\\b|\\b${esc}\\s*\\(|\\b${esc}\\s*[:=]`);
    const directRe = new RegExp(`(?:^|\\s)(?:function|async\\s+function|const|let|var|export\\s+(?:async\\s+)?function|export\\s+const|export\\s+default\\s+(?:async\\s+)?function)\\s+${esc}\\b`);
    const startLine = lines.findIndex((ln) => directRe.test(ln) || re.test(ln)) + 1;
    if (startLine === 0) return { shape: "codeFindFunctionResult", path, name, found: false };
    let depth = 0, endLine = startLine, started = false;
    for (let i = startLine - 1; i < lines.length; i++) {
      for (const ch of lines[i]!) { if (ch === "{") { depth++; started = true; } else if (ch === "}") { depth--; if (started && depth === 0) break; } }
      if (started && depth === 0) { endLine = i + 1; break; }
    }
    return { shape: "codeFindFunctionResult", path, name, found: true, start_line: startLine, end_line: endLine, signature: (lines[startLine - 1] ?? "").trim() };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeFindImport: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), path = readPath(rawPath), moduleName = pstr(ctx, "module");
  if (!path || !moduleName) return { error: "path and module are required" };
  try {
    const lines = (await Bun.file(path).text()).split("\n"), esc = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reImport = new RegExp(`^\\s*import\\s+(?:type\\s+)?(.+?)\\s+from\\s+["']${esc}["']`);
    const reSide = new RegExp(`^\\s*import\\s+["']${esc}["']`), reReq = new RegExp(`require\\(\\s*["']${esc}["']\\s*\\)`);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!, mi = ln.match(reImport);
      if (mi) return { shape: "codeFindImportResult", path, module: moduleName, found: true, line: i + 1, statement: ln, specifiers: mi[1]?.trim() };
      if (reSide.test(ln) || reReq.test(ln)) return { shape: "codeFindImportResult", path, module: moduleName, found: true, line: i + 1, statement: ln, specifiers: null };
    }
    return { shape: "codeFindImportResult", path, module: moduleName, found: false };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeInsertAfterLine: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path, p = pointerOf(ctx), afterLine = Number(p.after_line ?? 0), text = pstr(ctx, "text");
  if (!path || text === undefined || !Number.isFinite(afterLine) || afterLine < 0) return { error: "path, after_line, and text are required" };
  try {
    const lines = (await Bun.file(path).text()).split("\n");
    if (afterLine > lines.length) return { error: `after_line ${afterLine} exceeds file length ${lines.length}` };
    const added = text.split("\n"); lines.splice(afterLine, 0, ...added);
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeInsertResult", path, after_line: afterLine, lines_added: added.length, new_total_lines: lines.length, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeReplaceLines: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path, p = pointerOf(ctx), startLine = Number(p.start_line ?? 0), endLine = Number(p.end_line ?? 0), text = pstr(ctx, "text");
  if (!path || text === undefined || startLine < 1 || endLine < startLine) return { error: "path, start_line, end_line, and text are required (1-indexed, end >= start)" };
  try {
    const lines = (await Bun.file(path).text()).split("\n");
    if (endLine > lines.length) return { error: `end_line ${endLine} exceeds file length ${lines.length}` };
    const removed = lines.splice(startLine - 1, endLine - startLine + 1, ...text.split("\n"));
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeReplaceResult", path, start_line: startLine, end_line: endLine, lines_removed: removed.length, new_total_lines: lines.length, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeAddImport: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path, moduleName = pstr(ctx, "module"), specifier = pstr(ctx, "specifier");
  if (!path || !moduleName || !specifier) return { error: "path, module, and specifier are required" };
  try {
    const lines = (await Bun.file(path).text()).split("\n"), esc = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importRe = new RegExp(`^\\s*import\\s+(.+?)\\s+from\\s+["']${esc}["']`);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(importRe);
      if (!m) continue;
      const existing = (m[1] ?? "").trim();
      if (existing.includes(specifier.replace(/[{}\s]/g, ""))) return { shape: "codeAddImportResult", path, module: moduleName, action: "already_present", line: i + 1, after: await afterOf(path) };
      if (existing.startsWith("{") && existing.endsWith("}") && specifier.startsWith("{") && specifier.endsWith("}")) {
        lines[i] = lines[i]!.replace(existing, `{ ${existing.slice(1, -1).trim().replace(/,?\s*$/, "")}, ${specifier.slice(1, -1).trim()} }`);
        await Bun.write(path, lines.join("\n"));
        return { shape: "codeAddImportResult", path, module: moduleName, action: "merged_specifier", line: i + 1, after: await afterOf(path) };
      }
    }
    let lastImport = -1;
    for (let i = 0; i < lines.length; i++) if (/^\s*import\s/.test(lines[i] ?? "")) lastImport = i;
    const stmt = `import ${specifier} from "${moduleName}";`;
    if (lastImport === -1) {
      let at = 0;
      while (at < lines.length && (lines[at]?.startsWith("//") || lines[at]?.startsWith("#!") || lines[at]?.trim() === "")) at++;
      lines.splice(at, 0, stmt);
    } else lines.splice(lastImport + 1, 0, stmt);
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeAddImportResult", path, module: moduleName, action: "added", line: lastImport + 2, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeVerifyTypecheck: ResolverHandler = async (ctx) => {
  const cwd = pstr(ctx, "cwd"), script = pstr(ctx, "script") ?? "typecheck", bunCmd = pstr(ctx, "bun_cmd") ?? "bun";
  if (!cwd) return { error: "cwd is required" };
  try {
    const resolvedCwd = resolvePath(DEFAULT_CWD, cwd);
    const made = await madeClone(resolvedCwd).catch((e) => ({ error: String(e) }));
    if (made && !("error" in made)) linkRuntimeNodeModules(RUNTIME_ROOT, made.repo, resolvedCwd);
    const r = await sh(`${bunCmd} run ${script}`, cwd), combined = `${r.stdout}\n${r.stderr}`, tail = combined.slice(-8192);
    const errorLines = tail.split("\n").filter((l) => /error TS\d+:/.test(l)).slice(0, 20);
    const against = await errorsAgainstBase(combined, made, bunCmd, script, (c, d) => sh(c, d));
    return { shape: "codeTypecheckResult", cwd, script, exit_code: r.exit_code, ok: r.exit_code === 0, error_count: errorLines.length, error_lines: errorLines, ...against, output_tail: tail.slice(-1500) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeReadLines: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path"), path = readPath(rawPath);
  const p = pointerOf(ctx), startLine = Number(p.start_line ?? 0), endLineRaw = Number(p.end_line ?? 0);
  if (!path || startLine < 1 || endLineRaw < startLine) return { error: "path, start_line, end_line are required (1-indexed, end >= start)" };
  try {
    const lines = (await Bun.file(path).text()).split("\n");
    if (startLine > lines.length) return { error: `start_line ${startLine} exceeds file length ${lines.length}` };
    const endLine = Math.min(endLineRaw, lines.length), slice = lines.slice(startLine - 1, endLine);
    return { shape: "codeReadResult", path, start_line: startLine, end_line: endLine, total_lines: lines.length, content: slice.join("\n"), numbered: slice.map((l, i) => `${startLine + i}: ${l}`).join("\n") };
  } catch (e) { return { error: (e as Error).message }; }
};

const webSearch: ResolverHandler = async (ctx) => {
  const p = pointerOf(ctx);
  const query = ["query", "q", "search_query", "search", "text", "question", "goal"].map((k) => p[k]).find((v): v is string => typeof v === "string");
  if (!query) return { error: "query is required" };
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return { error: "OPENROUTER_API_KEY not configured" };
  const maxResults = Math.min(Number(p.max_results ?? 5) || 5, 10);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: process.env.WEB_SEARCH_MODEL ?? "openai/gpt-4o-mini", plugins: [{ id: "web", max_results: maxResults }], messages: [{ role: "user", content: query }], max_tokens: 100 }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json() as { choices?: Array<{ message?: { annotations?: Array<{ url_citation?: { title?: string; url?: string; content?: string } }> } }>; error?: { message?: string } };
    if (data.error) return { error: `openrouter: ${data.error.message ?? "unknown"}` };
    let budget = 8192;
    const results = (data.choices?.[0]?.message?.annotations ?? []).slice(0, maxResults).map((a) => {
      const snippet = (a.url_citation?.content ?? "").replace(/<[^>]*>/g, "").slice(0, Math.max(0, Math.min(500, budget)));
      budget -= snippet.length;
      return { title: a.url_citation?.title ?? "", url: a.url_citation?.url ?? "", snippet };
    });
    return { shape: "webSearchResult", query, results, retrieved_at: new Date().toISOString(), provider: "openrouter-web-plugin" };
  } catch (e) { return { error: (e as Error).message }; }
};

export const resolvers = new Map<string, ResolverHandler>([
  ["dispatch_id", dispatch_id],
  ["shell", shell], ["bash", shell],
  ["fs_read", fsRead], ["fs_write", fsWrite], ["fs_edit", fsEdit],
  ["bounded_shell", boundedShellResolver],
  ["git_status", gitStatus], ["git_diff", gitDiff], ["git_commit", gitCommit], ["git_worktree", gitWorktree], ["git_land", gitLand], ["gap_check", gapCheck], ["gap_recheck", gapRecheck],
  ["walk_trees_reclaim", walkTreesReclaim],
  ["walk_failure_detect", walkFailureDetect],
  ["trace_compile", traceCompileResolver],
  ["posterior_drift_check", posteriorDriftResolver],
  ["code_search", codeSearch],
  ["code_find_function", codeFindFunction],
  ["code_find_import", codeFindImport],
  ["code_insert_after_line", codeInsertAfterLine],
  ["code_replace_lines", codeReplaceLines],
  ["code_read_lines", codeReadLines],
  ["code_add_import", codeAddImport],
  ["code_verify_typecheck", codeVerifyTypecheck],
  ["web_search", webSearch],
  ["webSearchResult", webSearch],
  ["shellResult", shell], ["fileContent", fsRead], ["fileWriteResult", fsWrite],
  ["fileEditResult", fsEdit], ["gitStatus", gitStatus], ["gitDiff", gitDiff],
  ["gitCommitResult", gitCommit], ["codeSearchResult", codeSearch],
  ["codeFindFunctionResult", codeFindFunction], ["codeFindImportResult", codeFindImport],
  ["codeInsertResult", codeInsertAfterLine], ["codeReplaceResult", codeReplaceLines],
  ["codeReadResult", codeReadLines], ["codeAddImportResult", codeAddImport],
  ["codeTypecheckResult", codeVerifyTypecheck],
  ["scriptRunResult", scriptRun],
]);

export const wrapped = (handler: ResolverHandler): ResolverHandler =>
  async (ctx) => {
    const body = ctx.body as Record<string, unknown> | undefined;
    const clone = cloneOf((body?.impulse as { pointer?: unknown } | undefined)?.pointer ?? body, process.env);
    const why = clone === null ? null : await behind(clone, process.env).catch(() => null);
    if (why !== null && typeof why === "object") return { ...why, error: `${why.clone_unread.cwd} could not be read` };
    const done = await handler(ctx);
    const edited = editedClone(done, process.env);
    const out = edited === null ? done : { ...(done as Record<string, unknown>), cwd: edited };
    if (why === null || typeof out !== "object" || out === null) return out;
    return { clone_behind: why, ...out };
  };
for (const [name, handler] of resolvers) if (wrapsClone(name)) resolvers.set(name, wrapped(handler));

const runtime = new ExecutionRuntime({
  attachedVessels: [{ id: VESSEL_ID, kind: "local-tools" as never, resolverIds: Array.from(resolvers.keys()) }],
});

export const RESOLVE_TIMEOUT_MS = 2147483647;

if (import.meta.main) {
  await new VesselDaemon({
    port: PORT,
    resolveTimeoutMs: RESOLVE_TIMEOUT_MS,
    vesselId: VESSEL_ID,
    vesselName: "Local Tools Vessel",
    shapes: [
      "shellResult", "fileContent", "fileWriteResult", "fileEditResult", "gitStatus", "gitDiff", "gitCommitResult",
      "gitWorktree", "gitLand", "gapObservation", "walkTreesReclaim", "walkFailureReport", "traceCompileResult", "posteriorDriftReport", "boundedShellResult",
      "codeSearchResult", "codeFindFunctionResult", "codeFindImportResult", "codeInsertResult", "codeReplaceResult", "codeReadResult", "codeAddImportResult", "codeTypecheckResult", "webSearchResult", "scriptRunResult",
      "shell", "bash", "bounded_shell", "fs_read", "fs_write", "fs_edit",
      "git_status", "git_diff", "git_commit", "git_worktree", "git_land", "gap_recheck", "walk_trees_reclaim", "walk_failure_detect", "trace_compile", "posterior_drift_check", "gap_check",
      "code_search", "code_find_function", "code_find_import", "code_insert_after_line", "code_replace_lines", "code_read_lines", "code_add_import", "code_verify_typecheck", "web_search",
    ],
    executor: new ActivityExecutor(runtime),
    resolvers,
    discoveryEndpoint: DISCOVERY,
    apiKey: API_KEY || undefined,
    version: "0.1.0",
    enforceCompositionChain: false,
    systemVessel: true,
    shapeDescriptions: SHAPE_DESCRIPTIONS,
    shapeInputs: SHAPE_INPUTS,
    shapeAnswers: SHAPE_ANSWERS,
    shapeConsumes: SHAPE_CONSUMES,
  }).start();

  console.log(`[local-tools-vessel] listening on http://127.0.0.1:${PORT}`);
}

const GC_INTERVAL_MS = parseInt(process.env.LOCAL_TOOLS_GC_INTERVAL_MS ?? "30000", 10);
setInterval(() => {
  const gc = (globalThis as unknown as { Bun?: { gc?: (force: boolean) => number } }).Bun?.gc;
  if (typeof gc === "function") {
    try { console.log(`[gc-tick] vessel=local-tools-vessel freed=${gc(true)}B rss_after=${(process.memoryUsage().rss / 1024 / 1024).toFixed(1)}MB`); } catch {}
  }
}, GC_INTERVAL_MS).unref();
