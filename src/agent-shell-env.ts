// Allowlisted child env for agent shell commands (drops all credentials/endpoints).
import { realpathSync } from "node:fs";
const realOr = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
export const AGENT_SHELL_ENV_ALLOWLIST: readonly string[] = ["PATH", "HOME", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR", "SUBSTRATE_EXECUTION_ID"];
export const AGENT_SHELL_ENV_ALLOWED_PREFIXES: readonly string[] = ["LC_"];
const allowed = (name: string): boolean => AGENT_SHELL_ENV_ALLOWLIST.includes(name) || AGENT_SHELL_ENV_ALLOWED_PREFIXES.some((p) => name.startsWith(p));

export function agentShellEnv(base: Record<string, string | undefined>, extra?: Record<string, string | undefined>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries({ ...base, ...(extra ?? {}) })) if (typeof v === "string" && allowed(k)) out[k] = v;
  out.PATH = `${realOr(`${base.HOME ?? "/root"}/.bun/bin`)}:${base.PATH ?? ""}`;
  return out;
}
