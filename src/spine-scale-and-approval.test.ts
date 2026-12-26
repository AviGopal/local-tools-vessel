// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gitLandMod from "./git-land";
import { diffMade, landClone } from "./git-land";
import { makeWorktree } from "./git-worktree";
import { mapPath, resolvers } from "./index";
import { madeClone, type Made, type Query, type Row } from "./walk-rows";
import { recordRead, walkCall } from "./walk-call-rows.test-helper";

setDefaultTimeout(120_000);

const T = mkdtempSync(join(tmpdir(), "spine-scale-approval-"));
chmodSync(T, 0o755);
const ENV_KEYS = [
  "DISCOVERY_ENDPOINT", "METABOB_API_KEY", "SUPER_REPO_DIR", "PULLSYNC_GATE_PUBLIC_DIR",
  "MITOSIS_PUSH_CLONE_DIR", "MITOSIS_RUNTIME_DIR", "WALK_TREES_DIR",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: T,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

const g = (cwd: string, ...args: string[]): string => {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...gitEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const commitAll = (cwd: string, m: string) => { g(cwd, "add", "-A"); g(cwd, "commit", "-q", "-m", m); };
const asOwner = (cwd: string) => {
  g(cwd, "config", "user.name", "t");
  g(cwd, "config", "user.email", "t@t");
  if (process.getuid?.() === 0) Bun.spawnSync(["chown", "-R", "65534:65534", cwd]);
};

const SUPER = join(T, "super");
const ORIGIN = join(T, "demo.git");
const SEED = join(T, "seed");
const COPY = join(T, "clones", "demo");

beforeAll(() => {
  const gate = join(T, "gate-public");
  mkdirSync(gate, { recursive: true });
  writeFileSync(join(gate, "source.json"), JSON.stringify({ schema: 1, gated: false, source: "clone", accepted_sha: null }) + "\n");
  Object.assign(process.env, {
    DISCOVERY_ENDPOINT: "http://127.0.0.1:18100",
    METABOB_API_KEY: "test-node-key",
    SUPER_REPO_DIR: SUPER,
    PULLSYNC_GATE_PUBLIC_DIR: gate,
    MITOSIS_PUSH_CLONE_DIR: join(T, "clones"),
    MITOSIS_RUNTIME_DIR: join(T, "runtime"),
    WALK_TREES_DIR: join(T, "trees"),
    ...gitEnv,
  });
  mkdirSync(join(T, "runtime", "demo"), { recursive: true });
  symlinkSync(join(import.meta.dir, "..", "node_modules"), join(T, "runtime", "demo", "node_modules"));
  mkdirSync(join(SUPER, "scripts", "git-hooks"), { recursive: true });
  g(SUPER, "init", "-q", "-b", "dev");
  for (const h of ["pre-commit", "vessel-pre-commit"]) {
    writeFileSync(join(SUPER, "scripts", "git-hooks", h), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  writeFileSync(join(SUPER, "scripts", "git-hooks", ".gitleaks.toml"), 'title = "t"\n\n[extend]\nuseDefault = true\n');
  mkdirSync(join(SUPER, "scripts", "substrate"), { recursive: true });
  writeFileSync(
    join(SUPER, "scripts", "substrate", "autonomy-scope.json"),
    JSON.stringify({ autonomyScope: { unrestricted: true, excluded_paths: [] } }) + "\n",
  );
  g(SUPER, "remote", "add", "origin", "https://example.invalid/super.git");
  commitAll(SUPER, "super base");

  g(T, "init", "-q", "--bare", "-b", "dev", ORIGIN);
  g(T, "clone", "-q", ORIGIN, SEED);
  mkdirSync(join(SEED, "src"), { recursive: true });
  writeFileSync(
    join(SEED, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true, noEmit: true }, include: ["src"] }) + "\n",
  );
  writeFileSync(
    join(SEED, "src", "calc.ts"),
    [
      'export const SECRET_LOCATIONS: readonly string[] = ["/etc", "/proc", "/workspace/.substrate-secrets"];',
      "export function toolPathWithin(p: string, roots: readonly string[]): string | null {",
      "  return roots.some((r) => p.startsWith(r)) ? p : null;",
      "}",
      "export function guardedPath(p: string): string | null { return toolPathWithin(p, [\"/workspace\"]); }",
      "export function add(a: number, b: number): number { return a + b; }",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(SEED, "src", "calc.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      'import { add, guardedPath } from "./calc";',
      'test("adds numbers", () => { expect(add(2, 3)).toBe(5); });',
      'test("guards workspace", () => { expect(guardedPath("/etc/shadow")).toBeNull(); });',
    ].join("\n") + "\n",
  );
  commitAll(SEED, "base");
  g(SEED, "push", "-q", "origin", "HEAD:dev");
  mkdirSync(join(T, "clones"), { recursive: true });
  g(T, "clone", "-q", "-b", "dev", ORIGIN, COPY);
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(T, { recursive: true, force: true });
});

describe("spine scale, upstream 503 blame, counterfactual ask landing, and containment ratchet", () => {
  it("[MUST-FAIL] madeClone never issues an unnarrowed { shape: 'hop', where: { phase: 'ended' } } scan", async () => {
    const cwd = "/workspace/git/walk-trees/demo-m1-12345678";
    const cloneOut = {
      shape: "gitWorktree",
      cwd,
      repo: "demo",
      branch: "dev",
      base: "a".repeat(40),
      super_base: "b".repeat(40),
      origin_url: "https://example.invalid/demo.git",
    };
    const stubRows: Array<Record<string, unknown>> = [
      ...walkCall("wt-1", "git_worktree", "sel-1", cloneOut).map((r, i) => ({ ...r, seq: i + 1 })),
    ];
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const p = JSON.parse(String(init?.body)).pointer as { shape?: string; where?: Record<string, unknown>; call_ids?: string[] };
      if (p.shape === "hop" && p.where?.phase === "ended" && p.where?.pointer_type === undefined && !Array.isArray(p.call_ids)) {
        throw new Error("unnarrowed full ended-hop scan issued");
      }
      const matched = recordRead(stubRows, p).filter((r) => !Array.isArray(p.call_ids) || p.call_ids.includes(String(r.call_id)));
      return Response.json(matched);
    }) as typeof fetch;

    const res = await madeClone(cwd);
    const { shape: _s, ...expected } = cloneOut;
    expect(res).toEqual(expected);
  });

  it("[MUST-FAIL] upstream records TimeoutError on git_commit, git_diff, git_land, and gap_recheck throws HTTP 503 (callee blame)", async () => {
    const w = await makeWorktree("demo");
    if ("error" in w) throw new Error(w.error);
    writeFileSync(join(w.cwd, "src", "note.ts"), "export const note = 1;\n");
    asOwner(w.cwd);

    globalThis.fetch = (async () => {
      const err = new Error("The operation timed out.");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as typeof fetch;

    for (const [tool, pointer] of [
      ["git_commit", { cwd: w.cwd, message: "msg" }],
      ["git_diff", { cwd: w.cwd, selection_ref: "sel-1" }],
      ["git_land", { cwd: w.cwd }],
      ["gap_recheck", { call_id: "call-1", selection_ref: "sel-1" }],
    ] as const) {
      let caught: unknown;
      try {
        await resolvers.get(tool)!({ body: { impulse: { pointer } } } as never);
      } catch (e) {
        caught = e;
      }
      expect((caught as { status?: number } | undefined)?.status).toBe(503);
    }
  });

  it("[MUST-FAIL] counterfactual_sandbox_gate auto-lands an operator ask with a passing [MUST-FAIL] check and refuses one without", async () => {
    const { SHAPE_DESCRIPTIONS } = await import("./shape-inputs.js");
    expect(SHAPE_DESCRIPTIONS.git_land).not.toContain("on a detector gap's whole gitDiff");
    expect(SHAPE_DESCRIPTIONS.git_land).toContain("[MUST-FAIL]");

    g(COPY, "pull", "-q", "origin", "dev");
    const w = await makeWorktree("demo");
    if ("error" in w) throw new Error(w.error);
    const made: Made = { cwd: w.cwd, repo: w.repo, branch: w.branch, base: w.base, super_base: w.super_base, origin_url: w.origin_url };

    writeFileSync(
      join(w.cwd, "src", "calc.ts"),
      [
        'export const SECRET_LOCATIONS: readonly string[] = ["/etc", "/proc", "/workspace/.substrate-secrets"];',
        "export function toolPathWithin(p: string, roots: readonly string[]): string | null {",
        "  return roots.some((r) => p.startsWith(r)) ? p : null;",
        "}",
        "export function guardedPath(p: string): string | null { return toolPathWithin(p, [\"/workspace\"]); }",
        "export function add(a: number, b: number): number { return a + b; }",
        "export function multiply(a: number, b: number): number { return a * b; }",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(w.cwd, "src", "multiply.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import * as calc from "./calc";',
        'test("[MUST-FAIL] multiplies numbers", () => {',
        "  expect(calc.add(1, 1)).toBe(2);",
        '  const fn = (calc as Record<string, unknown>).multiply as ((a: number) => number) | ((a: number, b: number) => number) | undefined;',
        '  expect(typeof fn === "function" ? (fn as (a: number, b: number) => number)(3, 4) : 0).toBe(12);',
        "});",
      ].join("\n") + "\n",
    );
    commitAll(w.cwd, "feat: add multiply with counterfactual test");
    asOwner(w.cwd);

    const opAsk: Row = { id: "ask-op-1", seq: 1, shape: "world_changed", role: "operator", what: "add multiply" };
    const descReq: Row = { id: "req-desc-1", seq: 2, shape: "request", role: "described", pointer: { type: "git_diff", cwd: w.cwd } };
    const selRow: Row = { id: "sel-op-1", seq: 3, shape: "selection", role: "walk", root: "ask-op-1", from: "req-desc-1" };
    const armRow: Row = { id: "arm-1", seq: 4, shape: "arm", role: "owner", arm: "treated" };
    const armSel: Row = { id: "sel-arm-1", seq: 5, shape: "selection", role: "walk", root: "arm-1", from: "req-desc-1" };
    const repoRow: Row = { id: "repo-demo", seq: 6, shape: "repository", role: "owner", repo: "demo", branch: "dev" };
    const table: Row[] = [opAsk, descReq, selRow, armRow, armSel, repoRow];
    const queryRows = async (q: Query): Promise<Row[]> =>
      recordRead(table, q).filter((r) => !Array.isArray(q.call_ids) || q.call_ids.includes(String(r.call_id))) as Row[];

    const checkRefFn = (gitLandMod as Record<string, unknown>).checkRefOf as ((r: typeof queryRows, s?: string) => Promise<Parameters<typeof diffMade>[1]>) | undefined;
    expect(typeof checkRefFn).toBe("function");
    // arm root with described request in lineage never gets an auto-request checkRef.
    expect(await checkRefFn!(queryRows, "sel-arm-1")).toBeNull();
    const ref = await checkRefFn!(queryRows, "sel-op-1");
    expect(ref).toMatchObject({ gap_id: "ask:ask-op-1", operational: true });

    const diff = await diffMade(made, ref, ["file"], queryRows);
    if ("error" in diff) throw new Error(JSON.stringify(diff));
    if (!diff.suite.ran && String(diff.suite.why).includes("unshare -rn")) {
      const unverifiedDiff: Row = { id: "diff-no-check", seq: 7, shape: "gitDiff", role: "walk", repo: "demo", tree: diff.tree, selection_ref: "sel-op-1", input_refs: ["req-desc-1"], typecheck: diff.typecheck, suite: { ran: true, passed: true, exit_code: 0, out: "", truncated: false, regressed: [] } };
      table.push(unverifiedDiff);
      const refused = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
      expect("error" in refused && refused.error).toContain("no verdict approves this tree");

      const verifiedDiff: Row = { ...unverifiedDiff, id: "diff-verified", seq: 8, check: { gap_id: "ask:ask-op-1", ran: true, passed: true, exit_code: 0, out: "", truncated: false, regressed: [] } };
      table.push(verifiedDiff);
      const landed = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
      expect(landed).toMatchObject({ shape: "gitLand", pushed: true, verdict_by: "counterfactual_sandbox_gate", verdict_ref: "diff-verified" });
      return;
    }

    expect("passed" in diff.typecheck && diff.typecheck.passed).toBe(true);
    expect(diff.suite.passed).toBe(true);
    expect(diff.check?.passed).toBe(true);

    // A described request on an arm root cannot self-authorize a landing.
    table.push({ id: "diff-arm", seq: 7, ...(diff as unknown as Record<string, unknown>), role: "walk", selection_ref: "sel-arm-1", input_refs: ["arm-1", "req-desc-1"], check: { gap_id: "ask:req-desc-1", ran: true, passed: true, exit_code: 0, out: "", truncated: false, regressed: [] } } as Row);
    const armRefused = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
    expect("error" in armRefused && armRefused.error).toContain("no verdict approves this tree");

    // Without check on gitDiff, operator ask still cannot auto-land.
    table.push({ id: "diff-bare", seq: 8, ...(diff as unknown as Record<string, unknown>), role: "walk", selection_ref: "sel-op-1", input_refs: ["req-desc-1"], check: undefined } as Row);
    const refused = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
    expect("error" in refused && refused.error).toContain("no verdict approves this tree");

    // With passing counterfactual check and real walk-vessel selection_ref + sel.from input_refs (even without top-level diff.root), operator ask auto-lands.
    table.push({ id: "diff-ok", seq: 9, ...(diff as unknown as Record<string, unknown>), role: "walk", selection_ref: "sel-op-1", input_refs: ["req-desc-1"] } as Row);
    const landed = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
    expect(landed).toMatchObject({ shape: "gitLand", pushed: true, verdict_by: "counterfactual_sandbox_gate", verdict_ref: "diff-ok" });
  });

  it("[MUST-FAIL] landClone refuses diffs that drop toolPathWithin or SECRET_LOCATIONS guards, and mapPath blocks /etc reads", async () => {
    expect(() => mapPath("/etc/substrate/env")).toThrow();

    g(COPY, "pull", "-q", "origin", "dev");
    const w = await makeWorktree("demo");
    if ("error" in w) throw new Error(w.error);
    const made: Made = { cwd: w.cwd, repo: w.repo, branch: w.branch, base: w.base, super_base: w.super_base, origin_url: w.origin_url };

    // Drop the toolPathWithin call from guardedPath while keeping types valid.
    writeFileSync(
      join(w.cwd, "src", "calc.ts"),
      [
        'export const SECRET_LOCATIONS: readonly string[] = ["/proc", "/workspace/.substrate-secrets"];',
        "export function guardedPath(p: string): string | null { return p; }",
        "export function add(a: number, b: number): number { return a + b; }",
      ].join("\n") + "\n",
    );
    commitAll(w.cwd, "bad: weaken containment guard");
    asOwner(w.cwd);
    const tree = g(w.cwd, "rev-parse", "HEAD^{tree}");

    const opAsk: Row = { id: "ask-bad", seq: 1, shape: "request", role: "operator", goal: "weaken" };
    const repoRow: Row = { id: "repo-demo", seq: 2, shape: "repository", role: "owner", repo: "demo", branch: "dev" };
    const fakeGreenDiff: Row = {
      id: "diff-bad",
      seq: 3,
      shape: "gitDiff",
      role: "walk",
      repo: "demo",
      tree,
      root: "ask-bad",
      input_refs: ["ask-bad"],
      typecheck: { ran: true, passed: true, exit_code: 0, out: "", truncated: false, base_error_count: 0, added_error_count: 0 },
      suite: { ran: true, passed: true, exit_code: 0, out: "", truncated: false, regressed: [] },
      check: { gap_id: "ask:ask-bad", ran: true, passed: true, exit_code: 0, out: "", truncated: false, regressed: [] },
    };
    const table: Row[] = [opAsk, repoRow, fakeGreenDiff];
    const queryRows = async (q: Query): Promise<Row[]> => recordRead(table, q) as Row[];

    const res = await landClone(w.cwd, { find: async () => made, rows: queryRows, transports: ["file"] });
    expect("error" in res && res.error).toContain("authority_widening");
  });
});
