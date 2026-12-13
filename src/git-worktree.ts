// git_worktree: creates fresh unprivileged change clones under walkTreesDir from local mirror/super copies.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentProtectedList, gatePublicDir, git, protectedListAt, vesselGit } from "./git-commit.js";
import { agentWritableDir } from "./shell-privilege.js";
import { withClones } from "./clones-lock.js";
import { walkTreesDir } from "./tool-roots.js";
import { containmentZones, SCOPE_REL, scopeEntryFor, type Env } from "./write-containment.js";

/**
 * Symlink root and nested sub-package node_modules from the live runtime copy into a worktree or check directory.
 * Never fails if a repo has no runtime node_modules (e.g. super or a pure-stdlib repo).
 */
export function linkRuntimeNodeModules(runtimeRoot: string, repoName: string, targetDir: string): void {
  const runtimeRepoDir = join(runtimeRoot, repoName);
  const rootSrc = existsSync(join(runtimeRepoDir, "node_modules"))
    ? join(runtimeRepoDir, "node_modules")
    : (repoName === "super" && existsSync(join(runtimeRoot, "local-tools-vessel", "node_modules"))
      ? join(runtimeRoot, "local-tools-vessel", "node_modules")
      : null);
  const linkOne = (src: string, dst: string) => {
    try {
      try { if (lstatSync(dst).isSymbolicLink() || existsSync(dst)) rmSync(dst, { recursive: true, force: true }); } catch {}
      symlinkSync(src, dst);
    } catch {}
  };
  if (rootSrc) linkOne(rootSrc, join(targetDir, "node_modules"));
  if (!existsSync(runtimeRepoDir)) return;
  let entries: string[] = [];
  try { entries = readdirSync(targetDir); } catch { return; }
  for (const name of entries) {
    if (name === ".git" || name === "node_modules") continue;
    const subDir = join(targetDir, name);
    try { if (!statSync(subDir).isDirectory()) continue; } catch { continue; }
    if (!existsSync(join(subDir, "package.json"))) continue;
    const subSrc = join(runtimeRepoDir, name, "node_modules");
    if (existsSync(subSrc)) linkOne(subSrc, join(subDir, "node_modules"));
  }
}

/** Build NODE_PATH and PATH pointing at runtime/<repo>/node_modules (and nested <subpkg>/node_modules) without polluting worktree cwd. */
export function runtimeNodeEnv(runtimeRoot: string, repoName: string, basePath = ""): Record<string, string> {
  const runtimeRepoDir = join(runtimeRoot, repoName);
  const nms: string[] = [];
  const rootNm = existsSync(join(runtimeRepoDir, "node_modules"))
    ? join(runtimeRepoDir, "node_modules")
    : (repoName === "super" && existsSync(join(runtimeRoot, "local-tools-vessel", "node_modules"))
      ? join(runtimeRoot, "local-tools-vessel", "node_modules")
      : null);
  if (rootNm) nms.push(rootNm);
  if (existsSync(runtimeRepoDir)) {
    try {
      for (const name of readdirSync(runtimeRepoDir)) {
        if (name === ".git" || name === "node_modules") continue;
        const subNm = join(runtimeRepoDir, name, "node_modules");
        if (existsSync(subNm)) nms.push(subNm);
      }
    } catch {}
  }
  if (nms.length === 0) return {};
  const bins = nms.map((nm) => join(nm, ".bin")).filter((b) => existsSync(b));
  return {
    NODE_PATH: nms.join(":"),
    ...(bins.length > 0 ? { PATH: basePath ? `${bins.join(":")}:${basePath}` : bins.join(":") } : {}),
  };
}

export { walkTreesDir };
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export type Worktree = { shape: "gitWorktree"; cwd: string; repo: string; branch: string; base: string; super_base: string; origin_url: string; committed_tree?: string; carried_from?: string; carry_conflict?: boolean } | { error: string };
const isRepo = (p: string): boolean => { try { return statSync(join(p, ".git")).isDirectory(); } catch { return false; } };

export async function makeWorktree(repo: string, env: Env = process.env, fromCwd?: string): Promise<Worktree> {
  if (!NAME.test(repo)) return { error: `repo must be "super" or a vessel's name, not ${JSON.stringify(repo)}` };
  const zones = containmentZones(env), superDir = zones.supers[0];
  if (!superDir) return { error: "this node has no super-repo clone: nothing would judge a commit" };
  const source = repo === "super" ? superDir : join(zones.clones, repo);
  if (!isRepo(source)) return { error: `this node has no copy of ${repo}` };
  if (repo !== "super") {
    const gated = await currentProtectedList(superDir, gatePublicDir(env));
    const list = "excluded" in gated ? gated : await protectedListAt((p) => vesselGit(["show", `HEAD:${p}`], superDir).then((r) => (r.exit_code === 0 ? r.stdout : null)), superDir);
    if ("excluded" in list) {
      const prot = scopeEntryFor(`repos/${repo}/`, list.excluded);
      if (prot !== null) return { error: `${repo} is protected (${prot}) in ${SCOPE_REL}: no clone may change it` };
    }
  }
  const read = async (args: string[], cwd: string) => { const r = await vesselGit(args, cwd); return r.exit_code === 0 ? r.stdout.trim() : null; };
  const base = await read(["rev-parse", "HEAD"], source), superBase = await read(["rev-parse", "HEAD"], superDir);
  const origin = await read(["config", "--get", "remote.origin.url"], source), branch = await read(["rev-parse", "--abbrev-ref", "HEAD"], source);
  if (!base || !superBase || !origin || !branch || branch === "HEAD") return { error: `the copy of ${repo} has no branch, HEAD or origin to clone from` };
  const trees = walkTreesDir(env);
  mkdirSync(trees, { recursive: true, mode: 0o755 });
  return withClones(() => freshClone(trees, repo, base, superBase, origin, branch, source, env, fromCwd));
}

async function freshClone(trees: string, repo: string, base: string, superBase: string, origin: string, branch: string, source: string, env: Env, fromCwd?: string): Promise<Worktree> {
  const id = `${repo}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`, cwd = agentWritableDir(join(trees, id));
  const steps: string[][] = [
    ["clone", "--quiet", "--no-hardlinks", "--no-checkout", "--upload-pack=git -c 'safe.directory=*' upload-pack", source, cwd],
    ["-C", cwd, "checkout", "--quiet", "-b", `walk/${id}`, base],
    ["-C", cwd, "remote", "set-url", "origin", origin],
  ];
  for (const args of steps) {
    const r = await git(args, tmpdir(), { timeoutMs: 300_000 });
    if (r.exit_code !== 0) return { error: `git ${args.find((a) => !a.startsWith("-") && a !== cwd)} failed: ${r.stderr.slice(-500)}` };
  }
  let carried: { carried_from?: string; carry_conflict?: boolean } = {};
  if (fromCwd && fromCwd.startsWith(trees + "/") && isRepo(fromCwd)) {
    const ob = await git(["-C", fromCwd, "rev-parse", "--verify", `refs/remotes/origin/${branch}`], tmpdir());
    const mb = ob.exit_code === 0 ? ob : await git(["-C", fromCwd, "merge-base", "HEAD", base], tmpdir());
    const diffBase = mb.exit_code === 0 && mb.stdout.trim() ? mb.stdout.trim() : "HEAD~1";
    const diff = await git(["-C", fromCwd, "diff", "--binary", diffBase], tmpdir());
    if (diff.exit_code === 0 && diff.stdout.trim() !== "") {
      const { writeFileSync: wfs, unlinkSync } = await import("node:fs");
      const pf = join(tmpdir(), `wt-carry-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`);
      wfs(pf, diff.stdout);
      const ap = await git(["-C", cwd, "apply", "--3way", pf], tmpdir());
      try { unlinkSync(pf); } catch {}
      if (ap.exit_code === 0) carried = { carried_from: fromCwd };
      else { await git(["-C", cwd, "reset", "--hard", "HEAD"], tmpdir()); carried = { carry_conflict: true }; }
    }
  }
  try {
    const excludeFile = join(cwd, ".git", "info", "exclude");
    const cur = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    const add = ["node_modules", "ui/node_modules"].filter((p) => !cur.split("\n").includes(p));
    if (add.length > 0) appendFileSync(excludeFile, `${cur.endsWith("\n") || cur === "" ? "" : "\n"}${add.join("\n")}\n`);
  } catch {}
  return { shape: "gitWorktree", cwd, repo, branch, base, super_base: superBase, origin_url: origin, ...carried, ...(await committedTree(cwd)) };
}

export type Unread = { exit_code: number; stderr_class: "timeout" | "dubious_ownership" | "not_a_repository" | "lock" | "permission" | "other" };
export function unreadOf(r: { exit_code: number; stderr: string }): Unread {
  const e = r.stderr;
  const stderr_class = /\[killed at the step bound/.test(e) ? "timeout" : /dubious ownership/i.test(e) ? "dubious_ownership" : /not a git repository/i.test(e) ? "not_a_repository"
    : /Unable to create '[^']*\.lock'|\.lock': File exists/.test(e) ? "lock" : /Permission denied/i.test(e) ? "permission" : "other";
  return { exit_code: r.exit_code, stderr_class };
}
export const movedOnAnswer = (r: { exit_code: number; stderr: string }, at: string): boolean =>
  r.exit_code === 1 || (r.exit_code === 128 && r.stderr.includes(`Not a valid commit name ${at}`));
export async function committedTree(cwd: string): Promise<{ committed_tree: string } | Record<string, never>> {
  const tree = await git(["-C", cwd, "rev-parse", "HEAD^{tree}"], tmpdir());
  if (tree.exit_code !== 0 || tree.stdout.trim() === "") return {};
  const dirty = await git(["-C", cwd, "status", "--porcelain", "--untracked-files=all"], tmpdir());
  return dirty.exit_code === 0 && dirty.stdout.trim() === "" ? { committed_tree: tree.stdout.trim() } : {};
}
