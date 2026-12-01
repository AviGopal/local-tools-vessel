// shell-privilege: drops privileges via setpriv (nobody:nogroup, no caps, NoNewPrivs, isolated per-call HOME) when running as root; fails closed without setpriv.
import { chmodSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** nobody:nogroup, the account the image already carries. */
export const AGENT_SHELL_UID = 65534;
export const AGENT_SHELL_GID = 65534;

export const SETPRIV_ARGS: readonly string[] = [
  `--reuid=${AGENT_SHELL_UID}`, `--regid=${AGENT_SHELL_GID}`, "--clear-groups",
  "--inh-caps=-all", "--bounding-set=-all", "--no-new-privs",
];

export function uidMapped(uid: number, mapText?: string): boolean {
  let text = mapText; if (text === undefined) { try { text = readFileSync("/proc/self/uid_map", "utf8"); } catch { return true; } }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean)
  return lines.length === 0 || lines.some((l) => { const [i, , c] = l.split(/\s+/).map(Number); return Number.isFinite(i) && Number.isFinite(c) && uid >= i && uid < i + c; });
}
export const runningAsRoot = (): boolean => process.getuid?.() === 0 && uidMapped(AGENT_SHELL_UID);

/** A real directory (not a symlink) owned by root that only root can write. */
function rootOnly(dir: string): boolean {
  try {
    const s = lstatSync(dir);
    return s.isDirectory() && !s.isSymbolicLink() && s.uid === 0 && (s.mode & 0o022) === 0;
  } catch { return false; }
}

/** Give a directory root just made, inside a root-only parent, to the shell user. */
function handOver(dir: string): string {
  if (!rootOnly(dirname(dir))) throw new Error(`refusing to hand ${dir} to the shell user: its parent is not a root-only directory`);
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error(`refusing to hand ${dir} to the shell user: not a real directory`);
  lchownSync(dir, AGENT_SHELL_UID, AGENT_SHELL_GID);
  return dir;
}

/**
 * Make `dir` (created if missing) writable by the shell user. As root its parent must be a
 * root-only directory, so the shell user cannot have planted or swapped the entry.
 */
export function agentWritableDir(dir: string, root = runningAsRoot()): string {
  if (!root) { mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
  if (!rootOnly(dirname(dir))) throw new Error(`refusing to hand ${dir} to the shell user: its parent is not a root-only directory`);
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return handOver(dir);
}

let homesParent: string | undefined;

/** The root-only directory per-command HOMEs are made in: fresh (mkdtemp, never a symlink), 0755. */
function homes(tmp: string): string {
  if (homesParent && rootOnly(homesParent)) return homesParent;
  const d = mkdtempSync(join(tmp, "agent-shell-"));
  chmodSync(d, 0o755);
  homesParent = d;
  return d;
}

/**
 * The argv and env an agent shell command is spawned with, and what to do once it has exited.
 * `env` is the allowlisted env from agentShellEnv; nothing changes unless this vessel runs as root.
 * gitAnyOwner: the command's HOME also carries safe.directory=* in its git config (global scope), for a check whose
 * tests spawn processes with an env of their own: the command scope above does not reach those, and older git (the
 * image's) honours safe.directory only in global and system scope. Without it, a test that reads a root-owned repo
 * the shell user may read is refused by git, and passes as the shell user where it fails as root. It grants no file
 * permission. Only the checks' runs ask for it (asShellUser); an agent's own shells keep git's refusal.
 */
export function agentShellSpawn(argv: string[], env: Record<string, string>, tmp: string, root = runningAsRoot(),
  opts: { gitAnyOwner?: boolean } = {}): { argv: string[]; env: Record<string, string>; done: () => Promise<void> } {
  if (!root) return { argv, env, done: async () => {} };
  const made = mkdtempSync(join(homes(tmp), "home-"));
  // written by root into the HOME it just made, before the shell user owns it: nothing can be there first
  if (opts.gitAnyOwner) writeFileSync(join(made, ".gitconfig"), "[safe]\n\tdirectory = *\n", { mode: 0o644, flag: "wx" });
  const home = handOver(made);
  return {
    argv: ["setpriv", ...SETPRIV_ARGS, "--", ...argv],
    env: {
      ...env,
      HOME: home,
      BUN_INSTALL_CACHE_DIR: agentWritableDir(join(homes(tmp), "bun-cache"), root),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    },
    // Emptied as the shell user, so root never walks a tree the child shaped; the entry itself
    // sits in a root-only parent, so only root can remove it, and only once it is empty. Callers
    // do not await it (see above); the promise is there for tests.
    done: () => {
      const rmdir = () => { try { rmdirSync(home); } catch { /* something still in it (a process the command left): leave it */ } };
      try {
        return Bun.spawn(["setpriv", ...SETPRIV_ARGS, "--", "find", home, "-mindepth", "1", "-delete"], { stdout: "ignore", stderr: "ignore" }).exited.then(rmdir, () => {});
      } catch { return Promise.resolve(); } // a spawn that throws leaves the HOME; it must not escape a caller's finally
    },
  };
}
