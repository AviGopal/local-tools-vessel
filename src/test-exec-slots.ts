// Cross-process O_EXCL file-lock capacity governor for CPU-heavy test/typecheck commands in sh(); fails open.
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";

// Read env at call time so test overrides take effect.
const slotDir = (): string => process.env["TEST_EXEC_SLOT_DIR"] ?? "/workspace/test-exec-slots";
const slotStaleMs = (): number => Number(process.env["TEST_EXEC_SLOT_STALE_MS"] ?? 20 * 60_000);
function capFromEnv(): number {
  const raw = Number(process.env["TEST_EXEC_MAX_CONCURRENT"] ?? 2);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 2;
}
export function isTestClassCommand(cmd: string): boolean {
  return /\bbun\s+test\b|\bbun\s+run\s+typecheck\b|\btsc\b[^\n]*--noEmit|\bnpm\s+(?:test|run\s+typecheck)\b/.test(cmd);
}

async function holderAlive(path: string): Promise<boolean> {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown };
    const pid = typeof raw.pid === "number" ? raw.pid : NaN;
    if (!Number.isFinite(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  } catch {
    return true;
  }
}

async function countLive(now: number, dir: string, staleMs: number): Promise<number> {
  let live = 0;
  const names = await readdir(dir);
  for (const name of names) {
    if (!name.endsWith(".slot")) continue;
    const path = `${dir}/${name}`;
    try {
      const st = await stat(path);
      if (now - st.mtimeMs > staleMs) {
        await unlink(path).catch(() => {});
        continue;
      }
      if (!(await holderAlive(path))) {
        await unlink(path).catch(() => {});
        continue;
      }
      live++;
    } catch {
      // Vanished mid-scan — a released slot, not a live one.
    }
  }
  return live;
}

export interface TestExecSlot {
  readonly granted: boolean;
  readonly observed: number;
  release(): Promise<void>;
}

/** Try once to take a slot. Non-blocking — callers that want to wait poll this. */
export async function acquireTestSlot(label: string): Promise<TestExecSlot> {
  const cap = capFromEnv();
  const dir = slotDir();
  const staleMs = slotStaleMs();
  let path: string | null = null;
  try {
    await mkdir(dir, { recursive: true });
    const live = await countLive(Date.now(), dir, staleMs);
    if (live >= cap) {
      return { granted: false, observed: live, release: async () => {} };
    }
    for (let i = 0; i < cap; i++) {
      const candidate = `${dir}/slot-${i}.slot`;
      try {
        await writeFile(candidate, JSON.stringify({ pid: process.pid, at: Date.now(), label }), { flag: "wx" });
        path = candidate;
        break;
      } catch {
        continue;
      }
    }
    if (path === null) {
      const nowLive = await countLive(Date.now(), dir, staleMs).catch(() => live);
      return { granted: false, observed: nowLive, release: async () => {} };
    }
    return {
      granted: true,
      observed: live,
      release: async () => {
        if (path) await unlink(path).catch(() => {});
      },
    };
  } catch {
    // Fail open — see the module comment.
    return {
      granted: true,
      observed: -1,
      release: async () => {
        if (path) await unlink(path).catch(() => {});
      },
    };
  }
}

/**
 * Block until a slot is free, up to a bounded wait, then run anyway.
 *
 * Waiting rather than refusing outright matches this vessel's existing
 * philosophy (see groupBounded / the sh() timeout comments): the fleet must
 * slow under load, never lose the ability to verify a fix. A caller whose
 * own budget is large (feature-compose's verify step budgets up to 900s for
 * a single sh() call) can afford to wait a couple of minutes for a slot; one
 * that can't will simply run alongside the others once the wait expires,
 * same as if this governor did not exist.
 */
export async function acquireTestSlotOrWait(
  label: string,
  opts: { pollMs?: number; maxWaitMs?: number } = {},
): Promise<TestExecSlot> {
  const pollMs = opts.pollMs ?? 2000;
  const maxWaitMs = opts.maxWaitMs ?? 120_000;
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const slot = await acquireTestSlot(label);
    if (slot.granted) return slot;
    if (Date.now() >= deadline) {
      // Fail open: proceed unslotted rather than refuse the caller's command.
      return { granted: true, observed: slot.observed, release: async () => {} };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
