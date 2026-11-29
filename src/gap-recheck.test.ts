import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WALK_COMMITTER_EMAIL, WALK_COMMITTER_NAME } from "./git-commit.js";
import { asNetIsolatedShellUser, asShellUser, probeNetNamespace, recheckGap, resetNetNamespaceProbe } from "./git-land.js";
import type { Query, Row } from "./walk-rows.js";

const T = mkdtempSync(join(tmpdir(), "gap-recheck-test-"));
chmodSync(T, 0o755);
afterAll(() => rmSync(T, { recursive: true, force: true }));

const walkGitEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: T,
  GIT_AUTHOR_NAME: WALK_COMMITTER_NAME,
  GIT_AUTHOR_EMAIL: WALK_COMMITTER_EMAIL,
  GIT_COMMITTER_NAME: WALK_COMMITTER_NAME,
  GIT_COMMITTER_EMAIL: WALK_COMMITTER_EMAIL,
};

function gitRun(cwd: string, args: string[], env = walkGitEnv): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function setupRepo(name: string, testBody: string, srcBody: string) {
  const originBare = join(T, `${name}-origin.git`);
  const clonesRoot = join(T, `${name}-clones`);
  const localClone = join(clonesRoot, "demo-repo");
  mkdirSync(originBare, { recursive: true });
  mkdirSync(clonesRoot, { recursive: true });
  gitRun(originBare, ["init", "--bare", "-b", "dev"]);

  const work = join(T, `${name}-work`);
  gitRun(T, ["clone", originBare, work]);
  gitRun(work, ["checkout", "-B", "dev"]);
  writeFileSync(join(work, "src.ts"), srcBody);
  writeFileSync(join(work, "src.test.ts"), testBody);
  gitRun(work, ["add", "-A"]);
  gitRun(work, ["commit", "-m", "base"]);
  const baseSha = gitRun(work, ["rev-parse", "HEAD"]);
  gitRun(work, ["push", "origin", "dev"]);

  gitRun(T, ["clone", originBare, localClone]);
  return { originBare, clonesRoot, work, baseSha };
}

function commitAs(work: string, files: Record<string, string>, msg: string, authorName = WALK_COMMITTER_NAME, authorEmail = WALK_COMMITTER_EMAIL): string {
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(work, rel), content);
  }
  gitRun(work, ["add", "-A"]);
  gitRun(work, ["commit", "-m", msg], {
    ...walkGitEnv,
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  });
  return gitRun(work, ["rev-parse", "HEAD"]);
}

const directShell = (argv: string[], dir: string, stepMs = 60_000) => asShellUser(argv, dir, stepMs);

function makeRowsReader(all: Row[]) {
  return async (q: Query): Promise<Row[]> => {
    let out = all;
    if (q.ids) {
      const set = new Set(q.ids);
      out = out.filter((r) => set.has(r.id));
    }
    if (q.shape) out = out.filter((r) => r.shape === q.shape);
    if (q.where) {
      out = out.filter((r) => Object.entries(q.where!).every(([k, v]) => String(r[k]) === String(v)));
    }
    return out;
  };
}

describe("gap_recheck counterfactual verification & provenance (enablement-credit §§4-5)", () => {
  const redOnZeroTest = [
    'import { describe, expect, test } from "bun:test";',
    'import { val } from "./src";',
    'test("val is 2", () => { expect(val()).toBe(2); });',
    "",
  ].join("\n");

  it("[MUST-FAIL] verifies valid 1-commit and 2-commit walk landings (before: failed, after: passed)", async () => {
    const s = setupRepo("valid-two", redOnZeroTest, "export const helper = () => 1;\nexport const val = () => 0;\n");
    const c1 = commitAs(s.work, { "src.ts": "export const helper = () => 2;\nexport const val = () => 0;\n" }, "step 1");
    const c2 = commitAs(s.work, { "src.ts": "export const helper = () => 2;\nexport const val = () => helper();\n" }, "step 2");
    gitRun(s.work, ["push", "origin", "dev"]);

    const rows: Row[] = [
      { id: "repo-1", shape: "repository", role: "owner", seq: 1, repo: "demo-repo", branch: "dev" },
      { id: "gap-walk-forged", shape: "gap", role: "walk", seq: 2, gap_id: "g-1", repo: "demo-repo", meta: { evidence_resolve: { input: { test_file: "other.test.ts" } } } },
      { id: "gap-1", shape: "gap", role: "detector", seq: 3, gap_id: "g-1", status: "open", repo: "demo-repo", meta: { evidence_resolve: { input: { test_file: "src.test.ts", only_tests: ["val is 2"] } } } },
      { id: "sel-commit", shape: "selection", role: "walk", seq: 4, root: "gap-1", pool_refs: ["gap-1"], input_refs: ["gap-1"] },
      { id: "sel-land", shape: "selection", role: "walk", seq: 5, root: "gap-1", pool_refs: ["gap-1"], input_refs: ["gap-1"] },
      { id: "sel-recheck", shape: "selection", role: "walk", seq: 6, root: "gap-1", pool_refs: ["gap-1"], input_refs: ["gap-1"] },
      { id: "hc-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_commit", call_id: "call-c", selection_ref: "sel-commit", seq: 7 },
      { id: "hc-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-c", selection_ref: "sel-commit", seq: 8, output: { sha: c2 } },
      { id: "hl-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_land", call_id: "call-land", selection_ref: "sel-land", seq: 9 },
      { id: "hl-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-land", selection_ref: "sel-land", seq: 10, output: { shape: "gitLand", repo: "demo-repo", branch: "dev", base: s.baseSha, head: c2, cwd: "/walk-trees/x" } },
    ];

    expect(c1).not.toBe(c2);
    const queries: Query[] = [];
    const baseReader = makeRowsReader(rows);
    const spyReader = async (q: Query) => { queries.push(q); return baseReader(q); };
    const obs = await recheckGap("call-land", "sel-recheck", {
      rows: spyReader,
      transports: ["file"],
      sourceRoot: s.clonesRoot,
      runShell: directShell,
    });
    expect(obs).toEqual({
      shape: "gapObservation",
      gap_id: "g-1",
      repo: "demo-repo",
      call_id: "call-land",
      land_call_id: "call-land",
      base: s.baseSha,
      commit: c2,
      on_branch: true,
      range_is_walks: true,
      before: "failed",
      after: "passed",
      check_files_untouched: true,
      named: ["val is 2"],
    });
    expect(queries.some((q) => q.shape === "selection" && !q.where && !q.ids)).toBe(false);
    expect(queries.some((q) => q.shape === "hop" && !q.where?.call_id && !q.where?.selection_ref)).toBe(false);
  });

  it("[MUST-FAIL] clears each provenance leg: not_reproduced on green base, check_files_untouched false, operator committer, commit mismatch, off-branch", async () => {
    // (1) passing on base -> before: "not_reproduced"
    const gBase = setupRepo("green-base", redOnZeroTest, "export const val = () => 2;\n");
    const cGreen = commitAs(gBase.work, { "src.ts": "export const val = () => 2;\n// comment\n" }, "noop");
    gitRun(gBase.work, ["push", "origin", "dev"]);
    const baseRows = (commit: string, base: string, hopSha = commit): Row[] => [
      { id: "repo-1", shape: "repository", role: "owner", seq: 1, repo: "demo-repo", branch: "dev" },
      { id: "gap-1", shape: "gap", role: "detector", seq: 2, gap_id: "g-x", status: "open", repo: "demo-repo", meta: { evidence_resolve: { input: { test_file: "src.test.ts", only_tests: ["val is 2"] } } } },
      { id: "sel-1", shape: "selection", role: "walk", seq: 3, root: "gap-1", pool_refs: ["gap-1"], input_refs: ["gap-1"] },
      { id: "hc-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_commit", call_id: "call-c", selection_ref: "sel-1", seq: 4 },
      { id: "hc-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-c", selection_ref: "sel-1", seq: 5, output: { sha: hopSha } },
      { id: "hl-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_land", call_id: "call-land", selection_ref: "sel-1", seq: 6 },
      { id: "hl-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-land", selection_ref: "sel-1", seq: 7, output: { shape: "gitLand", repo: "demo-repo", branch: "dev", base, head: commit, cwd: "/walk-trees/x" } },
    ];

    const rNotRepro = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows(cGreen, gBase.baseSha)),
      transports: ["file"],
      sourceRoot: gBase.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rNotRepro && rNotRepro.before).toBe("not_reproduced");

    // (2) failing at commit -> after: "failed"
    const sFail = setupRepo("still-red", redOnZeroTest, "export const val = () => 0;\n");
    const cStillRed = commitAs(sFail.work, { "src.ts": "export const val = () => 1;\n" }, "wrong fix");
    gitRun(sFail.work, ["push", "origin", "dev"]);
    const rAfterRed = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows(cStillRed, sFail.baseSha)),
      transports: ["file"],
      sourceRoot: sFail.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rAfterRed && rAfterRed.before).toBe("failed");
    expect("shape" in rAfterRed && rAfterRed.after).toBe("failed");

    // (3) touching test file -> check_files_untouched: false
    const sTouch = setupRepo("touch-test", redOnZeroTest, "export const val = () => 0;\n");
    const cTouch = commitAs(sTouch.work, { "src.test.ts": redOnZeroTest.replace("toBe(2)", "toBe(0)") }, "move goalposts");
    gitRun(sTouch.work, ["push", "origin", "dev"]);
    const rTouched = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows(cTouch, sTouch.baseSha)),
      transports: ["file"],
      sourceRoot: sTouch.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rTouched && rTouched.check_files_untouched).toBe(false);

    // (4) commit != git_commit hop sha -> range_is_walks: false
    const rBadHop = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows(cStillRed, sFail.baseSha, sFail.baseSha)),
      transports: ["file"],
      sourceRoot: sFail.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rBadHop && rBadHop.range_is_walks).toBe(false);

    // (5) operator committer -> range_is_walks: false
    const sOp = setupRepo("op-commit", redOnZeroTest, "export const val = () => 0;\n");
    const cOp = commitAs(sOp.work, { "src.ts": "export const val = () => 2;\n" }, "operator fix", "Operator Human", "op@example.com");
    gitRun(sOp.work, ["push", "origin", "dev"]);
    const rOp = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows(cOp, sOp.baseSha)),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rOp && rOp.range_is_walks).toBe(false);

    // (6) off-branch commit -> on_branch: false
    const rOffBranch = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(baseRows("a".repeat(40), sOp.baseSha)),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rOffBranch && rOffBranch.on_branch).toBe(false);
    expect("shape" in rOffBranch && rOffBranch.before).toBe("not_runnable");
  });

  it("[MUST-FAIL] network-namespace isolation blocks host loopback writes when unshare -rn is supported and fails closed otherwise (B10)", async () => {
    resetNetNamespaceProbe();
    const probe = await probeNetNamespace(T);
    if (!probe.ok) {
      // Restricted sandbox environment without unshare -rn must return not_runnable and NEVER fall back to host network.
      const res = await asNetIsolatedShellUser(["true"], T, 5_000, true);
      expect(res.not_runnable).toBe(true);
      expect(res.exit_code).not.toBe(0);
      return;
    }

    const hostHits: string[] = [];
    const hostSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => { hostHits.push("hit"); return Response.json({ ok: true }); },
    });
    try {
      const checkScript = join(T, "net-probe.ts");
      writeFileSync(
        checkScript,
        `
        // Host service on 127.0.0.1:${hostSrv.port} must be unreachable inside isolated netns
        let reachedHost = false;
        try {
          const r = await fetch("http://127.0.0.1:${hostSrv.port}", { signal: AbortSignal.timeout(500) });
          reachedHost = r.ok;
        } catch {}
        // Own loopback inside isolated netns must still work when lo is brought up
        let ownLoopback = false;
        const own = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
        try {
          const r2 = await fetch(\`http://127.0.0.1:\${own.port}\`);
          ownLoopback = r2.ok;
        } finally {
          own.stop(true);
        }
        console.log(JSON.stringify({ reachedHost, ownLoopback }));
        `,
      );
      const isolated = await asNetIsolatedShellUser([realpathSync(process.execPath), checkScript], T, 15_000, true);
      expect(isolated.exit_code).toBe(0);
      expect(isolated.out).toContain('"reachedHost":false');
      expect(isolated.out).toContain('"ownLoopback":true');
      expect(hostHits).toEqual([]);
    } finally {
      hostSrv.stop(true);
    }
  });

  it("[MUST-FAIL] operational gaps: passes with >= 2 test files + source edit, rejects weakened base tests, and rejects path/branch traversal", async () => {
    const baseTestA = [
      'import { expect, test } from "bun:test";',
      'import { aVal } from "./a";',
      'test("a contract stays green", () => { expect(aVal()).toBe(10); });',
      "",
    ].join("\n");
    const sOp = setupRepo("op-multi", baseTestA, "export const val = () => 1;\n");
    writeFileSync(join(sOp.work, "a.ts"), "export const aVal = () => 10;\nexport const opFlag = () => false;\n");
    writeFileSync(join(sOp.work, "a.test.ts"), baseTestA);
    writeFileSync(join(sOp.work, "b.ts"), "export const bVal = () => 0;\n");
    writeFileSync(join(sOp.work, "b.test.ts"), 'import { expect, test } from "bun:test";\nimport { bVal } from "./b";\ntest("b base contract", () => { expect(bVal()).toBe(0); });\n');
    gitRun(sOp.work, ["add", "-A"]);
    gitRun(sOp.work, ["commit", "-m", "multi base"]);
    const multiBase = gitRun(sOp.work, ["rev-parse", "HEAD"]);
    gitRun(sOp.work, ["push", "origin", "dev"]);

    const cMultiOk = commitAs(sOp.work, {
      "a.ts": "export const aVal = () => 10;\nexport const opFlag = () => true;\n",
      "a.test.ts": baseTestA + 'import { opFlag } from "./a";\ntest("[MUST-FAIL] opFlag true", () => { expect(opFlag()).toBe(true); });\n',
      "b.test.ts": 'import { expect, test } from "bun:test";\nimport { bVal } from "./b";\nimport { opFlag } from "./a";\ntest("b base contract", () => { expect(bVal()).toBe(0); });\ntest("[MUST-FAIL] b sees opFlag", () => { expect(opFlag()).toBe(true); });\n',
    }, "op multi fix");
    gitRun(sOp.work, ["push", "origin", "dev"]);

    const makeOpRows = (commit: string, base: string, overrides?: { testFile?: string; branch?: string; op?: boolean }): Row[] => [
      { id: "repo-1", shape: "repository", role: "owner", seq: 1, repo: "demo-repo", branch: overrides?.branch ?? "dev" },
      overrides?.op !== false
        ? { id: "gap-1", shape: "gap", role: "detector", seq: 2, gap_id: "g-op", status: "open", category: "walk_failure", repo: "demo-repo" }
        : { id: "gap-1", shape: "gap", role: "detector", seq: 2, gap_id: "g-badpath", status: "open", repo: "demo-repo", meta: { evidence_resolve: { input: { test_file: overrides?.testFile ?? "../escape.test.ts" } } } },
      { id: "sel-1", shape: "selection", role: "walk", seq: 3, root: "gap-1", pool_refs: ["gap-1"], input_refs: ["gap-1"] },
      { id: "hc-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_commit", call_id: "call-c", selection_ref: "sel-1", seq: 4 },
      { id: "hc-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-c", selection_ref: "sel-1", seq: 5, output: { sha: commit } },
      { id: "hl-s", shape: "hop", role: "walk", phase: "started", pointer_type: "git_land", call_id: "call-land", selection_ref: "sel-1", seq: 6 },
      { id: "hl-e", shape: "hop", role: "walk", phase: "ended", kind: "call", call_id: "call-land", selection_ref: "sel-1", seq: 7, output: { shape: "gitLand", repo: "demo-repo", branch: overrides?.branch ?? "dev", base, head: commit, cwd: "/walk-trees/x" } },
    ];

    const rMulti = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(makeOpRows(cMultiOk, multiBase)),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rMulti && rMulti.before).toBe("failed");
    expect("shape" in rMulti && rMulti.after).toBe("passed");

    // Weakened base test in commit + changed base behavior must fail base contract re-verification.
    const cWeaken = commitAs(sOp.work, {
      "a.ts": "export const aVal = () => 999;\nexport const opFlag = () => true;\n",
      "a.test.ts": 'import { expect, test } from "bun:test";\nimport { aVal, opFlag } from "./a";\ntest("a contract stays green", () => { expect(aVal()).toBe(999); });\ntest("[MUST-FAIL] opFlag true", () => { expect(opFlag()).toBe(true); });\n',
    }, "weaken contract");
    gitRun(sOp.work, ["push", "origin", "dev"]);
    const rWeaken = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(makeOpRows(cWeaken, cMultiOk)),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("shape" in rWeaken && rWeaken.after).toBe("failed");

    const rBadPath = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(makeOpRows(cMultiOk, multiBase, { op: false, testFile: "../escape.test.ts" })),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("error" in rBadPath && rBadPath.error).toContain("invalid test_file");

    const rBadBranch = await recheckGap("call-land", "sel-1", {
      rows: makeRowsReader(makeOpRows(cMultiOk, multiBase, { branch: "dev/../main" })),
      transports: ["file"],
      sourceRoot: sOp.clonesRoot,
      runShell: directShell,
    });
    expect("error" in rBadBranch && rBadBranch.error).toContain("no working branch");
  });

  it("[MUST-FAIL] brings up loopback via bun:ffi ioctl even when ip binary is absent from PATH", async () => {
    const noIpBinDir = join(T, "no-ip-bin");
    mkdirSync(noIpBinDir, { recursive: true });
    for (const cmd of ["sh", "unshare", "setpriv"]) {
      const p = Bun.which(cmd);
      if (p) {
        try { symlinkSync(p, join(noIpBinDir, cmd)); } catch {}
      }
    }
    const hostSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("host") });
    const prevPath = process.env.PATH;
    resetNetNamespaceProbe();
    process.env.PATH = noIpBinDir;
    try {
      const probe = await probeNetNamespace(T);
      expect(probe.ok).toBe(true);
      expect(probe.exit_code).toBe(0);

      const childCode = [
        `const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok-ns") });`,
        `const r1 = await fetch("http://127.0.0.1:" + s.port).then((r) => r.text());`,
        `s.stop(true);`,
        `let blocked = false;`,
        `try { await fetch("http://127.0.0.1:${hostSrv.port}"); } catch { blocked = true; }`,
        `console.log(JSON.stringify({ r1, blocked }));`,
      ].join(" ");
      const res = await asNetIsolatedShellUser([realpathSync(process.execPath), "-e", childCode], T, 15_000, true);
      expect(res.not_runnable).toBeUndefined();
      expect(res.exit_code).toBe(0);
      expect(JSON.parse(res.out.trim())).toEqual({ r1: "ok-ns", blocked: true });
    } finally {
      process.env.PATH = prevPath;
      resetNetNamespaceProbe();
      hostSrv.stop(true);
    }
  });
});
