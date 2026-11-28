// git_commit: commit a change in a clone git_worktree made for it, checked by hooks the change cannot edit.
//
// A commit is the write pull-sync trusts most, so three things the shell resolver does not need are held here:
//   - no shell: git runs from argv, and the message reaches it on stdin (`commit -F -`), so text such as $(...) in a
//     message is committed as written, never run;
//   - no credentials: the child gets the agent-shell allowlist env (agent-shell-env.ts), never this vessel's own env,
//     which carries the push credential. Only a push may hold it;
//   - hooks from the super-repo as of the clone's making: the pre-commit hook (the super-repo's own for a super-repo
//     change, its vessel-pre-commit for a vessel's) is exported from the super base into a directory the command cannot
//     write, and git is pointed at it. The clone's own files never decide which hook runs.
// Only a clone the walk's row says git_worktree made, and has not landed, is committed in (walk-rows.ts); its base comes
// from that row, which the shell user cannot write. A change touching a path the USER's protected list names is not
// committed: those paths are out of the walk's reach, and no verdict lands them. Every other change lands on its own
// evidence; no path waits on a person. Whether the hook's secrets scan ran is reported as scan, for the landing to require.
//
// NOT A TRUST BOUNDARY. git here runs as the shell user, in a clone the shell user owns, so the shell user could commit
// without the pinned hook, or make this answer wrong (replace refs on the base, an fsmonitor, a rewritten index). That
// gains it nothing it does not already have, but every value answered here (changed, tree, scan) is
// advisory: a landing recomputes all of it in a repository of its own before anything is pushed.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentShellEnv } from "./agent-shell-env.js";
import { redactSecrets } from "./script-runner.js";
import { agentShellSpawn } from "./shell-privilege.js";
import { type Made, madeClone } from "./walk-rows.js";
import { containmentZones, parseScope, SCOPE_REL, scopeEntryFor } from "./write-containment.js";
import { runBounded } from "./bounded-run.js";

/** Deterministic committer identity stamped by every git_commit so gap_recheck can verify provenance. */
export const WALK_COMMITTER_NAME = "substrate-walk";
export const WALK_COMMITTER_EMAIL = "walk@substrate.local";

type Run = { stdout: string; stderr: string; exit_code: number };

// Hooks may run a repo's whole test gate; the shell resolver's own ceiling bounds it.
const COMMIT_TIMEOUT_MS = 900_000;
const GIT_TIMEOUT_MS = 60_000;

/** One git command from argv, with the agent-shell env: never a shell, never this vessel's credentials. */
export async function git(args: string[], cwd: string, opts: { stdin?: string; extraEnv?: Record<string, string>; timeoutMs?: number } = {}): Promise<Run> {
  const run = agentShellSpawn(["git", ...args], agentShellEnv(process.env, opts.extraEnv), tmpdir());
  try {
    // The clone is the walk's: its config can name a clean filter, a hook, a pager that runs and outlives git; bounded
    // as a whole (bounded-run.ts), so none holds the call.
    const { stdout, stderr, exit_code } = await runBounded(run.argv, {
      cwd, env: run.env, stepMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(opts.stdin !== undefined ? { stdin: new TextEncoder().encode(opts.stdin) } : {}),
    });
    return { stdout, stderr, exit_code };
  } finally {
    void run.done();
  }
}

/**
 * git as this vessel, for a repository it owns (the node's own copies, the super-repo clone). The shell user may not read
 * those: git refuses a repository another user owns, and older git (the image's) ignores a safe.directory given in the
 * environment. No privilege drop, no user or global config (HOME points nowhere), no credential.
 */
export async function vesselGit(args: string[], cwd: string): Promise<Run> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", XDG_CONFIG_HOME: "/nonexistent", GIT_TERMINAL_PROMPT: "0" };
  const { stdout, stderr, exit_code } = await runBounded(["git", "-c", "credential.helper=", ...args], { cwd, env, stepMs: GIT_TIMEOUT_MS });
  return { stdout, stderr, exit_code };
}

const out = async (args: string[], cwd: string): Promise<string | null> => {
  const r = await git(args, cwd);
  return r.exit_code === 0 ? r.stdout.trim() : null;
};

// The super-repo's hooks: the one that judges a super-repo commit, and the one that judges a vessel's.
const HOOK_FOR_SUPER = "scripts/git-hooks/pre-commit";
const HOOK_FOR_VESSEL = "scripts/git-hooks/vessel-pre-commit";
// The scan config the super-repo hook reads from beside itself.
const SCAN_CONFIG = "scripts/git-hooks/.gitleaks.toml";

/**
 * The USER's protected list as the base states it: the committed autonomy scope's excluded paths, read by `read`
 * (a `git show <base>:` of the super-repo), never from the change's own tree, so a change that drops an entry and
 * edits what it protected is judged by the list it would replace. Unreadable, missing or empty (and not declared
 * unrestricted) is an error: a list nobody can read protects nothing, so the caller refuses.
 */
export async function protectedListAt(read: (path: string) => Promise<string | null>, where: string): Promise<{ excluded: string[] } | { error: string }> {
  const text = await read(SCOPE_REL);
  if (text === null) return { error: `the protected list (${SCOPE_REL}) cannot be read at ${where}: nothing lands without it` };
  let r;
  try { r = parseScope(text, `${where}:${SCOPE_REL}`); } catch (e) { return { error: `the protected list at ${where} is not readable JSON: nothing lands without it (${(e as Error).message.split("\n")[0]})` }; }
  return r.readable ? { excluded: r.excluded } : { error: `the protected list is unreadable: ${r.reason}` };
}

/**
 * THE CURRENT PROTECTED LIST, for a vessel's change: the list as the node's gate vouches for it now, never as the super
 * base the clone was made from. A clone outlives a change of the list: read at its base, a path the person unprotected
 * stayed refused in every older clone, and a path protected later reached none made before it. This vessel cannot read
 * the gate; pull-sync, the one writer of the gate-public dir (read-only to every unit), names there which super commit
 * the gate accepted (source.json). The list is read at that commit in the super-repo clone, so its bytes are the ones
 * the gate accepted whatever the clone's HEAD is. Ungated, the marker vouches for the clone's committed HEAD, which
 * moves on every fetch, so its list counts only when it protects its own path: then no change the walk makes alone can
 * loosen it. Anything else (no marker, another schema, a copy it does not vouch for, an accepted commit the clone does
 * not hold, a list that cannot be read) is no list, and nothing lands without one: never the clone's base instead.
 * That refusal is the node's state, not the change's: it says unserved protect_list, so records blames the callee and no
 * request's chain is debited for a list nobody could read (as git_land's unserved repository).
 */
// Where pull-sync writes it: read by pull-sync's own name and default, so a node that moves the dir moves it for both.
export function gatePublicDir(env: Record<string, string | undefined> = process.env): string {
  return env.PULLSYNC_GATE_PUBLIC_DIR?.trim() || "/workspace/.gate-public";
}
export async function currentProtectedList(superDir: string, dir = gatePublicDir()): Promise<{ excluded: string[] } | { error: string; unserved: "protect_list" }> {
  const none = (why: string) => ({ error: `the current protected list cannot be read (${why}): nothing lands without it`, unserved: "protect_list" as const });
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "source.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return none("the gate-public marker is not an object");
    m = parsed as Record<string, unknown>;
  } catch {
    return none("no readable gate-public marker");
  }
  if (m.schema !== 1) return none(`the marker's schema is ${String(m.schema)}, not 1`);
  const acc = m.accepted_sha;
  const accepted = m.gated === true && m.source === "accepted" && typeof acc === "string" && /^[0-9a-f]{40}$/.test(acc);
  const clone = m.gated === false && m.source === "clone";
  if (!accepted && !clone) return none(`the marker vouches for no copy (gated ${String(m.gated)}, source ${String(m.source)})`);
  const ref = accepted ? String(acc) : "HEAD";
  const where = accepted ? `the accepted gate ${ref.slice(0, 12)}` : "the super-repo clone's committed HEAD (ungated)";
  // the gate accepts a commit the clone fetched; one it does not hold yet is said as that, never read from another commit
  if (accepted && (await vesselGit(["cat-file", "-e", `${ref}^{commit}`], superDir)).exit_code !== 0) return none(`the super-repo clone does not hold the accepted commit ${ref.slice(0, 12)}`);
  const list = await protectedListAt((path) => vesselGit(["show", `${ref}:${path}`], superDir).then((r) => r.exit_code === 0 ? r.stdout : null), where);
  if ("error" in list) return none(list.error);
  if (clone && scopeEntryFor(SCOPE_REL, list.excluded) === null) return none(`the ungated list does not protect ${SCOPE_REL} itself`);
  return list;
}

/**
 * The changed paths the protected list names, each with the entry that names it ("path (protected: entry)"). A vessel's
 * paths are named as the super-repo names them (repos/<vessel>/<path>). Pass every name a change touches, old and new.
 */
export function protectedHits(changed: string[], repo: string, excluded: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of changed) {
    const entry = scopeEntryFor(repo === "super" ? p : `repos/${repo}/${p}`, excluded);
    if (entry !== null) out.push(`${p} (protected: ${entry})`);
  }
  return out;
}

/** The pre-commit hook as of the super base, in a fresh directory the agent cannot write; that directory. */
async function pinnedHooks(superDir: string, made: Made): Promise<string | { error: string }> {
  const path = made.repo === "super" ? HOOK_FOR_SUPER : HOOK_FOR_VESSEL;
  const hook = await vesselGit(["show", `${made.super_base}:${path}`], superDir);
  if (hook.exit_code !== 0) return { error: `the super base ${made.super_base.slice(0, 12)} has no ${path}: nothing trusted would check this commit` };
  const dir = mkdtempSync(join(tmpdir(), "pinned-hooks-"));
  // The node's own record-only hooks (the attempt ledger, set as the system hooks path) are kept, so a commit made here is
  // recorded like any other. Only from a directory no one but this vessel's owner can write, and never its pre-commit:
  // that one chains to the clone's own hook, which the change may have written.
  const ledger = systemHooksDir();
  if (ledger) {
    for (const name of readdirSync(ledger)) {
      if (name === "pre-commit") continue;
      const from = join(ledger, name);
      if (statSync(from).isFile()) writeFileSync(join(dir, name), readFileSync(from), { mode: 0o555 });
    }
  }
  writeFileSync(join(dir, "pre-commit"), hook.stdout, { mode: 0o555 });
  // The super-repo hook scans with the config beside it (scripts/git-hooks/.gitleaks.toml). Pinned without it, the scan
  // could not run, and the hook reported that as secrets found: every super commit was refused for a leak it never saw.
  if (made.repo === "super") {
    const cfg = await vesselGit(["show", `${made.super_base}:${SCAN_CONFIG}`], superDir);
    if (cfg.exit_code !== 0) return { error: `the super base ${made.super_base.slice(0, 12)} has no ${SCAN_CONFIG}: nothing trusted would scan this commit` };
    writeFileSync(join(dir, ".gitleaks.toml"), cfg.stdout, { mode: 0o444 });
  }
  chmodSync(dir, 0o555);
  return dir;
}

/** The system hooks directory, when this vessel's owner alone can write it; null otherwise. */
function systemHooksDir(): string | null {
  const r = Bun.spawnSync(["git", "config", "--system", "--get", "core.hooksPath"], { env: process.env as Record<string, string>, stdout: "pipe", stderr: "ignore", timeout: GIT_TIMEOUT_MS });
  const dir = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  if (!dir) return null;
  try {
    const s = statSync(dir);
    const uid = process.getuid?.() ?? -1;
    return s.isDirectory() && s.uid === uid && (s.mode & 0o022) === 0 ? dir : null;
  } catch { return null; }
}

export type CommitResult =
  | { shape: "gitCommitResult"; sha: string; tree: string; committed_tree: string; base: string; cwd: string; changed: string[]; scan: "ran" | "skipped" }
  | { error: string; stderr?: string; stderr_withheld?: string; exit_code?: number; head?: string; out_of_reach?: string[]; unserved?: string };

// What a refused commit printed, as the reason the walk is shown: git's stderr, where git also sends everything a hook
// prints (its stdout too). A hook may print what it read (a test's output, a scan's finding, a file in the tree), and
// that can quote a secret. So, before the cut and in this order, using what this vessel already has:
//   - every value this process holds that an agent's shell would not be given (the complement of agentShellEnv's
//     allowlist, so a credential added to the env is covered when it arrives) is redacted with script-runner's
//     redactSecrets, except values shorter than its window and values that are only a place: a bare absolute path
//     (letters, digits, ".", "_", "-" and "/"), or exactly scheme://host[:port] with at most a trailing "/". Those stay,
//     so a failure keeps the file and line it names (a redacted window of "/workspace" would cut every path). A URL
//     with anything more (a user, a path, a query, a fragment) is redacted: a webhook keeps its secret there;
//   - the rest is scanned with the super base's secrets config (gitleaks over a private temp file, as a landing scans
//     its range). Each line a finding names is replaced by "[REDACTED: secrets scan, rules ...]", placed by the
//     report's rule ids and line numbers, never by matching its text; the replaced text is scanned again and must come
//     back clean;
//   - then it is cut to its last TAIL characters.
// If the scan cannot run or cannot be trusted (no scanner, no config, an error, a report it cannot read, a finding
// outside the text, a second scan that still finds something), nothing of the output is kept: the answer says it was
// withheld and why. Only a refused commit is scanned; a commit that lands is scanned by the landing. SCAN_MS bounds
// each scan.
const TAIL = 2000;
const SCAN_MS = 60_000;
const SHORTEST = 8;
const isPlace = (v: string): boolean =>
  /^\/[A-Za-z0-9._/-]+$/.test(v) ||
  /^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(v) ||
  /^[A-Za-z0-9.-]+:\d+$/.test(v);
const hidden = (): string[] => {
  const given = new Set(Object.keys(agentShellEnv(process.env)));
  return Object.entries(process.env)
    .filter(([k, v]) => !given.has(k) && typeof v === "string" && v.length >= SHORTEST && !isPlace(v))
    .map(([, v]) => v as string);
};
type Scan = { clean: true } | { found: Array<{ RuleID?: string; StartLine?: number; EndLine?: number }> } | { failed: string };
async function scanText(text: string, scanner: string, config: string, work: string, n: number): Promise<Scan> {
  const input = join(work, `in-${n}`);
  mkdirSync(input, { mode: 0o700 });
  writeFileSync(join(input, "said.txt"), text, { mode: 0o600 });
  const report = join(work, `leaks-${n}.json`);
  let sc: number;
  try {
    const scan = Bun.spawn([scanner, "detect", "--no-git", "--source", input, "--config", config,
      "--redact", "--no-banner", "--exit-code", "3", "--report-format", "json", "--report-path", report],
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work }, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(SCAN_MS) });
    sc = await scan.exited;
  } catch { return { failed: "the secrets scan could not start" }; }
  if (sc === 0) return { clean: true };
  if (sc !== 3) return { failed: `the secrets scan did not run cleanly (exit ${sc})` };
  try {
    const found = JSON.parse(readFileSync(report, "utf8"));
    return Array.isArray(found) && found.length > 0 ? { found } : { failed: "the secrets scan's report named nothing" };
  } catch { return { failed: "the secrets scan's report could not be read" }; }
}
// What a refused commit said: the hook's words (git sends a hook's stdout to its stderr) and git's own (its stdout, where
// it says "nothing to commit"), redacted and scanned the same way. stdout last: the end is kept, and git speaks last.
export async function refusedSaying(c: Run, superDir: string, made: Made, scanner: string | null): Promise<{ stderr: string } | { stderr_withheld: string }> {
  const known = redactSecrets([c.stderr, c.stdout].filter((t) => t.trim() !== "").join("\n"), hidden()).text;
  if (!scanner) return { stderr_withheld: "no secrets scanner on this node" };
  const work = mkdtempSync(join(tmpdir(), "commit-said-"));
  try {
    const cfg = await vesselGit(["show", `${made.super_base}:${SCAN_CONFIG}`], superDir);
    if (cfg.exit_code !== 0) return { stderr_withheld: "the super base has no secrets scan config" };
    const config = join(work, "gitleaks.toml");
    writeFileSync(config, cfg.stdout, { mode: 0o600 });
    const first = await scanText(known, scanner, config, work, 1);
    if ("failed" in first) return { stderr_withheld: first.failed };
    if ("clean" in first) return { stderr: known.slice(-TAIL) };
    const lines = known.split("\n");
    for (const f of first.found) {
      const from = Number(f.StartLine);
      const to = Number(f.EndLine ?? f.StartLine);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > lines.length) {
        return { stderr_withheld: "the secrets scan found something it could not place" };
      }
      for (let i = from; i <= to; i++) lines[i - 1] = `[REDACTED: secrets scan, rules ${String(f.RuleID)}]`;
    }
    const replaced = lines.join("\n");
    const again = await scanText(replaced, scanner, config, work, 2);
    if (!("clean" in again)) return { stderr_withheld: "the secrets scan still found something after its findings were replaced" };
    return { stderr: replaced.slice(-TAIL) };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* a temp dir */ }
  }
}

export async function commitInClone(
  cwd: string, message: string, extraEnv?: Record<string, string>,
  find: (cwd: string) => Promise<Made | { error: string }> = madeClone,
  scanner: string | null = Bun.which("gitleaks", { PATH: process.env.PATH ?? "" }),
): Promise<CommitResult> {
  const made = await find(cwd);
  if ("error" in made) return made;
  const superDir = containmentZones(process.env).supers[0];
  if (!superDir) return { error: "this node has no super-repo clone: nothing would judge a commit" };
  const hooks = await pinnedHooks(superDir, made);
  if (typeof hooks !== "string") return hooks;
  try {
    const add = await git(["add", "-A"], cwd);
    if (add.exit_code !== 0) return { error: "git add failed", stderr: add.stderr.slice(-2000), exit_code: add.exit_code };
    const changed = (await out(["diff", "--cached", "--name-only", "--no-renames", made.base], cwd) ?? "").split("\n").filter(Boolean);
    if (changed.length === 0) return { error: "nothing to commit: the clone does not differ from its base" };
    // A tree the clone already committed is nothing new: said as such, with the commit that holds it, rather than as a
    // refusal (git refuses an empty commit, and the walk read "the pinned hook, or git" as a check failing and undid
    // the edit; eb1768f6 oscillated for 30 minutes).
    const head = await out(["rev-parse", "HEAD"], cwd);
    if (head && head !== made.base && (await out(["write-tree"], cwd)) === (await out(["rev-parse", "HEAD^{tree}"], cwd))) {
      // and whether that commit still has to land: the remote as this clone last saw it (no fetch here)
      const seen = `refs/remotes/origin/${made.branch}`;
      const known = (await git(["rev-parse", "--verify", "--quiet", seen], cwd)).exit_code === 0;
      const there = known && (await git(["merge-base", "--is-ancestor", head, seen], cwd)).exit_code === 0;
      const landing = !known ? "whether the remote holds it is not known in this clone: land it if it does not"
        : there ? "the remote holds it" : "the remote does not hold it, as this clone last saw it: land it";
      return { error: `nothing new to commit: the clone's tree is already its own commit ${head}; ${landing}`, head };
    }
    // The USER's protected list: for a vessel's clone, the current one (currentProtectedList); for a super-repo clone,
    // as its super base states it (the change may edit the list itself, and is judged by the list it would replace).
    const list = made.repo === "super"
      ? await protectedListAt((path) => vesselGit(["show", `${made.super_base}:${path}`], superDir).then((r) => r.exit_code === 0 ? r.stdout : null), `the super base ${made.super_base.slice(0, 12)}`)
      : await currentProtectedList(superDir);
    if ("error" in list) return { error: list.error, ...("unserved" in list && typeof list.unserved === "string" ? { unserved: list.unserved } : {}) };
    const out_of_reach = protectedHits(changed, made.repo, list.excluded);
    if (out_of_reach.length > 0) return { error: `the change touches paths outside the walk's reach (${out_of_reach.join(", ")}): not committed; no verdict lands them`, out_of_reach };

    // git's own words in the C locale, so a refusal it gives its reason for is read as git's on any node (qa)
    const c = await git([
      "-c", `core.hooksPath=${hooks}`,
      "-c", `user.name=${WALK_COMMITTER_NAME}`,
      "-c", `user.email=${WALK_COMMITTER_EMAIL}`,
      "commit", "-F", "-",
    ], cwd, { stdin: message, extraEnv: { ...extraEnv, LC_ALL: "C" }, timeoutMs: COMMIT_TIMEOUT_MS });
    if (c.exit_code !== 0) {
      const said = await refusedSaying(c, superDir, made, scanner);
      // git's own reason, when it gives one, is git's: the hook is named only when git did not say why
      const byGit = /nothing to commit|nothing added to commit|empty commit message/i.test(`${c.stdout}\n${c.stderr}`);
      return { error: byGit ? "the commit was refused by git (not the hook): see what it said" : "the commit was refused (the pinned hook, or git)", ...said, exit_code: c.exit_code };
    }
    const sha = await out(["rev-parse", "HEAD"], cwd);
    const tree = await out(["rev-parse", "HEAD^{tree}"], cwd);
    if (!sha || !tree) return { error: "committed, but HEAD could not be read" };
    // The hooks print this when gitleaks is missing and their scan did not run.
    const scan = /secrets scan skipped|gitleaks not installed/i.test(c.stdout + c.stderr) ? "skipped" : "ran";
    // cwd: the clone the commit is in, so an owner row can ask for a commit in the same clone a call works in
    // (requires {for: git_diff, needs: gitCommitResult, where: {cwd: {x-pointer: cwd}}}: research, ac963889)
    // committed_tree: the same tree under the name every answer that says a clone holds a commit's tree gives it
    // (git-worktree.ts committedTree), so one reader finds it on either.
    return { shape: "gitCommitResult", sha, tree, committed_tree: tree, base: made.base, cwd, changed, scan };
  } finally {
    try { chmodSync(hooks, 0o700); rmSync(hooks, { recursive: true, force: true }); } catch { /* best effort: a temp dir */ }
  }
}
