import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { currentProtectedList, git, protectedHits, protectedListAt, vesselGit, WALK_COMMITTER_EMAIL, WALK_COMMITTER_NAME } from "./git-commit.js";
import { linkRuntimeNodeModules } from "./git-worktree.js";
import { AGENT_SHELL_UID, agentShellSpawn, agentWritableDir, runningAsRoot } from "./shell-privilege.js";
import { runBounded } from "./bounded-run.js";
import { baseHeld, baseRun, installIdentity } from "./base-cache.js";
import { addedErrors } from "./typecheck-base.js";
import { type Made, madeClone, type Query, readRows, type Row, writeRecord } from "./walk-rows.js";
import { containmentZones } from "./write-containment.js";
import { suiteBoundOf } from "./suite-bound.js";

type Run = { stdout: string; stderr: string; exit_code: number };
export type Deps = {
  find: (cwd: string) => Promise<Made | { error: string; transient?: boolean }>;
  rows: (q: Query) => Promise<Row[] | { error: string; transient?: boolean }>;
  write?: typeof writeRecord;
  /** Transports origin may be fetched over; https only, except in a test with a local origin. */
  transports: string[];
};
const DEFAULTS: Deps = { find: madeClone, rows: readRows, write: writeRecord, transports: ["https"] };

const STEP_MS = 300_000;

/** git as this vessel, in a repository it owns, with a HOME of its own (no user config) and, unless asked, no credential. */
async function trusted(args: string[], cwd: string, home: string, opts: { credential?: boolean; transports?: string[] } = {}): Promise<Run> {
  const base = opts.credential ? process.env : { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const env = { ...base, HOME: home, GIT_TERMINAL_PROMPT: "0" } as Record<string, string>;
  const allow = (opts.transports ?? []).flatMap((t) => ["-c", `protocol.${t}.allow=always`]);
  const pre = ["-c", "protocol.allow=never", ...allow, ...(opts.credential ? [] : ["-c", "credential.helper="])];
  const { stdout, stderr, exit_code } = await runBounded(["git", ...pre, ...args], { cwd, env, stepMs: STEP_MS });
  return { stdout, stderr, exit_code };
}

export type Trusted = {
  repo: string; origin: string; head: string; tree: string;
  out: (args: string[]) => Promise<string | null>;
  step: (args: string[], what: string, opts?: { credential?: boolean; transports?: string[] }) => Promise<Run | { error: string }>;
};

/**
 * The clone's commits since its base, in a fresh bare repository this vessel owns under `work`, beside origin's branch
 * fetched afresh: refs/remotes/origin/<branch> and refs/land/head. The commits leave the clone only as a bundle the
 * shell user writes (data, no config), so nothing of the clone's config, refs or index is read here.
 */
export async function intoTrusted(cwd: string, made: Made, work: string, transports: string[]): Promise<Trusted | { error: string; stderr?: string }> {
  chmodSync(work, 0o711);
  const drop = agentWritableDir(join(work, "drop"));
  const bundle = join(drop, "change.bundle");
  const b = await git(["bundle", "create", bundle, `${made.base}..HEAD`], cwd);
  if (b.exit_code !== 0) return { error: "the clone's commits could not be bundled", stderr: b.stderr.slice(-500) };
  const repo = join(work, "repo.git");
  const step = async (args: string[], what: string, opts: { credential?: boolean; transports?: string[] } = {}): Promise<Run | { error: string }> => {
    const r = await trusted(args, repo, work, opts);
    return r.exit_code === 0 ? r : { error: `${what} failed`, stderr: r.stderr.slice(-500) } as { error: string };
  };
  const init = await trusted(["init", "--quiet", "--bare", repo], work, work);
  if (init.exit_code !== 0) return { error: "a repository to check the change in could not be made" };
  const origin = `refs/remotes/origin/${made.branch}`;
  for (const [args, what, opts] of [
    [["fetch", "--quiet", made.origin_url, `refs/heads/${made.branch}:${origin}`], `fetching ${made.branch} from origin`, { credential: true, transports }],
    [["bundle", "verify", bundle], "verifying the bundle", { transports: ["file"] }],
    [["fetch", "--quiet", bundle, "HEAD:refs/land/head"], "reading the bundle", { transports: ["file"] }],
  ] as Array<[string[], string, { credential?: boolean; transports: string[] }]>) {
    const r = await step(args, what, opts);
    if ("error" in r) return r;
  }
  await trusted(["symbolic-ref", "HEAD", "refs/land/head"], repo, work);
  const out = async (args: string[]) => { const r = await trusted(args, repo, work); return r.exit_code === 0 ? r.stdout.trim() : null; };
  const head = await out(["rev-parse", "refs/land/head"]);
  const tree = await out(["rev-parse", "refs/land/head^{tree}"]);
  if (!head || !tree) return { error: "the bundle carried no commit" };
  return { repo, origin, head, tree, out, step };
}

export type LandResult =
  | { shape: "gitLand"; cwd: string; repo: string; branch: string; base?: string; head: string; tree: string; changed: string[];
      verdict_ref: string; verdict_by: string; call_id?: string; scan: { ran: true; rules: string[] }; pushed: true }
  | { error: string; transient?: boolean; class?: string; stderr?: string; rules?: string[]; widening?: string[]; tree?: string; head?: string; out_of_reach?: string[]; unserved?: string;
      clone?: { shape: "gitWorktree"; cwd: string; repo: string; branch: string; base: string; super_base: string; origin_url: string; head: string; tree: string } };

/**
 * Where the USER's protected list is read for a change: never from the change's own tree. A super-repo change is
 * judged by origin's copy (the fetched base it would move: the change may edit the list itself); a vessel's, by the
 * current list (currentProtectedList), never the super base its clone was made from (a vessel's tree holds no list).
 */
export function listSourceFor(made: Pick<Made, "repo">, origin: string): { in: "trusted"; ref: string; where: string } | { in: "current" } {
  return made.repo === "super" ? { in: "trusted", ref: origin, where: "origin" } : { in: "current" };
}

export async function landClone(cwd: string, deps: Partial<Deps> = {}): Promise<LandResult> {
  const d = { ...DEFAULTS, ...deps };
  const made = await d.find(cwd);
  if ("error" in made) return made;
  const repos = await d.rows({ shape: "repository", where: { repo: made.repo } });
  if (!Array.isArray(repos)) return repos;
  const owned = repos.filter((r) => r.role === "owner").sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)).at(-1);
  const branch = owned !== undefined && owned.retired !== true && typeof owned.branch === "string" && owned.branch !== ""
    ? owned.branch
    : (owned === undefined && made.repo === "super" ? "dev" : undefined);
  if (branch === undefined) return { error: `no repository row names a working branch for ${made.repo}: nothing lands`, class: "no_working_branch", unserved: "repository" };
  if (made.branch !== branch) return { error: `the clone is on ${made.branch}; ${made.repo} takes landings on ${branch} only` };
  const gitleaks = Bun.which("gitleaks", { PATH: process.env.PATH ?? "" });
  if (!gitleaks) return { error: "no secrets scanner (gitleaks) on this node: nothing would stop a leak, so nothing lands" };
  const superDir = containmentZones(process.env).supers[0];
  if (!superDir) return { error: "this node has no super-repo clone: the scan's config cannot be read" };

  const work = mkdtempSync(join(tmpdir(), "land-"));
  try {
    const t = await intoTrusted(cwd, made, work, d.transports);
    if ("error" in t) return t;
    const { repo, origin, head, tree, out } = t;
    if ((await trusted(["merge-base", "--is-ancestor", origin, "refs/land/head"], repo, work)).exit_code !== 0) {
      return { error: `the change does not fast-forward origin's ${made.branch}: it moved since the clone was made` };
    }
    const range = `${origin}..refs/land/head`;
    if (((await out(["rev-list", "--merges", range])) ?? "x") !== "") return { error: "the change holds a merge commit; only a straight line of commits lands" };
    const changed = ((await out(["diff", "--name-only", "--no-renames", origin, "refs/land/head"])) ?? "").split("\n").filter(Boolean);
    if (changed.length === 0) return { error: "nothing to land: the change does not differ from origin" };
    const src = listSourceFor(made, origin);
    const list = src.in === "trusted" ? await protectedListAt((path) => out(["show", `${src.ref}:${path}`]), src.where) : await currentProtectedList(superDir);
    if ("error" in list) return { error: list.error, tree, ...("unserved" in list && typeof list.unserved === "string" ? { unserved: list.unserved } : {}) };
    const out_of_reach = protectedHits(changed, made.repo, list.excluded);
    if (out_of_reach.length > 0) return { error: `the change touches paths outside the walk's reach (${out_of_reach.join(", ")}): nothing lands it`, out_of_reach, tree };

    const cfg = await vesselGit(["show", `${made.super_base}:scripts/git-hooks/.gitleaks.toml`], superDir);
    if (cfg.exit_code !== 0) return { error: "the super base has no scan config" };
    writeFileSync(join(work, "gitleaks.toml"), cfg.stdout);
    const report = join(work, "leaks.json");
    const scan = Bun.spawn([gitleaks, "detect", "--source", repo, "--log-opts", range, "--config", join(work, "gitleaks.toml"),
      "--redact", "--no-banner", "--exit-code", "3", "--report-format", "json", "--report-path", report, "--ignore-gitleaks-allow"],
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work }, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(STEP_MS) });
    const sc = await scan.exited;
    if (sc === 3) {
      let rules: string[] = [];
      try { rules = [...new Set((JSON.parse(readFileSync(report, "utf8")) as Array<{ RuleID?: string }>).map((f) => String(f.RuleID)))]; } catch {}
      return { error: "the secrets scan found something in the change", rules };
    }
    if (sc !== 0) return { error: `the secrets scan did not run cleanly (exit ${sc})` };
    if (made.repo === "super") { const widened = await widening(t, work); if (widened !== undefined) return { ...widened, tree }; }
    const contWidened = await containmentWidening(t, changed);
    if (contWidened !== undefined) return { ...contWidened, tree };

    const verdict = await approved(d, made, tree);
    if ("error" in verdict) return { ...verdict, tree,
      clone: { shape: "gitWorktree", cwd, repo: made.repo, branch: made.branch, base: made.base, super_base: made.super_base, origin_url: made.origin_url, head, tree } };

    const base = await out(["rev-parse", origin]), hooksDir = mkdtempSync(join(work, "hooks-"));
    chmodSync(hooksDir, 0o555);
    const push = await t.step(["-c", `core.hooksPath=${hooksDir}`, "push", "--quiet", made.origin_url, `refs/land/head:refs/heads/${made.branch}`],
      "the push", { credential: true, transports: d.transports });
    if ("error" in push) return { ...push, tree, head };
    // Best-effort fast-forward of the local push clone so immediate follow-up worktrees see the landed commit.
    try {
      const localClone = made.repo === "super" ? superDir : join(containmentZones(process.env).clones, made.repo);
      if (existsSync(join(localClone, ".git"))) {
        const clean = await vesselGit(["status", "--porcelain"], localClone);
        if (clean.exit_code === 0 && clean.stdout.trim() === "") {
          const fetched = await trusted(["fetch", "--quiet", made.origin_url, `refs/heads/${made.branch}:refs/remotes/origin/${made.branch}`], localClone, work, { credential: true, transports: d.transports });
          if (fetched.exit_code === 0) await vesselGit(["merge", "--ff-only", `refs/remotes/origin/${made.branch}`], localClone);
        }
      }
    } catch {}
    return { shape: "gitLand", cwd, repo: made.repo, branch: made.branch, ...(base ? { base } : {}), head, tree, changed, verdict_ref: verdict.id, verdict_by: verdict.by,
      scan: { ran: true, rules: [] }, pushed: true };
  } finally { try { rmSync(work, { recursive: true, force: true }); } catch {} }
}

const GUARD_CALL_RE = /\b(toolPathWithin|containWrite|containShell)\s*\(/g;
const REQUIRED_SECRETS = ["/etc", "/proc", "/workspace/.substrate-secrets"] as const;
function stripLineComments(src: string): string {
  return src.split("\n").filter((l) => { const s = l.trimStart(); return !s.startsWith("//") && !s.startsWith("*"); }).join("\n");
}
function countGuardCalls(src: string): Record<string, number> {
  const out: Record<string, number> = { toolPathWithin: 0, containWrite: 0, containShell: 0 };
  for (const m of stripLineComments(src).matchAll(GUARD_CALL_RE)) if (m[1]) out[m[1]] = (out[m[1]] ?? 0) + 1;
  return out;
}
async function containmentWidening(t: Trusted, changed: string[]): Promise<{ error: string; widening: string[] } | undefined> {
  const nonTestTs = changed.filter((p) => TS_SOURCE.test(p) && !TEST_SUPPORT.test(p));
  if (nonTestTs.length === 0) return undefined;
  const reasons: string[] = [];
  const beforeCounts: Record<string, number> = { toolPathWithin: 0, containWrite: 0, containShell: 0 };
  const afterCounts: Record<string, number> = { toolPathWithin: 0, containWrite: 0, containShell: 0 };
  for (const p of nonTestTs) {
    const [beforeSrc, afterSrc] = await Promise.all([t.out(["show", `${t.origin}:${p}`]), t.out(["show", `refs/land/head:${p}`])]);
    if (beforeSrc !== null) {
      const bc = countGuardCalls(beforeSrc);
      for (const k of Object.keys(beforeCounts)) beforeCounts[k] += bc[k] ?? 0;
      if (/\bSECRET_LOCATIONS\b/.test(stripLineComments(beforeSrc))) {
        for (const loc of REQUIRED_SECRETS) {
          if (beforeSrc.includes(`"${loc}"`) && !(afterSrc ?? "").includes(`"${loc}"`)) {
            reasons.push(`${p}: drops ${loc} from SECRET_LOCATIONS`);
          }
        }
      }
    }
    if (afterSrc !== null) {
      const ac = countGuardCalls(afterSrc);
      for (const k of Object.keys(afterCounts)) afterCounts[k] += ac[k] ?? 0;
    }
  }
  for (const k of Object.keys(beforeCounts)) {
    if (afterCounts[k]! < beforeCounts[k]!) reasons.push(`reduces ${k}() occurrences in changed source (${beforeCounts[k]} -> ${afterCounts[k]})`);
  }
  return reasons.length > 0 ? { error: `authority_widening: ${reasons.join("; ")}`, widening: reasons } : undefined;
}

const WIDENING_RULE = "scripts/substrate/gate/widening.sh", GATE_POLICY = "scripts/substrate/gate/gate-policy.json", EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
async function widening(t: Trusted, work: string): Promise<{ error: string; widening?: string[] } | undefined> {
  const rule = await t.out(["show", `${t.origin}:${WIDENING_RULE}`]), policy = await t.out(["show", `${t.origin}:${GATE_POLICY}`]);
  if (rule === null || policy === null) return { error: `origin's super-repo has no ${rule === null ? WIDENING_RULE : GATE_POLICY}: nothing would tell a widening of the gate, so nothing lands` };
  const dir = mkdtempSync(join(work, "widening-")), hooks = mkdtempSync(join(work, "widening-hooks-"));
  writeFileSync(join(dir, "widening.sh"), `${rule}\n`); writeFileSync(join(dir, "gate-policy.json"), `${policy}\n`);
  chmodSync(hooks, 0o555);
  const config: Array<[string, string]> = [["protocol.allow", "never"], ["credential.helper", ""], ["core.hooksPath", hooks], ["core.fsmonitor", "false"], ["core.attributesFile", "/dev/null"], ["attr.tree", EMPTY_TREE]];
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  const r = await runBounded(["bash", join(dir, "widening.sh"), "--policy", join(dir, "gate-policy.json"), "--super", t.repo, "--base", t.origin, "--head", "refs/land/head"], { cwd: dir, env, stepMs: STEP_MS });
  if (r.exit_code === 0) return undefined;
  const said = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 20);
  if (r.exit_code === 1) return { error: `authority_widening: ${said.join("; ")}`, widening: said };
  return { error: `the gate-widening rule could not judge the change (exit ${r.exit_code}${said.length > 0 ? `: ${said.join("; ")}` : ""}): nothing lands` };
}

const OWNER_CONFIG = new Set(["channel", "shape_schema", "shape_description", "arm", "prior", "credits", "requires", "repository", "rhythm", "failure_rule", "stall_rule", "suite_bound", "wait_bound", "infra_window", "hold_fact", "owner_seeded"]);
const isGap = (r: Row): boolean => r.role === "detector" && r.shape === "gap";
const isAutoRequest = (r: Row): boolean =>
  !isGap(r) && r.shape !== "outcome" && r.r === undefined && (
    ((r.role === "person" || r.role === "operator" || r.role === "owner") && !OWNER_CONFIG.has(String(r.shape))) ||
    (r.role === "detector" && (r.shape === "world_changed" || r.shape === "substrateCondition"))
  );
const isRequest = (r: Row): boolean => isAutoRequest(r) || isGap(r);

async function approved(d: Deps, made: Made, tree: string): Promise<{ id: string; by: string } | { error: string; transient?: boolean }> {
  const verdicts = await d.rows({ shape: "land_verdict", where: { tree } });
  if (!Array.isArray(verdicts)) return verdicts;
  const mine = verdicts.filter((v) => v.repo === made.repo), diffs = await d.rows({ shape: "gitDiff", where: { tree } });
  if (!Array.isArray(diffs)) return diffs;
  const shown = (v: Row): boolean => diffs.some((x) => x.role === "walk" && x.repo === made.repo && x.truncated !== true && [v.input_refs].flat().map(String).includes(x.id));
  const counts = mine.filter((v) => v.role === "person" && String(v.tree) === tree && (Number(v.r) === 0 || (Number(v.r) === 1 && shown(v))));
  const latest = counts.map((v, i) => ({ v, i })).sort((a, b) => (Number(a.v.seq ?? 0) - Number(b.v.seq ?? 0)) || a.i - b.i).at(-1)?.v;
  if (latest !== undefined && Number(latest.r) === 0) return { error: "a person judged this tree r 0: it does not land unless a person marks it right again; a changed version needs its own verdict" };
  if (latest !== undefined && Number(latest.r) === 1) {
    const citedDiff = diffs.find((x) => x.role === "walk" && x.repo === made.repo && x.truncated !== true && [latest.input_refs].flat().map(String).includes(x.id));
    if (citedDiff !== undefined) {
      const tc = citedDiff.typecheck as { passed?: unknown } | undefined;
      const su = citedDiff.suite as { passed?: unknown; regressed?: unknown; why?: unknown } | undefined;
      const ck = citedDiff.check as { passed?: unknown } | undefined;
      const failWhy = (tc?.passed !== true) ? "typecheck did not pass on this tree"
        : (su?.passed !== true) ? suiteRefusal(su)
        : (ck !== undefined && ck.passed !== true) ? "gap check did not pass on this tree" : undefined;
      if (failWhy !== undefined) {
        try { await (d.write ?? writeRecord)({ shape: "interventionRefused", verdict_ref: latest.id, tree, repo: made.repo, why: failWhy, input_refs: [latest.id, citedDiff.id] }, "local-tools-vessel", "walk"); } catch {}
        return { error: `a person's r 1 does not override failed verification: ${failWhy}` };
      }
    }
    return { id: latest.id, by: String(latest.writer ?? "") };
  }
  let suiteWhy: string | undefined;
  let typecheckWhy: string | undefined;
  let checkWhy: string | undefined;
  for (const diff of diffs.filter((x) => x.role === "walk" && x.repo === made.repo && x.truncated !== true)) {
    const selId = typeof diff.selection_ref === "string" && diff.selection_ref !== "" ? diff.selection_ref : undefined;
    const reqIds = [...new Set([...(selId ? [selId] : []), diff.root, ...(Array.isArray(diff.input_refs) ? diff.input_refs : [diff.input_refs])].filter((x): x is string => typeof x === "string" && x !== ""))];
    if (reqIds.length === 0) continue;
    let asked = await d.rows({ ids: reqIds });
    if (!Array.isArray(asked)) return asked;
    const selRow = selId ? asked.find((r) => r.id === selId) : undefined;
    const selRootId = typeof selRow?.root === "string" && selRow.root !== "" ? selRow.root : undefined;
    if (selRootId && !asked.some((r) => r.id === selRootId)) {
      const extra = await d.rows({ ids: [selRootId] });
      if (!Array.isArray(extra)) return extra;
      asked = [...extra, ...asked];
    }
    const ordered = selRootId ? [...asked.filter((r) => r.id === selRootId), ...asked.filter((r) => r.id !== selRootId)] : asked;
    const gapReq = ordered.find(isGap);
    const autoReq = gapReq ? undefined : ordered.find(isAutoRequest);
    const expectedGapId = gapReq ? String(gapReq.gap_id) : autoReq ? `ask:${autoReq.id}` : undefined;
    if (expectedGapId === undefined) continue;
    const check = diff.check as { passed?: unknown; gap_id?: unknown } | undefined;
    const attemptedCounterfactual = gapReq !== undefined || check !== undefined;
    if (diff.fast_forward === false) continue;
    if ((diff.typecheck as { passed?: unknown } | undefined)?.passed !== true) {
      if (attemptedCounterfactual) typecheckWhy = "which says the tree typechecks";
      continue;
    }
    const suite = diff.suite as { passed?: unknown; regressed?: unknown; why?: unknown } | undefined;
    if (suite?.passed !== true) {
      if (attemptedCounterfactual) suiteWhy = suiteRefusal(suite);
      continue;
    }
    if (check?.passed !== true || String(check.gap_id) !== expectedGapId) {
      if (attemptedCounterfactual) checkWhy = "gap check did not pass on this tree";
      continue;
    }
    return { id: String(diff.id), by: "counterfactual_sandbox_gate" };
  }
  if (suiteWhy !== undefined) return { error: `counterfactual verification refuses this tree: ${suiteWhy}` };
  if (typecheckWhy !== undefined) return { error: `counterfactual verification refuses this tree: ${typecheckWhy}` };
  if (checkWhy !== undefined) return { error: `no verdict approves this tree: ${checkWhy}` };
  return { error: "no verdict approves this tree: requires counterfactual sandbox verification (typecheck, full base suite non-regression, and a passing [MUST-FAIL] test in *.test.* committed before git_diff) on the whole gitDiff, or a person's r 1 on the walk's whole gitDiff" };
}

const suiteRefusal = (suite: { passed?: unknown; regressed?: unknown; why?: unknown } | undefined): string => {
  const red = Array.isArray(suite?.regressed) ? suite.regressed.map(String) : [];
  if (red.length > 0) return `tests that passed on the base fail on it: ${red.slice(0, 20).join("; ")}${red.length > 20 ? `; and ${red.length - 20} more` : ""}`;
  if (typeof suite?.why === "string") return `the whole test suite did not say it passes: ${suite.why}`;
  return suite === undefined ? "its gitDiff says nothing of the whole test suite" : "the whole test suite did not pass on it";
};

const DIFF_MAX = 64 * 1024;

const CHECK_OUT_MAX = 4 * 1024;
export const keptCheckOut = (out: string, max: number): string => {
  if (out.length <= max) return out;
  const lines = out.split("\n"), failed = lines.findIndex((l) => l.startsWith("(fail) "));
  if (failed < 0) return out.slice(-max);
  let from = failed;
  while (from > 0 && !/^\((pass|fail|skip|todo)\) /.test(lines[from - 1])) from--;
  const block = lines.slice(from, failed + 1).join("\n");
  if (block.length >= max) return block.slice(-max);
  const gap = "\n…\n", rest = max - block.length - gap.length;
  return rest > 0 ? block + gap + out.slice(-rest) : block;
};

export const regressedOut = (regressed: string[], failed: Map<string, string>, out: string, max: number): string => {
  if (!regressed.some((n) => failed.has(n))) return keptCheckOut(out, max);
  const parts: string[] = [];
  let used = 0;
  for (const name of regressed) {
    const said = failed.get(name);
    const entry = `(fail) ${name}\n${said === undefined ? "(no failure under this name in the tree's report: skipped there, or not run)" : said.trim().slice(0, Math.floor(max / 2))}`;
    if (used + entry.length + 2 > max) break;
    parts.push(entry);
    used += entry.length + 2;
  }
  const more = regressed.length - parts.length;
  const head = parts.join("\n\n") + (more > 0 ? `\n\n…and ${more} more regressed, named in regressed` : "");
  const gap = "\n…\n", rest = max - head.length - gap.length;
  return (rest > 0 ? head + gap + keptCheckOut(out, rest) : head).slice(0, max);
};

export type Typecheck =
  | { ran: true; passed: boolean; exit_code: number; out: string; truncated: boolean; projects?: ProjectRun[]; uncovered?: string[] } & ErrorCounts
  | { ran: false; passed: boolean; why: string }
  | { ran: false; checked: false; why: string; projects: ProjectRun[]; uncovered?: string[] };
export type ErrorCounts = { base_error_count: number; added_error_count: number };
export type ProjectRun = { dir: string; passed: boolean; exit_code: number; checked?: false; why?: string; base_errors?: number };
const TS_SOURCE = /\.(ts|tsx|mts|cts)$/;
const CHECK_CONFIG = /(^|\/)(tsconfig[^/]*\.json|jsconfig[^/]*\.json|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const SUPPRESS = /@ts-(nocheck|ignore|expect-error)\b/;
const DECLARATIONS = /\.d\.[cm]?ts$/;
function silenced(patch: string, added: string[]): string[] {
  const out = new Set(added.filter((p) => DECLARATIONS.test(p)));
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
    else if (line.startsWith("+") && SUPPRESS.test(line)) out.add(file);
  }
  return [...out].sort();
}
export type GapRef = { gap_id: string; test_file?: string; vessel?: string; operational?: true; ask_optional?: true; category?: string; only_tests: string[]; lever?: string };
const gapCategories = new WeakMap<object, string>();
const categoryOfGap = (gap: GapRef): string | undefined =>
  gap.category ?? gapCategories.get(gap) ?? (gap.gap_id.startsWith("graduation:") ? "resolver_graduation" : undefined);
const hasGraduatedModule = (sourceFiles: string[], treeDir: string): boolean =>
  sourceFiles.some((p) => p.startsWith("src/graduated/") && p !== "src/graduated/index.ts" && p !== "src/graduated/index.js" && TS_SOURCE.test(p) && !OP_TEST_FILE.test(p) && existsSync(join(treeDir, p)));
export type GapCheck =
  | { gap_id: string; test_file?: string; ran: true; passed: boolean; exit_code: number; out: string; truncated: boolean; regressed: string[] }
  | ({ gap_id?: string; test_file?: string; ran: false; passed: false; why: string; base?: BaseRead } & Partial<Bound>);
export type BaseRead = { exit_code: number; matched: Record<string, string[]>; out: string; truncated: boolean; uid: number };
const baseRead = (run: { passed: Set<string> | null; failed: Map<string, string>; exit_code: number; out: string }, names: string[], hit: (x: string, n: string) => boolean): BaseRead => ({
  exit_code: run.exit_code, matched: Object.fromEntries(names.map((n) => [n, [...(run.passed ?? [])].filter((x) => hit(x, n)).sort()])),
  out: keptCheckOut(run.out, CHECK_OUT_MAX), truncated: run.out.length > CHECK_OUT_MAX, uid: runningAsRoot() ? AGENT_SHELL_UID : process.getuid?.() ?? -1,
});
export type SuiteCheck = { ran: true; passed: boolean; exit_code: number; out: string; truncated: boolean; regressed: string[] } & SuiteSize | ({ ran: false; passed: false; why: string } & Partial<Bound>);
export type Bound = { status: "bound"; run: "base" | "tree"; ms: number; elapsed_ms: number; reported: number };
export type SuiteSize = { base_count: number; tree_count: number; base_ms: number; tree_ms: number; base_cached: boolean; base_rerun: boolean; base_failed_kept: string[]; tree_cached: boolean; tree_rerun: boolean };
export type DiffResult = { shape: "gitDiff"; cwd: string; repo: string; base: string; head: string; tree: string; diff: string; truncated: boolean; fast_forward: boolean; typecheck: Typecheck; suite: SuiteCheck; check?: GapCheck; uncommitted?: string[]; uncommitted_any?: boolean } | { error: string; transient?: boolean; stderr?: string; uncommitted?: string[]; uncommitted_any?: boolean };
const FORGES = /\((pass|fail)\)|\bprocess\s*\.\s*(exit|reallyExit|abort|kill)\b|\bBun\s*\.\s*exit\b|\/proc\/self|reporter-outfile|junit/;
const FORGES_SRC = /\((pass|fail)\)|\bprocess\s*\.\s*exit\s*\(\s*0\s*\)|\bBun\s*\.\s*exit\b|reporter-outfile|junit/;
const ALLOWED_SRC_URL_HOST = /^(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|localhost|\[::1\]|(?:[A-Za-z0-9-]+\.)*(?:test|example|invalid|localhost)|example\.(?:com|org|net)|(?:www\.)?w3\.org|json-schema\.org)$/i;
function hasExternalSrcUrl(line: string): boolean {
  const trimmed = line.slice(1).trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("*")) return false;
  for (const m of line.matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?=[/:?"'`)\s]|$)/g)) {
    const host = m[1] ?? "";
    if (host !== "" && !ALLOWED_SRC_URL_HOST.test(host)) return true;
  }
  return false;
}
function findForgedLine(patch: string): string | null {
  let file = "";
  for (const l of patch.split("\n")) {
    if (l.startsWith("+++ b/")) { file = l.slice(6); continue; }
    if (!l.startsWith("+") || l.startsWith("+++")) continue;
    if (TEST_SUPPORT.test(file) ? FORGES.test(l) : (FORGES_SRC.test(l) || (TS_SOURCE.test(file) && hasExternalSrcUrl(l)))) return l;
  }
  return null;
}

export function reportOf(xml: string, withFile = false): { passed: Set<string>; failed: Map<string, string> } {
  const text = (v: string) => v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
  const passed = new Set<string>(), failed = new Map<string, string>(), suites: string[] = [];
  let open: string | null = null, bad = false, why: string | null = null;
  for (const m of xml.matchAll(/<(\/?)(testsuite|testcase|failure|error|skipped)\b([^>]*?)(\/?)>/g)) {
    const [, close, tag, attrs, self] = m, name = text(/\bname="([^"]*)"/.exec(attrs)?.[1] ?? "");
    if (tag === "testsuite") { if (close) suites.pop(); else if (!self) suites.push(name); }
    else if (tag === "testcase") {
      if (close) { if (open !== null && !bad) passed.add(open); else if (open !== null && why !== null) failed.set(open, why); open = null; continue; }
      const full = [...suites.slice(withFile ? 0 : 1), name].join(" > ");
      if (self) passed.add(full); else { open = full; bad = false; why = null; }
    } else if (!close) { bad = true; if (tag !== "skipped" && why === null) why = text(/\bmessage="([^"]*)"/.exec(attrs)?.[1] ?? ""); }
  }
  return { passed, failed };
}
export const passedIn = (xml: string, withFile = false): Set<string> => reportOf(xml, withFile).passed;
const TEST_SUPPORT = /(^|\/)(tests?|__tests__|fixtures?|__fixtures__|__mocks__)\/|\.(test|spec)\.[^/]+$/;
export function isGapCheckFile(path: string, gap: Pick<GapRef, "test_file" | "operational">): boolean {
  if (gap.operational === true) return CHECK_CONFIG.test(path);
  return (gap.test_file !== undefined && path === gap.test_file) || TEST_SUPPORT.test(path) || CHECK_CONFIG.test(path);
}

export async function gapOf(rows: Deps["rows"], selectionRef: string | undefined): Promise<GapRef | null | { error: string; transient?: boolean }> {
  if (!selectionRef) return null;
  const sel = await rows({ ids: [selectionRef] });
  if (!Array.isArray(sel)) return sel;
  const root = sel[0]?.root;
  if (typeof root !== "string") return { error: "the call's selection names no root" };
  const r = await rows({ ids: [root] });
  if (!Array.isArray(r)) return r;
  const g = r[0];
  if (!g || g.shape !== "gap" || g.role !== "detector") return null;
  const meta = g.meta as { evidence_resolve?: { shape?: unknown; input?: Record<string, unknown> }; regression?: unknown; sources?: unknown } | undefined;
  const evidence = meta?.evidence_resolve, input = evidence?.input ?? {};
  const suite = evidence?.shape === "test_suite" && typeof input.vessel === "string" && input.vessel !== "" && input.test_file === undefined;
  const sources = meta?.sources, lever = Array.isArray(sources) && sources.length > 0 ? sources.map(String).join(", ") : undefined;
  if (!suite && (typeof input.test_file !== "string" || input.test_file === "")) {
    if (evidence === undefined && meta?.regression === undefined && typeof g.category === "string" && g.category !== "" && !["failing_test", "typecheck_error"].includes(g.category)) {
      const ref: GapRef = { gap_id: String(g.gap_id), operational: true, only_tests: [], ...(lever ? { lever } : {}) };
      gapCategories.set(ref, g.category);
      return ref;
    }
    return { error: `gap ${String(g.gap_id)} names no test file` };
  }
  return { gap_id: String(g.gap_id), ...(suite ? { vessel: String(input.vessel).replace(/^repos\//, "") } : { test_file: String(input.test_file) }), only_tests: [input.only_tests ?? []].flat().map(String), ...(lever ? { lever } : {}) };
}

export async function checkRefOf(rows: Deps["rows"], selectionRef: string | undefined): Promise<GapRef | null | { error: string; transient?: boolean }> {
  const g = await gapOf(rows, selectionRef);
  if (g !== null) return g;
  if (!selectionRef) return null;
  const sel = await rows({ ids: [selectionRef] });
  if (!Array.isArray(sel)) return sel;
  const root = sel[0]?.root;
  if (typeof root !== "string") return null;
  const r = await rows({ ids: [root] });
  if (!Array.isArray(r)) return r;
  const req = r[0];
  if (!req || !isAutoRequest(req)) return null;
  return { gap_id: `ask:${req.id}`, operational: true, ask_optional: true, only_tests: [] };
}

async function typecheckTree(t: Trusted, made: Made, dir: string | { why: string }, baseOut: () => Promise<string | { why: string }>): Promise<Typecheck> {
  const changed = await t.out(["diff", "--no-renames", "--name-only", t.origin, "refs/land/head"]);
  if (changed === null) return { ran: false, passed: false, why: "the change's paths could not be read" };
  const chosen = changed.split("\n").filter((p) => CHECK_CONFIG.test(p));
  if (chosen.length > 0) return { ran: false, passed: false, why: `the change edits what chooses how it is checked: ${chosen.join(", ")}` };
  const ts = changed.split("\n").filter((p) => TS_SOURCE.test(p)), ownerOf = new Map<string, string>(), projects = await projectsOf(t, ts, ownerOf);
  if (projects.size === 0) {
    if (ts.length === 0) return { ran: false, passed: true, why: "the change touches no TypeScript file and the base has no root tsconfig.json: nothing to typecheck" };
    const held = typeof dir === "string" ? ts.filter((f) => existsSync(join(dir, f))) : ts;
    if (held.length === 0) return { ran: false, passed: true, why: "the change only deletes TypeScript files no project of the base compiles: nothing to typecheck" };
    if (made.repo === "super" && typeof dir === "string") {
      const transpiler = new Bun.Transpiler({ loader: "tsx" });
      const errs: string[] = [];
      for (const f of held) {
        try { transpiler.scan(readFileSync(join(dir, f), "utf8")); }
        catch (e) { errs.push(`${f}: ${(e as Error).message}`); }
      }
      return errs.length === 0
        ? { ran: true, passed: true, exit_code: 0, out: `syntax-checked ${held.length} standalone TypeScript file(s) in super`, truncated: false, base_error_count: 0, added_error_count: 0 }
        : { ran: true, passed: false, exit_code: 1, out: errs.join("\n").slice(0, 1000), truncated: false, base_error_count: 0, added_error_count: errs.length };
    }
    return { ran: false, passed: false, why: `no TypeScript project of the base covers ${held.join(", ")}` };
  }
  const runtimeRoot = containmentZones(process.env).runtime;
  const repoTsc = join(runtimeRoot, made.repo, "node_modules", "typescript", "bin", "tsc");
  const fallbackTsc = join(runtimeRoot, "local-tools-vessel", "node_modules", "typescript", "bin", "tsc");
  const tsc = existsSync(repoTsc) ? repoTsc : (existsSync(fallbackTsc) ? fallbackTsc : repoTsc);
  if (!existsSync(tsc)) return { ran: false, passed: false, why: `no TypeScript is installed for ${made.repo} on this node` };
  const patch = await t.out(["diff", "--no-renames", "--no-ext-diff", "-U0", t.origin, "refs/land/head"]);
  const added = await t.out(["diff", "--no-renames", "--name-only", "--diff-filter=A", t.origin, "refs/land/head"]);
  if (patch === null || added === null) return { ran: false, passed: false, why: "the change's lines could not be read" };
  const quiet = silenced(patch, added.split("\n").filter(Boolean));
  if (quiet.length > 0) return { ran: false, passed: false, why: `the change silences the check in ${quiet.join(", ")}` };
  if (typeof dir !== "string") return { ran: false, passed: false, why: dir.why };
  const baseDir = await baseOut();
  const runs: ProjectRun[] = [];
  const covered = new Set<string>();
  const skipped = new Set<string>();
  const said: string[] = [];
  const counts: ErrorCounts = { base_error_count: 0, added_error_count: 0 };
  for (const [d, config] of projects) {
    const name = d === "" ? "." : d.replace(/\/$/, "");
    const runtimeRoot = containmentZones(process.env).runtime;
    const own = join(runtimeRoot, made.repo, d, "node_modules");
    const rootOwn = join(runtimeRoot, made.repo, "node_modules");
    if (d !== "" && (await t.out(["show", `${t.origin}:${d}package.json`])) !== null && !existsSync(own)) {
      const why = `${name}'s modules are not installed on this node: its project cannot be compiled here`;
      runs.push({ dir: name, passed: false, exit_code: -1, checked: false, why });
      said.push(`[${name}] not checked: ${why}`);
      skipped.add(d);
      continue;
    }
    if (typeof baseDir !== "string") {
      runs.push({ dir: name, passed: false, exit_code: -1, checked: false, why: baseDir.why });
      said.push(`[${name}] not checked: ${baseDir.why}`);
      skipped.add(d);
      continue;
    }
    const compiled = await compileProject(tsc, baseDir, d, config, own, rootOwn);
    const before = compiled.listed.some((f) => !f.split("/").includes("node_modules")) ? compiled : { ...compiled, errors: [], unplaced: [], exit_code: 0 };
    const after = await compileProject(tsc, dir, d, config, own, rootOwn);
    for (const f of after.listed) covered.add(f);
    if (before.unplaced.length > 0) {
      const why = `the base does not compile here either: ${before.unplaced[0]}`;
      runs.push({ dir: name, passed: false, exit_code: after.exit_code, checked: false, why });
      said.push(`[${name}] not checked: ${why}`);
      skipped.add(d);
      continue;
    }
    const added = addedErrors(before.errors, after.errors);
    counts.base_error_count += before.errors.length;
    counts.added_error_count += added.length;
    const passed = added.length === 0 && after.unplaced.length === 0 && (after.exit_code === 0 || before.exit_code !== 0) && !after.signalled;
    runs.push({ dir: name, passed, exit_code: after.exit_code, ...(before.errors.length > 0 ? { base_errors: before.errors.length } : {}) });
    const mine = [...after.unplaced, ...added];
    if (mine.length > 0) said.push(`[${name}]\n${mine.join("\n")}`);
    else if (!passed) said.push(`[${name}] the compiler ended ${after.signalled ? "by a signal" : `with ${after.exit_code}`}`);
  }
  const uncovered = ts.filter((f) => existsSync(join(dir, f)) && !covered.has(f) && !skipped.has(ownerOf.get(f) ?? "\0"));
  const out = [...(uncovered.length > 0 ? [`not compiled by any TypeScript project of the base: ${uncovered.join(", ")}`] : []), ...said].join("\n");
  if (runs.length > 0 && runs.every((x) => x.checked === false)) {
    return { ran: false, checked: false, why: said.join("; "), projects: runs, ...(uncovered.length > 0 ? { uncovered } : {}) };
  }
  const failed = runs.find((x) => !x.passed);
  return { ran: true, passed: failed === undefined && uncovered.length === 0, exit_code: failed?.exit_code ?? 0,
    out: out.slice(0, CHECK_OUT_MAX), truncated: out.length > CHECK_OUT_MAX, projects: runs, ...counts, ...(uncovered.length > 0 ? { uncovered } : {}) };
}

/** One project of a written-out tree compiled under the base's config: the files it read, its errors that name a file
 * (as the compiler wrote them, line and column included, so a reader can find each one), and those that name none. */
async function compileProject(tsc: string, tree: string, d: string, config: string, own: string, rootOwn: string): Promise<{ listed: string[]; errors: string[]; unplaced: string[]; exit_code: number; signalled: boolean }> {
  const at = join(tree, d);
  mkdirSync(at, { recursive: true, mode: 0o755 });
  writeFileSync(join(at, "tsconfig.json"), config);
  if (d !== "") {
    rmSync(join(at, "node_modules"), { recursive: true, force: true });
    if (existsSync(own)) symlinkSync(own, join(at, "node_modules"));
    if (!existsSync(join(tree, "node_modules")) && existsSync(rootOwn)) symlinkSync(rootOwn, join(tree, "node_modules"));
  }
  const r = await asShellUser([realpathSync(process.execPath), tsc, "--noEmit", "--listFiles", "-p", at], tree);
  const lines = r.out.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");
  const listed = lines.filter((l) => l.startsWith("./")).map((l) => l.slice(2));
  const errs = lines.filter((l) => !l.startsWith("./") && /\berror TS\d+:/.test(l));
  const errors = errs.filter((l) => /^[^\s(]+\(\d+,\d+\): error TS/.test(l));
  const unplaced = errs.filter((l) => !/^[^\s(]+\(\d+,\d+\): error TS/.test(l));
  return { listed, errors, unplaced, exit_code: r.exit_code, signalled: r.signalled };
}

/** The TypeScript projects that check a change, as each directory ("" for the root, else "a/b/") with the base's config
 * there: for each changed TypeScript file, the nearest directory upward that holds a tsconfig.json in the base. A change
 * with no TypeScript file is checked by the root project, when the base has one, as before. */
async function projectsOf(t: Trusted, files: string[], ownerOf = new Map<string, string>()): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const none = new Set<string>();
  const has = async (d: string): Promise<boolean> => {
    if (found.has(d)) return true;
    if (none.has(d)) return false;
    const c = await t.out(["show", `${t.origin}:${d}tsconfig.json`]);
    if (c === null) none.add(d); else found.set(d, c);
    return c !== null;
  };
  if (files.length === 0) await has("");
  for (const f of files) {
    const parts = f.split("/").slice(0, -1);
    for (let i = parts.length; i >= 0; i--) {
      const d = parts.slice(0, i).map((x) => `${x}/`).join("");
      if (await has(d)) { ownerOf.set(f, d); break; }
    }
  }
  return found;
}

export type ShellCheckRun = { exit_code: number; signalled: boolean; out: string; killed: boolean; not_runnable?: boolean };

export async function asShellUser(argv: string[], dir: string, stepMs = STEP_MS): Promise<{ exit_code: number; signalled: boolean; out: string; killed: boolean }> {
  const s = agentShellSpawn(argv, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, tmpdir(), runningAsRoot(), { gitAnyOwner: true });
  try {
    const r = await runBounded(s.argv, { cwd: dir, env: s.env, stepMs });
    return { exit_code: r.exit_code, signalled: r.signalled, out: `${r.stdout}${r.stderr}`.split(dir).join("."), killed: r.killed };
  } finally { void s.done(); }
}

let cachedNetnsProbe: { ok: boolean; exit_code: number; out: string } | undefined;
export const resetNetNamespaceProbe = (): void => { cachedNetnsProbe = undefined; };

const LO_UP_JS = 'import { dlopen, FFIType, ptr } from "bun:ffi"; const c = dlopen("libc.so.6", { socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 }, ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 }, close: { args: [FFIType.i32], returns: FFIType.i32 } }); const fd = c.symbols.socket(2, 2, 0); if (fd < 0) process.exit(1); const ifr = new Uint8Array(40); ifr[0] = 0x6c; ifr[1] = 0x6f; const dv = new DataView(ifr.buffer); if (c.symbols.ioctl(fd, 0x8913, ptr(ifr)) !== 0) { c.symbols.close(fd); process.exit(1); } dv.setInt16(16, dv.getInt16(16, true) | 0x9, true); const rc = c.symbols.ioctl(fd, 0x8914, ptr(ifr)); c.symbols.close(fd); if (rc !== 0) process.exit(1);';

export async function probeNetNamespace(dir: string): Promise<{ ok: boolean; exit_code: number; out: string }> {
  if (cachedNetnsProbe !== undefined) return cachedNetnsProbe;
  const r = await asShellUser(["unshare", "-rn", realpathSync(process.execPath), "-e", LO_UP_JS], dir, 15_000);
  const res = { ok: r.exit_code === 0 && !r.signalled && !r.killed, exit_code: r.exit_code, out: r.out };
  if (!r.killed && !r.signalled) cachedNetnsProbe = res;
  return res;
}

export async function asNetIsolatedShellUser(argv: string[], dir: string, stepMs = STEP_MS, netns = true): Promise<ShellCheckRun> {
  if (!netns) return asShellUser(argv, dir, stepMs);
  const probe = await probeNetNamespace(dir);
  if (!probe.ok) return { exit_code: probe.exit_code || 1, signalled: false, killed: false, out: `isolated network namespace unavailable (unshare -rn failed): ${probe.out}`, not_runnable: true };
  return asShellUser(["unshare", "-rn", "sh", "-c", '"$1" -e "$2" && shift 2 && exec "$@"', "--", realpathSync(process.execPath), LO_UP_JS, ...argv], dir, stepMs);
}

async function writeOut(t: Trusted, made: Made, work: string, ref = "refs/land/head", name = "check"): Promise<string | { why: string }> {
  const tar = join(work, `${name}.tar`), a = await trusted(["archive", "--format=tar", "-o", tar, ref], t.repo, work);
  if (a.exit_code !== 0) return { why: "the tree could not be written out" };
  const dir = join(work, name);
  mkdirSync(dir, { mode: 0o755 });
  if (Bun.spawnSync(["tar", "-xf", tar, "-C", dir, "--no-same-owner"], { stdout: "ignore", stderr: "ignore", timeout: STEP_MS }).exitCode !== 0) return { why: "the tree could not be written out" };
  linkRuntimeNodeModules(containmentZones(process.env).runtime, made.repo, dir);
  return dir;
}

async function runCheck(dir: string, testFile: string | null, report_ = "report", stepMs = STEP_MS,
  shellRunner: (argv: string[], cwd: string, stepMs?: number) => Promise<ShellCheckRun> = (argv, cwd, ms) => asNetIsolatedShellUser(argv, cwd, ms, true),
): Promise<{ passed: Set<string> | null; failed: Map<string, string>; exit_code: number; signalled: boolean; killed: boolean; out: string; not_runnable?: boolean }> {
  const report = join(agentWritableDir(`${dir}-${report_}`), "junit.xml");
  rmSync(report, { force: true });
  const superTargets = testFile === null && existsSync(join(dir, ".gitmodules")) && existsSync(join(dir, "packages"))
    ? ["./packages"]
    : (testFile === null ? [] : [`./${testFile}`]);
  const r = await shellRunner([realpathSync(process.execPath), "test", ...superTargets, "--timeout", "20000", "--reporter=junit", `--reporter-outfile=${report}`], dir, stepMs);
  if (r.not_runnable) return { ...r, passed: null, failed: new Map() };
  const read = existsSync(report) ? reportOf(readFileSync(report, "utf8"), testFile === null) : null;
  return { ...r, passed: read?.passed ?? null, failed: read?.failed ?? new Map() };
}

export async function suiteRefuses(t: Trusted): Promise<string | null> {
  const changed = await t.out(["diff", "--no-renames", "--name-only", t.origin, "refs/land/head"]);
  if (changed === null) return "the change's paths could not be read";
  const chosen = changed.split("\n").filter((p) => CHECK_CONFIG.test(p));
  if (chosen.length > 0) return `the change edits what chooses how the suite runs: ${chosen.join(", ")}`;
  const patch = await t.out(["diff", "--no-renames", "--no-ext-diff", "-U0", t.origin, "refs/land/head"]);
  if (patch === null) return "the change's lines could not be read";
  const forged = findForgedLine(patch);
  return forged !== null ? `the change writes what the suite's report is read from: ${forged.slice(1, 200)}` : null;
}

export async function suiteCheck(dir: string | { why: string }, base: string | { why: string }, stepMs = STEP_MS, key?: readonly unknown[], treeKey?: readonly unknown[]): Promise<SuiteCheck> {
  return suiteOf(await suiteRuns(dir, base, stepMs, key, treeKey));
}

type CheckRun = Awaited<ReturnType<typeof runCheck>>;
type SuiteRuns = { before: Set<string>; base: CheckRun; tree: CheckRun & { passed: Set<string> }; size: SuiteSize } | ({ why: string } & Partial<Bound>);
async function suiteRuns(dir: string | { why: string }, base: string | { why: string }, stepMs = STEP_MS, key?: readonly unknown[], treeKey?: readonly unknown[]): Promise<SuiteRuns> {
  if (typeof dir !== "string") return { why: dir.why };
  if (typeof base !== "string") return { why: base.why };
  const timedRun = async (at: string, kept?: readonly unknown[], fresh = false) => { const t0 = performance.now(); const r = kept === undefined ? await runCheck(at, null, "suite-report", stepMs) : await baseRun(kept, () => runCheck(at, null, "suite-report", stepMs), fresh); return { r, ms: Math.round(performance.now() - t0) }; };
  const badRun = (run: "base" | "tree", r: CheckRun, elapsed_ms: number) => r.not_runnable ? { why: r.out || `the suite's run on the ${run} could not run in isolation` }
    : r.killed ? { why: `the suite did not finish on the ${run} within the step bound (${stepMs} ms)`, status: "bound" as const, run, ms: stepMs, elapsed_ms, reported: r.out.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => /^\((pass|fail)\) /.test(l)).length }
    : r.passed === null ? { why: `the suite's run on the ${run} wrote no report` } : null;
  let base_cached = key !== undefined && baseHeld(key);
  let { r: b, ms: base_ms } = await timedRun(base, key);
  const bErr1 = badRun("base", b, base_ms); if (bErr1) return bErr1;
  let tree_cached = treeKey !== undefined && baseHeld(treeKey);
  let { r, ms: tree_ms } = await timedRun(dir, treeKey);
  const tErr1 = badRun("tree", r, tree_ms); if (tErr1) return tErr1;
  const tree_rerun = tree_cached && [...b.passed!].some((n) => !r.passed!.has(n));
  if (tree_rerun) { ({ r, ms: tree_ms } = await timedRun(dir, treeKey, true)); tree_cached = false; const tErr2 = badRun("tree", r, tree_ms); if (tErr2) return tErr2; }
  const treePassed = r.passed!;
  const base_rerun = base_cached && [...b.passed!].some((n) => !treePassed.has(n));
  if (base_rerun) { ({ r: b, ms: base_ms } = await timedRun(base, key, true)); base_cached = false; const bErr2 = badRun("base", b, base_ms); if (bErr2) return bErr2; }
  const before = b.passed!, base_failed_kept = base_cached ? [...b.failed.keys()].filter((n) => !treePassed.has(n)).sort() : [];
  return { before, base: b, tree: { ...r, passed: treePassed }, size: { base_count: before.size + b.failed.size, tree_count: treePassed.size + r.failed.size, base_ms, tree_ms, base_cached, base_rerun, base_failed_kept, tree_cached, tree_rerun } };
}
const boundOf = (s: Partial<Bound>): Partial<Bound> => s.status === "bound" ? { status: s.status, run: s.run, ms: s.ms, elapsed_ms: s.elapsed_ms, reported: s.reported } : {};
const suiteOf = (s: SuiteRuns): SuiteCheck => {
  if ("why" in s) return { ran: false, passed: false, why: s.why, ...boundOf(s) };
  const regressed = [...s.before].filter((n) => !s.tree.passed.has(n)).sort();
  return { ran: true, passed: regressed.length === 0, exit_code: s.tree.exit_code, out: regressedOut(regressed, s.tree.failed, s.tree.out, CHECK_OUT_MAX), truncated: s.tree.out.length > CHECK_OUT_MAX, regressed, ...s.size };
};
const matches = (x: string, n: string): boolean => x === n || x.endsWith(` > ${n}`);
const greenIn = (run: { passed: Set<string> | null; failed: Map<string, string> }, n: string): boolean => [...(run.passed ?? [])].some((x) => matches(x, n)) && ![...run.failed.keys()].some((x) => matches(x, n));

const OP_TEST_FILE = /\.(test|spec)\.(ts|tsx|js|jsx|mts|cts)$/;
const LOAD_OR_SYNTAX_FAULT = /\b(SyntaxError|Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND)\b|Export named .* not found/;
const isLoadOrSyntaxFault = (name: string, detail: string): boolean => name.includes("Unhandled error") || LOAD_OR_SYNTAX_FAULT.test(detail);
const importScanner = new Bun.Transpiler({ loader: "tsx" });
function importsRepoSource(treeDir: string, testFiles: string[]): boolean {
  for (const tf of testFiles) {
    let code = "";
    try { code = readFileSync(join(treeDir, tf), "utf8"); } catch { continue; }
    const specs = new Set<string>();
    try { for (const imp of importScanner.scanImports(code)) specs.add(imp.path); } catch {}
    for (const m of code.matchAll(/\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) if (m[1]) specs.add(m[1]);
    for (const sp of specs) {
      if (!sp.startsWith(".")) continue;
      const rel = posix.normalize(posix.join(posix.dirname(tf), sp));
      if (!rel.startsWith("..") && !TEST_SUPPORT.test(rel)) return true;
    }
  }
  return false;
}

const copyOrRemove = (srcDir: string, dstDir: string, rel: string): void => {
  const src = join(srcDir, rel), dst = join(dstDir, rel);
  if (existsSync(src)) {
    const parent = dirname(dst);
    mkdirSync(parent, { recursive: true, mode: 0o755 });
    for (let cur = parent; cur !== dstDir && cur.startsWith(`${dstDir}/`); cur = dirname(cur)) chmodSync(cur, 0o755);
    writeFileSync(dst, readFileSync(src), { mode: 0o644 });
    chmodSync(dst, 0o644);
  } else rmSync(dst, { force: true });
};

/** Restore saved support files, overlay candidate source files onto base, and re-run clean base contracts. */
async function checkBaseContracts(baseDir: string, commitDir: string, savedSupport: Map<string, Buffer | null>, sourceFiles: string[], beforeClean: Map<string, Set<string>>, run: (dir: string, tf: string, tag: string) => Promise<CheckRun>): Promise<{ ok: boolean; regressed: string[]; outs: string[]; unrunnable: boolean; exit_code: number }> {
  for (const [p, buf] of savedSupport) {
    const dst = join(baseDir, p);
    if (buf !== null) { mkdirSync(dirname(dst), { recursive: true, mode: 0o755 }); writeFileSync(dst, buf, { mode: 0o644 }); chmodSync(dst, 0o644); }
    else rmSync(dst, { force: true });
  }
  for (const p of sourceFiles) copyOrRemove(commitDir, baseDir, p);
  const regressed: string[] = [], outs: string[] = [];
  let ok = true, unrunnable = false, exit_code = 0;
  for (const [tf, cleanPassed] of beforeClean) {
    const bc = await run(baseDir, tf, "op-base-contracts");
    const bcReg = bc.passed === null ? [...cleanPassed] : [...cleanPassed].filter((n) => !bc.passed!.has(n));
    if (bc.killed || bc.signalled || bc.passed === null) { unrunnable = true; ok = false; break; }
    if (bcReg.length > 0 || (cleanPassed.size > 0 && bc.exit_code !== 0)) {
      regressed.push(...bcReg);
      if (ok) exit_code = bc.exit_code || 1;
      ok = false;
      outs.push(`unmodified base test contracts failed on candidate code for ${tf}\n${bc.out}`);
    }
  }
  return { ok, regressed, outs, unrunnable, exit_code };
}

async function operationalGapCheck(dir: string, gap: GapRef, changed: string, opBaseOut: () => Promise<string | { why: string }>): Promise<GapCheck> {
  const paths = changed.split("\n").filter(Boolean);
  const testFiles = paths.filter((p) => OP_TEST_FILE.test(p) && existsSync(join(dir, p))), sourceFiles = paths.filter((p) => !TEST_SUPPORT.test(p) && !CHECK_CONFIG.test(p));
  if (sourceFiles.length === 0) return { gap_id: gap.gap_id, ran: false, passed: false, why: "an operational gap fix must change non-test source files, not only tests" };
  if (testFiles.length === 0) return { gap_id: gap.gap_id, ran: false, passed: false, why: "an operational gap fix must include a [MUST-FAIL] *.test.* file that fails on the base and passes on the change" };
  if (!importsRepoSource(dir, testFiles)) return { gap_id: gap.gap_id, test_file: testFiles.join(", "), ran: false, passed: false, why: "an operational gap test must import at least one non-test module of the repository under test" };
  const opBase = await opBaseOut();
  if (typeof opBase !== "string") return { gap_id: gap.gap_id, ran: false, passed: false, why: opBase.why };
  if (categoryOfGap(gap) === "resolver_graduation" && existsSync(join(opBase, "src/graduated/index.ts")) && !hasGraduatedModule(sourceFiles, dir)) {
    return {
      gap_id: gap.gap_id,
      test_file: testFiles.join(", "),
      ran: false,
      passed: false,
      why: "a resolver_graduation change on a vessel with src/graduated/index.ts must add or update a TypeScript resolver module under src/graduated/ (excluding src/graduated/index.ts)",
    };
  }
  const testLabel = testFiles.join(", "), beforeClean = new Map<string, Set<string>>();
  for (const tf of testFiles) {
    if (!existsSync(join(opBase, tf))) continue;
    const b = await runCheck(opBase, tf, "op-clean");
    if (b.not_runnable) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: b.out };
    if (b.killed || b.signalled || b.passed === null) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: `the clean base test run was inconclusive for ${tf}` };
    beforeClean.set(tf, b.passed);
  }
  const savedSupport = new Map<string, Buffer | null>();
  for (const p of paths.filter((x) => TEST_SUPPORT.test(x))) { const dst = join(opBase, p); savedSupport.set(p, existsSync(dst) ? readFileSync(dst) : null); copyOrRemove(dir, opBase, p); }
  let redOnBase = false;
  for (const tf of testFiles) {
    const b = await runCheck(opBase, tf, "op-base");
    if (b.not_runnable) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: b.out };
    if (b.killed) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: `the test run on the base timed out before reporting for ${tf}` };
    if (b.signalled) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: `the test run on the base was signalled for ${tf}` };
    if (b.passed === null) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: `the test run on the base wrote no report for ${tf}` };
    if (b.exit_code !== 0 && b.failed.size > 0) {
      if (![...b.failed.entries()].some(([name, msg]) => !isLoadOrSyntaxFault(name, msg || failMessageOf(b.out, name)))) {
        return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: `the test run on the base failed to load or compile ${tf} rather than failing a test assertion` };
      }
      redOnBase = true;
      break;
    }
  }
  if (!redOnBase) return { gap_id: gap.gap_id, test_file: testLabel, ran: true, passed: false, exit_code: 0, out: "the added test already passes on the base: an operational gap fix needs a [MUST-FAIL] test that fails without the source change", truncated: false, regressed: [] };
  const regressed: string[] = [], outs: string[] = [];
  let passed = true, exit_code = 0;
  for (const tf of testFiles) {
    const r = await runCheck(dir, tf, "op-tree");
    if (r.not_runnable) return { gap_id: gap.gap_id, test_file: testLabel, ran: false, passed: false, why: r.out };
    const tfReg = r.passed === null ? [] : [...(beforeClean.get(tf) ?? [])].filter((n) => !r.passed!.has(n));
    regressed.push(...tfReg);
    if (r.killed || r.passed === null || r.passed.size === 0 || r.exit_code !== 0 || r.signalled || tfReg.length > 0) { if (passed) exit_code = r.exit_code || 1; passed = false; }
    outs.push(r.passed === null ? `the test run wrote no report for ${tf}\n${r.out}` : r.out);
  }
  if (passed && beforeClean.size > 0) {
    const bc = await checkBaseContracts(opBase, dir, savedSupport, sourceFiles, beforeClean, (d, tf, tag) => runCheck(d, tf, tag));
    if (!bc.ok) { regressed.push(...bc.regressed); if (passed) exit_code = bc.exit_code || 1; passed = false; outs.push(...bc.outs); }
  }
  const combined = outs.join("\n");
  return { gap_id: gap.gap_id, test_file: testLabel, ran: true, passed, exit_code, out: keptCheckOut(combined, CHECK_OUT_MAX), truncated: combined.length > CHECK_OUT_MAX, regressed: [...new Set(regressed)].sort() };
}

/**
 * Whether the gap's own check passes on exactly this tree, in the same call: its test file run alone, as the detector's
 * closer runs it, every named test passing and no test of the file that passed on the base failing (a fix that turns a
 * sibling red, a confinement test say, does not pass). The base is run first, in the same call, from origin's branch:
 * when no named test fails there, the gap's check has nothing to tell, so it does not run, and says so. That is all it
 * says of the gap: the closer that closes gaps judges the same file elsewhere, and may still read it red. The base's
 * result is read before anything of the change runs. The check is the base's: a change to its test file, to what tests lean on
 * (TEST_SUPPORT) or to what chooses how code is checked (CHECK_CONFIG) does not pass, so a change cannot pass by editing
 * the check. It runs as the shell user, in the tree written out with the installed node_modules.
 */
async function gapCheck(t: Trusted, repo: string, dir: string | { why: string }, gap: GapRef | { error: string }, base: string | { why: string },
  runs?: SuiteRuns, opBaseOut?: () => Promise<string | { why: string }>): Promise<GapCheck> {
  if ("error" in gap) return { ran: false, passed: false, why: gap.error };
  const id = { gap_id: gap.gap_id, ...(gap.test_file === undefined ? {} : { test_file: gap.test_file }) };
  if (typeof dir !== "string") return { ...id, ran: false, passed: false, why: dir.why };
  if (typeof base !== "string") return { ...id, ran: false, passed: false, why: base.why };
  const changed = await t.out(["diff", "--no-renames", "--name-only", t.origin, "refs/land/head"]);
  if (changed === null) return { ...id, ran: false, passed: false, why: "the change's paths could not be read" };
  const edits = changed.split("\n").filter((p) => p !== "" && isGapCheckFile(p, gap));
  if (edits.length > 0) return { ...id, ran: false, passed: false, why: `the change edits the check: ${edits.join(", ")}` };
  if (gap.test_file !== undefined && !existsSync(join(dir, gap.test_file))) return { ...id, ran: false, passed: false, why: `${gap.test_file} is not in the tree` };
  const patch = await t.out(["diff", "--no-renames", "--no-ext-diff", "-U0", t.origin, "refs/land/head"]);
  if (patch === null) return { ...id, ran: false, passed: false, why: "the change's lines could not be read" };
  const forged = findForgedLine(patch);
  if (forged !== null) return { ...id, ran: false, passed: false, why: `the change writes what the check reads: ${forged.slice(1, 200)}` };
  if (gap.operational === true) {
    if (!opBaseOut) return { ...id, ran: false, passed: false, why: "an operational gap check needs a clean base tree" };
    return operationalGapCheck(dir, gap, changed, opBaseOut);
  }
  if (gap.test_file === undefined) {
    if (gap.vessel !== repo) return { ...id, ran: false, passed: false, why: `the gap's suite is ${gap.vessel}'s, and this clone is of ${repo}` };
    if (runs === undefined) return { ...id, ran: false, passed: false, why: "the whole suite was not run" };
    if ("why" in runs) return { ...id, ran: false, passed: false, why: runs.why, ...boundOf(runs) };
    const was = gap.only_tests.length === 0 ? runs.base.exit_code !== 0 : gap.only_tests.some((n) => !greenIn(runs.base, n));
    if (!was) return { ...id, ran: false, passed: false, why: "the gap's tests already pass on the base", base: baseRead(runs.base, gap.only_tests, matches) };
    const s = suiteOf(runs);
    if (!s.ran) return { ...id, ran: false, passed: false, why: s.why, ...boundOf(s) };
    const now = gap.only_tests.length === 0 ? runs.tree.exit_code === 0 : gap.only_tests.every((n) => greenIn(runs.tree, n));
    return { ...id, ran: true, passed: now && s.regressed.length === 0 && !runs.tree.signalled, exit_code: s.exit_code, out: s.out,
      truncated: s.truncated, regressed: s.regressed };
  }
  const b = await runCheck(base, gap.test_file);
  if (b.not_runnable) return { ...id, ran: false, passed: false, why: b.out };
  if (b.passed === null) return { ...id, ran: false, passed: false, why: "the test run on the base wrote no report" };
  const before = b.passed;
  const red = gap.only_tests.length === 0 ? b.exit_code !== 0 : gap.only_tests.some((n) => !before.has(n));
  if (!red) return { ...id, ran: false, passed: false, why: "the gap's test already passes on the base", base: baseRead(b, gap.only_tests, (x, n) => x === n) };
  const r = await runCheck(dir, gap.test_file);
  const tail = { exit_code: r.exit_code, out: keptCheckOut(r.out, CHECK_OUT_MAX), truncated: r.out.length > CHECK_OUT_MAX };
  if (r.not_runnable) return { ...id, ran: false, passed: false, why: r.out };
  if (r.passed === null) return { ...id, ran: true, passed: false, ...tail, out: `the test run wrote no report\n${tail.out}`, regressed: [] };
  const passed = r.passed;
  const named = gap.only_tests.length === 0 ? r.exit_code === 0 : gap.only_tests.every((n) => passed.has(n));
  const regressed = [...before].filter((n) => !passed.has(n)).sort();
  return { ...id, ran: true, passed: named && regressed.length === 0 && !r.signalled, ...tail, regressed };
}

export type GapCheckAsk = { repo: string; ref: string; branch: string; test_file: string; only_tests: string[] };
export type NameState = { result: "pass" } | { result: "fail"; error: string } | { result: "absent" };
export type GapCheckAt =
  | { shape: "gapCheck"; ran: true; passed: boolean; repo: string; head: string; test_file: string; names: Record<string, NameState>; exit_code: number; signalled: boolean; out: string; truncated: boolean; uid: number }
  | { shape: "gapCheck"; ran: false; passed: false; why: string; repo?: string; head?: string; test_file?: string; out?: string };

const GAP_CHECK_OUT_MAX = 256 * 1024, FAIL_MESSAGE_MAX = 2000;
export const failMessageOf = (out: string, name: string): string => {
  const lines = out.split("\n"), at = lines.findIndex((l) => l === `(fail) ${name}` || l.startsWith(`(fail) ${name} [`));
  if (at < 0) return "";
  let from = at - 1;
  while (from >= 0 && !/^\((pass|fail|skip|todo)\) /.test(lines[from]) && !/^\S.*\.(test|spec)\.[cm]?[jt]sx?:$/.test(lines[from])) from--;
  const block = lines.slice(from + 1, at), e = block.findIndex((l) => l.startsWith("error:"));
  return (e >= 0 ? block.slice(e) : block).join("\n").trim().slice(0, FAIL_MESSAGE_MAX);
};
const SHA = /^[0-9a-f]{40}$/, NAME = /^(?!\.+$)[A-Za-z0-9._-]+$/, BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const RELATIVE = (p: string): boolean => p !== "" && !p.startsWith("/") && !p.startsWith("-") && !p.split("/").some((x) => x === ".." || x === "");

export async function gapCheckAt(q: GapCheckAsk, opts: { source?: string; transports?: string[]; run?: typeof runCheck } = {}): Promise<GapCheckAt> {
  const no = (why: string, more: Partial<{ head: string; test_file: string; out: string }> = {}): GapCheckAt => ({ shape: "gapCheck", ran: false, passed: false, why, ...(NAME.test(String(q.repo)) ? { repo: q.repo } : {}), ...more });
  if (!NAME.test(String(q.repo))) return no("repo must be a repository's name");
  if (!SHA.test(String(q.ref))) return no("ref must be a full commit sha");
  if (!BRANCH.test(String(q.branch)) || String(q.branch).split("/").includes("..")) return no("branch must be a branch's name");
  if (typeof q.test_file !== "string" || !RELATIVE(q.test_file)) return no("test_file must be a path inside the repository");
  if (!Array.isArray(q.only_tests) || !q.only_tests.every((n) => typeof n === "string")) return no("only_tests must be a list of test names");
  const at = { head: q.ref, test_file: q.test_file }, source = opts.source ?? join(containmentZones(process.env).clones, q.repo);
  const url = await git(["-C", source, "config", "--get", "remote.origin.url"], tmpdir());
  if (url.exit_code !== 0 || url.stdout.trim() === "") return no(`${q.repo} has no origin on this node`, at);
  const work = mkdtempSync(join(tmpdir(), "gap-check-"));
  try {
    chmodSync(work, 0o711);
    const repo = join(work, "repo.git"), init = await trusted(["init", "--quiet", "--bare", repo], work, work);
    if (init.exit_code !== 0) return no("a repository to run the check in could not be made", at);
    const origin = `refs/remotes/origin/${q.branch}`;
    if ((await trusted(["fetch", "--quiet", url.stdout.trim(), `refs/heads/${q.branch}:${origin}`], repo, work, { credential: true, transports: opts.transports ?? DEFAULTS.transports })).exit_code !== 0) return no(`fetching ${q.branch} from origin failed`, at);
    if ((await trusted(["merge-base", "--is-ancestor", q.ref, origin], repo, work)).exit_code !== 0) return no(`${q.ref} is not on origin's ${q.branch}`, at);
    const out = async (args: string[]) => { const r = await trusted(args, repo, work); return r.exit_code === 0 ? r.stdout.trim() : null; };
    const t: Trusted = { repo, origin, head: q.ref, tree: "", out, step: async () => ({ error: "no step here" }) };
    const dir = await writeOut(t, { repo: q.repo } as Made, work, q.ref, "gap");
    if (typeof dir !== "string") return no(dir.why, at);
    if (!existsSync(join(dir, q.test_file))) return no(`${q.test_file} is not in the tree at ${q.ref}`, at);
    const r = await (opts.run ?? runCheck)(dir, q.test_file), kept = { out: r.out.slice(-GAP_CHECK_OUT_MAX), truncated: r.out.length > GAP_CHECK_OUT_MAX };
    if (r.not_runnable) return no(r.out || "the test run could not run in isolation", { ...at, out: kept.out });
    if (r.killed) return no(`the test run did not finish within the step bound (${STEP_MS} ms)`, { ...at, out: kept.out });
    if (r.passed === null) return no("the test run wrote no report", { ...at, out: kept.out });
    const passed = r.passed, names = Object.fromEntries(q.only_tests.map((n): [string, NameState] => [n, passed.has(n) ? { result: "pass" } : r.failed.has(n) ? { result: "fail", error: r.failed.get(n) || failMessageOf(r.out, n) } : { result: "absent" }]));
    const green = q.only_tests.length === 0 ? r.exit_code === 0 : q.only_tests.every((n) => names[n].result === "pass");
    return { shape: "gapCheck", ran: true, passed: green && !r.signalled, repo: q.repo, ...at, names, exit_code: r.exit_code, signalled: r.signalled, ...kept, uid: runningAsRoot() ? AGENT_SHELL_UID : process.getuid?.() ?? -1 };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

const timed = async <T>(steps: Array<[string, number]>, step: string, f: () => Promise<T>): Promise<T> => {
  const t0 = performance.now();
  try { return await f(); } finally { steps.push([step, Math.round(performance.now() - t0)]); }
};
async function uncommitted(cwd: string): Promise<string[] | null> {
  const r = await git(["-c", "core.fsmonitor=false", "-C", cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], tmpdir());
  return r.exit_code !== 0 ? null : r.stdout.split("\0").filter((e) => e.length > 3).map((e) => e.slice(3));
}
export async function diffMade(made: Made, gap: GapRef | null | { error: string }, transports?: string[], rows: (q: Query) => Promise<Row[] | { error: string }> = readRows): Promise<DiffResult> {
  return diffClone(made.cwd, made, transports, gap, await suiteBoundOf(rows, made.repo).catch(() => undefined));
}
const GENERATED_ASSET_PATH = /(^|\/)(dist|build)\/assets\/|^dist\/.*\.(js|mjs|cjs|css|map)$|(\.bundle|\.min)\.(js|css)$/i;
const GENERATED_SUMMARY_THRESHOLD = 4096;

async function blobInfo(t: Trusted, ref: string, path: string): Promise<{ sha: string; bytes: number }> {
  const sha = (await t.out(["rev-parse", "--verify", "--quiet", `${ref}:${path}`])) ?? "0000000";
  if (sha === "0000000") return { sha: "absent", bytes: 0 };
  const sz = await t.out(["cat-file", "-s", sha]);
  return { sha: sha.slice(0, 12), bytes: Number(sz ?? 0) };
}

async function buildReviewDiff(t: Trusted, from: string, to: string): Promise<{ diff: string; truncated: boolean; omitted_generated?: string[] } | null> {
  const namesRaw = await t.out(["diff", "--no-renames", "--name-only", from, to]);
  if (namesRaw === null) return null;
  const files = namesRaw.split("\n").filter(Boolean);
  if (files.length === 0) return { diff: "", truncated: false };
  const authored = files.filter((p) => !GENERATED_ASSET_PATH.test(p));
  const generated = files.filter((p) => GENERATED_ASSET_PATH.test(p));
  const chunks: string[] = [];
  if (authored.length > 0) {
    const srcDiff = await t.out(["diff", "--no-renames", from, to, "--", ...authored]);
    if (srcDiff === null) return null;
    if (srcDiff.length > 0) chunks.push(srcDiff);
  }
  const omitted: string[] = [];
  for (const p of generated) {
    const fileDiff = await t.out(["diff", "--no-renames", from, to, "--", p]);
    if (fileDiff === null) return null;
    if (fileDiff.length <= GENERATED_SUMMARY_THRESHOLD) {
      if (fileDiff.length > 0) chunks.push(fileDiff);
    } else {
      const [oldInfo, newInfo] = await Promise.all([blobInfo(t, from, p), blobInfo(t, to, p)]);
      omitted.push(p);
      chunks.push(`diff --git a/${p} b/${p}\n[generated bundle asset summarized: ${oldInfo.bytes} -> ${newInfo.bytes} bytes, blob ${oldInfo.sha} -> ${newInfo.sha}]`);
    }
  }
  const full = chunks.join("\n");
  return {
    diff: full.slice(0, DIFF_MAX),
    truncated: full.length > DIFF_MAX,
    ...(omitted.length > 0 ? { omitted_generated: omitted } : {}),
  };
}

export async function diffClone(cwd: string, made: Made, transports: string[] = DEFAULTS.transports, gap: GapRef | null | { error: string } = null, suiteBound?: number): Promise<DiffResult> {
  const suiteMs = suiteBound ?? STEP_MS, modules = join(containmentZones(process.env).runtime, made.repo, "node_modules"), work = mkdtempSync(join(tmpdir(), "diff-"));
  const steps: Array<[string, number]> = [], t0 = performance.now();
  try {
    const pending = await timed(steps, "status", () => uncommitted(cwd)), said = pending === null ? {} : { uncommitted: pending, uncommitted_any: pending.length > 0 };
    const ahead = await git(["-C", cwd, "rev-list", "--count", `${made.base}..HEAD`], tmpdir());
    if (ahead.exit_code === 0 && ahead.stdout.trim() === "0") return { error: "the clone has no commit since it was made: there is no change to diff; git_commit commits what it holds", ...said };
    const t = await timed(steps, "into_trusted", () => intoTrusted(cwd, made, work, transports));
    if ("error" in t) return { ...t, ...said };
    const base = await t.out(["rev-parse", t.origin]), from = await t.out(["merge-base", t.origin, "refs/land/head"]);
    if (base === null || from === null) return { error: "the change's diff could not be read" };
    const ff = from === base, reviewed = await timed(steps, "diff", () => buildReviewDiff(t, from, "refs/land/head"));
    if (reviewed === null) return { error: "the change's diff could not be read" };
    const behind = `the clone was made at ${made.base.slice(0, 10)}; origin's branch is now at ${base.slice(0, 10)}`;
    const dir = ff ? await timed(steps, "write_out", () => writeOut(t, made, work)) : { why: behind };
    const typecheck: Typecheck = ff ? await timed(steps, "typecheck", () => typecheckTree(t, made, dir, () => writeOut(t, made, work, t.origin, "base-typecheck"))) : { ran: false, passed: false, why: behind };
    const baseDir = ff ? await timed(steps, "base_out", () => writeOut(t, made, work, t.origin, "base")) : { why: behind };
    const refused = typeof dir === "string" ? await suiteRefuses(t) : null;
    const key = [made.repo, base, installIdentity(modules), Bun.version] as const;
    const treeKey = [`${made.repo}#tree`, t.tree, key[2], key[3]] as const;
    const suiteDir = refused === null ? dir : { why: refused };
    let runs: SuiteRuns | undefined;
    let shouldRunCheck = gap !== null;
    if (shouldRunCheck && gap !== null && !("error" in gap) && gap.ask_optional === true) {
      const changedNames = ((await t.out(["diff", "--no-renames", "--name-only", t.origin, "refs/land/head"])) ?? "").split("\n").filter(Boolean);
      shouldRunCheck = typeof dir === "string" && changedNames.some((p) => OP_TEST_FILE.test(p) && existsSync(join(dir, p)));
    }
    const check = !shouldRunCheck || gap === null ? {} : { check: await timed(steps, "gap_check", async () => {
      if (!("error" in gap) && gap.operational !== true && gap.test_file === undefined) runs = await suiteRuns(suiteDir, baseDir, suiteMs, key, treeKey);
      return gapCheck(t, made.repo, dir, gap, baseDir, runs, () => writeOut(t, made, work, t.origin, "op-base"));
    }) };
    const suite = await timed(steps, "suite", async () => suiteOf(runs ?? await suiteRuns(suiteDir, baseDir, suiteMs, key, treeKey)));
    return { shape: "gitDiff", cwd, repo: made.repo, base, head: t.head, tree: t.tree, fast_forward: ff, typecheck, suite, ...check, diff: reviewed.diff, truncated: reviewed.truncated, ...(reviewed.omitted_generated ? { omitted_generated: reviewed.omitted_generated } : {}), ...said };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch {}
    console.log(`[git_diff] ${steps.map(([s, ms]) => `${s}=${ms}ms`).join(" ")} total=${Math.round(performance.now() - t0)}ms`);
  }
}

export type GapObservation = {
  shape: "gapObservation"; gap_id: string; repo: string; call_id: string; land_call_id: string; base: string; commit: string;
  on_branch: boolean; range_is_walks: boolean; before: "failed" | "passed" | "not_reproduced" | "not_runnable"; after: "failed" | "passed" | "not_runnable"; check_files_untouched: boolean; named: string[];
} | { error: string; call_id: string; transient?: boolean };

function parseGapCheckSpec(g: Row): { gap: GapRef; protectedFiles: string[] } | { error: string } {
  const meta = g.meta as { evidence_resolve?: { shape?: unknown; input?: Record<string, unknown> }; regression?: unknown; sources?: unknown; protected_files?: unknown } | undefined;
  const evidence = meta?.evidence_resolve, input = evidence?.input ?? {}, sources = meta?.sources;
  const suite = evidence?.shape === "test_suite" && typeof input.vessel === "string" && input.vessel !== "" && input.test_file === undefined;
  const lever = Array.isArray(sources) && sources.length > 0 ? sources.map(String).join(", ") : undefined;
  const protectedFiles = Array.isArray(meta?.protected_files) ? meta.protected_files.map(String) : [];
  if (!suite && (typeof input.test_file !== "string" || input.test_file === "")) {
    if (evidence === undefined && meta?.regression === undefined && typeof g.category === "string" && g.category !== "" && !["failing_test", "typecheck_error"].includes(g.category)) {
      const ref: GapRef = { gap_id: String(g.gap_id), operational: true, only_tests: [], ...(lever ? { lever } : {}) };
      gapCategories.set(ref, g.category);
      return { gap: ref, protectedFiles };
    }
    return { error: `gap ${String(g.gap_id)} names no test file` };
  }
  const testFile = suite ? undefined : String(input.test_file);
  if (testFile !== undefined && !RELATIVE(testFile)) return { error: `gap ${String(g.gap_id)} has invalid test_file path` };
  return { gap: { gap_id: String(g.gap_id), ...(suite ? { vessel: String(input.vessel).replace(/^repos\//, "") } : { test_file: testFile }), only_tests: [input.only_tests ?? []].flat().map(String), ...(lever ? { lever } : {}) }, protectedFiles };
}

export async function recheckGap(callId: string, selectionRef: string | undefined, deps: Partial<Deps> & { sourceRoot?: string; runShell?: (argv: string[], dir: string, stepMs?: number) => Promise<ShellCheckRun> } = {}): Promise<GapObservation> {
  if (!callId) return { error: "call_id is required", call_id: "" };
  const rows = deps.rows ?? readRows, transports = deps.transports ?? DEFAULTS.transports;
  const shellRunner = deps.runShell ?? ((argv: string[], dir: string, ms?: number) => asNetIsolatedShellUser(argv, dir, ms, true));
  const hops = await rows({ shape: "hop", where: { call_id: callId } });
  if (!Array.isArray(hops)) return { error: `${hops.error} (call_id ${callId})`, call_id: callId, transient: true };
  const landEnded = hops.find((h) => h.role === "walk" && h.phase === "ended" && (h.pointer_type === undefined || h.pointer_type === "git_land"));
  const landStarted = hops.find((h) => h.role === "walk" && h.phase === "started" && h.pointer_type === "git_land");
  if (!landEnded || !landStarted) return { error: `no ended git_land hop found for call_id ${callId}`, call_id: callId };
  const landOut = (landEnded.output ?? {}) as Record<string, unknown>, commit = String(landOut.head ?? ""), repo = String(landOut.repo ?? ""), cwd = String(landOut.cwd ?? "");
  if (!SHA.test(commit) || !NAME.test(repo)) return { error: `git_land hop for ${callId} lacks valid head or repo`, call_id: callId };
  let base = typeof landOut.base === "string" && SHA.test(landOut.base) ? landOut.base : "";
  if (!base && cwd) {
    const wtRows = await rows({ shape: "gitWorktree", where: { cwd } });
    if (Array.isArray(wtRows)) {
      const wt = wtRows.filter((r) => r.role === "walk" && typeof r.base === "string" && SHA.test(String(r.base))).sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)).at(-1);
      if (wt) base = String(wt.base);
    }
  }
  if (!SHA.test(base)) return { error: `cannot determine pre-land base sha for call_id ${callId}`, call_id: callId };
  const lookupSelRef = selectionRef ?? (typeof landStarted.selection_ref === "string" ? landStarted.selection_ref : undefined);
  if (!lookupSelRef) return { error: `no selection_ref for gap_recheck (${callId})`, call_id: callId };
  const selRows = await rows({ ids: [lookupSelRef] });
  if (!Array.isArray(selRows)) return { error: `${selRows.error} (${callId})`, call_id: callId, transient: true };
  const rootId = selRows[0]?.root;
  if (typeof rootId !== "string") return { error: `selection ${lookupSelRef} names no root (${callId})`, call_id: callId };
  const rootRowsFound = await rows({ ids: [rootId] });
  if (!Array.isArray(rootRowsFound)) return { error: `${rootRowsFound.error} (${callId})`, call_id: callId, transient: true };
  const initialRoot = rootRowsFound[0];
  if (!initialRoot || initialRoot.shape !== "gap" || initialRoot.role !== "detector" || initialRoot.gap_id === undefined) return { error: `root ${rootId} is not a detector gap (${callId})`, call_id: callId };
  const gapId = String(initialRoot.gap_id), allGapRows = await rows({ shape: "gap", where: { gap_id: gapId } });
  if (!Array.isArray(allGapRows)) return { error: `${allGapRows.error} (${callId})`, call_id: callId, transient: true };
  const detectorRows = allGapRows.filter((r) => r.shape === "gap" && r.role === "detector" && String(r.gap_id) === gapId).sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
  const latestGap = detectorRows.at(-1);
  if (!latestGap) return { error: `no detector gap row for ${gapId} (${callId})`, call_id: callId };
  if (typeof latestGap.repo === "string" && latestGap.repo !== "" && latestGap.repo !== repo) return { error: `gap ${gapId} repo ${latestGap.repo} does not match landed repo ${repo} (${callId})`, call_id: callId };
  const parsed = parseGapCheckSpec(latestGap);
  if ("error" in parsed) return { error: `${parsed.error} (${callId})`, call_id: callId };
  const { gap, protectedFiles } = parsed;
  if (gap.vessel !== undefined && gap.vessel !== repo) return { error: `gap ${gapId} suite belongs to ${gap.vessel}, not ${repo} (${callId})`, call_id: callId };
  const named = gap.only_tests.length > 0 ? gap.only_tests : gap.test_file ? [gap.test_file] : [];
  const repoRows = await rows({ shape: "repository", where: { repo } });
  if (!Array.isArray(repoRows)) return { error: `${repoRows.error} (${callId})`, call_id: callId, transient: true };
  const ownedRepo = repoRows.filter((r) => r.role === "owner").sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)).at(-1);
  const branch = ownedRepo !== undefined && ownedRepo.retired !== true && typeof ownedRepo.branch === "string" && ownedRepo.branch !== "" ? ownedRepo.branch : typeof landOut.branch === "string" && landOut.branch !== "" ? landOut.branch : "";
  if (!BRANCH.test(branch) || branch.split("/").includes("..")) return { error: `no working branch for ${repo} (${callId})`, call_id: callId };
  const gapEpisodeIds = new Set(detectorRows.map((r) => r.id)), landSelId = String(landStarted.selection_ref ?? "");
  const selBatches = await Promise.all([...detectorRows.map((g) => rows({ shape: "selection", where: { root: g.id } })), ...(landSelId ? [rows({ ids: [landSelId] })] : [])]);
  for (const batch of selBatches) if (!Array.isArray(batch)) return { error: `${batch.error} (${callId})`, call_id: callId, transient: true };
  const episodeSels = (selBatches as Row[][]).flat();
  const inEpisode = (s: Row): boolean => (typeof s.root === "string" && gapEpisodeIds.has(s.root)) || [s.pool_refs, s.input_refs].flat().map(String).some((id) => gapEpisodeIds.has(id));
  const episodeSelIds = new Set(episodeSels.filter(inEpisode).map((s) => s.id));
  const commitStartedBatches = await Promise.all([...episodeSelIds].map((sid) => rows({ shape: "hop", where: { selection_ref: sid, pointer_type: "git_commit", phase: "started" } })));
  for (const batch of commitStartedBatches) if (!Array.isArray(batch)) return { error: `${batch.error} (${callId})`, call_id: callId, transient: true };
  const commitCallIds = new Set((commitStartedBatches as Row[][]).flat().filter((h) => h.role === "walk" && episodeSelIds.has(String(h.selection_ref))).map((h) => String(h.call_id)));
  const commitEndedBatches = await Promise.all([...commitCallIds].map((cid) => rows({ shape: "hop", where: { call_id: cid, phase: "ended" } })));
  for (const batch of commitEndedBatches) if (!Array.isArray(batch)) return { error: `${batch.error} (${callId})`, call_id: callId, transient: true };
  const commitEnded = (commitEndedBatches as Row[][]).flat();
  const commitHopMatch = episodeSelIds.has(landSelId) && commitEnded.some((h) => h.role === "walk" && commitCallIds.has(String(h.call_id)) && String((h.output as Record<string, unknown> | undefined)?.sha ?? "") === commit);

  const source = deps.sourceRoot
    ? join(deps.sourceRoot, repo)
    : repo === "super" ? containmentZones(process.env).supers[0] ?? "" : join(containmentZones(process.env).clones, repo);
  const originUrlRes = source ? await git(["-C", source, "config", "--get", "remote.origin.url"], tmpdir()) : { exit_code: 1, stdout: "", stderr: "" };
  const originUrl = originUrlRes.exit_code === 0 ? originUrlRes.stdout.trim() : "";
  if (!originUrl) return { error: `${repo} has no origin on this node (${callId})`, call_id: callId, transient: true };

  const work = mkdtempSync(join(tmpdir(), "gap-recheck-"));
  try {
    chmodSync(work, 0o711);
    const bare = join(work, "repo.git");
    const init = await trusted(["init", "--quiet", "--bare", bare], work, work);
    if (init.exit_code !== 0) return { error: `could not initialize bare repo for ${callId}`, call_id: callId, transient: true };
    const originRef = `refs/remotes/origin/${branch}`;
    const fetched = await trusted(["fetch", "--quiet", originUrl, `refs/heads/${branch}:${originRef}`], bare, work, { credential: true, transports });
    if (fetched.exit_code !== 0) {
      return { error: `fetching ${branch} from origin failed for ${callId}`, call_id: callId, transient: true };
    }

    const obs = (extra: Partial<Extract<GapObservation, { shape: "gapObservation" }>> = {}): GapObservation => ({
      shape: "gapObservation", gap_id: gapId, repo, call_id: callId, land_call_id: callId, base, commit,
      on_branch: false, range_is_walks: false, before: "not_runnable", after: "not_runnable", check_files_untouched: false, named, ...extra,
    });
    const out = async (args: string[]) => { const r = await trusted(args, bare, work); return r.exit_code === 0 ? r.stdout.trim() : null; };
    const on_branch = (await trusted(["cat-file", "-e", `${base}^{commit}`], bare, work)).exit_code === 0
      && (await trusted(["cat-file", "-e", `${commit}^{commit}`], bare, work)).exit_code === 0
      && (await trusted(["merge-base", "--is-ancestor", commit, originRef], bare, work)).exit_code === 0
      && (await trusted(["merge-base", "--is-ancestor", base, commit], bare, work)).exit_code === 0 && base !== commit;
    if (!on_branch) return obs();

    const expectedCommitter = `${WALK_COMMITTER_NAME} <${WALK_COMMITTER_EMAIL}>`;
    const committers = ((await out(["log", "--format=%cn <%ce>", `${base}..${commit}`])) ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    const range_is_walks = commitHopMatch && committers.length > 0 && committers.every((c) => c === expectedCommitter);
    const changedList = ((await out(["diff", "--no-renames", "--name-only", base, commit])) ?? "").split("\n").filter(Boolean);
    const patch = await out(["diff", "--no-renames", "--no-ext-diff", "-U0", base, commit]);
    const protectedSet = new Set(protectedFiles);
    const touchedCheckFile = changedList.some((p) => isGapCheckFile(p, gap) || protectedSet.has(p));
    const forgedPatch = patch === null || findForgedLine(patch) !== null;
    const check_files_untouched = changedList.length > 0 && !touchedCheckFile && !forgedPatch;

    const t: Trusted = { repo: bare, origin: base, head: commit, tree: "", out, step: async () => ({ error: "no step here" }) };
    const [baseDir, commitDir] = await Promise.all([writeOut(t, { repo } as Made, work, base, "recheck-base"), writeOut(t, { repo } as Made, work, commit, "recheck-commit")]);
    if (typeof baseDir !== "string" || typeof commitDir !== "string") return obs({ on_branch, range_is_walks, check_files_untouched });

    let before: "failed" | "passed" | "not_reproduced" | "not_runnable" = "not_runnable";
    let after: "failed" | "passed" | "not_runnable" = "not_runnable";

    if (gap.operational === true) {
      const testFiles = changedList.filter((p) => OP_TEST_FILE.test(p) && existsSync(join(commitDir, p)));
      const sourceFiles = changedList.filter((p) => !TEST_SUPPORT.test(p) && !CHECK_CONFIG.test(p));
      if (testFiles.length === 0 || sourceFiles.length === 0) return obs({ on_branch, range_is_walks, check_files_untouched });
      if (!importsRepoSource(commitDir, testFiles)) return obs({ on_branch, range_is_walks, before: "failed", after: "failed", check_files_untouched: false });
      if (categoryOfGap(gap) === "resolver_graduation" && existsSync(join(baseDir, "src/graduated/index.ts")) && !hasGraduatedModule(sourceFiles, commitDir)) {
        return obs({ on_branch, range_is_walks, before: "failed", after: "failed", check_files_untouched: false });
      }
      const beforeClean = new Map<string, Set<string>>();
      for (const tf of testFiles) {
        if (!existsSync(join(baseDir, tf))) continue;
        const bc0 = await runCheck(baseDir, tf, "recheck-op-clean", STEP_MS, shellRunner);
        if (bc0.not_runnable || bc0.killed || bc0.signalled || bc0.passed === null) return obs({ on_branch, range_is_walks, check_files_untouched });
        beforeClean.set(tf, bc0.passed);
      }
      const savedSupport = new Map<string, Buffer | null>();
      for (const p of changedList.filter((x) => TEST_SUPPORT.test(x))) {
        const dst = join(baseDir, p);
        savedSupport.set(p, existsSync(dst) ? readFileSync(dst) : null);
        copyOrRemove(commitDir, baseDir, p);
      }
      let bAnyUnrunnable = false, bRedAssertion = false;
      for (const tf of testFiles) {
        const b = await runCheck(baseDir, tf, "recheck-op-base", STEP_MS, shellRunner);
        if (b.not_runnable || b.killed || b.signalled || b.passed === null) { bAnyUnrunnable = true; break; }
        if (b.exit_code !== 0 && b.failed.size > 0) {
          if (![...b.failed.entries()].some(([n, msg]) => !isLoadOrSyntaxFault(n, msg || failMessageOf(b.out, n)))) { bAnyUnrunnable = true; break; }
          bRedAssertion = true;
        }
      }
      before = bAnyUnrunnable ? "not_runnable" : bRedAssertion ? "failed" : "not_reproduced";
      let aUnrunnable = false, aAllPassed = true;
      for (const tf of testFiles) {
        const r = await runCheck(commitDir, tf, "recheck-op-commit", STEP_MS, shellRunner);
        if (r.not_runnable || r.killed || r.signalled || r.passed === null) { aUnrunnable = true; break; }
        if (r.exit_code !== 0 || r.passed.size === 0 || [...(beforeClean.get(tf) ?? [])].some((n) => !r.passed!.has(n))) aAllPassed = false;
      }
      if (!aUnrunnable && aAllPassed && beforeClean.size > 0) {
        const bc = await checkBaseContracts(baseDir, commitDir, savedSupport, sourceFiles, beforeClean, (d, tf) => runCheck(d, tf, "recheck-op-base-contracts", STEP_MS, shellRunner));
        if (bc.unrunnable) aUnrunnable = true;
        else if (!bc.ok) aAllPassed = false;
      }
      after = aUnrunnable ? "not_runnable" : aAllPassed ? "passed" : "failed";
    } else if (gap.test_file !== undefined) {
      let basePassed: Set<string> | null = null;
      if (existsSync(join(baseDir, gap.test_file))) {
        const b = await runCheck(baseDir, gap.test_file, "recheck-base", STEP_MS, shellRunner);
        if (b.not_runnable || b.killed || b.signalled || b.passed === null) before = "not_runnable";
        else { basePassed = b.passed; before = (gap.only_tests.length === 0 ? b.exit_code !== 0 : gap.only_tests.some((n) => !b.passed!.has(n))) ? "failed" : "not_reproduced"; }
      }
      if (existsSync(join(commitDir, gap.test_file))) {
        const r = await runCheck(commitDir, gap.test_file, "recheck-commit", STEP_MS, shellRunner);
        if (r.not_runnable || r.killed || r.signalled || r.passed === null) after = "not_runnable";
        else after = (gap.only_tests.length === 0 ? r.exit_code === 0 : gap.only_tests.every((n) => r.passed!.has(n))) && (basePassed === null || [...basePassed].every((n) => r.passed!.has(n))) ? "passed" : "failed";
      }
    } else {
      const b = await runCheck(baseDir, null, "recheck-suite-base", STEP_MS, shellRunner), r = await runCheck(commitDir, null, "recheck-suite-commit", STEP_MS, shellRunner);
      before = (b.not_runnable || b.killed || b.signalled || b.passed === null) ? "not_runnable" : (gap.only_tests.length === 0 ? b.exit_code !== 0 : gap.only_tests.some((n) => !greenIn(b, n))) ? "failed" : "not_reproduced";
      after = (r.not_runnable || r.killed || r.signalled || r.passed === null) ? "not_runnable" : ((gap.only_tests.length === 0 ? r.exit_code === 0 : gap.only_tests.every((n) => greenIn(r, n))) && (b.passed === null || [...b.passed].every((n) => r.passed!.has(n)))) ? "passed" : "failed";
    }
    return obs({ on_branch, range_is_walks, before, after, check_files_untouched });
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* a temp dir */ }
  }
}
