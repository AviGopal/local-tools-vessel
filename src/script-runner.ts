// script-runner: runs operator-attested scriptRunnerAllowlist scripts against pinned commit archives with server-side credentials.
// Snapshot executes under script-runner-reaper (uncontained wrt approved writable dirs); sync <=900s, async <=3h.

import { HttpDiscoveryAdapter, FetchAdapter } from "@avigopal/ias-executor-ts/adapters";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { containmentZones } from "./write-containment.js";
import { killTree } from "./proc-tree.js";

export const SCRIPT_ALLOWLIST_SHAPE = "scriptRunnerAllowlist";
export const SCRIPT_RUN_SHAPE = "scriptRunResult";
const MAX_TIMEOUT_S = 900;
const MAX_ASYNC_TIMEOUT_S = 3 * 60 * 60;
const DEFAULT_RESULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_S = 300;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_STRING_MAX = 256;
const POOL_READ_TIMEOUT_MS = 10_000;
const EXPORT_STEP_MS = 300_000;
const ROW_STATUSES = ["open", "retired", "consumed"] as const;
const REDACTED = "[REDACTED]";
const KEY_WINDOW = 8;
const FORBIDDEN_POINTER_FIELDS = ["command", "cmd", "path", "script", "env", "cwd", "blob_sha", "commit", "export", "export_submodules", "writable", "ancestor_of", "max_export_bytes", "argv", "args_schema", "timeout_s", "max_output_bytes"];
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const DEFAULT_ANCESTOR_OF = "refs/remotes/origin/dev";

type Env = Record<string, string | undefined>;
export type ArgSpec = { name: string; type: "string" | "integer" | "boolean"; enum?: string[]; pattern?: string; min?: number; max?: number; max_length?: number; required?: boolean; flag?: string };
export type AllowlistEntry = { script_id: string; commit: string; path: string; export: string[]; export_submodules: Record<string, string[]>; writable: string[]; ancestor_of: string; args_schema: ArgSpec[]; timeout_s: number; max_output_bytes: number; max_export_bytes: number };
type PoolRow = { id?: unknown; shape?: unknown; status?: unknown; updated_at?: unknown; body?: unknown; attested?: unknown };
export type RefusalCode = "field_not_accepted" | "script_id_required" | "credential_unavailable" | "allowlist_unreadable" | "no_local_pool_producer" | "not_allowlisted" | "unattested_entry" | "attestation_unverified" | "allowlist_entry_invalid" | "args_invalid" | "no_super_repo_clone" | "spawn_failed" | "mode_invalid" | "unknown_run" | "already_running" | "commit_unavailable" | "commit_not_on_branch" | "path_not_in_commit" | "submodule_unavailable" | "export_too_large" | "export_failed" | "symlink_escapes_snapshot";
export interface ScriptRunDeps { env?: Env; log?: (line: string) => void }
export function gitBlobSha(bytes: Uint8Array): string { return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex"); }

export function redactSecrets(text: string, secrets: readonly string[]): { text: string; redacted: boolean } {
  const ranges: Array<[number, number]> = [];
  for (const s of secrets) {
    if (!s) continue;
    const n = Math.min(KEY_WINDOW, s.length);
    for (let i = 0; i + n <= s.length; i++) {
      const w = s.slice(i, i + n);
      for (let at = text.indexOf(w); at !== -1; at = text.indexOf(w, at + 1)) ranges.push([at, at + n]);
    }
  }
  if (ranges.length === 0) return { text, redacted: false };
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "", pos = 0, cur: [number, number] | null = null;
  for (const r of ranges) {
    if (cur && r[0] <= cur[1]) { cur[1] = Math.max(cur[1], r[1]); continue; }
    if (cur) { out += text.slice(pos, cur[0]) + REDACTED; pos = cur[1]; }
    cur = [r[0], r[1]];
  }
  if (cur) { out += text.slice(pos, cur[0]) + REDACTED; pos = cur[1]; }
  return { text: out + text.slice(pos), redacted: true };
}
type AllowlistRead = { ok: true; rows: PoolRow[] } | { ok: false; code: "allowlist_unreadable" | "no_local_pool_producer"; why: string };

async function readAllowlistRows(env: Env): Promise<AllowlistRead> {
  const apiKey = env.METABOB_API_KEY?.trim() || undefined;
  const discoveryEndpoint = env.DISCOVERY_ENDPOINT?.trim() || "http://127.0.0.1:8100";
  // A fresh adapter per read: no cached producer list, so a run always sees the registry as it is now.
  const discovery = new HttpDiscoveryAdapter(new FetchAdapter(), discoveryEndpoint, { apiKey });
  const r = await discovery.lookup("poolImpulse");
  if (!r.ok) return { ok: false, code: "allowlist_unreadable", why: discovery.describe(r) };
  const local = [...new Set(r.producers.filter((p) => p.origin === "local" && p.resolveEndpoint).map((p) => p.resolveEndpoint))];
  if (local.length === 0) return { ok: false, code: "no_local_pool_producer", why: `no local-origin poolImpulse producer (${r.producers.length} non-local ignored)` };
  const rows: PoolRow[] = [];
  // Every state an approval can be in, not only "open": a retirement must be SEEN to win over a replayed
  // older "open" copy of the same id (development-vessel's read answers one status per request).
  for (const url of local) for (const status of ROW_STATUSES) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `ApiKey ${apiKey}` } : {}) },
        body: JSON.stringify({ impulse: { type: "poolImpulse", shape: SCRIPT_ALLOWLIST_SHAPE, status } }),
        signal: AbortSignal.timeout(POOL_READ_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false, code: "allowlist_unreadable", why: `pool producer ${url} answered HTTP ${res.status}` };
      const j = (await res.json()) as { body?: { impulses?: unknown } };
      const imps = j?.body?.impulses;
      if (!Array.isArray(imps)) return { ok: false, code: "allowlist_unreadable", why: `pool producer ${url} answered without an impulses array` };
      rows.push(...(imps as PoolRow[]));
    } catch (err) {
      return { ok: false, code: "allowlist_unreadable", why: `pool producer ${url}: ${String((err as Error)?.message ?? err)}` };
    }
  }
  return { ok: true, rows };
}

const isAttested = (r: PoolRow): boolean => {
  const a = r.attested as { by?: unknown } | undefined;
  return typeof a === "object" && a !== null && a.by === "operator";
};
const rowScriptId = (r: PoolRow): string | undefined => {
  const id = (r.body as { script_id?: unknown } | null | undefined)?.script_id;
  return typeof id === "string" ? id : undefined;
};

/** Key-sorted JSON. TWIN: development-vessel src/resolvers/pool-impulse.ts canonicalJson; change both. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

/** THE ORIGIN LINK IS NOT TRUSTED. Discovery stamps ANY authenticated plain registration "local"
 *  (discovery-vessel src/resolvers.ts localOrigin), so a producer listed as local may be a rogue one,
 *  and attested.key_id is a public identifier anyone can copy. What proves an approval is the stamp's
 *  signature: HMAC-SHA256 under this node's METABOB_API_KEY, computed by development-vessel's pool writer
 *  only after identity accepted an admin credential. A peer node's writer signs with its own key; a rogue
 *  producer has none. TWIN: development-vessel src/resolvers/pool-impulse.ts attestationSig. */
export function attestationSig(key: string, row: { id?: unknown; shape?: unknown; status?: unknown; body?: unknown }, keyId: string | null, at: string): string {
  return createHmac("sha256", key)
    .update(["substrate-pool-attestation/v1", String(row.id), String(row.shape), String(row.status), canonicalJson(row.body), keyId ?? "", at].join("\n"))
    .digest("hex");
}
function attestationVerified(r: PoolRow, key: string): boolean {
  const a = r.attested as { key_id?: unknown; at?: unknown; sig?: unknown } | undefined;
  if (!a || typeof a.sig !== "string" || !/^[0-9a-f]{64}$/.test(a.sig) || typeof a.at !== "string") return false;
  if (a.key_id !== null && a.key_id !== undefined && typeof a.key_id !== "string") return false;
  const want = Buffer.from(attestationSig(key, r, (a.key_id as string | null | undefined) ?? null, a.at), "hex");
  const got = Buffer.from(a.sig, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The approved entry for `scriptId`. Per POOL ID, the current state is the newest row whose operator stamp
 *  verifies (any status), so a newer signed retirement displaces an older signed "open" that a rogue
 *  producer replays; unverified rows never count, so a forged retirement displaces nothing. Among the ids
 *  whose current state is open and names this script_id, the newest wins. */
function pickEntry(rows: PoolRow[], scriptId: string, key: string): { ok: true; row: PoolRow } | { ok: false; code: "not_allowlisted" | "unattested_entry" | "attestation_unverified" } {
  const newest = (a: PoolRow, b: PoolRow) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
  const ofShape = rows.filter((r) => r.shape === SCRIPT_ALLOWLIST_SHAPE);
  const current = new Map<string, PoolRow>();
  for (const r of ofShape.filter((r) => isAttested(r) && attestationVerified(r, key)).sort(newest)) {
    const id = String(r.id ?? "");
    if (!current.has(id)) current.set(id, r);
  }
  const live = [...current.values()].filter((r) => r.status === "open" && rowScriptId(r) === scriptId).sort(newest);
  if (live.length > 0) return { ok: true, row: live[0]! };
  // No approval: say why, from the open rows that name this script_id.
  const mine = ofShape.filter((r) => r.status === "open" && rowScriptId(r) === scriptId);
  if (mine.length === 0) return { ok: false, code: "not_allowlisted" };
  const attested = mine.filter(isAttested);
  if (attested.length === 0) return { ok: false, code: "unattested_entry" };
  if (!attested.some((r) => attestationVerified(r, key))) return { ok: false, code: "attestation_unverified" };
  return { ok: false, code: "not_allowlisted" }; // verified, but superseded by a newer signed state of its id
}

/** A plain repo-relative path ("a/b/c"), or null: no leading "/" or "-", no "", ".", ".." segments, no NUL. */
function repoRelPath(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/\/+$/, "");
  if (!t || t.startsWith("/") || t.startsWith("-") || t.includes("\0") || t.includes("\\")) return null;
  return t.split("/").some((x) => x === "" || x === "." || x === "..") ? null : t;
}
const within = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + "/");
const posixDirname = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function parseEntry(body: unknown): { ok: true; entry: AllowlistEntry } | { ok: false; why: string } {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return { ok: false, why: "row body is not an object" };
  const { script_id, commit, args_schema } = b;
  if (typeof script_id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(script_id)) return { ok: false, why: "script_id must be 1-64 of [A-Za-z0-9._-]" };
  if ("blob_sha" in b) return { ok: false, why: "rows pin a commit now; blob_sha is no longer accepted (re-approve with commit + path)" };
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return { ok: false, why: "commit must be a 40-hex commit sha" };
  const path = repoRelPath(b.path);
  if (!path) return { ok: false, why: "path must be a plain repo-relative path (no '..', not absolute)" };
  if (!Array.isArray(b.export) || b.export.length === 0) return { ok: false, why: "export must list the subtrees the script needs" };
  const exportPaths = b.export.map(repoRelPath);
  if (exportPaths.some((e) => !e)) return { ok: false, why: "every export entry must be a plain repo-relative path" };
  if (!exportPaths.some((e) => within(path, e!))) return { ok: false, why: `path ${path} is not inside any export entry` };
  const subs: Record<string, string[]> = {};
  if (b.export_submodules !== undefined) {
    if (!b.export_submodules || typeof b.export_submodules !== "object" || Array.isArray(b.export_submodules)) return { ok: false, why: "export_submodules must map a submodule path to the subtrees to export" };
    for (const [k, v] of Object.entries(b.export_submodules as Record<string, unknown>)) {
      const key = repoRelPath(k), vals = Array.isArray(v) && v.length > 0 ? v.map(repoRelPath) : [null];
      if (!key || vals.some((x) => !x)) return { ok: false, why: `export_submodules ${k}: plain repo-relative paths only` };
      subs[key] = vals as string[];
    }
  }
  const writable: string[] = [];
  if (b.writable !== undefined) {
    if (!Array.isArray(b.writable)) return { ok: false, why: "writable must be an array of paths" };
    for (const w of b.writable) {
      const wp = repoRelPath(w);
      if (!wp) return { ok: false, why: "every writable entry must be a plain repo-relative path" };
      const hit = [posixDirname(path), ...Object.keys(subs)].find((c) => within(wp, c) || within(c, wp));
      if (hit !== undefined) return { ok: false, why: `writable ${wp} overlaps code at ${hit}` };
      writable.push(wp);
    }
  }
  const ancestorOf = b.ancestor_of === undefined ? DEFAULT_ANCESTOR_OF : b.ancestor_of;
  if (typeof ancestorOf !== "string" || !/^refs\/(remotes|heads)\/[A-Za-z0-9._\/-]+$/.test(ancestorOf) || ancestorOf.includes("..")) return { ok: false, why: "ancestor_of must be a refs/remotes/... or refs/heads/... ref" };
  const schema = args_schema ?? [];
  if (!Array.isArray(schema)) return { ok: false, why: "args_schema must be an array" };
  const names = new Set<string>();
  for (const s of schema as ArgSpec[]) {
    if (!s || typeof s.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s.name) || names.has(s.name)) return { ok: false, why: "every arg needs a unique name" };
    names.add(s.name);
    if (s.type !== "string" && s.type !== "integer" && s.type !== "boolean") return { ok: false, why: `arg ${s.name}: type must be string, integer or boolean` };
    if (s.flag !== undefined && (typeof s.flag !== "string" || !/^--?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(s.flag))) return { ok: false, why: `arg ${s.name}: flag must look like -x or --name` };
    if (s.type === "boolean" && !s.flag) return { ok: false, why: `arg ${s.name}: a boolean arg needs a flag` };
    if (s.type === "string") {
      const hasEnum = Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((e) => typeof e === "string"), hasPattern = typeof s.pattern === "string" && s.pattern.length > 0;
      if (!hasEnum && !hasPattern) return { ok: false, why: `arg ${s.name}: a string arg must be constrained by enum or pattern` };
      if (hasPattern) { try { new RegExp(`^(?:${s.pattern})$`, "u"); } catch { return { ok: false, why: `arg ${s.name}: pattern does not compile` }; } }
    }
  }
  const num = (v: unknown, dflt: number, max: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : dflt);
  return { ok: true, entry: { script_id, commit, path, export: exportPaths as string[], export_submodules: subs, writable, ancestor_of: ancestorOf, args_schema: schema as ArgSpec[], timeout_s: num(b.timeout_s, DEFAULT_TIMEOUT_S, MAX_ASYNC_TIMEOUT_S), max_output_bytes: num(b.max_output_bytes, DEFAULT_OUTPUT_BYTES, MAX_OUTPUT_BYTES), max_export_bytes: num(b.max_export_bytes, MAX_EXPORT_BYTES, MAX_EXPORT_BYTES) } };
}

export function buildArgv(schema: ArgSpec[], raw: unknown): { ok: true; argv: string[]; args: Record<string, unknown> } | { ok: false; why: string } {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, why: "args must be an object of name → value" };
  const given = raw as Record<string, unknown>, known = new Set(schema.map((s) => s.name)), unknown = Object.keys(given).filter((k) => !known.has(k));
  if (unknown.length > 0) return { ok: false, why: `unknown arg(s): ${unknown.join(", ")}` };
  const argv: string[] = [], args: Record<string, unknown> = {};
  for (const s of schema) {
    const v = given[s.name];
    if (v === undefined || v === null) { if (s.required) return { ok: false, why: `arg ${s.name} is required` }; continue; }
    if (s.type === "boolean") {
      if (typeof v !== "boolean") return { ok: false, why: `arg ${s.name} must be a boolean` };
      if (v) argv.push(s.flag!);
      args[s.name] = v; continue;
    }
    let value: string;
    if (s.type === "integer") {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) return { ok: false, why: `arg ${s.name} must be an integer` };
      if (typeof s.min === "number" && v < s.min) return { ok: false, why: `arg ${s.name} is below ${s.min}` };
      if (typeof s.max === "number" && v > s.max) return { ok: false, why: `arg ${s.name} is above ${s.max}` };
      value = String(v);
    } else {
      if (typeof v !== "string") return { ok: false, why: `arg ${s.name} must be a string` };
      const maxLen = typeof s.max_length === "number" && s.max_length > 0 ? s.max_length : DEFAULT_STRING_MAX;
      if (v.length === 0 || v.length > maxLen) return { ok: false, why: `arg ${s.name} must be 1-${maxLen} characters` };
      if (/[\0\r\n]/.test(v)) return { ok: false, why: `arg ${s.name} contains a NUL or newline` };
      const inEnum = Array.isArray(s.enum) && s.enum.includes(v);
      if (v.startsWith("-") && !inEnum) return { ok: false, why: `arg ${s.name} may not start with '-'` };
      if (Array.isArray(s.enum) && s.enum.length > 0 && !inEnum) return { ok: false, why: `arg ${s.name} must be one of the approved values` };
      if (typeof s.pattern === "string" && s.pattern.length > 0 && !new RegExp(`^(?:${s.pattern})$`, "u").test(v)) return { ok: false, why: `arg ${s.name} does not match the approved pattern` };
      value = v;
    }
    if (s.flag) argv.push(s.flag);
    argv.push(value); args[s.name] = v;
  }
  return { ok: true, argv, args };
}

export function scriptRunnerEnv(base: Env, scriptDir?: string): Record<string, string> {
  const home = base.HOME?.trim() || "/root", out: Record<string, string> = { PATH: `${home}/.bun/bin:${base.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`, HOME: home };
  if (base.LANG?.trim()) out.LANG = base.LANG;
  if (base.METABOB_API_KEY?.trim()) out.METABOB_API_KEY = base.METABOB_API_KEY;
  if (base.METABOB_ENDPOINT?.trim()) out.METABOB_ENDPOINT = base.METABOB_ENDPOINT;
  if (scriptDir) out.SUBSTRATE_SCRIPT_DIR = scriptDir;
  return out;
}
const REAPER = join(import.meta.dir, "script-runner-reaper.ts");
export function redactThenCap(bytes: Uint8Array, cap: number, secrets: readonly string[]): { text: string; redacted: boolean } {
  const r = redactSecrets(new TextDecoder("utf-8", { fatal: false }).decode(bytes), secrets), enc = new TextEncoder().encode(r.text);
  return enc.byteLength <= cap ? r : { text: new TextDecoder("utf-8", { fatal: false }).decode(enc.subarray(0, cap)), redacted: r.redacted };
}

export async function drainCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<{ bytes: Uint8Array; total: number; truncated: boolean }> {
  const kept: Uint8Array[] = [];
  let keptLen = 0;
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (keptLen < cap) {
      const take = value.subarray(0, Math.min(value.byteLength, cap - keptLen));
      kept.push(take);
      keptLen += take.byteLength;
    }
  }
  const bytes = new Uint8Array(keptLen);
  let o = 0;
  for (const k of kept) { bytes.set(k, o); o += k.byteLength; }
  return { bytes, total, truncated: total > keptLen };
}

// In-memory async run registry (sync <=900s, async <=3h; one run in flight per script_id).
type RunRecord = { script_id: string; started_at: number; finished_at?: number; result?: Record<string, unknown> };
const runs = new Map<string, RunRecord>(), inFlight = new Map<string, string>();
let resultTtlMs = DEFAULT_RESULT_TTL_MS;
export function __setScriptRunTtlMsForTests(ms: number | null): void { resultTtlMs = ms ?? DEFAULT_RESULT_TTL_MS; }
function sweepExpired(log: (l: string) => void): void {
  const now = Date.now();
  for (const [id, r] of runs) if (r.finished_at !== undefined && now - r.finished_at > resultTtlMs) { runs.delete(id); log(`[script-runner] expired run_id=${id} script_id=${r.script_id}`); }
}

type SubExport = { key: string; sha: string; paths: string[] };
type Prepared = { entry: AllowlistEntry; argv: string[]; args: Record<string, unknown>; root: string; subs: SubExport[] };
const gitEnv = (env: Env) => ({ PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: env.HOME ?? "/root" });
function gitSync(cwd: string, args: string[], env: Env): { code: number; out: string; err: string } {
  try {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv(env), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: EXPORT_STEP_MS });
    return { code: r.exitCode ?? -1, out: new TextDecoder().decode(r.stdout ?? new Uint8Array()), err: new TextDecoder().decode(r.stderr ?? new Uint8Array()) };
  } catch (e) { return { code: -1, out: "", err: String((e as Error)?.message ?? e) }; }
}

function gateCommit(root: string, e: AllowlistEntry, env: Env): { ok: true; subs: SubExport[] } | { ok: false; code: RefusalCode; why: string } {
  if (gitSync(root, ["cat-file", "-e", `${e.commit}^{commit}`], env).code !== 0) return { ok: false, code: "commit_unavailable", why: `${e.commit} is not a commit in the clone's object store` };
  const anc = gitSync(root, ["merge-base", "--is-ancestor", e.commit, e.ancestor_of], env);
  if (anc.code === 1) return { ok: false, code: "commit_not_on_branch", why: `${e.commit} is not an ancestor of ${e.ancestor_of}` };
  if (anc.code !== 0) return { ok: false, code: "commit_not_on_branch", why: `cannot check ancestry against ${e.ancestor_of} (ref unavailable in the clone)` };
  const m = /^(\d{6}) (\w+) [0-9a-f]{40}\t(.*)$/.exec(gitSync(root, ["ls-tree", e.commit, "--", e.path], env).out.trim());
  if (!m || m[3] !== e.path || m[2] !== "blob" || (m[1] !== "100644" && m[1] !== "100755")) return { ok: false, code: "path_not_in_commit", why: `${e.path} is not a regular file in ${e.commit}` };
  const subs: SubExport[] = [];
  for (const [key, paths] of Object.entries(e.export_submodules)) {
    const sl = /^160000 commit ([0-9a-f]{40})\t(.*)$/.exec(gitSync(root, ["ls-tree", e.commit, "--", key], env).out.trim());
    if (!sl || sl[2] !== key) return { ok: false, code: "submodule_unavailable", why: `${key} is not a submodule in ${e.commit}` };
    if (gitSync(join(root, key), ["cat-file", "-e", `${sl[1]}^{commit}`], env).code !== 0) return { ok: false, code: "submodule_unavailable", why: `${key}@${sl[1]} is not in the clone (is the submodule initialised?)` };
    subs.push({ key, sha: sl[1]!, paths });
  }
  return { ok: true, subs };
}

async function archiveInto(cwd: string, rev: string, paths: string[], dest: string, tarPath: string, budget: number, env: Env): Promise<{ ok: true; bytes: number } | { ok: false; code: RefusalCode; why: string }> {
  const p = Bun.spawn(["git", "archive", "--format=tar", rev, "--", ...paths], { cwd, env: gitEnv(env), stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(EXPORT_STEP_MS) });
  const w = Bun.file(tarPath).writer(), reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > budget) { try { p.kill("SIGKILL"); } catch {} await w.end(); return { ok: false, code: "export_too_large", why: `the export exceeds max_export_bytes (${budget} bytes left)` }; }
    w.write(value);
  }
  await w.end();
  const code = await p.exited;
  if (code !== 0) return { ok: false, code: "export_failed", why: `git archive ${rev} exited ${code}: ${(await new Response(p.stderr as ReadableStream).text()).slice(0, 300)}` };
  mkdirSync(dest, { recursive: true });
  const x = Bun.spawnSync(["tar", "-x", "--no-same-owner", "-f", tarPath, "-C", dest], { env: gitEnv(env), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: EXPORT_STEP_MS });
  rmSync(tarPath, { force: true });
  if (x.exitCode !== 0) return { ok: false, code: "export_failed", why: `tar exited ${x.exitCode}` };
  return { ok: true, bytes: total };
}

function outwardSymlink(tree: string): string | null {
  const stack = [tree];
  while (stack.length) {
    const dir = stack.pop()!;
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const at = join(dir, n);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(at); } catch { continue; }
      if (st.isSymbolicLink()) { const to = resolvePath(dirname(at), readlinkSync(at)); if (!(to === tree || to.startsWith(tree + sep))) return relative(tree, at); }
      else if (st.isDirectory()) stack.push(at);
    }
  }
  return null;
}

function linkWritable(tree: string, root: string, w: string): string | null {
  const target = join(root, w);
  mkdirSync(target, { recursive: true });
  const real = realpathSync(target), realRoot = realpathSync(root);
  if (!(real === realRoot || real.startsWith(realRoot + sep))) return `writable ${w} resolves outside the clone`;
  let cur = tree;
  for (const part of w.split("/").slice(0, -1)) {
    cur = join(cur, part);
    try { if (lstatSync(cur).isSymbolicLink()) return `writable ${w} would pass through a symlink in the snapshot`; } catch { mkdirSync(cur, { mode: 0o700 }); }
  }
  const at = join(tree, w);
  rmSync(at, { recursive: true, force: true });
  symlinkSync(real, at);
  return null;
}

export async function runAllowlistedScript(pointer: Record<string, unknown>, deps: ScriptRunDeps = {}): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env, secrets = [env.METABOB_API_KEY ?? ""].filter((s) => s.length > 0);
  const log = (line: string) => (deps.log ?? ((l: string) => console.log(l)))(redactSecrets(line, secrets).text);
  const scriptId = typeof pointer.script_id === "string" ? pointer.script_id : undefined;
  const refuse = (code: RefusalCode, why: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const error = redactSecrets(`${code}: ${why}`, secrets).text;
    log(`[script-runner] REFUSED script_id=${JSON.stringify(scriptId ?? null)} reason=${code} (${why})`);
    return { shape: SCRIPT_RUN_SHAPE, ok: false, refused: code, error, script_id: scriptId ?? null, ...extra };
  };
  sweepExpired(log);
  if (pointer.run_id !== undefined) {
    const runId = typeof pointer.run_id === "string" ? pointer.run_id : "", rec = runs.get(runId);
    if (!rec) return refuse("unknown_run", `no run ${JSON.stringify(runId.slice(0, 80))} is held here (never started, expired, or this vessel restarted)`);
    return rec.result ?? { shape: SCRIPT_RUN_SHAPE, status: "running", run_id: runId, script_id: rec.script_id, started_at: new Date(rec.started_at).toISOString(), elapsed_ms: Date.now() - rec.started_at };
  }
  const mode = pointer.mode ?? "sync";
  if (mode !== "sync" && mode !== "async") return refuse("mode_invalid", `mode must be "sync" or "async"`);
  const forbidden = FORBIDDEN_POINTER_FIELDS.filter((k) => pointer[k] !== undefined);
  if (forbidden.length > 0) return refuse("field_not_accepted", `the caller may send only script_id, args and mode; refused: ${forbidden.join(", ")}`);
  if (!scriptId) return refuse("script_id_required", "script_id is required");
  if (secrets.length === 0) return refuse("credential_unavailable", "this vessel has no METABOB_API_KEY to inject");
  const read = await readAllowlistRows(env).catch((e) => ({ ok: false as const, code: "allowlist_unreadable" as const, why: String((e as Error)?.message ?? e) }));
  if (!read.ok) return refuse(read.code, read.why);
  const picked = pickEntry(read.rows, scriptId, secrets[0]!);
  if (!picked.ok) return refuse(picked.code, picked.code === "unattested_entry" ? "the only rows for this script_id carry no operator attestation" : picked.code === "attestation_unverified" ? "no operator stamp for this script_id carries a valid signature under this node's key (unsigned, signed by another node, or altered after signing)" : "no open scriptRunnerAllowlist row names this script_id");
  const parsed = parseEntry(picked.row.body);
  if (!parsed.ok) return refuse("allowlist_entry_invalid", parsed.why);
  const entry = parsed.entry, argv = buildArgv(entry.args_schema, pointer.args);
  if (!argv.ok) return refuse("args_invalid", argv.why);
  const root = env.SUPER_REPO_DIR?.trim() || containmentZones(env).supers[0];
  if (!root) return refuse("no_super_repo_clone", "no live super-repo clone is configured on this node");
  try {
    if (!lstatSync(join(root, ".git")).isDirectory()) return refuse("no_super_repo_clone", "super-repo clone path is not a git repository (missing .git directory)");
    const gitCheck = gitSync(root, ["rev-parse", "--is-inside-work-tree"], env);
    if (gitCheck.code !== 0 || gitCheck.out.trim() !== "true") return refuse("no_super_repo_clone", "super-repo clone path is not a live git work tree");
  } catch (e) { return refuse("no_super_repo_clone", `super-repo clone path does not exist or is inaccessible: ${(e as Error)?.message ?? e}`); }
  const gate = gateCommit(root, entry, env);
  if (!gate.ok) return refuse(gate.code, gate.why);
  const holder = inFlight.get(entry.script_id);
  if (holder) return refuse("already_running", `script ${entry.script_id} already has run ${holder} in flight; poll it with {run_id}`, { run_id: holder });
  const runId = crypto.randomUUID();
  inFlight.set(entry.script_id, runId);
  const timeoutS = mode === "async" ? entry.timeout_s : Math.min(entry.timeout_s, MAX_TIMEOUT_S);
  const prepared: Prepared = { entry, argv: argv.argv, args: argv.args, root, subs: gate.subs };
  if (mode === "sync") {
    try { return await execute(prepared, timeoutS, env, secrets, log, null); } finally { inFlight.delete(entry.script_id); }
  }
  const startedAt = Date.now();
  runs.set(runId, { script_id: entry.script_id, started_at: startedAt });
  log(`[script-runner] started run_id=${runId} script_id=${entry.script_id} commit=${entry.commit.slice(0, 12)} timeout_s=${timeoutS}`);
  void execute(prepared, timeoutS, env, secrets, log, runId)
    .catch((e) => ({ shape: SCRIPT_RUN_SHAPE, ok: false, script_id: entry.script_id, error: `script runner failed: ${(e as Error)?.name ?? "error"}` }) as Record<string, unknown>)
    .then((result) => { runs.set(runId, { script_id: entry.script_id, started_at: startedAt, finished_at: Date.now(), result: { ...result, run_id: runId, status: "finished" } }); })
    .finally(() => { if (inFlight.get(entry.script_id) === runId) inFlight.delete(entry.script_id); });
  return { shape: SCRIPT_RUN_SHAPE, status: "running", run_id: runId, script_id: entry.script_id, timeout_s: timeoutS };
}

async function execute(p: Prepared, timeoutS: number, env: Env, secrets: string[], log: (l: string) => void, runId: string | null): Promise<Record<string, unknown>> {
  const { entry } = p;
  const refuseRun = (code: RefusalCode, why: string): Record<string, unknown> => {
    const w = redactSecrets(why, secrets).text;
    log(`[script-runner] REFUSED script_id=${JSON.stringify(entry.script_id)} reason=${code} (${w})`);
    return { shape: SCRIPT_RUN_SHAPE, ok: false, refused: code, error: `${code}: ${w}`, script_id: entry.script_id };
  };
  let tmp: string;
  try { tmp = mkdtempSync(join(tmpdir(), "script-runner-")); chmodSync(tmp, 0o700); } catch (e) { return refuseRun("spawn_failed", `private snapshot: ${String((e as Error)?.message ?? e)}`); }
  try {
    const tree = join(tmp, "tree");
    mkdirSync(tree, { mode: 0o700 }); chmodSync(tree, 0o700);
    let budget = entry.max_export_bytes;
    const main = await archiveInto(p.root, entry.commit, entry.export, tree, join(tmp, "export.tar"), budget, env);
    if (!main.ok) return refuseRun(main.code, main.why);
    budget -= main.bytes;
    for (const sub of p.subs) {
      const r = await archiveInto(join(p.root, sub.key), sub.sha, sub.paths, join(tree, sub.key), join(tmp, "export.tar"), budget, env);
      if (!r.ok) return refuseRun(r.code === "export_failed" ? "submodule_unavailable" : r.code, `${sub.key}: ${r.why}`);
      budget -= r.bytes;
    }
    const out = outwardSymlink(tree);
    if (out) return refuseRun("symlink_escapes_snapshot", `the export holds a committed symlink that points outside the snapshot: ${out}`);
    for (const w of entry.writable) { const bad = linkWritable(tree, p.root, w); if (bad) return refuseRun("export_failed", bad); }
    const script = join(tree, entry.path);
    try { if (!lstatSync(script).isFile()) return refuseRun("path_not_in_commit", `${entry.path} is not a regular file in the snapshot`); }
    catch { return refuseRun("path_not_in_commit", `${entry.path} is missing from the snapshot`); }
    return await executeCopy(p, script, tree, timeoutS, env, secrets, log, runId);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch (e) { log(`[script-runner] could not remove private snapshot ${tmp}: ${String((e as Error)?.message ?? e)}`); }
  }
}

async function executeCopy(p: Prepared, copy: string, tree: string, timeoutS: number, env: Env, secrets: string[], log: (l: string) => void, runId: string | null): Promise<Record<string, unknown>> {
  const { entry } = p, started = Date.now();
  let timedOut = false, proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([process.execPath, REAPER, "bash", copy, ...p.argv], { cwd: tree, env: scriptRunnerEnv(env, dirname(copy)), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (e) {
    const why = redactSecrets(String((e as Error)?.message ?? e), secrets).text;
    log(`[script-runner] REFUSED script_id=${JSON.stringify(entry.script_id)} reason=spawn_failed (${why})`);
    return { shape: SCRIPT_RUN_SHAPE, ok: false, refused: "spawn_failed", error: `spawn_failed: ${why}`, script_id: entry.script_id };
  }
  const timer = setTimeout(() => { timedOut = true; killTree(proc.pid); }, timeoutS * 1000);
  let out: Awaited<ReturnType<typeof drainCapped>>, err: Awaited<ReturnType<typeof drainCapped>>, exitCode: number | null;
  try {
    const exited = proc.exited.then((c) => { try { process.kill(-proc.pid, "SIGKILL"); } catch {} return c; });
    const keep = entry.max_output_bytes + Math.max(0, ...secrets.map((k) => Buffer.byteLength(k)));
    [out, err, exitCode] = await Promise.all([drainCapped(proc.stdout as ReadableStream<Uint8Array>, keep), drainCapped(proc.stderr as ReadableStream<Uint8Array>, keep), exited]);
  } finally { clearTimeout(timer); }
  const duration_ms = Date.now() - started, so = redactThenCap(out.bytes, entry.max_output_bytes, secrets), se = redactThenCap(err.bytes, entry.max_output_bytes, secrets);
  const run = {
    script_id: entry.script_id, commit: entry.commit, path: entry.path, args: p.args, exit_code: exitCode, timed_out: timedOut, timeout_s: timeoutS,
    duration_ms, stdout_bytes: out.total, stderr_bytes: err.total, stdout_truncated: out.total > entry.max_output_bytes, stderr_truncated: err.total > entry.max_output_bytes,
    redacted: so.redacted || se.redacted,
  };
  log(`[script-runner] ${runId ? `finished run_id=${runId}` : "ran"} script_id=${entry.script_id} commit=${entry.commit.slice(0, 12)} args=${JSON.stringify(p.args)} exit=${exitCode} timed_out=${timedOut} duration_ms=${duration_ms} stdout=${out.total}B stderr=${err.total}B${run.stdout_truncated || run.stderr_truncated ? " truncated" : ""}${run.redacted ? " redacted" : ""}`);
  return { shape: SCRIPT_RUN_SHAPE, ok: !timedOut && exitCode === 0, script_id: entry.script_id, exit_code: exitCode, stdout: so.text, stderr: se.text, run };
}
