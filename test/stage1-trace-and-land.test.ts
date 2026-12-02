// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test";
import { compileEpisodeTraces, traceCompile, type TraceRow } from "../src/trace-compile";
import { uidMapped } from "../src/shell-privilege";

describe("Stage 1 local-tools-vessel: vocabulary-free trace_compile & uidMapped", () => {
  test("[MUST-FAIL] compileEpisodeTraces & traceCompile compile multi-step activity_template over arbitrary random shapes/fields", async () => {
    const mkEp = (n: number, baseSeq: number): TraceRow[] => {
      const rootId = `z_ask_${n}`;
      const sel1 = `sel_${n}_1`, sel2 = `sel_${n}_2`, c1 = `c_${n}_1`, c2 = `c_${n}_2`;
      return [
        { shape: "z_alpha_ask", id: rootId, seq: baseSeq + 1, role: "detector", writer: "sensor", z_token: `tok_${n}`, z_dir: `/opt/work_${n}` },
        { shape: "selection", id: sel1, seq: baseSeq + 2, role: "walk", writer: "walk", root: rootId, a: "call/z_fetch@spoke-good-1" },
        { shape: "hop", id: `hs1_${n}`, seq: baseSeq + 3, role: "walk", writer: "walk", phase: "started", kind: "call", call_id: c1, selection_ref: sel1, pointer_type: "z_fetch", args: { z_token: `tok_${n}`, path: `/opt/work_${n}/data.json`, vessel_id: "spoke-good-1" } },
        { shape: "hop", id: `he1_${n}`, seq: baseSeq + 4, role: "walk", writer: "walk", phase: "ended", kind: "call", call_id: c1, selection_ref: sel1, output: { shape: "z_fetched", z_handle: `hdl_${n}` } },
        { shape: "selection", id: sel2, seq: baseSeq + 5, role: "walk", writer: "walk", root: rootId, a: "call/z_apply" },
        { shape: "hop", id: `hs2_${n}`, seq: baseSeq + 6, role: "walk", writer: "walk", phase: "started", kind: "call", call_id: c2, selection_ref: sel2, pointer_type: "z_apply", args: { z_handle: `hdl_${n}`, z_token: `tok_${n}` } },
        { shape: "hop", id: `he2_${n}`, seq: baseSeq + 7, role: "walk", writer: "walk", phase: "ended", kind: "call", call_id: c2, selection_ref: sel2, output: { shape: "z_applied", ok: true } },
        { shape: "z_sensor_ok", id: `det_${n}`, seq: baseSeq + 8, role: "detector", writer: "sensor", r: 1, input_refs: [rootId] },
      ];
    };
    const rows: TraceRow[] = [
      { shape: "credits", id: "cr1", seq: 1, role: "owner", target: "activity_template", offer_at: 2 },
      ...mkEp(1, 10),
      ...mkEp(2, 30),
    ];
    const single = compileEpisodeTraces(rows, "z_ask_1");
    expect(single.length).toBe(1);
    expect(single[0]!.sig.in).toEqual(["z_alpha_ask"]);
    expect(single[0]!.sig.out).toEqual(["z_fetched", "z_applied"]);
    expect(single[0]!.calls).toEqual([
      { shape: "z_fetch", pointer: { z_token: "{{ sig.in[0].z_token }}", path: "{{ sig.in[0].z_dir }}/data.json" } },
      { shape: "z_apply", pointer: { z_handle: "{{ calls.0.output.z_handle }}", z_token: "{{ sig.in[0].z_token }}" } },
    ]);
    expect(single[0]!.calls[0]!.pointer.vessel_id).toBeUndefined();

    const writtenRows: Array<Record<string, unknown>> = [];
    const res = await traceCompile({ rows, selection_ref: "sel_compile" }, {
      write: async (row) => { writtenRows.push(row); return true; },
    });
    expect(res.ok).toBe(true);
    expect(res.written).toBe(1);
    expect(writtenRows[0]!.shape).toBe("activity_template");
  });

  test("[MUST-FAIL] uidMapped detects unmapped nobody UID in single-UID userns and accepts host uid_map", () => {
    expect(uidMapped(65534, "         0      65534          1\n")).toBe(false);
    expect(uidMapped(65534, "         0          0 4294967295\n")).toBe(true);
    expect(uidMapped(0, "         0      65534          1\n")).toBe(true);
  });

  test("[MUST-FAIL] git-land refuses person r=1 on red typecheck/suite diff and writes interventionRefused", async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { landClone } = await import("../src/git-land");
    const dir = mkdtempSync(join(tmpdir(), "stage1-land-"));
    chmodSync(dir, 0o755);
    const prevZones = process.env.SUPER_REPO_DIR, prevGate = process.env.PULLSYNC_GATE_PUBLIC_DIR;
    try {
      const origin = join(dir, "origin.git"), clone = join(dir, "clone"), sup = join(dir, "super"), gatePub = join(dir, "gate-public");
      const sh = (cmd: string[], cwd: string) => { const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" }); if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`); return r.stdout.toString().trim(); };
      sh(["git", "init", "--bare", origin], dir);
      sh(["git", "clone", origin, clone], dir);
      sh(["git", "config", "user.email", "t@t"], clone); sh(["git", "config", "user.name", "t"], clone);
      writeFileSync(join(clone, "a.ts"), "export const x = 1;\n");
      sh(["git", "add", "."], clone); sh(["git", "commit", "-m", "init"], clone); sh(["git", "push", "origin", "HEAD:dev"], clone);
      const base = sh(["git", "rev-parse", "HEAD"], clone);
      writeFileSync(join(clone, "a.ts"), "export const x = 2;\n");
      sh(["git", "add", "."], clone); sh(["git", "commit", "-m", "edit"], clone);
      const tree = sh(["git", "rev-parse", "HEAD^{tree}"], clone);
      if (process.getuid?.() === 0) sh(["chown", "-R", "65534:65534", clone], dir);
      sh(["git", "init", sup], dir);
      sh(["git", "config", "user.email", "t@t"], sup); sh(["git", "config", "user.name", "t"], sup);
      sh(["mkdir", "-p", join(sup, "scripts/git-hooks"), join(sup, "scripts/substrate"), gatePub], sup);
      writeFileSync(join(sup, "scripts/git-hooks/.gitleaks.toml"), 'title = "t"\n');
      writeFileSync(join(sup, "scripts/substrate/autonomy-scope.json"), JSON.stringify({ autonomyScope: { excluded_paths: ["scripts/substrate/autonomy-scope.json"] } }) + "\n");
      writeFileSync(join(gatePub, "source.json"), JSON.stringify({ schema: 1, gated: false, source: "clone", accepted_sha: null }) + "\n");
      sh(["git", "add", "."], sup); sh(["git", "commit", "-m", "sup"], sup);
      const superBase = sh(["git", "rev-parse", "HEAD"], sup);
      process.env.SUPER_REPO_DIR = sup; process.env.PULLSYNC_GATE_PUBLIC_DIR = gatePub;
      const refusedWrites: Array<Record<string, unknown>> = [];
      const res = await landClone(clone, {
        transports: ["file"],
        find: async () => ({ cwd: clone, repo: "demo", branch: "dev", base, super_base: superBase, origin_url: origin }),
        rows: async (q) => {
          if (q.shape === "repository") return [{ shape: "repository", id: "repo1", role: "owner", repo: "demo", branch: "dev", seq: 1 }];
          if (q.shape === "gitDiff") return [{ shape: "gitDiff", id: "diff1", role: "walk", repo: "demo", tree, truncated: false, typecheck: { ran: true, passed: false }, suite: { ran: true, passed: true }, seq: 2 }];
          if (q.shape === "land_verdict") return [{ shape: "land_verdict", id: "lv1", role: "person", writer: "u1", repo: "demo", tree, r: 1, input_refs: ["diff1"], seq: 3 }];
          return [];
        },
        write: async (row) => { refusedWrites.push(row); return true; },
      });
      expect("error" in res).toBe(true);
      expect((res as { error: string }).error).toContain("does not override failed verification");
      expect(refusedWrites.some((r) => r.shape === "interventionRefused" && r.verdict_ref === "lv1")).toBe(true);
    } finally {
      if (prevZones === undefined) delete process.env.SUPER_REPO_DIR; else process.env.SUPER_REPO_DIR = prevZones;
      if (prevGate === undefined) delete process.env.PULLSYNC_GATE_PUBLIC_DIR; else process.env.PULLSYNC_GATE_PUBLIC_DIR = prevGate;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[MUST-FAIL] editedClone rejects array answers", async () => {
    const { editedClone } = await import("../src/clone-freshness");
    expect(editedClone([], {})).toBeNull();
    expect(editedClone([{ shape: "fileEditResult" }], {})).toBeNull();
  });
});
