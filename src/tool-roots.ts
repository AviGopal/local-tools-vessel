// Confines in-process file tools to fully resolved (realpath) configured roots; NEVER_INSIDE_A_ROOT drops sensitive roots.
import { isAbsolute, relative, resolve } from "node:path";
import { realLocation } from "./write-containment.js";

export const NEVER_INSIDE_A_ROOT: readonly string[] = ["/etc", "/proc", "/workspace/.substrate-secrets"];

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export { realLocation };

export function toolRoots(configured: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const r of configured) {
    if (!r || !isAbsolute(r)) continue;
    const real = realLocation(r) ?? resolve(r);
    const protectedHit = NEVER_INSIDE_A_ROOT.some((n) => {
      const rn = realLocation(n) ?? n;
      return within(rn, real) || within(n, real) || within(real, rn) || within(real, n);
    });
    if (protectedHit) continue;
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

export function confinePath(resolved: string | undefined, roots: readonly string[]): string | null {
  if (!resolved) return null;
  const real = realLocation(resolved);
  if (!real) return null;
  for (const root of roots) if (within(real, root)) return real;
  return null;
}

export const OUTSIDE_ROOTS_ERROR = "path outside the tool roots";

export const WORKSPACE_DATA_DIRS: readonly string[] = [
  "proposals", "observations", "patterns", "validation", "refinement", "openspec",
  "snapshots", "health-gap-closures", "findings", "gaps", "concept-ingest", "concepts",
  "repos", "scripts/substrate/units",
];
export const walkTreesDir = (env: Record<string, string | undefined>): string => env.WALK_TREES_DIR?.trim() || "/workspace/git/walk-trees";
export function configuredToolRoots(env: Record<string, string | undefined>, tmp: string): string[] {
  const workspace = "/workspace";
  return toolRoots([
    env.WORKSPACE_ROOT ?? workspace,
    walkTreesDir(env),
    env.MITOSIS_RUNTIME_DIR ?? "/vessels",
    env.MITOSIS_PUSH_CLONE_DIR ?? `${workspace}/git/vessels`,
    env.COMPOSE_WS_DIR ?? `${workspace}/git/compose`,
    ...(env.EXTRA_WORKSPACE_ROOTS ?? "").split(",").map((s) => s.trim()),
    tmp,
    ...WORKSPACE_DATA_DIRS.map((d) => `${workspace}/${d}`),
  ]);
}

/**
 * What a file tool operates on: undefined when no path was given (the tool's own
 * "required" error applies), null when the path is outside every root (refuse
 * before any fs access), otherwise the mapped path unchanged.
 */
export function toolPathWithin(mapped: string | undefined, roots: readonly string[]): string | undefined | null {
  if (!mapped) return undefined;
  return confinePath(mapped, roots) === null ? null : mapped;
}
