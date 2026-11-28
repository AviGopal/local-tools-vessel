/**
 * NOTE: All resolvers in this vessel are deterministic.
 * Health endpoint: GET /health returns service status.
 * local-tools-vessel — deterministic shell/file/git resolver vessel.
 * Maintained by the substrate loop.

 *
 * Spec: openspec/changes/2026-05-23-substrate-explicit-vessels Phase 1, task 1.1.
 * Port: 8230  |  Discovery: http://127.0.0.1:8100
 * Shapes: shellResult, fileContent, fileWriteResult, fileEditResult,
 *         gitStatus, gitDiff, gitCommitResult, scriptRunResult
 * Runtime: Bun.
 */

import { ActivityExecutor, ExecutionRuntime, VesselDaemon } from "@avigopal/ias-executor-ts";
import type { ResolverHandler } from "@avigopal/ias-executor-ts";
import { acquireTestSlotOrWait, isTestClassCommand } from "./test-exec-slots.js";
import { agentShellEnv } from "./agent-shell-env.js";
import { agentShellSpawn, agentWritableDir } from "./shell-privilege.js";
import { SHAPE_ANSWERS, SHAPE_CONSUMES, SHAPE_DESCRIPTIONS, SHAPE_INPUTS, WRITE_IN_CLONE, wrapsClone } from "./shape-inputs.js";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { existsSync } from "node:fs";
import { configuredToolRoots, OUTSIDE_ROOTS_ERROR, toolPathWithin } from "./tool-roots.js";
import { containWrite, WRITE_CONTAINMENT_ERROR, WRITE_GRANT_FIELD } from "./write-containment.js";
import { containShell } from "./shell-containment.js";
import { runAllowlistedScript } from "./script-runner.js";
import { commitInClone } from "./git-commit.js";
import { makeWorktree } from "./git-worktree.js";
import { reclaimWalkTrees } from "./walk-trees-reclaim.js";
import { detect } from "./walk-failure-detect.js";
import { diffMade, gapCheckAt, gapOf, isGapCheckFile, landClone, recheckGap } from "./git-land.js";
import { madeClone, readRows } from "./walk-rows.js";
import { behind, cloneOf, editedClone } from "./clone-freshness.js";
import { cmdRef, openShProbe } from "./sh-instrument.js";
import { errorsAgainstBase } from "./typecheck-base.js";
import { runBounded } from "./bounded-run.js";

const PORT = Number(process.env.PORT ?? 8230);
const VESSEL_ID = "local-tools-vessel";
const DISCOVERY = process.env.DISCOVERY_ENDPOINT ?? "http://127.0.0.1:8100";
const API_KEY = process.env.METABOB_API_KEY ?? "";
const DEFAULT_CWD = process.env.WORKSPACE_ROOT ?? "/workspace";
const RUNTIME_ROOT = process.env.MITOSIS_RUNTIME_DIR ?? "/vessels";
// Walk resolvers pass repo-relative "repos/<vessel>/..." paths; map them to the live runtime
// tree so an edit hits the CANONICAL file, not a shadow tree created under cwd. feature_compose
// passes absolute /vessels/... paths (already mapped) which pass through unchanged. PREFIX-keyed
// (never existsSync) so a stray shadow stub can never shadow the canonical file. Without this,
// every walk-routed vessel edit ENOENTs (or silently corrupts a /vessels/local-tools-vessel/repos
// shadow tree), flooring the entire "walk edits a vessel" class.
export function mapPath(p: string | undefined): string | undefined {
  if (!p) return p;
  if (p.startsWith("repos/")) {
    const target = `${RUNTIME_ROOT}/${p.slice("repos/".length)}`;
    // Enforce tool-root confinement here too: callers that use mapPath directly
    // (skipping toolPath/toolPathWithin) must still be contained.
    const confined = toolPathWithin(target, TOOL_ROOTS);
    if (confined === null) throw new Error(OUTSIDE_ROOTS_ERROR);
    return confined ?? target;
  }
  // ANCHOR RELATIVE PATHS TO THE WORKSPACE, NOT THIS PROCESS'S CWD (2026-08-09).
  //
  // This vessel runs with WorkingDirectory=/vessels/local-tools-vessel, which contains
  // this vessel and nothing else. So a bare relative path fell through unchanged and
  // resolved inside the tool vessel's own directory — a tree that holds none of the
  // source anyone asks about. Every such read failed ENOENT no matter how reasonable
  // the request.
  //
  // The damage is not the failed read, it is what the failure teaches the caller. A
  // walk investigating slow deletes was handed real search tools and told to ground its
  // answer; it issued 4 reads, then 13 on retry, got ENOENT for all of them, and filled
  // the void by inventing filenames — 'trace_store_schema.sql',
  // 'trace_store_deletion_logic.py' (a .py in an all-TypeScript fleet) — and finally
  // passed './find . -name "*execution*"' as a PATH. It knew it had to search and had
  // no way to succeed. That is confabulation caused by information starvation, and the
  // starvation was this function.
  //
  // sh() has always defaulted to DEFAULT_CWD, so shell commands ran in /workspace while
  // file reads ran in /vessels/local-tools-vessel. Same vessel, same request, two
  // different roots. This removes the asymmetry rather than adding a special case.
  //
  // Absolute paths are untouched, and the repos/ rewrite above still wins, so callers
  // that already work are unaffected.
  if (!p.startsWith("/")) {
    const target = `${DEFAULT_CWD}/${p}`;
    const confined = toolPathWithin(target, TOOL_ROOTS);
    if (confined === null) throw new Error(OUTSIDE_ROOTS_ERROR);
    return confined ?? target;
  }
  const confined = toolPathWithin(p, TOOL_ROOTS);
  if (confined === null) throw new Error(OUTSIDE_ROOTS_ERROR);
  return confined ?? p;
}

// The in-process file tools run inside this process, which holds the fleet's
// credentials, so they touch only paths whose fully resolved location (symlinks
// followed) lies under a tool root (tool-roots.ts). A path outside is refused
// before any read or write: an absolute path used to pass straight through, so
// fs_read could return /etc/substrate/env or /proc/self/environ to the caller.
const TOOL_ROOTS = configuredToolRoots(process.env, tmpdir());

/** mapPath, then confinement: undefined when no path was given, null when refused. */
const toolPath = (raw: string | undefined): string | undefined | null => toolPathWithin(mapPath(raw), TOOL_ROOTS);

// WRITERS ALSO PASS WRITE CONTAINMENT (write-containment.ts). Confinement above
// answers "may this vessel touch the path at all", and the live super-repo clone
// passes it, because reads need it: WORKSPACE_ROOT is the clone, and a relative
// path is anchored there. So a walk's fs_edit of "scripts/substrate/
// substrate-pull-sync.sh" wrote the live clone's working tree, and pull-sync
// installed it (10-01, node 1). Every handler that writes a file at `path` —
// fs_write, fs_edit, code_insert_after_line, code_replace_lines, code_add_import —
// resolves its target here: the live super-repo clone is never written by a tool,
// and vessel runtime/clone/compose trees only with the lane's write grant.
// Every refusal names where a write can land (WRITE_IN_CLONE), the remedy the caller acts on.
// Refusals keep the structured {error} channel (HTTP 200), not a throw.
function pointerField(ctx: { body: unknown }, key: string): unknown {
  const b = ctx.body as Record<string, any> | undefined;
  return b?.impulse?.pointer?.[key] ?? b?.[key];
}
export function writePath(ctx: { body: unknown }, rawPath: string | undefined): { path: string | undefined } | { refused: string } {
  let path: string | undefined | null;
  try { path = toolPath(rawPath); } catch (e) { return { refused: `${(e as Error).message}: ${rawPath}; ${WRITE_IN_CLONE}` }; }
  if (path === null) return { refused: `${OUTSIDE_ROOTS_ERROR}: ${rawPath}; ${WRITE_IN_CLONE}` };
  if (!path) return { path: undefined };
  const v = containWrite(path, { env: process.env, raw: rawPath, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!v.ok) {
    console.error(`[local-tools] ${v.reason} (requested ${JSON.stringify(rawPath)})`);
    return { refused: `${v.reason}; ${WRITE_IN_CLONE}` };
  }
  return { path };
}

// ── helpers ──────────────────────────────────────────────────────────────────

function str(o: unknown, ...keys: string[]): string | undefined {
  let v: unknown = o;
  for (const k of keys) { v = (typeof v === "object" && v !== null) ? (v as Record<string,unknown>)[k] : undefined; }
  return typeof v === "string" ? v : undefined;
}

/**
 * Wrap a command so a timeout kills the WHOLE PIPELINE, not just the shell.
 *
 * THE OBSERVED FAILURE (2026-08-12). Both spawn sites bounded the command with a
 * timeout on `Bun.spawn`, which signals only the DIRECT CHILD — bash. A command
 * like `find / -type f | xargs grep -l <term>` has bash spawn `find` and `xargs`
 * as separate processes; killing bash orphans them, and they keep running with no
 * parent and no timer. Measured: a 10-second bound produced a `find /` and its
 * `xargs grep` still alive after 5.5 HOURS, alongside three more from earlier
 * runs. They walk the entire container including a 17 GB database directory, so
 * they evict the store's 4 GiB block cache continuously and force it to re-read
 * from disk — the origin of hundreds of GB of block I/O and a load average in the
 * 40s. Every compose that drafts a filesystem scan adds another immortal one.
 *
 * The reader compounds it: the caller awaits stdout to EOF, and orphans holding
 * the pipe open mean that read can never finish either.
 *
 * `set -m` turns on job control, so the backgrounded subshell becomes a process
 * GROUP leader; `kill -9 -$pid` then signals the whole group, taking the pipeline
 * with it. The watchdog is cancelled on normal completion so a fast command pays
 * nothing, and the subshell's real exit status is preserved.
 *
 * SECOND OBSERVED FAILURE (2026-08-30): measured 14 orphaned `timeout 240 bun
 * test ...` processes alive at once (ppid=1, i.e. their direct parent had
 * already died) while a concurrency governor keyed to bash's own lifetime
 * believed only 2 were running — the governor released its slot the moment
 * bash exited, not when the real work finished.
 *
 * THE EXACT ESCAPE MECHANISM IS NOT PINNED DOWN. My first theory — that GNU
 * `timeout` moves itself into a new process group, defeating the group kill —
 * is WRONG: `pgrp == own pid` for a backgrounded job's leader is normal `set
 * -m` job-control behavior, not evidence of escape, and it is exactly the
 * group `kill -9 -$__cpid` targets. Controlled repros (`timeout`+`sh -c
 * sleep`, `timeout`+`bun -e`, `timeout`+ a single-file `bun test`) all died
 * correctly to the group kill — none reproduced the live failure. The
 * surviving hypothesis is something specific to a REAL multi-file `bun test`
 * run's own internal worker-process handling (possibly a worker that does
 * escape its group, or a child that outlives its own parent's death by
 * enough margin to matter), but this has not been confirmed.
 *
 * The fix below does not depend on knowing which: walk /proc for $__cpid's
 * full descendant tree (no `ps` in this container) and kill each pid
 * directly, which works regardless of what process group any descendant has
 * moved itself into, or how many levels of parent-death a survivor is
 * removed from bash. The original group kill stays as a backstop. Proven to
 * kill a real nested process tree end-to-end (see group-bounded.test.ts);
 * live remeasurement after deploy showed the previously-orphaned population
 * drop from 14+ to near-zero and Tctl come off its prior flat ~100C ceiling
 * for the first time all session — though the first few minutes after any
 * restart also cgroup-kills the existing population regardless of this fix,
 * so that alone is not proof of a durable steady-state improvement.
 */
export function groupBounded(command: string, timeoutSec: number): string {
  // NO JOB NOTICES (user ruling 2026-10-20). `set -m` also makes bash print job bookkeeping
  // on ITS stderr ("[1]-  Exit 3  ( <command> )", "line N: PID Killed  ( <command> )"),
  // which echoed the command text, and any token in it, back in every shellResult. The body
  // runs in a brace group whose stderr is /dev/null with the real stderr kept on fd 3; the
  // job gets fd 3 back as its stderr (and closes 3), the watchdog closes 3 too, since its
  // orphaned sleep would otherwise hold the stderr pipe open for the full bound. A group is
  // parsed before its redirections apply, so a syntax error in the command still reaches the
  // caller. Process groups are set at fork by `set -m`, untouched here, so the kill below is
  // unchanged. Redirecting after the spawn instead raced: a fast job's notice could print first.
  //
  // NO ORPHANED SLEEP. The watchdog is a job of its own, so it is its own process group, and
  // its `sleep` shares that group. Signalling only the subshell's pid on a normal exit left
  // the sleep reparented and alive for the full bound, one per call (up to 720 s per verify).
  // A normal exit now signals the watchdog's whole GROUP. Once its sleep has run out the
  // watchdog ignores TERM, so a job that dies at the bound cannot cut the kill short before
  // the group backstop below lands: bash's wait returns as soon as the job leader is killed,
  // which is before that backstop.
  return [
    "set -m",
    "{",
    `( ${command} ) 2>&3 3>&- &`,
    "__cpid=$!",
    "__killtree() {",
    "  local __t=\"$1\"",
    "  local __d",
    "  for __d in /proc/[0-9]*; do",
    "    __d=${__d#/proc/}",
    "    if [ \"$(awk '{print $4}' \"/proc/$__d/stat\" 2>/dev/null)\" = \"$__t\" ]; then",
    "      __killtree \"$__d\"",
    "    fi",
    "  done",
    "  kill -9 \"$__t\" 2>/dev/null",
    "}",
    `( sleep ${timeoutSec}; trap '' TERM; kill -0 $__cpid && __killtree $__cpid; kill -9 -$__cpid 2>/dev/null ) >/dev/null 2>&1 3>&- &`,
    "__wpid=$!",
    "wait $__cpid; __rc=$?",
    "kill -TERM -$__wpid 2>/dev/null",
    "exit $__rc",
    "} 3>&2 2>/dev/null",
  ].join("\n");
}

// The directory a command runs in. A relative one is the workspace's, as every tool path is, never this vessel's own;
// one that does not exist is named, because Bun reports a spawn in a missing directory as a missing setpriv, which
// sent the walk to repeat the same call (a git_status in "repos/walk-vessel" failed five times so).
// The request's own fault, answered with 422 (the resolver server passes a thrown 4xx status through), so the walk's
// credit can tell it from an outage; a handler that turns its errors into a 200 body passes these through instead.
const refusal = (message: string): Error => Object.assign(new Error(message), { status: 422 });
const refusedOrError = (e: unknown): { error: string } => {
  if (typeof (e as { status?: unknown } | null)?.status === "number") throw e;
  return { error: (e as Error).message };
};

// A path the tools may not touch is the request's fault too, as a missing directory is: a path outside the tool roots,
// or a write containment refuses. Answered 422 so the move that sent it is debited, not left at a 200 nothing counts.
// One refusal is the node's, not the request's: containment fails closed while the autonomy scope cannot be read, and
// that keeps the {error} body, so an unreadable scope never lowers a move.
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
  // The shell resolver spawns bash WITHOUT inheriting an env, so `bun` (only at
  // /root/.bun/bin/bun) wasn't on PATH → `bun run typecheck` exited 127 →
  // every code-class feature_compose returned UNFAVORABLE and nothing landed.
  // Pass an explicit env that prepends bun's dir to PATH (robust to either set).
  // The env is an ALLOWLIST (agent-shell-env.ts): an agent-issued command must not
  // inherit this vessel's credentials, which systemd loads from the env file.
  // The shell watchdog fires at requestTimeoutSec and kills the process GROUP;
  // the AbortSignal stays as a backstop a few seconds LATER, so the in-shell kill
  // wins and gets to clean up its own pipeline first.
  // CALLER-SPECIFIABLE, because a fixed 30s made one caller structurally unable to succeed.
  //
  // feature_compose's verify runs install -> resolve -> `bun run typecheck` -> shape-dispatch ->
  // `timeout 240 bun test` in ONE shell call. That pipeline budgets 240s for the test step alone,
  // so a 30s group kill fired mid-typecheck EVERY time: the TC_EXIT marker was never echoed,
  // tcExit came back null, and the gate graded the draft UNFAVORABLE and rolled it back. Measured
  // on two consecutive composes (route-edit-e0cfd390, route-edit-d71ecda6) whose edits had all
  // applied cleanly and whose patches were independently proven correct (tsc --noEmit exit 0).
  // Every code-class compose failed verification for this reason, not for anything in the draft.
  //
  // Default stays 30s so ordinary shell calls are unchanged; a caller that knows its pipeline is
  // long asks for more, bounded by MAX so a bad value cannot wedge the vessel indefinitely.
  const MAX_TIMEOUT_SEC = 900;
  const requested = typeof timeoutSec === "number" && Number.isFinite(timeoutSec) && timeoutSec > 0
    ? Math.min(Math.floor(timeoutSec), MAX_TIMEOUT_SEC)
    : 30;
  const requestTimeoutSec = requested;
  // Cross-process concurrency governor for the CPU-heavy test/typecheck class only
  // (see test-exec-slots.ts). Measured 2026-08-30: this vessel had no bound on how
  // many `bun test`/`bun run typecheck` commands could run at once, independent of
  // and in addition to development-vessel's own compose-lane cap, and that was the
  // dominant driver of a sustained near-throttle thermal condition (Tctl ~100C).
  // Ordinary commands (git, ls, cat, curl) skip this entirely — only the expensive
  // class waits for a slot, and even that wait is bounded and fails open.
  const testClass = isTestClassCommand(cmd);
  // OBSERVE-ONLY: a `[sh-instrument]` start line at spawn and an end line on return or throw,
  // paired by call_id (sh-instrument.ts), so a hung call shows as a start with no end.
  // A 720 s verify came back empty at ~300 s while a bare 320 s call did not, so this records
  // the bound actually applied, the slot wait, bash exit vs pipe EOF, the end kind and what
  // the call left alive. The probe swallows its own errors; nothing below changes behaviour.
  const probe = openShProbe({ cmd, requestedTimeoutSec: timeoutSec, effectiveTimeoutSec: requestTimeoutSec, testClass, executionId: extraEnv?.SUBSTRATE_EXECUTION_ID, callerTag });
  let aborted = false;
  // What ended the process, as the runtime says it: a signal's name, a number, or nothing (its type differs across bun
  // versions, and a node's installed types need not match the lockfile's).
  let proc: { signalCode: unknown } | undefined;
  let result: { stdout: string; stderr: string; exit_code: number } | undefined;
  let threw = false;
  try {
    const slot = testClass ? await acquireTestSlotOrWait(cmd.slice(0, 80)) : null;
    probe.slotAcquired();
    let done = (): Promise<void> => Promise.resolve();
    try {
      // Inside the instrumented block, so a refused directory still leaves its end line (end_kind error) and the 422 still
      // reaches the caller.
      cwd = runDir(cwd);
      // Unprivileged when this vessel runs as root (shell-privilege.ts).
      const run = agentShellSpawn(["bash", "-c", groupBounded(cmd, requestTimeoutSec)], agentShellEnv(process.env, extraEnv), tmpdir());
      done = run.done;
      // Bounded as a whole (bounded-run.ts): what the command leaves running (a server, `cmd &`, a setsid job) cannot
      // hold its pipes, and so the call, past the end of the command or the backstop, as it did when only bash was
      // signalled and its pipes were read to EOF.
      const r = await runBounded(run.argv, { cwd, env: run.env, stepMs: (requestTimeoutSec + 5) * 1000, hooks: { spawned: probe.spawned, exited: probe.exited, eof: probe.eof } });
      aborted = r.killed;
      proc = { signalCode: r.signal };
      result = { stdout: r.stdout, stderr: r.stderr, exit_code: r.exit_code };
      return result;
    } finally {
      void done(); // cleanup trails the answer (shell-privilege.ts)
      if (slot) await slot.release();
    }
  } catch (e) {
    threw = true;
    throw e;
  } finally {
    probe.done({ result, threw, aborted, signal: proc?.signalCode == null ? null : String(proc.signalCode) });
  }
}

// ── resolvers ─────────────────────────────────────────────────────────────────

const dispatch_id: ResolverHandler = async (ctx) => {
  return { shape: "dispatch_id", dispatch_id: str(ctx.body, "dispatch_id") ?? str(ctx.body, "impulse", "pointer", "dispatch_id") };
};

const shell: ResolverHandler = async (ctx) => {
  const command = str(ctx.body, "impulse", "pointer", "command") ?? str(ctx.body, "command");
  if (!command) return { error: "command is required" };
  const rawTimeout = (ctx.body as any)?.impulse?.pointer?.timeout_sec ?? (ctx.body as any)?.timeout_sec;
  const timeoutSec = typeof rawTimeout === "number" ? rawTimeout : Number(rawTimeout);
  const execution_id = str(ctx.body, "impulse", "pointer", "execution_id") ?? str(ctx.body, "execution_id");
  // SHELL CONTAINMENT (shell-containment.ts). The 09-30 floor run 27c1c600 wrote
  // /workspace/git/super-repo/GPT-5.md through this handler: cwd defaults to
  // WORKSPACE_ROOT, the live super-repo clone, and nothing checked what the command
  // wrote. Reads keep the same cwd; a write or mutating git command aimed at the live
  // clone is refused unless the request carries a lane grant bound to its cwd.
  const rawCwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  const sv = containShell(command, rawCwd ? resolvePath(rawCwd) : resolvePath(DEFAULT_CWD), { env: process.env, rawCwd: rawCwd ?? DEFAULT_CWD, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!sv.ok) {
    console.error(`[local-tools] shell ${sv.reason} (${cmdRef(command)})`);
    return { error: sv.reason, cwd: rawCwd ?? DEFAULT_CWD };
  }
  if (!execution_id) console.log(`[local-tools] shell request WITHOUT execution_id — body keys=${JSON.stringify(Object.keys((ctx.body as object) ?? {}))} pointer keys=${JSON.stringify(Object.keys(((ctx.body as any)?.impulse?.pointer as object) ?? {}))} ${cmdRef(command)}`);
  // caller_tag: an optional fixed label a caller may send so its calls are findable in the
  // [sh-instrument] line; logged only when it is a short plain identifier.
  const callerTag = str(ctx.body, "impulse", "pointer", "caller_tag") ?? str(ctx.body, "caller_tag");
  return sh(command, str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd"), Number.isFinite(timeoutSec) ? timeoutSec : undefined, execution_id ? { SUBSTRATE_EXECUTION_ID: execution_id } : undefined, callerTag).then(r => ({ shape: "shellResult", ...r }))
    .catch(refusedOrError);
};

// A file that is not there (still not, after the retries) is the request's fault, answered 404: the walk writes it as a
// failure of that status, so "this path is absent" is a fact any reader can tell from the status, not prose in a body.
// It carries no field but its message, so nothing is lost by throwing. Any other read error keeps the {error} channel.
const absent = (path: string): Error => Object.assign(new Error(`no such file: ${path}`), { status: 404 });

const fsRead: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath);
  if (!path) return { error: "path is required" };
  for (let attempt = 0; ; attempt++) {
    // bytes: how much was read, so a reader shown the row knows whether it holds the whole file.
    try { const content = await Bun.file(path).text(); return { shape: "fileContent", path, content, bytes: Buffer.byteLength(content) }; }
    catch (e) {
      const msg = (e as Error)?.message ?? "";
      const missing = /ENOENT|no such file/i.test(msg);
      if (attempt < 5 && missing) { await new Promise((r) => setTimeout(r, 80)); continue; }
      if (missing) throw absent(rawPath ?? path);
      return { error: msg };
    }
  }
};

const fsWrite: ResolverHandler = async (ctx) => {
  // Read from impulse.pointer too — callers (patch_with_tools authoring a
  // NET-NEW file) dispatch via the impulse envelope, so top-level-only reads
  // made every such call fail with "required". Mirrors fsEdit / fsRead.
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const content = str(ctx.body, "impulse", "pointer", "content") ?? str(ctx.body, "content");
  if (!path || content === undefined) return { error: "path and content are required" };
  // CATASTROPHIC-TRUNCATION GUARD. fs_write is a whole-file writer exposed
  // directly to the drafter LLM, and it writes RUNNING vessel source (callers
  // apply against /vessels). Unguarded, a single malformed tool call replaces a
  // 190KB resolver with a placeholder sentence: observed twice today, when
  // feature-compose.ts (190,111 bytes) became 38 bytes reading "updated content
  // to close substrate gap". That also destroys the file's own guards, and
  // patch_with_tools then snapshots the CORRUPT file as its rollback baseline,
  // so every later run "restores" the corruption — the damage is self-sustaining.
  // Refuse only a catastrophic shrink of an already-substantial file, so
  // net-new authoring (the documented caller above) and same-size whole-file
  // repairs are unaffected. Corpus-checked: fs_write was called 2 times in 24h
  // of live journal, both in the window that produced the corruption above.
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
  } catch { /* existence probe is advisory — never block a legitimate write on a stat failure */ }
  return Bun.write(path, content).then(async () => ({ shape: "fileWriteResult", path, ok: true, after: await afterOf(path) }))
    .catch(refusedOrError);
};

// How much of the file a missed edit's answer leads with, JSON-escaped: it must sit inside the 1000 characters of a
// refusal the walk keeps, with the field's name and the start of the next one.
const CURRENT_MAX = 800;

/** A path relative to the repository it is in (the nearest directory above it holding .git), or the path itself. */
function inRepo(path: string): string {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return relative(dir, path);
  }
  return path;
}

// AN OK EDIT NAMES THE FILE AS IT LEFT IT: `after`, the sha256 of the file's bytes on disk after the call, on the
// answer of every tool that writes a file (fs_write, fs_edit, code_insert_after_line, code_replace_lines,
// code_add_import). Every ok edit of one file otherwise answers alike ({path, ok}, or a line range and counts), so a
// reader that compares results (the walk's news rule,
// keyed by the owner's news_key row) cannot tell a different edit, a revert included, from a repeat: the edit is never
// diffed or judged, and the root sits. With it, an edit that leaves different bytes is a different result, and one that
// leaves the same bytes as before is the same.
const afterOf = async (path: string): Promise<string> =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");

const fsEdit: ResolverHandler = async (ctx) => {
  // Read from impulse.pointer too — callers (patch_with_tools) dispatch via the
  // impulse envelope, so top-level-only reads (the prior bug) made every call
  // fail with "required". Mirrors code_replace_lines' fix.
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const old_string = str(ctx.body, "impulse", "pointer", "old_string") ?? str(ctx.body, "old_string");
  const new_string = str(ctx.body, "impulse", "pointer", "new_string") ?? str(ctx.body, "new_string");
  if (!path || !old_string || new_string === undefined)
    return { error: "path, old_string, and new_string are required" };
  // EMPTY ANCHOR IS FILE CORRUPTION, NOT AN EDIT. `"".includes("")` is true for
  // EVERY string and `text.replace("", x)` PREPENDS x at byte 0 — so an edit op
  // carrying an empty old_string silently injects its new_string in front of the
  // whole file and reports ok:true. That is the byte-0 corruption signature that
  // crash-looped development-vessel on both substrates (an unrendered
  // `{{source_code.content}}` placeholder landed at byte 0 of its own source), and
  // the drafter emits this malformed op ~44 times/day. The normalized fallback
  // below already guards `nOld.length > 0`; the exact path did not.
  // Corpus-checked before landing: ZERO callers in the fleet pass an empty
  // old_string deliberately (no `old_string: ""` construction site exists), so
  // this rejects only malformed ops.
  if (old_string.length === 0)
    return { error: "old_string must be a non-empty verbatim anchor — an empty anchor prepends to byte 0 rather than editing", path };
  // IDENTITY EDIT IS NOT AN EDIT. `empty_diff_identity_edit` is rule #1 of the
  // compose lesson guidance (feature-compose.ts:1527) and has had ZERO code
  // enforcement anywhere in the fleet — it was detected only post hoc, by matching
  // /diff is empty/i against an LLM judge's prose. Refuse it at the writer, so a
  // no-op op cannot consume an apply slot and then be graded on a judge's wording.
  // FP surface is provably zero: no construction site emits old_string ===
  // new_string deliberately, and such an op writes identical bytes by definition,
  // so refusing it changes no file contents anywhere.
  if (old_string === new_string)
    return { error: "old_string and new_string are identical — this op is a no-op, not an edit", path };
  // THE GAP'S CHECK IS NOT EDITED. On a clone made for a gap (the call's selection is on a gap root), its test file and
  // what tests lean on are the check the fix must pass: git_diff's gap check refuses a change to them, after the work is
  // done. Said here, at the edit, the walk can still choose the source instead; the refusal names where the gap row says
  // the fix belongs. A clone made for anything else edits tests as before.
  // Fails open (a records that cannot be read refuses no edit): git_diff's gap check is the gate.
  const gap = await gapOf(readRows, str(ctx.body, "impulse", "pointer", "selection_ref") ?? str(ctx.body, "selection_ref")).catch(() => null);
  if (gap && !("error" in gap)) {
    const rel = inRepo(path);
    if (isGapCheckFile(rel, gap)) {
      return { error: `${rel} is the gap's check, so it is not changed: edit the source it tests${gap.lever ? ` (${gap.lever})` : ""}`, path, refused: "gap_check" };
    }
  }
  try {
    const text = await Bun.file(path).text();
    if (text.includes(old_string)) { await Bun.write(path, text.replace(old_string, () => new_string)); return { shape: "fileEditResult", path, ok: true, after: await afterOf(path) }; }
    // NORMALIZED FALLBACK (task #18): the drafter often reproduces ambiguous unicode
    // (em/en-dash, curly quotes, NBSP) imperfectly, so an otherwise-correct edit fails
    // exact-match. Normalize both sides length-preservingly (char-for-char) and, if the
    // normalized old_string occurs EXACTLY ONCE, replace the corresponding ORIGINAL slice.
    const normU = (s: string): string => s.replace(/[\u2012\u2013\u2014\u2015\u2212]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u00a0/g, " ");
    const nText = normU(text), nOld = normU(old_string);
    const oi = nText.indexOf(nOld);
    if (oi !== -1 && nOld.length > 0 && nText.indexOf(nOld, oi + 1) === -1) {
      await Bun.write(path, text.slice(0, oi) + new_string + text.slice(oi + nOld.length));
      return { shape: "fileEditResult", path, ok: true, normalized_match: true, after: await afterOf(path) };
    }
    // AN EDIT ALREADY MADE. Asked again after it ended ok, its old_string is gone and its new_string is in the file:
    // answering "not found" would say the edit failed when it is done. Said as it is, the next step is the one after
    // the edit. Only when the new text is not blank and is there exactly once, so a deletion or a common line is never
    // taken for this.
    if (new_string.trim().length > 0 && text.split(new_string).length === 2) {
      return { shape: "fileEditResult", path, ok: true, applied: false, why: "this edit is already in the file: its new_string is there and its old_string is not", after: await afterOf(path) };
    }
    // ANCHOR-MISS DIAGNOSTIC (2026-08-02). A bare "not found" tells the drafter
    // nothing, so it retries with another invented anchor — 120 misses in 24h, and
    // the captured args show the anchors are CONFABULATED, not stale:
    // `process.env.LLM_ENDPOINT`, `Bearer ${METABOB_API_KEY}` and
    // `llmCall(llmEndpoint, prompt, model` occur ZERO times in the target file,
    // whose real line is `const llmEndpoint = llmEndpoints[0]!;`. The drafter is
    // editing a plausible reconstruction of the file rather than the file itself.
    // So: hand back the REAL surrounding text to re-ground the retry — the missing
    // fact at the moment of use, not a longer prompt.
    //
    // Located by TOKEN SIMILARITY, not by the longest token: a longest-token search
    // matched `METABOB_API_KEY` on an `import` line and would have pointed the
    // drafter at the wrong place entirely. Import lines are excluded and at least
    // two shared tokens are required, so a weak match reports nothing rather than
    // something misleading.
    const lines = text.split("\n");
    const firstAnchorLine = old_string.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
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
    // Which kind of miss this was is said as a field, `class`, read by equality wherever the answer goes (the walk lifts it
    // onto its failure row before cutting the body): the words around it carry the file's own lines and numbers, which
    // differ on every call.
    if (idx === -1) {
      return { error: `old_string not found in file. NOTHING resembling your anchor occurs in this ${lines.length}-line file — you are` +
        ` editing from memory, not from the file. Call fs_read on ${path} and copy an EXACT substring.`, path, class: "no_resemblance" };
    }
    // The file's own lines over the span the anchor claims (its first line's match, and as many lines as the anchor has,
    // with two around), VERBATIM and FIRST in the answer: the walk keeps only the start of a refusal (1000 characters of
    // its failure row), and a long file read is cut, so the region the next try must copy is put where it is kept, as
    // much of it as fits there.
    const from = Math.max(0, idx - 2);
    const want = Math.min(lines.length, idx + old_string.split("\n").length + 2);
    let to = from + 1;
    while (to < want && JSON.stringify(lines.slice(from, to + 1).join("\n")).length <= CURRENT_MAX) to++;
    const current = lines.slice(from, to).join("\n");
    return {
      current,
      error: `old_string not found in file. current is lines ${from + 1}-${to} of ${lines.length} of ${path} as they are now,` +
        ` verbatim: copy old_string from it exactly, including indentation.`,
      path,
      class: "anchor_mismatch",
    };
  } catch (e) { return { error: (e as Error).message }; }
};

const boundedShellResolver: ResolverHandler = async (ctx) => {
  const command = str(ctx.body, "impulse", "pointer", "command") ?? str(ctx.body, "command");
  if (!command) return { error: "command is required" };
  const timeoutSec = Number((ctx.body as Record<string, unknown>)?.timeout ?? 10);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return { error: "timeout must be a positive number" };
  // The default cwd is owned by the shell's user, so the unprivileged child can write it.
  // Resolved once, as sh() does: a relative directory is the workspace's, a missing one refused 422 by name.
  const cwd = runDir(str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd") ?? ((): string => { const d = "/workspace/tmp/bounded-shell"; try { agentWritableDir(d); } catch { /* spawn will report it */ } return d; })());
  // Same allowlisted env as sh() (agent-shell-env.ts): no inherited credentials.
  // Same reasoning as sh(): the in-shell watchdog kills the process GROUP at
  // timeoutSec, and Bun's own timeout trails it as a backstop.
  //
  // Same test-class concurrency governor as sh() (see test-exec-slots.ts). This
  // resolver is a SEPARATE spawn call site — a caller using it bypasses sh()'s
  // gate entirely, so the same guard has to be applied here too, not just there.
  // Same shell containment as the `shell` handler (shell-containment.ts): a separate spawn
  // site, so it carries its own copy of the gate.
  const rawCwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  const sv = containShell(command, resolvePath(cwd), { env: process.env, rawCwd: rawCwd ?? cwd, grant: pointerField(ctx, WRITE_GRANT_FIELD) });
  if (!sv.ok) {
    console.error(`[local-tools] bounded_shell ${sv.reason} (${cmdRef(command)})`);
    return { error: sv.reason, cwd };
  }
  const testClass = isTestClassCommand(command);
  const slot = testClass ? await acquireTestSlotOrWait(command.slice(0, 80)) : null;
  let done = (): Promise<void> => Promise.resolve();
  try {
    if (!(str(ctx.body, "impulse", "pointer", "execution_id") ?? str(ctx.body, "execution_id"))) console.log(`[local-tools] bounded_shell request WITHOUT execution_id — body keys=${JSON.stringify(Object.keys((ctx.body as object) ?? {}))} pointer keys=${JSON.stringify(Object.keys(((ctx.body as any)?.impulse?.pointer as object) ?? {}))} ${cmdRef(command)}`);
    const run = agentShellSpawn(["bash", "-c", groupBounded(command, timeoutSec)], agentShellEnv(process.env, ((id) => id ? { SUBSTRATE_EXECUTION_ID: id } : {})(str(ctx.body, "impulse", "pointer", "execution_id") ?? str(ctx.body, "execution_id"))), tmpdir());
    done = run.done;
    // Bounded as a whole, as sh() is (bounded-run.ts): a job the command leaves running cannot hold the call.
    const { stdout, stderr, exit_code } = await runBounded(run.argv, { cwd, env: run.env, stepMs: (timeoutSec + 5) * 1000 });
    return { shape: "boundedShellResult", stdout, stderr, exit_code };
  } finally {
    void done(); // cleanup trails the answer (shell-privilege.ts)
    if (slot) await slot.release();
  }
};

// ALLOWLISTED SCRIPT RUNNER (script-runner.ts). The one resolver that runs a repo script WITH the fleet
// credential: only a script an operator approved in an attested scriptRunnerAllowlist pool row, pinned to
// its git blob hash; the caller sends a script_id and args validated against the approved schema, never a
// command line, path or env. The general shell above stays credential-free.
const scriptRun: ResolverHandler = async (ctx) => {
  const b = ctx.body as Record<string, unknown> | undefined;
  const pointer = ((b?.impulse as Record<string, unknown> | undefined)?.pointer ?? b ?? {}) as Record<string, unknown>;
  return runAllowlistedScript(pointer).catch((e) => ({ error: `script runner failed: ${(e as Error)?.name ?? "error"}` }));
};

const gitStatus: ResolverHandler = async (ctx) =>
  sh("git status --porcelain", str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd")).then(r => ({ shape: "gitStatus", ...r }))
    .catch(refusedOrError);

const gitDiff: ResolverHandler = async (ctx) => {
  const cwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  // A clone git_worktree made answers its committed change, with the tree it would land as: what a grader judges.
  if (cwd) {
    // Its base as the rows say.
    const made = await madeClone(resolvePath(DEFAULT_CWD, cwd)).catch(() => null);
    if (made && !("error" in made)) {
      // the walk names its selection on every call: the gap the clone is for, if its root is one, is checked on the tree
      const gap = await gapOf(readRows, str(ctx.body, "impulse", "pointer", "selection_ref")).catch((e) => ({ error: String(e) }));
      // the whole suite's runs are bounded by the owner's suite_bound row for this repository, when there is one
      return diffMade(made, gap).catch(refusedOrError);
    }
  }
  const staged = (ctx.body as Record<string,unknown>)?.staged === true;
  return sh(staged ? "git diff --staged" : "git diff", cwd)
    .then(r => ({ shape: "gitDiff", ...r })).catch(refusedOrError);
};

const gitCommit: ResolverHandler = async (ctx) => {
  // The walk sends a pointer; a direct caller may send message at the top level.
  const message = str(ctx.body, "impulse", "pointer", "message") ?? str(ctx.body, "message");
  if (!message) return { error: "message is required" };
  // A commit is a write too, and the one pull-sync trusts most: it installs from
  // HEAD. The default cwd is WORKSPACE_ROOT — the live super-repo clone — so the
  // commit's directory passes the same write containment as a file write.
  // NOT GRANTABLE: git_commit is not a lane write tool (WRITE_TOOLS), so no grant is
  // honoured for it. In every protected zone (live clone, push clones, compose
  // worktrees, vessel runtime) it is refused, and the refusal says that — a caller
  // told "no grant" would go looking for one that cannot exist. Landings there are
  // commits the lane makes itself.
  const cwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  // A directory that does not exist is the request's fault, refused 422 by name, as every command's is (runDir).
  if (cwd) runDir(cwd);
  const cv = containWrite(resolvePath(DEFAULT_CWD, cwd ?? "."), { env: process.env, raw: cwd ?? DEFAULT_CWD });
  if (!cv.ok) {
    const reason = cv.zone && cv.zone !== "secret"
      ? `${WRITE_CONTAINMENT_ERROR}: git_commit is not grantable in a protected zone (${cv.zone}: ${cv.real}); commits there are made only by the lane's own landing, never through this tool`
      : cv.reason;
    console.error(`[local-tools] git_commit ${reason}`);
    return { error: reason, cwd: cwd ?? DEFAULT_CWD };
  }
  const id = str(ctx.body, "impulse", "pointer", "execution_id") ?? str(ctx.body, "execution_id");
  return commitInClone(resolvePath(DEFAULT_CWD, cwd ?? "."), message, id ? { SUBSTRATE_EXECUTION_ID: id } : undefined, (c) => madeClone(c))
    .catch(refusedOrError);
};

// The clones nothing will use again, removed (walk-trees-reclaim.ts). Its refusals (an unreadable record) are answers.
const walkTreesReclaim: ResolverHandler = async () => reclaimWalkTrees().catch(refusedOrError);
const walkFailureDetect: ResolverHandler = async () => detect().catch(refusedOrError);

const gitLand: ResolverHandler = async (ctx) => {
  const cwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  if (!cwd) return { error: "cwd is required" };
  runDir(cwd); // a directory that does not exist: 422 by name
  const callId = str(ctx.body, "impulse", "pointer", "call_id") ?? str(ctx.body, "call_id");
  const out = await landClone(resolvePath(DEFAULT_CWD, cwd), { find: (c) => madeClone(c) }).catch(refusedOrError);
  if (callId && out && typeof out === "object" && "shape" in out && out.shape === "gitLand") {
    return { ...out, call_id: callId };
  }
  return out;
};

const gapRecheck: ResolverHandler = async (ctx) => {
  const callId = str(ctx.body, "impulse", "pointer", "call_id") ?? str(ctx.body, "call_id");
  if (!callId) return { error: "call_id is required" };
  const selRef = str(ctx.body, "impulse", "pointer", "selection_ref") ?? str(ctx.body, "selection_ref");
  return recheckGap(callId, selRef).catch(refusedOrError);
};

// A gap's test file run at one commit of origin's branch by git_diff's own runner (git-land.ts gapCheckAt): what the
// failing-test closer closes a gap on. Not offered to the walk (no declared inputs); it writes nothing. Made from the
// runner's options so a test can serve it over a local origin; served with none, origin is fetched over https only.
export const gapCheckVia = (opts: Parameters<typeof gapCheckAt>[1] = {}): ResolverHandler => async (ctx) => {
  const p = ((ctx.body as { impulse?: { pointer?: Record<string, unknown> } })?.impulse?.pointer ?? ctx.body ?? {}) as Record<string, unknown>;
  return gapCheckAt({ repo: String(p.repo ?? ""), ref: String(p.ref ?? ""), branch: String(p.branch ?? ""),
    test_file: String(p.test_file ?? ""), only_tests: (Array.isArray(p.only_tests) ? p.only_tests : []) as string[] }, opts).catch(refusedOrError);
};
const gapCheck = gapCheckVia();

const gitWorktree: ResolverHandler = async (ctx) => {
  const repo = str(ctx.body, "impulse", "pointer", "repo") ?? str(ctx.body, "repo");
  if (!repo) return { error: "repo is required" };
  return makeWorktree(repo, process.env).catch(refusedOrError);
};

// ── code-tool primitives (2026-06-10) ─────────────────────────────────────────
//
// Fine-grained code introspection + mutation. The substrate's patcher (in
// development-vessel) composes these instead of asking an LLM to free-hand
// search/replace ops against a hallucinated copy of the source. Each tool:
//   - reads/writes the live file in place
//   - returns a deterministic shape with line numbers
//   - is independently verifiable
// Learning generalises on which tool sequences close which gap shapes.

function lineNumber(text: string, idx: number): number {
  let n = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const codeSearch: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath);
  const pattern = str(ctx.body, "impulse", "pointer", "pattern") ?? str(ctx.body, "pattern");
  const flags = str(ctx.body, "impulse", "pointer", "flags") ?? str(ctx.body, "flags") ?? "g";
  const limit = Number((ctx.body as Record<string, unknown>)?.limit ?? 50);
  if (!path || !pattern) return { error: "path and pattern are required" };
  try {
    const text = await Bun.file(path).text();
    const lines = text.split("\n");
    // A SEARCH inherently means "find ALL matches". Force the global flag: the
    // patch_with_tools LLM routinely calls this with flags:"" or flags:"m" (no
    // "g") to inspect a file, and the old `if (!flags.includes("g")) break;`
    // then returned only the FIRST match (match_count:1) — blinding the patcher
    // so it could never locate edits and exhausted every attempt on real files
    // (the systematic cause of zero verified patches → flat landing throughput).
    // `flags` still controls i/m/s; callers wanting one hit use limit:1.
    const gFlags = flags.includes("g") ? flags : flags + "g";
    const re = new RegExp(pattern, gFlags);
    const matches: Array<{ line: number; col: number; capture: string; line_text: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null && matches.length < limit) {
      const ln = lineNumber(text, m.index);
      matches.push({ line: ln, col: m.index - text.lastIndexOf("\n", m.index - 1), capture: m[0], line_text: lines[ln - 1] ?? "" });
      if (m.index === re.lastIndex) re.lastIndex++;
    }
    // line_count is `wc -l` (newline characters). total_lines is the split length, one more
    // than wc -l for a file ending in a newline; it stays for existing callers. goal-host's
    // floor no longer has a shell to run `wc -l`, so this is the exact count it answers from.
    let line_count = 0;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) line_count++;
    return { shape: "codeSearchResult", path, pattern, total_lines: lines.length, line_count, match_count: matches.length, matches };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeFindFunction: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath);
  const name = str(ctx.body, "impulse", "pointer", "name") ?? str(ctx.body, "name");
  if (!path || !name) return { error: "path and name are required" };
  try {
    const text = await Bun.file(path).text();
    const lines = text.split("\n");
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // function NAME, NAME = function, NAME = (, NAME: function, async NAME, export ... NAME
    const re = new RegExp(`(?:function|=\\s*function|=\\s*\\(|=\\s*async\\s*\\(|async\\s+function)\\s*\\*?\\s*${esc}\\b|\\b${esc}\\s*\\(|\\b${esc}\\s*[:=]`);
    const directRe = new RegExp(`(?:^|\\s)(?:function|async\\s+function|const|let|var|export\\s+(?:async\\s+)?function|export\\s+const|export\\s+default\\s+(?:async\\s+)?function)\\s+${esc}\\b`);
    let startLine = -1;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      if (directRe.test(ln) || re.test(ln)) { startLine = i + 1; break; }
    }
    if (startLine === -1) return { shape: "codeFindFunctionResult", path, name, found: false };
    // Brace-walk to estimate end_line
    let depth = 0; let endLine = startLine; let started = false;
    for (let i = startLine - 1; i < lines.length; i++) {
      const ln = lines[i]!;
      for (const ch of ln) {
        if (ch === "{") { depth++; started = true; }
        else if (ch === "}") { depth--; if (started && depth === 0) { endLine = i + 1; break; } }
      }
      if (started && depth === 0) { endLine = i + 1; break; }
    }
    return {
      shape: "codeFindFunctionResult",
      path, name, found: true,
      start_line: startLine, end_line: endLine,
      signature: (lines[startLine - 1] ?? "").trim(),
    };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeFindImport: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath);
  const moduleName = str(ctx.body, "impulse", "pointer", "module") ?? str(ctx.body, "module");
  if (!path || !moduleName) return { error: "path and module are required" };
  try {
    const text = await Bun.file(path).text();
    const lines = text.split("\n");
    const esc = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reImport = new RegExp(`^\\s*import\\s+(?:type\\s+)?(.+?)\\s+from\\s+["']${esc}["']`);
    const reSideEffect = new RegExp(`^\\s*import\\s+["']${esc}["']`);
    const reRequire = new RegExp(`require\\(\\s*["']${esc}["']\\s*\\)`);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      const mi = ln.match(reImport);
      if (mi) return { shape: "codeFindImportResult", path, module: moduleName, found: true, line: i + 1, statement: ln, specifiers: mi[1]?.trim() };
      if (reSideEffect.test(ln)) return { shape: "codeFindImportResult", path, module: moduleName, found: true, line: i + 1, statement: ln, specifiers: null };
      if (reRequire.test(ln)) return { shape: "codeFindImportResult", path, module: moduleName, found: true, line: i + 1, statement: ln, specifiers: null };
    }
    return { shape: "codeFindImportResult", path, module: moduleName, found: false };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeInsertAfterLine: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const ptr = ((ctx.body as Record<string, unknown>)?.impulse as Record<string, unknown> | undefined)?.pointer as Record<string, unknown> | undefined;
  const afterLine = Number((ctx.body as Record<string, unknown>)?.after_line ?? ptr?.after_line ?? 0);
  const text = str(ctx.body, "impulse", "pointer", "text") ?? str(ctx.body, "text");
  if (!path || text === undefined || !Number.isFinite(afterLine) || afterLine < 0) return { error: "path, after_line, and text are required" };
  try {
    const src = await Bun.file(path).text();
    const lines = src.split("\n");
    if (afterLine > lines.length) return { error: `after_line ${afterLine} exceeds file length ${lines.length}` };
    const insertIdx = afterLine; // 0 means insert at top
    // the text's own lines, each counted: the counts answered are the file's as written, what code_read_lines then reads
    const added = text.split("\n");
    lines.splice(insertIdx, 0, ...added);
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeInsertResult", path, after_line: afterLine, lines_added: added.length, new_total_lines: lines.length, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeReplaceLines: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  // BUG FIX (2026-06-14): start_line/end_line were read ONLY from top-level
  // ctx.body, but patch_with_tools (and any impulse-envelope caller) nests args
  // under impulse.pointer — so they arrived undefined → Number(undefined)=0 →
  // startLine<1 → EVERY call rejected with "…are required". This silently broke
  // the substrate's code-self-fix loop: patch_with_tools could never apply an
  // edit and always hit its iteration cap. Mirror code_insert's dual read.
  const ptr = ((ctx.body as Record<string, unknown>)?.["impulse"] as Record<string, unknown> | undefined)?.["pointer"] as Record<string, unknown> | undefined;
  const startLine = Number((ctx.body as Record<string, unknown>)?.start_line ?? ptr?.["start_line"] ?? 0);
  const endLine = Number((ctx.body as Record<string, unknown>)?.end_line ?? ptr?.["end_line"] ?? 0);
  const text = str(ctx.body, "impulse", "pointer", "text") ?? str(ctx.body, "text");
  if (!path || text === undefined || startLine < 1 || endLine < startLine) return { error: "path, start_line, end_line, and text are required (1-indexed, end >= start)" };
  try {
    const src = await Bun.file(path).text();
    const lines = src.split("\n");
    if (endLine > lines.length) return { error: `end_line ${endLine} exceeds file length ${lines.length}` };
    // the text's own lines, each counted: new_total_lines is the file's as written, what code_read_lines then reads
    const removed = lines.splice(startLine - 1, endLine - startLine + 1, ...text.split("\n"));
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeReplaceResult", path, start_line: startLine, end_line: endLine, lines_removed: removed.length, new_total_lines: lines.length, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeAddImport: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const w = writePath(ctx, rawPath);
  if ("refused" in w) return refusedWrite(w.refused, rawPath);
  const path = w.path;
  const moduleName = str(ctx.body, "impulse", "pointer", "module") ?? str(ctx.body, "module");
  const specifier = str(ctx.body, "impulse", "pointer", "specifier") ?? str(ctx.body, "specifier");
  if (!path || !moduleName || !specifier) return { error: "path, module, and specifier are required" };
  try {
    const text = await Bun.file(path).text();
    const lines = text.split("\n");
    const esc = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importRe = new RegExp(`^\\s*import\\s+(.+?)\\s+from\\s+["']${esc}["']`);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(importRe);
      if (m) {
        const existing = (m[1] ?? "").trim();
        if (existing.includes(specifier.replace(/[{}\s]/g, ""))) {
          return { shape: "codeAddImportResult", path, module: moduleName, action: "already_present", line: i + 1, after: await afterOf(path) };
        }
        // Merge into braces if both forms are { ... }
        if (existing.startsWith("{") && existing.endsWith("}") && specifier.startsWith("{") && specifier.endsWith("}")) {
          const merged = "{ " + existing.slice(1, -1).trim().replace(/,?\s*$/, "") + ", " + specifier.slice(1, -1).trim() + " }";
          lines[i] = lines[i]!.replace(existing, merged);
          await Bun.write(path, lines.join("\n"));
          return { shape: "codeAddImportResult", path, module: moduleName, action: "merged_specifier", line: i + 1, after: await afterOf(path) };
        }
      }
    }
    // Find last existing import to insert after; else top of file (after any leading comments/shebang)
    let lastImport = -1;
    for (let i = 0; i < lines.length; i++) if (/^\s*import\s/.test(lines[i] ?? "")) lastImport = i;
    const stmt = `import ${specifier} from "${moduleName}";`;
    if (lastImport === -1) {
      let insertAt = 0;
      while (insertAt < lines.length && (lines[insertAt]?.startsWith("//") || lines[insertAt]?.startsWith("#!") || lines[insertAt]?.trim() === "")) insertAt++;
      lines.splice(insertAt, 0, stmt);
    } else {
      lines.splice(lastImport + 1, 0, stmt);
    }
    await Bun.write(path, lines.join("\n"));
    return { shape: "codeAddImportResult", path, module: moduleName, action: "added", line: lastImport + 2, after: await afterOf(path) };
  } catch (e) { return { error: (e as Error).message }; }
};

const codeVerifyTypecheck: ResolverHandler = async (ctx) => {
  const cwd = str(ctx.body, "impulse", "pointer", "cwd") ?? str(ctx.body, "cwd");
  const script = str(ctx.body, "impulse", "pointer", "script") ?? str(ctx.body, "script") ?? "typecheck";
  const bunCmd = str(ctx.body, "impulse", "pointer", "bun_cmd") ?? str(ctx.body, "bun_cmd") ?? "bun"; // found on the shell's PATH, resolved (agent-shell-env.ts): the unprivileged shell cannot traverse root's home
  if (!cwd) return { error: "cwd is required" };
  try {
    const r = await sh(`${bunCmd} run ${script}`, cwd);
    // tsc (`bun run typecheck`) writes diagnostics to STDOUT, not stderr — the
    // old code scanned only stderr, so error_count was ALWAYS 0 even on failure
    // (the false-FAVORABLE root cause). Scan BOTH streams. exit_code is the
    // authoritative pass/fail (tsc exits non-zero on any error); error_count +
    // error_lines are diagnostics. ok REQUIRES a zero exit (fail-closed: a
    // missing/failing typecheck script exits non-zero → ok=false).
    const combined = `${r.stdout}\n${r.stderr}`;
    const tail = combined.length > 8192 ? combined.slice(-8192) : combined;
    const errorLines = tail.split("\n").filter((l) => /error TS\d+:/.test(l)).slice(0, 20);
    // On a clone the walk made, the same script on its base: which errors the base already had and which the edits added,
    // so a clone broken by its own edits is told apart from a base that was broken before them.
    const made = await madeClone(resolvePath(DEFAULT_CWD, cwd)).catch((e) => ({ error: String(e) }));
    const against = await errorsAgainstBase(combined, made, bunCmd, script, (c, d) => sh(c, d));
    return {
      shape: "codeTypecheckResult",
      cwd, script, exit_code: r.exit_code, ok: r.exit_code === 0,
      error_count: errorLines.length,
      error_lines: errorLines,
      ...against,
      output_tail: tail.slice(-1500),
    };
  } catch (e) { return { error: (e as Error).message }; }
};

// ── daemon ────────────────────────────────────────────────────────────────────

// code_read_lines (2026-06-18): return the EXACT current content of a line range,
// with line numbers. The patcher previously had to RECONSTRUCT a region's content
// from (truncated) code_search matches to build a code_replace_lines call — it got
// multi-line regions wrong, the replacement broke typecheck, and it exhausted the
// turn budget on complex edits. With an exact read, the flow becomes:
// code_read_lines(start,end) -> code_replace_lines(start,end, <edited copy of that
// exact text>). This is the capability lever for non-trivial surgical edits.
const codeReadLines: ResolverHandler = async (ctx) => {
  const rawPath = str(ctx.body, "impulse", "pointer", "path") ?? str(ctx.body, "path");
  const path = readPath(rawPath);
  const ptr = ((ctx.body as Record<string, unknown>)?.["impulse"] as Record<string, unknown> | undefined)?.["pointer"] as Record<string, unknown> | undefined;
  const startLine = Number((ctx.body as Record<string, unknown>)?.start_line ?? ptr?.["start_line"] ?? 0);
  const endLineRaw = Number((ctx.body as Record<string, unknown>)?.end_line ?? ptr?.["end_line"] ?? 0);
  if (!path || startLine < 1 || endLineRaw < startLine) return { error: "path, start_line, end_line are required (1-indexed, end >= start)" };
  try {
    const src = await Bun.file(path).text();
    const lines = src.split("\n");
    if (startLine > lines.length) return { error: `start_line ${startLine} exceeds file length ${lines.length}` };
    const endLine = Math.min(endLineRaw, lines.length);
    const slice = lines.slice(startLine - 1, endLine);
    const numbered = slice.map((l, i) => `${startLine + i}: ${l}`).join("\n");
    return { shape: "codeReadResult", path, start_line: startLine, end_line: endLine, total_lines: lines.length, content: slice.join("\n"), numbered };
  } catch (e) { return { error: (e as Error).message }; }
};

// web_search (2026-07-04): webSearchResult — EXTERNAL-UNTRUSTED web snippets.
// Mediation rules (structural): snippets only (title/url/snippet), never full
// page bodies; every result carries provenance (url, retrieved_at, provider).
// Distillation to concept-db must go through class-grain concept writes with
// provenance tags; NOT wired into any compose/decompose prompt path.
const webSearch: ResolverHandler = async (ctx) => {
  const query = str(ctx.body, "impulse", "pointer", "query") ?? str(ctx.body, "query")
    ?? str(ctx.body, "impulse", "pointer", "q") ?? str(ctx.body, "impulse", "pointer", "search_query")
    ?? str(ctx.body, "impulse", "pointer", "search") ?? str(ctx.body, "impulse", "pointer", "text")
    ?? str(ctx.body, "impulse", "pointer", "question") ?? str(ctx.body, "impulse", "pointer", "goal");
  if (!query) return { error: "query is required" };
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return { error: "OPENROUTER_API_KEY not configured" };
  const ptr = ((ctx.body as Record<string, unknown>)?.impulse as Record<string, unknown> | undefined)?.pointer as Record<string, unknown> | undefined;
  const maxResults = Math.min(Number((ctx.body as Record<string, unknown>)?.max_results ?? ptr?.max_results ?? 5) || 5, 10);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.WEB_SEARCH_MODEL ?? "openai/gpt-4o-mini",
        plugins: [{ id: "web", max_results: maxResults }],
        messages: [{ role: "user", content: query }],
        max_tokens: 100,
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json() as { choices?: Array<{ message?: { annotations?: Array<{ url_citation?: { title?: string; url?: string; content?: string } }> } }>; error?: { message?: string } };
    // feature-compose.ts: Undo prior global String.prototype.replace override which mis-simulated fs_edit's behavior.
    // fs_edit already uses a function replacer, so a global replacement-string semantics change was both unnecessary and harmful.
    try {
      const fnStr = Function.prototype.toString.call(String.prototype.replace);
      if (!/\[native code\]/.test(fnStr)) {
        const { Script, createContext } = await import("node:vm");
        const nativeReplace = new Script("(function(){ return String.prototype.replace; })()")
          .runInContext(createContext({})) as unknown as (...args: unknown[]) => unknown;
        if (typeof nativeReplace === "function") {
          try {
            (String.prototype as any).replace = nativeReplace as any;
          } catch {
            // Non-writable or strict assignment failure — best-effort only.
          }
        }
      }
    } catch {
      // If vm is unavailable or cross-realm restore fails, proceed — best-effort safeguard only.
    }
    if (data.error) return { error: `openrouter: ${data.error.message ?? "unknown"}` };
    const anns = data.choices?.[0]?.message?.annotations ?? [];
    let budget = 8192;
    const results = anns.slice(0, maxResults).map((a) => {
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
  // Advertised OUTPUT shapes double as pointer-type aliases so discovery-routed
  // resolves (pointer.type = advertised shape) reach the same handlers.
  ["shellResult", shell], ["fileContent", fsRead], ["fileWriteResult", fsWrite],
  ["fileEditResult", fsEdit], ["gitStatus", gitStatus], ["gitDiff", gitDiff],
  ["gitCommitResult", gitCommit], ["codeSearchResult", codeSearch],
  ["codeFindFunctionResult", codeFindFunction], ["codeFindImportResult", codeFindImport],
  ["codeInsertResult", codeInsertAfterLine], ["codeReplaceResult", codeReplaceLines],
  ["codeReadResult", codeReadLines], ["codeAddImportResult", codeAddImport],
  ["codeTypecheckResult", codeVerifyTypecheck],
  ["scriptRunResult", scriptRun],
]);

// Every answer about a path in a walk clone says when that clone can no longer land (clone-freshness.ts), so the walk
// learns it the moment it touches the clone, not only at the diff before landing. Not for the calls declared to work in
// no one clone (SHAPE_IN_CLONE).
export const wrapped = (handler: ResolverHandler): ResolverHandler =>
  async (ctx) => {
    const body = ctx.body as Record<string, unknown> | undefined;
    const clone = cloneOf((body?.impulse as { pointer?: unknown } | undefined)?.pointer ?? body, process.env);
    const why = clone === null ? null : await behind(clone, process.env).catch(() => null);
    // A clone git could not read is not worked in: what the call did there could not be said, nor judged.
    // First: the walk keeps the start of a long answer (a cut hop) and of a refusal (its failure row), so a note at the
    // end would be lost on exactly the long reads and refusals a stale clone draws.
    if (why !== null && typeof why === "object") return { ...why, error: `${why.clone_unread.cwd} could not be read` };
    // A clone is never moved onto a newer base (git-worktree.ts): the call runs in it as it is, and a clone behind its
    // copy is said with the answer.
    const done = await handler(ctx);
    // An edit that changed a file in a walk clone says which clone (cwd), whatever the call's pointer named.
    const edited = editedClone(done, process.env);
    const out = edited === null ? done : { ...(done as Record<string, unknown>), cwd: edited };
    if (why === null || typeof out !== "object" || out === null) return out;
    return { clone_behind: why, ...out };
  };
for (const [name, handler] of resolvers) if (wrapsClone(name)) resolvers.set(name, wrapped(handler));

const runtime = new ExecutionRuntime({
  attachedVessels: [{ id: VESSEL_ID, kind: "local-tools" as never, resolverIds: Array.from(resolvers.keys()) }],
});

// How long discovery may hold a call it forwards here: no limit (the largest delay a timer takes, as the walk declares).
// Every call this vessel serves bounds itself: each subprocess it starts carries its own signal or timeout (STEP_MS for
// git_diff's and git_land's steps, a caller's timeout capped at MAX_TIMEOUT_SEC for the shells), which call-bounds.test.ts
// holds for every site in src. With discovery's default of 10 s, a git_diff (a typecheck and the gap's test file run on
// the base and on the tree, in one call) was cut before it could answer. Above this value a timer can fire at once.
export const RESOLVE_TIMEOUT_MS = 2147483647;

if (import.meta.main) {
  await new VesselDaemon({
    port: PORT,
    resolveTimeoutMs: RESOLVE_TIMEOUT_MS,
  vesselId: VESSEL_ID,
  vesselName: "Local Tools Vessel",
  shapes: [
    "shellResult", "fileContent", "fileWriteResult", "fileEditResult",
    "gitStatus", "gitDiff", "gitCommitResult",
    // Every declared answer (SHAPE_ANSWERS) is advertised: the walk keeps a tool's answer as a row of the answer's shape
    // only when a vessel serving the tool also serves that shape, so an unadvertised answer (a clone's gitWorktree) was
    // never a row any request was shown. These four have no resolver: a resolve naming one directly is refused (no
    // resolver), so a clone, a landing or a reclaim is still reached only through its own tool shape and its requires.
    "gitWorktree", "gitLand", "gapObservation", "walkTreesReclaim", "walkFailureReport", "boundedShellResult",
    "codeSearchResult", "codeFindFunctionResult", "codeFindImportResult",
    "codeInsertResult", "codeReplaceResult", "codeReadResult", "codeAddImportResult", "codeTypecheckResult", "webSearchResult",
    "scriptRunResult",
    // TOOL-NAME aliases. patch_with_tools drives the tool names directly
    // (code_search, code_read_lines, ...), and every one of these is already a key
    // in the `resolvers` Map above — but they were never ADVERTISED, so discovery
    // answered "unknown shape: code_search — no local or remote producer" and the
    // byte-anchored edit route burned its whole turn budget on tools it could not
    // reach. Advertising them costs nothing; they already resolve.
    "shell", "bash", "bounded_shell",
    "fs_read", "fs_write", "fs_edit",
    "git_status", "git_diff", "git_commit", "git_worktree", "git_land", "gap_recheck", "walk_trees_reclaim", "walk_failure_detect", "gap_check",
    "code_search", "code_find_function", "code_find_import",
    "code_insert_after_line", "code_replace_lines", "code_read_lines",
    "code_add_import", "code_verify_typecheck", "web_search",
  ],
  executor: new ActivityExecutor(runtime),
  resolvers,
  discoveryEndpoint: DISCOVERY,
  apiKey: API_KEY || undefined,
  version: "0.1.0",
  enforceCompositionChain: false,
  systemVessel: true,
  // What a caller can fill: each shape's description, the pointer fields its handler reads, and the rows that fill them
  // (shape-inputs.ts).
  shapeDescriptions: SHAPE_DESCRIPTIONS,
  shapeInputs: SHAPE_INPUTS,
  shapeAnswers: SHAPE_ANSWERS,
  shapeConsumes: SHAPE_CONSUMES,
  }).start();

  console.log(`[local-tools-vessel] listening on http://127.0.0.1:${PORT}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Iteration 9 of the cross-vessel OOM hunt — periodic Bun.gc(true) workaround.
// See: concept_T-CTTOEl97IM (description), concept_s9ye5GKLw2L8 (signature),
//      concept_9ldsmRgqSTd5 (iter-6 derivation in goal-host-vessel).
//
// Hypothesis: Bun 1.3.14 retains heap-arena pages after free; affected vessels
// show RSS growth disconnected from heapUsed. goal-host hit OOM first because
// of its event volume; per iter-9 we apply the same workaround substrate-wide.
// A periodic forced full GC bounds RSS without changing semantics.
//
// .unref() so the timer doesn't prevent process exit.
// ─────────────────────────────────────────────────────────────────────────────
const GC_INTERVAL_MS = parseInt(process.env.LOCAL_TOOLS_GC_INTERVAL_MS ?? "30000", 10);
interface BunGlobal { Bun?: { gc?: (force: boolean) => number } }
const bunGlobal = globalThis as unknown as BunGlobal;
setInterval(() => {
  const gc = bunGlobal.Bun?.gc;
  if (typeof gc === "function") {
    try {
      const freed = gc(true);
      const rssMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
      console.log(`[gc-tick] vessel=local-tools-vessel freed=${freed}B rss_after=${rssMB}MB`);
    } catch (err) {
      console.warn(`[gc-tick] Bun.gc failed: ${(err as Error).message}`);
    }
  }
}, GC_INTERVAL_MS).unref();
