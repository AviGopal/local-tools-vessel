// git_worktree: creates fresh unprivileged change clones under walkTreesDir from local mirror/super copies.
import { mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, vesselGit } from "./git-commit.js";
import { agentWritableDir } from "./shell-privilege.js";
import { withClones } from "./clones-lock.js";
import { walkTreesDir } from "./tool-roots.js";
import { containmentZones, type Env } from "./write-containment.js";

export { walkTreesDir };
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export type Worktree = { shape: "gitWorktree"; cwd: string; repo: string; branch: string; base: string; super_base: string; origin_url: string; committed_tree?: string } | { error: string };
const isRepo = (p: string): boolean => { try { return statSync(join(p, ".git")).isDirectory(); } catch { return false; } };

export async function makeWorktree(repo: string, env: Env = process.env): Promise<Worktree> {
  if (!NAME.test(repo)) return { error: `repo must be "super" or a vessel's name, not ${JSON.stringify(repo)}` };
  const zones = containmentZones(env), superDir = zones.supers[0];
  if (!superDir) return { error: "this node has no super-repo clone: nothing would judge a commit" };
  const source = repo === "super" ? superDir : join(zones.clones, repo);
  if (!isRepo(source)) return { error: `this node has no copy of ${repo}` };
  const read = async (args: string[], cwd: string) => { const r = await vesselGit(args, cwd); return r.exit_code === 0 ? r.stdout.trim() : null; };
  const base = await read(["rev-parse", "HEAD"], source), superBase = await read(["rev-parse", "HEAD"], superDir);
  const origin = await read(["config", "--get", "remote.origin.url"], source), branch = await read(["rev-parse", "--abbrev-ref", "HEAD"], source);
  if (!base || !superBase || !origin || !branch || branch === "HEAD") return { error: `the copy of ${repo} has no branch, HEAD or origin to clone from` };
  const trees = walkTreesDir(env);
  mkdirSync(trees, { recursive: true, mode: 0o755 });
  return withClones(() => freshClone(trees, repo, base, superBase, origin, branch, source));
}

async function freshClone(trees: string, repo: string, base: string, superBase: string, origin: string, branch: string, source: string): Promise<Worktree> {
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
  return { shape: "gitWorktree", cwd, repo, branch, base, super_base: superBase, origin_url: origin, ...(await committedTree(cwd)) };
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
