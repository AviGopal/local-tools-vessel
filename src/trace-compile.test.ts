// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileEpisodeTraces, traceCompile, type TraceRow } from "./trace-compile"
import { detectPosteriorDrift, posteriorDriftCheck } from "./posterior-drift"

describe("A3 trace_compile deterministic sub-chain compiler", () => {
  test("[MUST-FAIL] slices around one-off literal fs_edit/git_commit steps and land_verdict gates into canonical git_land->gap_recheck suffix", () => {
    let seq = 0
    const row = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-${++seq}`, seq, input_refs: [], ...rest })
    const g = row("gap", "detector", { gap_id: "g-a3", status: "open", repo: "walk-vessel" })
    const sWt = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_worktree" })
    const hWtS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c1", pointer_type: "git_worktree", selection_ref: sWt.id, args: { repo: "walk-vessel" } })
    const hWtE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c1", selection_ref: sWt.id, output: { shape: "gitWorktree", cwd: "/walk-trees/walk-vessel-1" } })
    const otherLv = row("land_verdict", "described", { r: 1, input_refs: ["other-root"] }) // seq strictly between hWtS and hStS; unrelated root must NOT split [git_worktree, git_status]

    const sSt = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_status" })
    const hStS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c1b", pointer_type: "git_status", selection_ref: sSt.id, args: { cwd: "/walk-trees/walk-vessel-1" } })
    const hStE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c1b", selection_ref: sSt.id, output: { shape: "gitStatus", cwd: "/walk-trees/walk-vessel-1" } })

    const sEdit = row("selection", "walk", { arm: "treated", root: g.id, a: "call/fs_edit" })
    const hEdS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c2", pointer_type: "fs_edit", selection_ref: sEdit.id, args: { path: "/walk-trees/walk-vessel-1/src/a.ts", old_string: "const x = 1", new_string: "const x = 2" } })
    const hEdE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c2", selection_ref: sEdit.id, output: { shape: "fileEditResult", ok: true } })

    const sCm = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_commit" })
    const hCmS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c3", pointer_type: "git_commit", selection_ref: sCm.id, args: { cwd: "/walk-trees/walk-vessel-1", message: "fix: unique" } })
    const hCmE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c3", selection_ref: sCm.id, output: { shape: "gitCommitResult", cwd: "/walk-trees/walk-vessel-1", sha: "abc123", tree: "tr123" } })

    const sDf = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_diff" })
    const hDfS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c3b", pointer_type: "git_diff", selection_ref: sDf.id, args: { cwd: "/walk-trees/walk-vessel-1" } })
    const hDfE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c3b", selection_ref: sDf.id, output: { shape: "gitDiff", cwd: "/walk-trees/walk-vessel-1", tree: "tr123" } })
    const dRow = row("gitDiff", "walk", { call_id: "c3b", selection_ref: sDf.id, cwd: "/walk-trees/walk-vessel-1", tree: "tr123", input_refs: [g.id] })
    const lv = row("land_verdict", "described", { r: 1, input_refs: [g.id, dRow.id] })

    const sLand = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_land" })
    const hLnS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c4", pointer_type: "git_land", selection_ref: sLand.id, args: { cwd: "/walk-trees/walk-vessel-1" } })
    const hLnE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c4", selection_ref: sLand.id, output: { shape: "gitLand", head: "hd1", tree: "tr123", call_id: "c4" } })

    const sRc = row("selection", "walk", { arm: "treated", root: g.id, a: "call/gap_recheck" })
    const hRcS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c5", pointer_type: "gap_recheck", selection_ref: sRc.id, args: { call_id: "c4" } })
    const hRcE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c5", selection_ref: sRc.id, output: { shape: "gapObservation", gap_id: "g-a3", before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true } })

    const tpls = compileEpisodeTraces([g, sWt, hWtS, hWtE, otherLv, sSt, hStS, hStE, sEdit, hEdS, hEdE, sCm, hCmS, hCmE, sDf, hDfS, hDfE, dRow, lv, sLand, hLnS, hLnE, sRc, hRcS, hRcE], g.id)
    expect(tpls.length).toBe(2)
    expect(tpls.flatMap((t) => t.calls.map((c) => c.shape))).not.toContain("git_commit")
    expect(tpls[0]).toEqual({
      sig: { in: ["gap"], out: ["gitWorktree", "gitStatus"] },
      calls: [
        { shape: "git_worktree", pointer: { repo: "{{ sig.in[0].repo }}" } },
        { shape: "git_status", pointer: { cwd: "{{ calls.0.output.cwd }}" } },
      ],
    })
    expect(tpls[1]).toEqual({
      sig: { in: ["gitDiff", "land_verdict"], out: ["gitLand", "gapObservation"] },
      calls: [
        { shape: "git_land", pointer: { cwd: "{{ sig.in[0].cwd }}" } },
        { shape: "gap_recheck", pointer: { call_id: "{{ calls.0.output.call_id }}" } },
      ],
    })
  })

  test("[MUST-FAIL] rhythm mode gates on stability.keeps_up, requires offer_at=2 distinct episodes, deduplicates existing templates, and writes earned activity_template", async () => {
    let seq = 0
    const row = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-${++seq}`, seq, input_refs: [], ...rest })
    const ep = (gid: string, repo: string) => {
      const g = row("gap", "detector", { gap_id: gid, status: "open", repo })
      const cwd = `/walk-trees/${repo}-1`
      const s0 = row("selection", "walk", { root: g.id, a: "call/git_diff" })
      const h0s = row("hop", "walk", { phase: "started", kind: "call", call_id: `d-${gid}`, pointer_type: "git_diff", selection_ref: s0.id, args: { cwd } })
      const h0e = row("hop", "walk", { phase: "ended", kind: "call", call_id: `d-${gid}`, selection_ref: s0.id, output: { shape: "gitDiff", cwd, tree: `t-${gid}` } })
      const d = row("gitDiff", "walk", { call_id: `d-${gid}`, selection_ref: s0.id, cwd, tree: `t-${gid}`, input_refs: [g.id] })
      const lv = row("land_verdict", "described", { r: 1, input_refs: [g.id, d.id] })
      const s1 = row("selection", "walk", { root: g.id, a: "call/git_land" })
      const h1s = row("hop", "walk", { phase: "started", kind: "call", call_id: `l-${gid}`, pointer_type: "git_land", selection_ref: s1.id, args: { cwd } })
      const h1e = row("hop", "walk", { phase: "ended", kind: "call", call_id: `l-${gid}`, selection_ref: s1.id, output: { shape: "gitLand", cwd, tree: `t-${gid}`, call_id: `l-${gid}` } })
      const s2 = row("selection", "walk", { root: g.id, a: "call/gap_recheck" })
      const h2s = row("hop", "walk", { phase: "started", kind: "call", call_id: `r-${gid}`, pointer_type: "gap_recheck", selection_ref: s2.id, args: { call_id: `l-${gid}` } })
      const h2e = row("hop", "walk", { phase: "ended", kind: "call", call_id: `r-${gid}`, selection_ref: s2.id, output: { shape: "gapObservation", gap_id: gid, before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true } })
      return [g, s0, h0s, h0e, d, lv, s1, h1s, h1e, s2, h2s, h2e]
    }
    const selCompile = row("selection", "walk", { writer: "walk-vessel", a: "call/trace_compile" })
    const credit = row("credits", "owner", { target: "activity_template", offer_at: 2 })
    const oneEp = [credit, selCompile, ...ep("g1", "repo-a")]
    const writes: Array<{ row: Record<string, unknown>; writer: string; role: string }> = []
    const mockWrite = async (r: Record<string, unknown>, w: string, rl: string) => { writes.push({ row: r, writer: w, role: rl }); return true }

    const belowOfferAt = await traceCompile({ rows: oneEp, selection_ref: selCompile.id }, { write: mockWrite })
    expect(belowOfferAt.written).toBe(0)
    expect((belowOfferAt.templates as unknown[]).length).toBe(0)

    const twoEps = [...oneEp, ...ep("g2", "repo-b")]
    const gated = await traceCompile({ rows: [...twoEps, row("stability", "detector", { keeps_up: false })], selection_ref: selCompile.id }, { write: mockWrite })
    expect(gated.gated).toBe("keeps_up_false")
    expect(gated.written).toBe(0)

    const minted = await traceCompile({ rows: [...twoEps, row("stability", "detector", { keeps_up: true })], selection_ref: selCompile.id }, { write: mockWrite })
    expect(minted.written).toBe(1)
    expect(writes[0]!.role).toBe("walk")
    expect(writes[0]!.writer).toBe("walk-vessel")
    expect(writes[0]!.row.selection_ref).toBe(selCompile.id)
    expect((writes[0]!.row.input_refs as string[]).length).toBe(2)
    expect(writes[0]!.row.sig).toEqual({ in: ["gitDiff", "land_verdict"], out: ["gitLand", "gapObservation"] })

    const dedup = await traceCompile({ rows: [...twoEps, row("activity_template", "walk", writes[0]!.row)], selection_ref: selCompile.id }, { write: mockWrite })
    expect(dedup.written).toBe(0)

    // Guard 1a+1b: reopened gap episode counts only its verified active episode (never prior unverified open rows),
    // and gapObservation nested inside ended gap_recheck hop.output counts identically.
    let seq2 = 0
    const row2 = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-b-${++seq2}`, seq: seq2, input_refs: [], ...rest })
    const g1a = row2("gap", "detector", { gap_id: "g-re", status: "open", repo: "r1" })
    const g1c = row2("gap", "detector", { gap_id: "g-re", status: "closed", repo: "r1" }) // closed without observation!
    const g1b = row2("gap", "detector", { gap_id: "g-re", status: "open", repo: "r1" })
    const sa = row2("selection", "walk", { root: g1a.id, a: "call/git_land" })
    const da = row2("gitDiff", "walk", { call_id: "da", selection_ref: sa.id, cwd: "/walk-trees/r1-1", input_refs: [g1a.id] })
    const lva = row2("land_verdict", "described", { r: 1, input_refs: [g1a.id, da.id] })
    const h1as = row2("hop", "walk", { phase: "started", kind: "call", call_id: "ca1", pointer_type: "git_land", selection_ref: sa.id, args: { cwd: "/walk-trees/r1-1" } })
    const h1ae = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "ca1", selection_ref: sa.id, output: { shape: "gitLand", cwd: "/walk-trees/r1-1", call_id: "ca1" } })
    const h2as = row2("hop", "walk", { phase: "started", kind: "call", call_id: "ca2", pointer_type: "gap_recheck", selection_ref: sa.id, args: { call_id: "ca1" } })
    const h2ae = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "ca2", selection_ref: sa.id, output: { shape: "gitStatus", cwd: "/walk-trees/r1-1" } })
    const sb = row2("selection", "walk", { root: g1b.id, a: "call/git_land" })
    const db = row2("gitDiff", "walk", { call_id: "db", selection_ref: sb.id, cwd: "/walk-trees/r1-2", input_refs: [g1b.id] })
    const lvb = row2("land_verdict", "described", { r: 1, input_refs: [g1b.id, db.id] })
    const h1bs = row2("hop", "walk", { phase: "started", kind: "call", call_id: "cb1", pointer_type: "git_land", selection_ref: sb.id, args: { cwd: "/walk-trees/r1-2" } })
    const h1be = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "cb1", selection_ref: sb.id, output: { shape: "gitLand", cwd: "/walk-trees/r1-2", call_id: "cb1" } })
    const h2bs = row2("hop", "walk", { phase: "started", kind: "call", call_id: "cb2", pointer_type: "gap_recheck", selection_ref: sb.id, args: { call_id: "cb1" } })
    const h2be = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "cb2", pointer_type: "gap_recheck", selection_ref: sb.id, output: { shape: "gapObservation", gap_id: "g-re", before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true } })
    const sc = row2("selection", "walk", { writer: "walk-vessel", a: "call/trace_compile" })
    const rReopen = await traceCompile({ rows: [row2("credits", "owner", { target: "activity_template", offer_at: 2 }), g1a, g1c, g1b, sa, da, lva, h1as, h1ae, h2as, h2ae, sb, db, lvb, h1bs, h1be, h2bs, h2be, sc], selection_ref: sc.id }, { write: async () => true })
    expect(rReopen.written).toBe(0)

    const secondViaHop = [...ep("g-second", "r2"), g1b, sb, db, lvb, h1bs, h1be, h2bs, h2be, row2("credits", "owner", { target: "activity_template", offer_at: 2 }), sc]
    const wroteHop: Array<Record<string, unknown>> = []
    const rHopOk = await traceCompile({ rows: secondViaHop, selection_ref: sc.id }, { write: async (r) => { wroteHop.push(r); return true } })
    expect(rHopOk.written).toBe(1)
    expect((wroteHop[0]!.input_refs as string[])).toEqual(expect.not.arrayContaining([g1a.id]))
  })

  test("[MUST-FAIL] posterior_drift_check filters by root, request-blamed failures only, and latest status on pointer.rows", async () => {
    const rows = [1, 2, 3].flatMap((i) => [
      { shape: "selection", role: "walk", id: `s-${i}`, seq: i * 2 - 1, a: "call/edit", root: "r-A", cell: "call/edit|c", cands: [{ id: "call/edit", root: "r-A" }], posts: [{ alpha: 1, beta: 2 }] },
      { shape: "failure", role: "walk", id: `f-${i}`, seq: i * 2, status: 422, blames: "request", selection_ref: `s-${i}` },
    ])
    const res = detectPosteriorDrift(rows)
    expect(res.findings).toEqual([{ cell: "call/edit|c", repeats: 3, open_gap: true }])
    expect(res.gaps[0]!.gap_id).toBe("posterior-drift:call/edit|c")

    // Guard 4a: multi-root cands matching different roots does not emit false drift when chosen root moved.
    const multi = [1, 2, 3].flatMap((i) => [
      { shape: "selection", role: "walk", id: `ms-${i}`, seq: i * 2 - 1, a: "call/edit", root: "r-B", cell: "call/edit|B", cands: [{ id: "call/edit", root: "r-A" }, { id: "call/edit", root: "r-B" }], posts: [{ alpha: 1, beta: 1 }, { alpha: 1, beta: i }] },
      { shape: "failure", role: "walk", id: `mf-${i}`, seq: i * 2, status: 422, blames: "request", selection_ref: `ms-${i}` },
    ])
    expect(detectPosteriorDrift(multi).findings).toEqual([])

    // Guard 4b: callee / 503 failures do not trigger false drift gaps.
    const calleeOnly = [1, 2, 3].flatMap((i) => [
      { shape: "selection", role: "walk", id: `cs-${i}`, seq: i * 2 - 1, a: "call/git_land", root: "r-C", cell: "call/git_land|C", cands: [{ id: "call/git_land", root: "r-C" }], posts: [{ alpha: 1, beta: 1 }] },
      { shape: "failure", role: "walk", id: `cf-${i}`, seq: i * 2, status: 503, blames: "callee", selection_ref: `cs-${i}` },
    ])
    expect(detectPosteriorDrift(calleeOnly).findings).toEqual([])

    // Guard 4c: closed drift gap in pointer.rows allows re-opening!
    const reopened = await posteriorDriftCheck({
      rows: [
        ...rows,
        { shape: "gap", role: "detector", id: "g-o", seq: 20, gap_id: "posterior-drift:call/edit|c", status: "open" },
        { shape: "gap", role: "detector", id: "g-c", seq: 21, gap_id: "posterior-drift:call/edit|c", status: "closed" },
      ],
    }, { write: async () => true })
    expect(reopened.written).toBe(1)
  })

  test("[MUST-FAIL] posteriorDriftCheck emits zero code_soundness lints and closes legacy self_check and code_soundness gaps cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p31-sound-"))
    try {
      mkdirSync(join(dir, "demo-vessel", "src"), { recursive: true })
      writeFileSync(join(dir, "demo-vessel", "src", "bad.ts"), "export const f = () => { const out: Record<string, string> = {}; return out }\n")
      const wrote: Array<Record<string, unknown>> = []
      const baseRows = [
        { shape: "repository", id: "repo-1", seq: 1, role: "owner", repo: "demo-vessel", branch: "dev", retired: false },
        { shape: "gap", id: "g-sc", seq: 2, role: "detector", gap_id: "self-check:old", category: "self_check", status: "open" },
        { shape: "gap", id: "g-snd", seq: 3, role: "detector", gap_id: "soundness:demo-vessel:bad.ts", category: "code_soundness", repo: "demo-vessel", status: "open", read_as_fact: ["localized"], fields_omitted: ["x"], meta: { sources: ["repos/demo-vessel/src/bad.ts"], read_as_fact: ["localized"] } },
      ]
      const r1 = await posteriorDriftCheck({ rows: baseRows }, { vesselsGitDir: dir, write: async (r) => { wrote.push(r); return true } })
      expect(r1.soundness_count).toBe(0)
      expect(r1.closed).toBe(2)
      expect(wrote.find((w) => w.gap_id === "self-check:old")?.status).toBe("closed")
      const sndClose = wrote.find((w) => w.gap_id === "soundness:demo-vessel:bad.ts")
      expect(sndClose?.status).toBe("closed")
      expect(sndClose?.closed_reason).toBe("retired_soundness_detector")
      expect("read_as_fact" in (sndClose ?? {})).toBe(false)
      expect("read_as_fact" in ((sndClose?.meta as Record<string, unknown>) ?? {})).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test("[MUST-FAIL] operational maintenance gaps open/close with verified detector gapObservation, respect 80-row soundness grace, detect A3 graduation, and compile non-code templates", async () => {
    const wtDir = mkdtempSync(join(tmpdir(), "p32-wt-"))
    try {
      for (let i = 0; i < 27; i++) mkdirSync(join(wtDir, `records-vessel-abcd1234-${i.toString(16).padStart(8, "0")}`))
      const w1: Array<Record<string, unknown>> = []
      const r1 = await posteriorDriftCheck({
        rows: [
          { shape: "gap", id: "g-ps", seq: 1, role: "detector", gap_id: "pull-sync-walk-trees-unreclaimed", status: "open" },
          { shape: "activity_template", id: "tpl-grad-1234567890", seq: 2, role: "walk", own_stats: { n: 10, alpha: 10, beta: 1 } },
        ],
      }, { walkTreesDir: wtDir, write: async (r) => { w1.push(r); return true } })
      expect(r1.operational_count).toBe(1)
      expect(r1.graduation_count).toBe(1)
      const wtGap = w1.find((x) => x.gap_id === "maintenance:walk-trees:records-vessel" && x.status === "open" && x.repo === undefined)
      expect(wtGap).toBeDefined()
      expect(String(wtGap?.summary ?? "")).not.toContain("walk_trees_reclaim")
      expect(w1.some((x) => x.gap_id === "graduation:tpl-grad-1234567" && x.category === "resolver_graduation")).toBe(true)

      // Clear walk-trees below 25 after a walk_trees_reclaim hop -> detector emits operational_verified gapObservation + closes both maintenance & pull-sync gaps
      rmSync(wtDir, { recursive: true, force: true }); mkdirSync(wtDir)
      const w2: Array<Record<string, unknown>> = []
      const r2 = await posteriorDriftCheck({
        rows: [
          { shape: "gap", id: "g-ps", seq: 1, role: "detector", gap_id: "pull-sync-walk-trees-unreclaimed", status: "open" },
          { shape: "gap", id: "g-wt", seq: 10, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "open", category: "operational_maintenance" },
          { shape: "selection", id: "s-wt", seq: 11, role: "walk", root: "g-wt", a: "run/ephemeral" },
          { shape: "hop", id: "h-wt", seq: 12, role: "walk", phase: "ended", selection_ref: "s-wt", output: { shape: "walkTreesReclaim", removed: ["x"] } },
        ],
      }, { walkTreesDir: wtDir, write: async (r) => { w2.push(r); return true } })
      expect(w2.some((x) => x.shape === "gapObservation" && x.operational_verified === true && x.verified_selection_ref === "s-wt" && x.before === "failed" && x.after === "passed")).toBe(true)
      expect(w2.some((x) => x.gap_id === "maintenance:walk-trees:records-vessel" && x.status === "closed")).toBe(true)
      expect(w2.some((x) => x.gap_id === "pull-sync-walk-trees-unreclaimed" && x.status === "closed")).toBe(true)
      expect(r2.closed).toBe(2)

      // Non-code operational habit compilation: 2 operational_verified episodes running [walk_trees_reclaim, posterior_drift_check] compile cleanly with 0 code edits
      let s = 0
      const r = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ shape, role, id: `op-${++s}`, seq: s, ...extra })
      const ep = (gid: string) => {
        const g = r("gap", "detector", { gap_id: gid, status: "open", category: "operational_maintenance" })
        const s1 = r("selection", "walk", { root: g.id, a: "run/ephemeral" })
        const h1s = r("hop", "walk", { phase: "started", kind: "run", call_id: `r1-${gid}`, pointer_type: "walk_trees_reclaim", selection_ref: s1.id, args: { prune_closed: true } })
        const h1e = r("hop", "walk", { phase: "ended", kind: "run", call_id: `r1-${gid}`, selection_ref: s1.id, output: { shape: "walkTreesReclaim", removed: ["a"] } })
        const h2s = r("hop", "walk", { phase: "started", kind: "run", call_id: `r2-${gid}`, pointer_type: "posterior_drift_check", selection_ref: s1.id, args: {} })
        const h2e = r("hop", "walk", { phase: "ended", kind: "run", call_id: `r2-${gid}`, selection_ref: s1.id, output: { shape: "posteriorDriftReport", ok: true } })
        const obs = r("gapObservation", "detector", { gap_id: gid, operational_verified: true, verified_selection_ref: s1.id, before: "failed", after: "passed" })
        return [g, s1, h1s, h1e, h2s, h2e, obs]
      }
      const minted: Array<Record<string, unknown>> = []
      const tcRes = await traceCompile({
        selection_ref: "sel-tc",
        rows: [r("stability", "records", { keeps_up: true }), r("credits", "owner", { target: "activity_template", offer_at: 2 }), ...ep("maintenance:walk-trees:records-vessel"), ...ep("maintenance:walk-trees:local-tools-vessel")],
      }, { write: async (rowObj) => { minted.push(rowObj); return true } })
      expect(tcRes.written).toBe(1)
      expect(minted[0]?.sig).toEqual({ in: ["gap"], out: ["walkTreesReclaim", "posteriorDriftReport"] })
      expect(minted[0]?.calls).toEqual([{ shape: "walk_trees_reclaim", pointer: { prune_closed: true } }, { shape: "posterior_drift_check", pointer: {} }])

      // Finding 1c & 2: from:"kind" never graduates, while retired rhythm unblocks graduation
      const wGrad: Array<Record<string, unknown>> = []
      const rGrad = await posteriorDriftCheck({
        rows: [
          { shape: "activity_template", id: "tpl-kind-only-1234", seq: 1, role: "walk", own_stats: { alpha: 10, beta: 1, from: "kind" } },
          { shape: "activity_template", id: "tpl-retired-rhy-12", seq: 2, role: "walk", own_stats: { alpha: 10, beta: 1, from: "cell" } },
          { shape: "rhythm", id: "rhy-1", seq: 3, role: "owner", template: "tpl-retired-rhy-12", every_rows: 60 },
          { shape: "rhythm", id: "rhy-2", seq: 4, role: "owner", template: "tpl-retired-rhy-12", retired: true },
        ],
      }, { write: async (rowObj) => { wGrad.push(rowObj); return true } })
      expect(rGrad.graduation_count).toBe(1)
      expect(wGrad.map((x) => x.gap_id)).toEqual(["graduation:tpl-retired-rhy-"])

      // Finding 3: operational_verified is rejected on repo-backed code gaps and from role:"walk"
      const badEp = (gid: string, role: string, repo?: string) => {
        const g = r("gap", "detector", { gap_id: gid, status: "open", ...(repo ? { repo } : {}) })
        const s1 = r("selection", "walk", { root: g.id, a: "run/ephemeral" })
        const h1s = r("hop", "walk", { phase: "started", kind: "run", call_id: `b1-${gid}`, pointer_type: "walk_trees_reclaim", selection_ref: s1.id, args: {} })
        const h1e = r("hop", "walk", { phase: "ended", kind: "run", call_id: `b1-${gid}`, selection_ref: s1.id, output: { shape: "walkTreesReclaim" } })
        const h2s = r("hop", "walk", { phase: "started", kind: "run", call_id: `b2-${gid}`, pointer_type: "posterior_drift_check", selection_ref: s1.id, args: {} })
        const h2e = r("hop", "walk", { phase: "ended", kind: "run", call_id: `b2-${gid}`, selection_ref: s1.id, output: { shape: "posteriorDriftReport" } })
        const obs = r("gapObservation", role, { gap_id: gid, operational_verified: true, before: "failed", after: "passed" })
        return [g, s1, h1s, h1e, h2s, h2e, obs]
      }
      const badTc = await traceCompile({
        selection_ref: "sel-tc-bad",
        rows: [r("stability", "records", { keeps_up: true }), r("credits", "owner", { target: "activity_template", offer_at: 1 }), ...badEp("code-repo-1", "detector", "records-vessel"), ...badEp("walk-spoof-1", "walk")],
      }, { write: async () => true })
      expect(badTc.written).toBe(0)

      // Finding 1a & 1b: live discovery { content: { at_seq, posts } } unwrap and as_of_seq: head on posterior query
      const realFetch = globalThis.fetch, prevD = process.env.DISCOVERY_ENDPOINT, prevK = process.env.METABOB_API_KEY
      const seenPtrs: Array<Record<string, unknown>> = []
      process.env.DISCOVERY_ENDPOINT = "http://discovery.test"; process.env.METABOB_API_KEY = "k-test"
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        const ptr = (JSON.parse(String(init?.body ?? "{}")) as { pointer?: Record<string, unknown> }).pointer ?? {}
        seenPtrs.push(ptr)
        if (ptr.head === true) return Response.json({ content: { at_seq: 500 } })
        if (ptr.type === "posterior") return Response.json({ content: { at_seq: 500, posts: [{ alpha: 10, beta: 1, from: "cell" }] } })
        if (ptr.shape === "activity_template") return Response.json({ content: [{ shape: "activity_template", id: "tpl-live-grad-1234", seq: 10, role: "walk" }] })
        return Response.json({ content: [] })
      }) as typeof fetch
      try {
        const wLive: Array<Record<string, unknown>> = []
        const rLive = await posteriorDriftCheck({}, { vesselsGitDir: wtDir, walkTreesDir: wtDir, write: async (rowObj) => { wLive.push(rowObj); return true } })
        expect(rLive.graduation_count).toBe(1)
        expect(seenPtrs.find((p) => p.type === "posterior")?.as_of_seq).toBe(500)
        expect(seenPtrs.find((p) => p.shape === "selection")?.after_seq).toBe(0)
        expect(seenPtrs.find((p) => p.shape === "failure")?.after_seq).toBe(0)
        expect(seenPtrs.some((p) => p.shape === "walkTreesReclaim" && p.after_seq === 0)).toBe(true)
      } finally {
        globalThis.fetch = realFetch
        if (prevD === undefined) delete process.env.DISCOVERY_ENDPOINT; else process.env.DISCOVERY_ENDPOINT = prevD
        if (prevK === undefined) delete process.env.METABOB_API_KEY; else process.env.METABOB_API_KEY = prevK
      }

      // Stale/stalled operational_maintenance and code_soundness episodes reset cleanly (no gapObservation) and immediately reopen
      const resetWt = mkdtempSync(join(tmpdir(), "p32d-wt-")), resetV = mkdtempSync(join(tmpdir(), "p32d-v-"))
      try {
        for (let i = 0; i < 27; i++) mkdirSync(join(resetWt, `records-vessel-abcd1234-${i.toString(16).padStart(8, "0")}`))
        mkdirSync(join(resetV, "demo-vessel", "src"), { recursive: true })
        writeFileSync(join(resetV, "demo-vessel", "src", "bad.ts"), "export const m: Record<string, number> = {}\n")
        const wReset: Array<Record<string, unknown>> = []
        const rReset = await posteriorDriftCheck({
          rows: [
            { shape: "repository", id: "repo-r", seq: 1, role: "owner", repo: "demo-vessel", branch: "dev", retired: false },
            { shape: "gap", id: "g-op-old", seq: 10, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "open", category: "operational_maintenance" },
            { shape: "gap", id: "g-snd-old", seq: 20, role: "detector", gap_id: "soundness:demo-vessel:bad.ts", status: "open", category: "code_soundness", repo: "demo-vessel" },
            { shape: "failure", id: "f-stall", seq: 50, role: "walk", ends: "stall", root: "g-snd-old" },
            { shape: "selection", id: "s-head", seq: 700, role: "walk", root: "other" },
          ],
        }, { walkTreesDir: resetWt, vesselsGitDir: resetV, write: async (rowObj) => { wReset.push(rowObj); return true } })
        expect(rReset.closed).toBe(2)
        expect(wReset.some((x) => x.shape === "gapObservation")).toBe(false)
        expect(wReset.some((x) => x.gap_id === "maintenance:walk-trees:records-vessel" && x.status === "closed" && x.closed_reason === "operational_episode_reset")).toBe(true)
        expect(wReset.some((x) => x.gap_id === "maintenance:walk-trees:records-vessel" && x.status === "open")).toBe(true)
        expect(wReset.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "closed" && x.closed_reason === "retired_soundness_detector")).toBe(true)
        expect(wReset.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "open")).toBe(false)

        // Closing via counterfactual_gap_recheck_passed while bad.ts is pre-pull-sync on disk must NOT re-open in the same pass
        const wRecheck: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "repository", id: "repo-r2", seq: 1, role: "owner", repo: "demo-vessel", branch: "dev", retired: false },
            { shape: "gap", id: "g-snd-rc", seq: 20, role: "detector", gap_id: "soundness:demo-vessel:bad.ts", status: "open", category: "code_soundness", repo: "demo-vessel" },
            { shape: "gapObservation", id: "obs-rc", seq: 40, role: "walk", gap_id: "soundness:demo-vessel:bad.ts", before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true },
          ],
        }, { walkTreesDir: wtDir, vesselsGitDir: resetV, write: async (rowObj) => { wRecheck.push(rowObj); return true } })
        expect(wRecheck.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "closed" && x.closed_reason === "counterfactual_gap_recheck_passed")).toBe(true)
        expect(wRecheck.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "open")).toBe(false)

        // Cut-hop (>16KB) & answer-row walkTreesReclaim + idempotent retrospective operational gapObservation
        const wCut: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "gap", id: "g-wt-cut", seq: 10, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "open", category: "operational_maintenance" },
            { shape: "selection", id: "s-wt-cut", seq: 11, role: "walk", root: "g-wt-cut", a: "run/ephemeral" },
            { shape: "hop", id: "h-wt-cut", seq: 12, role: "walk", phase: "ended", selection_ref: "s-wt-cut", output: { cut: true, bytes: 37064, start: "{\"shape\":\"walkTreesReclaim\",\"removed\":[\"a\"]" } },
            { shape: "gap", id: "g-wt-cut-closed", seq: 15, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "closed", closed_reason: "operational_backlog_cleared", category: "operational_maintenance" },
          ],
        }, { walkTreesDir: wtDir, write: async (rowObj) => { wCut.push(rowObj); return true } })
        expect(wCut.filter((x) => x.shape === "gapObservation" && x.operational_verified === true && x.verified_selection_ref === "s-wt-cut" && x.before === "failed" && x.after === "passed").length).toBe(1)
        const wCutDup: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "gap", id: "g-wt-cut", seq: 10, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "open", category: "operational_maintenance" },
            { shape: "selection", id: "s-wt-cut", seq: 11, role: "walk", root: "g-wt-cut", a: "run/ephemeral" },
            { shape: "walkTreesReclaim", id: "ans-wt-cut", seq: 12, role: "walk", selection_ref: "s-wt-cut", removed: ["a"] },
            { shape: "gap", id: "g-wt-cut-closed", seq: 15, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", status: "closed", closed_reason: "operational_backlog_cleared", category: "operational_maintenance" },
            { shape: "gapObservation", id: "obs-wt-cut", seq: 16, role: "detector", gap_id: "maintenance:walk-trees:records-vessel", operational_verified: true, verified_selection_ref: "s-wt-cut", before: "failed", after: "passed", input_refs: ["g-wt-cut", "s-wt-cut"] },
          ],
        }, { walkTreesDir: wtDir, write: async (rowObj) => { wCutDup.push(rowObj); return true } })
        expect(wCutDup.some((x) => x.shape === "gapObservation")).toBe(false)

        // Canonical gitDiff ordering in compileEpisodeTraces even when a failed git_land emitted gitWorktree after gitDiff
        const epWithLateWt: TraceRow[] = [
          { shape: "gap", id: "g-late-wt", seq: 1, role: "detector", gap_id: "soundness:demo:x.ts", status: "open", repo: "demo" },
          { shape: "gitDiff", id: "gd-late", seq: 2, role: "walk", root: "g-late-wt", cwd: "/walk-trees/demo-late", input_refs: ["g-late-wt"] },
          { shape: "gitWorktree", id: "wt-late", seq: 3, role: "walk", root: "g-late-wt", cwd: "/walk-trees/demo-late", input_refs: ["g-late-wt"] },
          { shape: "land_verdict", id: "lv-late", seq: 4, role: "described", root: "g-late-wt", r: 1, input_refs: ["gd-late"] },
          { shape: "selection", id: "sel-l1", seq: 5, role: "walk", a: "call/git_land", root: "g-late-wt" },
          { shape: "hop", id: "hs-l1", seq: 6, role: "walk", phase: "started", kind: "call", call_id: "c-l1", selection_ref: "sel-l1", pointer_type: "git_land", args: { cwd: "/walk-trees/demo-late" } },
          { shape: "hop", id: "he-l1", seq: 7, role: "walk", phase: "ended", kind: "call", call_id: "c-l1", selection_ref: "sel-l1", output: { shape: "gitLand", call_id: "c-l1", head: "a".repeat(40), pushed: true } },
          { shape: "selection", id: "sel-l2", seq: 8, role: "walk", a: "call/gap_recheck", root: "g-late-wt" },
          { shape: "hop", id: "hs-l2", seq: 9, role: "walk", phase: "started", kind: "call", call_id: "c-l2", selection_ref: "sel-l2", pointer_type: "gap_recheck", args: { call_id: "c-l1" } },
          { shape: "hop", id: "he-l2", seq: 10, role: "walk", phase: "ended", kind: "call", call_id: "c-l2", selection_ref: "sel-l2", output: { shape: "gapObservation", before: "failed", after: "passed" } },
        ]
        const lateTpls = compileEpisodeTraces(epWithLateWt, "g-late-wt")
        expect(lateTpls).toEqual([{
          sig: { in: ["gitDiff", "land_verdict"], out: ["gitLand", "gapObservation"] },
          calls: [
            { shape: "git_land", pointer: { cwd: "{{ sig.in[0].cwd }}" } },
            { shape: "gap_recheck", pointer: { call_id: "{{ calls.0.output.call_id }}" } },
          ],
        }])
      } finally { rmSync(resetWt, { recursive: true, force: true }); rmSync(resetV, { recursive: true, force: true }) }
    } finally { rmSync(wtDir, { recursive: true, force: true }) }
  })

  test("[MUST-FAIL] single activity entry rule: 0 from unconsumed outputs, 1 from consumed multi-step trace with constants, and 1 competing variant from surprise workaround", async () => {
    let seq = 0
    const row = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ shape, role, id: `tc-${++seq}`, seq, ...extra })

    // A: Unconsumed 2-step trace (step 1 consumes step 0 internally, nothing consumes step 1) -> 0 templates
    const ask1 = row("world_changed", "person", { target: "svc-a" })
    const sel1 = row("selection", "walk", { root: ask1.id, a: "run/ephemeral" })
    const h1s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-u1", selection_ref: sel1.id, pointer_type: "target_inspect", args: { target: "svc-a", mode: "fast" } })
    const h1e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-u1", selection_ref: sel1.id, output: { shape: "targetDescriptor", endpoint: "/api/v1" } })
    const a1 = row("targetDescriptor", "walk", { call_id: "c-u1", selection_ref: sel1.id, endpoint: "/api/v1", input_refs: [ask1.id] })
    const h2s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-u2", selection_ref: sel1.id, pointer_type: "target_probe", args: { endpoint: "/api/v1", format: "json" }, bound: [{ from: a1.id }] })
    const h2e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-u2", selection_ref: sel1.id, output: { shape: "probeObservation", ok: true } })
    const a2 = row("probeObservation", "walk", { call_id: "c-u2", selection_ref: sel1.id, ok: true, input_refs: [ask1.id, a1.id] })
    const unconsumedPool = [ask1, sel1, h1s, h1e, a1, h2s, h2e, a2]
    const rUnconsumed = await traceCompile({ selection_ref: "sel-tc", rows: unconsumedPool }, { write: async () => true })
    expect(rUnconsumed.written).toBe(0)
    expect(rUnconsumed.templates).toEqual([])

    // B: Downstream answer consumes step 1 output via uses, but episode is still unsettled -> 0 templates;
    //    once settled by person outcome r:1 -> mints 1 template preserving cross-episode constants
    const selAns = row("selection", "walk", { root: ask1.id, a: "produce/answer/ch1" })
    const ans = row("answer", "described", { selection_ref: selAns.id, text: "done", uses: [a2.id], input_refs: [ask1.id, a2.id] })
    const rUnsettled = await traceCompile({ selection_ref: "sel-tc", rows: [...unconsumedPool, selAns, ans] }, { write: async () => true })
    expect(rUnsettled.written).toBe(0)
    const out1 = row("outcome", "person", { r: 1, input_refs: [ans.id] })
    const minted1: Array<Record<string, unknown>> = []
    const rConsumed = await traceCompile({ selection_ref: "sel-tc", rows: [...unconsumedPool, selAns, ans, out1] }, { write: async (x) => { minted1.push(x); return true } })
    expect(rConsumed.written).toBe(1)
    expect(minted1[0]?.calls).toEqual([
      { shape: "target_inspect", pointer: { target: "{{ sig.in[0].target }}", mode: "fast" } },
      { shape: "target_probe", pointer: { endpoint: "{{ calls.0.output.endpoint }}", format: "json" } },
    ])

    // C: Second episode hits a surprise/failure and works around it with an altered sequence whose output is consumed & settled -> mints competing variant
    const tpl1Row = row("activity_template", "walk", { sig: minted1[0]!.sig, calls: minted1[0]!.calls })
    const ask2 = row("world_changed", "person", { target: "svc-b" })
    const selFail = row("selection", "walk", { root: ask2.id, a: `run/${tpl1Row.id}` })
    const failRow = row("failure", "walk", { call_id: "c-fail", selection_ref: selFail.id, status: 406, body: "needs header" })
    const selAlt = row("selection", "walk", { root: ask2.id, a: "run/ephemeral" })
    const h3s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-v1", selection_ref: selAlt.id, pointer_type: "target_inspect", args: { target: "svc-b", mode: "deep" } })
    const h3e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-v1", selection_ref: selAlt.id, output: { shape: "targetDescriptor", endpoint: "/api/v2" } })
    const a3 = row("targetDescriptor", "walk", { call_id: "c-v1", selection_ref: selAlt.id, endpoint: "/api/v2", input_refs: [ask2.id] })
    const h4s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-v2", selection_ref: selAlt.id, pointer_type: "target_probe", args: { endpoint: "/api/v2", format: "ndjson" }, bound: [{ from: a3.id }] })
    const h4e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-v2", selection_ref: selAlt.id, output: { shape: "probeObservation", ok: true } })
    const a4 = row("probeObservation", "walk", { call_id: "c-v2", selection_ref: selAlt.id, ok: true, input_refs: [ask2.id, a3.id] })
    const selAns2 = row("selection", "walk", { root: ask2.id, a: "produce/answer/ch1" })
    const ans2 = row("answer", "described", { selection_ref: selAns2.id, text: "done2", uses: [a4.id], input_refs: [ask2.id, a4.id] })
    const out2 = row("outcome", "person", { r: 1, input_refs: [ans2.id] })
    const minted2: Array<Record<string, unknown>> = []
    const rVariant = await traceCompile({
      selection_ref: "sel-tc",
      rows: [...unconsumedPool, selAns, ans, out1, tpl1Row, ask2, selFail, failRow, selAlt, h3s, h3e, a3, h4s, h4e, a4, selAns2, ans2, out2],
    }, { write: async (x) => { minted2.push(x); return true } })
    expect(rVariant.written).toBe(1)
    expect(minted2[0]?.calls).toEqual([
      { shape: "target_inspect", pointer: { target: "{{ sig.in[0].target }}", mode: "deep" } },
      { shape: "target_probe", pointer: { endpoint: "{{ calls.0.output.endpoint }}", format: "ndjson" } },
    ])
  })

  test("handles output: null hops, binds path segments from rootRow.repo, and populates non-empty sig.in on constant-arg traces", () => {
    let seqN = 100
    const mkRow = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `tc-${++seqN}`, seq: seqN, shape, role, ...extra })
    const ask = mkRow("world_changed", "person", { what: "inspect horizon-vessel", repo: "horizon-vessel" })
    const sel = mkRow("selection", "walk", { root: ask.id, a: "run/ephemeral" })
    const waitNull = mkRow("hop", "walk", { phase: "ended", kind: "wait_for", call_id: "c-null", selection_ref: sel.id, output: null })
    const h1s = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c-f1", selection_ref: sel.id, pointer_type: "fs_read", args: { path: "/vessels/horizon-vessel/package.json" } })
    const h1e = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c-f1", selection_ref: sel.id, output: { path: "/vessels/horizon-vessel/package.json", content: "{}" } })
    const a1 = mkRow("fileContent", "walk", { call_id: "c-f1", selection_ref: sel.id, input_refs: [ask.id] })
    const h2s = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c-f2", selection_ref: sel.id, pointer_type: "fs_read", args: { path: "/vessels/horizon-vessel/src/config.ts" } })
    const h2e = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c-f2", selection_ref: sel.id, output: { path: "/vessels/horizon-vessel/src/config.ts", content: "PORT=8280" } })
    const a2 = mkRow("fileContent", "walk", { call_id: "c-f2", selection_ref: sel.id, input_refs: [ask.id] })
    const tpls = compileEpisodeTraces([ask, sel, waitNull, h1s, h1e, a1, h2s, h2e, a2], ask.id)
    expect(tpls.length).toBe(1)
    expect(tpls[0]?.sig).toEqual({ in: ["world_changed"], out: ["fileContent"] })
    expect(tpls[0]?.calls).toEqual([
      { shape: "fs_read", pointer: { path: "/vessels/{{ sig.in[0].repo }}/package.json" } },
      { shape: "fs_read", pointer: { path: "/vessels/{{ sig.in[0].repo }}/src/config.ts" } },
    ])

    // Constant-arg multi-step trace still gets non-empty sig.in = [rootRow.shape]
    const askC = mkRow("world_changed", "person", { what: "check credits" })
    const selC = mkRow("selection", "walk", { root: askC.id, a: "run/ephemeral" })
    const c1s = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cc-1", selection_ref: selC.id, pointer_type: "record_read", args: { shape: "credits", limit: 20 } })
    const c1e = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cc-1", selection_ref: selC.id, output: { shape: "recordReadResult", count: 1 } })
    const c2s = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cc-2", selection_ref: selC.id, pointer_type: "record_summary", args: { shape: "credits", summarize: ["target"] } })
    const c2e = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cc-2", selection_ref: selC.id, output: { shape: "recordSummary", count: 1 } })
    const tplsC = compileEpisodeTraces([askC, selC, c1s, c1e, c2s, c2e], askC.id)
    expect(tplsC.length).toBe(1)
    expect(tplsC[0]?.sig.in).toEqual(["world_changed"])
  })

  test("composes run/<childId> into template_ref, avoids A+A unrolling, deduplicates identical calls, and slices out unconsumed exploratory steps", () => {
    let seqN = 300
    const mkRow = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `cmp-${++seqN}`, seq: seqN, shape, role, ...extra })
    const childId = "a".repeat(64)
    const childTpl = { id: childId, seq: 1, shape: "activity_template", role: "walk", sig: { in: ["world_changed"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/vessels/a/package.json" } }, { shape: "fs_read", pointer: { path: "/vessels/a/src/config.ts" } }] }

    // 1. Standalone run/<childId> with no extra steps -> 0 new templates (no A+A unrolling)
    const ask1 = mkRow("world_changed", "person", { what: "check a" })
    const sel1 = mkRow("selection", "walk", { root: ask1.id, a: `run/${childId}` })
    const s1a = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c1a", selection_ref: sel1.id, pointer_type: "fs_read", args: { path: "/vessels/a/package.json" } })
    const e1a = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c1a", selection_ref: sel1.id, output: { path: "/vessels/a/package.json" } })
    const o1a = mkRow("fileContent", "walk", { call_id: "c1a", selection_ref: sel1.id, input_refs: [ask1.id] })
    const s1b = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c1b", selection_ref: sel1.id, pointer_type: "fs_read", args: { path: "/vessels/a/src/config.ts" } })
    const e1b = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c1b", selection_ref: sel1.id, output: { path: "/vessels/a/src/config.ts" } })
    const o1b = mkRow("fileContent", "walk", { call_id: "c1b", selection_ref: sel1.id, input_refs: [ask1.id] })
    expect(compileEpisodeTraces([childTpl, ask1, sel1, s1a, e1a, o1a, s1b, e1b, o1b], ask1.id)).toEqual([])

    // 2. run/<childId> + dead-end unconsumed step + consumed follow-up step (duplicated) -> composed [template_ref(childId), followUp]
    const ask2 = mkRow("world_changed", "person", { what: "check a and b" })
    const selChild = mkRow("selection", "walk", { root: ask2.id, a: `run/${childId}` })
    const s2a = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c2a", selection_ref: selChild.id, pointer_type: "fs_read", args: { path: "/vessels/a/package.json" } })
    const e2a = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c2a", selection_ref: selChild.id, output: { path: "/vessels/a/package.json" } })
    const o2a = mkRow("fileContent", "walk", { call_id: "c2a", selection_ref: selChild.id, input_refs: [ask2.id] })
    const selExt = mkRow("selection", "walk", { root: ask2.id, a: "run/ephemeral" })
    const sDead = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cDead", selection_ref: selExt.id, pointer_type: "fs_read", args: { path: "/vessels/unused/README.md" } })
    const eDead = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cDead", selection_ref: selExt.id, output: { path: "/vessels/unused/README.md" } })
    const oDead = mkRow("fileContent", "walk", { call_id: "cDead", selection_ref: selExt.id, input_refs: [ask2.id] })
    const sExt1 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cExt1", selection_ref: selExt.id, pointer_type: "fs_read", args: { path: "/vessels/b/package.json" } })
    const eExt1 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cExt1", selection_ref: selExt.id, output: { path: "/vessels/b/package.json" } })
    const oExt1 = mkRow("fileContent", "walk", { call_id: "cExt1", selection_ref: selExt.id, input_refs: [ask2.id] })
    const sExt2 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cExt2", selection_ref: selExt.id, pointer_type: "fs_read", args: { path: "/vessels/b/package.json" } })
    const eExt2 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cExt2", selection_ref: selExt.id, output: { path: "/vessels/b/package.json" } })
    const oExt2 = mkRow("fileContent", "walk", { call_id: "cExt2", selection_ref: selExt.id, input_refs: [ask2.id] })
    const selAns = mkRow("selection", "walk", { root: ask2.id, a: "produce/answer/ch1" })
    const ans = mkRow("answer", "described", { selection_ref: selAns.id, text: "done", uses: [o2a.id, oExt2.id], input_refs: [ask2.id, o2a.id, oExt2.id] })
    const compiled = compileEpisodeTraces([childTpl, ask2, selChild, s2a, e2a, o2a, selExt, sDead, eDead, oDead, sExt1, eExt1, oExt1, sExt2, eExt2, oExt2, selAns, ans], ask2.id, { requireExternalConsumption: true })
    expect(compiled.length).toBe(1)
    expect(compiled[0]?.calls).toEqual([
      { shape: "activity_template", pointer: { template_ref: childId } },
      { shape: "fs_read", pointer: { path: "/vessels/b/package.json" } },
    ])

    // 3. Earlier ephemeral leaf calls [a, b] later covered by run/<childId>:
    //    - [a, b, ref(childId)] collapses to [ref(childId)] -> [] (zero redundant prefix clone)
    //    - [a, b, ref(childId), c] (even when uses cites early a's row id) -> [ref(childId), c]
    const ask3 = mkRow("world_changed", "person", { what: "check a冗余" })
    const selPre = mkRow("selection", "walk", { root: ask3.id, a: "run/ephemeral" })
    const sp1 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cp1", selection_ref: selPre.id, pointer_type: "fs_read", args: { path: "/vessels/a/package.json" } })
    const ep1 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cp1", selection_ref: selPre.id, output: { path: "/vessels/a/package.json" } })
    const op1 = mkRow("fileContent", "walk", { call_id: "cp1", selection_ref: selPre.id, input_refs: [ask3.id] })
    const sp2 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cp2", selection_ref: selPre.id, pointer_type: "fs_read", args: { path: "/vessels/a/src/config.ts" } })
    const ep2 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cp2", selection_ref: selPre.id, output: { path: "/vessels/a/src/config.ts" } })
    const op2 = mkRow("fileContent", "walk", { call_id: "cp2", selection_ref: selPre.id, input_refs: [ask3.id] })
    const selRun3 = mkRow("selection", "walk", { root: ask3.id, a: `run/${childId}` })
    const sr1 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cr1", selection_ref: selRun3.id, pointer_type: "fs_read", args: { path: "/vessels/a/package.json" } })
    const er1 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cr1", selection_ref: selRun3.id, output: { path: "/vessels/a/package.json" } })
    const or1 = mkRow("fileContent", "walk", { call_id: "cr1", selection_ref: selRun3.id, input_refs: [ask3.id] })
    const sr2 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cr2", selection_ref: selRun3.id, pointer_type: "fs_read", args: { path: "/vessels/a/src/config.ts" } })
    const er2 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cr2", selection_ref: selRun3.id, output: { path: "/vessels/a/src/config.ts" } })
    const or2 = mkRow("fileContent", "walk", { call_id: "cr2", selection_ref: selRun3.id, input_refs: [ask3.id] })
    const selAns3 = mkRow("selection", "walk", { root: ask3.id, a: "produce/answer/ch1" })
    const ans3 = mkRow("answer", "described", { selection_ref: selAns3.id, text: "only a", uses: [op1.id, or2.id], input_refs: [ask3.id, op1.id, or2.id] })
    const baseDupRows = [childTpl, ask3, selPre, sp1, ep1, op1, sp2, ep2, op2, selRun3, sr1, er1, or1, sr2, er2, or2]
    expect(compileEpisodeTraces([...baseDupRows, selAns3, ans3], ask3.id, { requireExternalConsumption: true })).toEqual([])

    const selExt3 = mkRow("selection", "walk", { root: ask3.id, a: "run/ephemeral" })
    const sc3 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cc3", selection_ref: selExt3.id, pointer_type: "fs_read", args: { path: "/vessels/c/package.json" } })
    const ec3 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cc3", selection_ref: selExt3.id, output: { path: "/vessels/c/package.json" } })
    const oc3 = mkRow("fileContent", "walk", { call_id: "cc3", selection_ref: selExt3.id, input_refs: [ask3.id] })
    const selAns3b = mkRow("selection", "walk", { root: ask3.id, a: "produce/answer/ch1" })
    const ans3b = mkRow("answer", "described", { selection_ref: selAns3b.id, text: "a and c", uses: [op1.id, oc3.id], input_refs: [ask3.id, op1.id, oc3.id] })
    const compiled3b = compileEpisodeTraces([...baseDupRows, selExt3, sc3, ec3, oc3, selAns3b, ans3b], ask3.id, { requireExternalConsumption: true })
    expect(compiled3b.length).toBe(1)
    expect(compiled3b[0]?.calls).toEqual([
      { shape: "activity_template", pointer: { template_ref: childId } },
      { shape: "fs_read", pointer: { path: "/vessels/c/package.json" } },
    ])
  })

  test("[MUST-FAIL] failed probes (exit_code !== 0 / ok: false) are excluded from backward-slice valHit and output binding", () => {
    let seqN = 600
    const mkRow = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `fp-${++seqN}`, seq: seqN, shape, role, ...extra })
    const ask = mkRow("world_changed", "person", { what: "check health and gitleaks" })
    const sel = mkRow("selection", "walk", { root: ask.id, a: "run/ephemeral" })
    const s0 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c0", selection_ref: sel.id, pointer_type: "target_inspect", args: { target: "http://127.0.0.1:8520/health" } })
    const e0 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c0", selection_ref: sel.id, output: { shape: "targetDescriptor", ok: true } })
    const o0 = mkRow("targetDescriptor", "walk", { call_id: "c0", selection_ref: sel.id, ok: true, input_refs: [ask.id] })
    const sFail = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cFail", selection_ref: sel.id, pointer_type: "cli_observe", args: { target: "gitleaks", args: ["--version"] } })
    const eFail = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cFail", selection_ref: sel.id, output: { shape: "cliObservation", target: "gitleaks", exit_code: 1, ok: false } })
    const oFail = mkRow("cliObservation", "walk", { call_id: "cFail", selection_ref: sel.id, target: "gitleaks", exit_code: 1, ok: false, input_refs: [ask.id] })
    const sOk = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "cOk", selection_ref: sel.id, pointer_type: "cli_observe", args: { target: "gitleaks", args: ["version"] } })
    const eOk = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "cOk", selection_ref: sel.id, output: { shape: "cliObservation", target: "gitleaks", exit_code: 0, ok: true } })
    const oOk = mkRow("cliObservation", "walk", { call_id: "cOk", selection_ref: sel.id, target: "gitleaks", exit_code: 0, ok: true, input_refs: [ask.id] })
    const selAns = mkRow("selection", "walk", { root: ask.id, a: "produce/answer/ch1" })
    const ans = mkRow("answer", "described", { selection_ref: selAns.id, text: "8.18.2", uses: [o0.id, oOk.id], input_refs: [ask.id, o0.id, oOk.id] })
    const out = compileEpisodeTraces([ask, sel, s0, e0, o0, sFail, eFail, oFail, sOk, eOk, oOk, selAns, ans], ask.id)
    expect(out.length).toBe(1)
    expect(out[0]?.calls).toEqual([
      { shape: "target_inspect", pointer: { target: "http://127.0.0.1:8520/health" } },
      { shape: "cli_observe", pointer: { target: "gitleaks", args: ["version"] } },
    ])
  })

  test("[MUST-FAIL] posteriorDriftCheck opens topology:superposed:<inShape>, closes with verified gapObservation once coined, and trace_compile binds projection & inherits child sig.in", async () => {
    const w1: Array<Record<string, unknown>> = []
    const r1 = await posteriorDriftCheck({
      rows: [
        { shape: "activity_template", id: "t-gov-1", seq: 1, role: "walk", sig: { in: ["world_changed"], out: ["recordSummary"] }, calls: [{ shape: "record_summary", pointer: { shape: "rhythm" } }, { shape: "record_summary", pointer: { shape: "credits" } }] },
        { shape: "activity_template", id: "t-arch-1", seq: 2, role: "walk", sig: { in: ["world_changed"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/vessels/horizon-vessel/package.json" } }, { shape: "fs_read", pointer: { path: "/vessels/horizon-vessel/src/config.ts" } }] },
      ],
    }, { write: async (r) => { w1.push(r); return true } })
    expect(r1.topology_count).toBe(1)
    const gapRow = w1.find((x) => x.gap_id === "topology:superposed:world_changed" && x.category === "topology_expansion" && x.walkable === true)
    expect(gapRow).toBeDefined()
    expect((gapRow?.goal_vector as Record<string, unknown>)?.shape_schema).toBe(1)

    // Once a role:"described" shape_schema refines world_changed, posteriorDriftCheck emits verified gapObservation + closes the gap and does not re-open
    const w2: Array<Record<string, unknown>> = []
    const r2 = await posteriorDriftCheck({
      rows: [
        { shape: "activity_template", id: "t-gov-1", seq: 1, role: "walk", sig: { in: ["world_changed"], out: ["recordSummary"] }, calls: [{ shape: "record_summary", pointer: { shape: "rhythm" } }] },
        { shape: "activity_template", id: "t-arch-1", seq: 2, role: "walk", sig: { in: ["world_changed"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/vessels/horizon-vessel/package.json" } }] },
        { shape: "gap", id: "g-sup-1", seq: 10, role: "detector", gap_id: "topology:superposed:world_changed", status: "open", category: "topology_expansion" },
        { shape: "selection", id: "s-coin-1", seq: 11, role: "walk", root: "g-sup-1", a: "produce/shape_schema/open/ch1" },
        { shape: "shape_schema", id: "sch-proj-1", seq: 12, role: "described", selection_ref: "s-coin-1", target: "wc_proj", inputs: ["world_changed"], schema: { type: "object", properties: { dir_1: { type: "string" } } } },
      ],
    }, { write: async (r) => { w2.push(r); return true } })
    expect(r2.topology_count).toBe(0)
    expect(r2.closed).toBe(1)
    expect(w2.some((x) => x.shape === "gapObservation" && x.operational_verified === true && x.verified_selection_ref === "s-coin-1" && x.before === "failed" && x.after === "passed")).toBe(true)
    expect(w2.some((x) => x.gap_id === "topology:superposed:world_changed" && x.status === "closed" && x.closed_reason === "projection_schema_coined")).toBe(true)

    // trace_compile binds {{ sig.in[0].dir_1 }} against wc_proj and inherits child template sig.in:["wc_proj"]
    let sN = 700
    const mkRow = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `tp-${++sN}`, seq: sN, shape, role, ...extra })
    const ask = mkRow("world_changed", "person", { what: "Audit /vessels/horizon-vessel" })
    const projSel = mkRow("selection", "walk", { root: ask.id, a: "produce/wc_proj/ch1" })
    const proj = mkRow("wc_proj", "described", { root: ask.id, selection_ref: projSel.id, dir_1: "/vessels/horizon-vessel", input_refs: [ask.id] })
    const childTpl = mkRow("activity_template", "walk", { sig: { in: ["wc_proj"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "{{ sig.in[0].dir_1 }}/package.json" } }] })
    const runSel = mkRow("selection", "walk", { root: ask.id, a: `run/${childTpl.id}` })
    const hs1 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c1", selection_ref: runSel.id, pointer_type: "fs_read", args: { path: "/vessels/horizon-vessel/package.json" } })
    const he1 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c1", selection_ref: runSel.id, output: { shape: "fileContent", path: "/vessels/horizon-vessel/package.json" } })
    const o1 = mkRow("fileContent", "walk", { call_id: "c1", selection_ref: runSel.id, input_refs: [ask.id] })
    const ephSel = mkRow("selection", "walk", { root: ask.id, a: "run/ephemeral" })
    const hs2 = mkRow("hop", "walk", { phase: "started", kind: "run", call_id: "c2", selection_ref: ephSel.id, pointer_type: "fs_read", args: { path: "/vessels/horizon-vessel/src/config.ts" } })
    const he2 = mkRow("hop", "walk", { phase: "ended", kind: "run", call_id: "c2", selection_ref: ephSel.id, output: { shape: "fileContent", path: "/vessels/horizon-vessel/src/config.ts" } })
    const o2 = mkRow("fileContent", "walk", { call_id: "c2", selection_ref: ephSel.id, input_refs: [ask.id] })
    const ansSel = mkRow("selection", "walk", { root: ask.id, a: "produce/answer/ch1" })
    const ans = mkRow("answer", "described", { selection_ref: ansSel.id, text: "done", uses: [o1.id, o2.id], input_refs: [ask.id, o1.id, o2.id] })
    const compiled = compileEpisodeTraces([ask, projSel, proj, childTpl, runSel, hs1, he1, o1, ephSel, hs2, he2, o2, ansSel, ans], ask.id)
    expect(compiled.length).toBe(1)
    expect(compiled[0]?.sig.in).toEqual(["wc_proj"])
    expect(compiled[0]?.calls).toEqual([
      { shape: "activity_template", pointer: { template_ref: childTpl.id } },
      { shape: "fs_read", pointer: { path: "{{ sig.in[0].dir_1 }}/src/config.ts" } },
    ])
  })

  test("[MUST-FAIL] offer_at:2 withholds 1-off vessel paths and opens/closes topology:axis, multi-instance slices without sig.where, and canonical-echo fallback binds aliased paths", async () => {
    let sN = 900
    const mk = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `ax-${++sN}`, seq: sN, shape, role, ...extra })

    // 1. Two settled episodes with skeleton fs_read->fs_read on different vessels: offer_at:2 writes 0 templates and drift opens topology:axis:world_changed:fs_read->fs_read
    const mkVesselEp = (tag: string, dir: string) => {
      const ask = mk("world_changed", "person", { what: `Inspect ${dir}` })
      const sel = mk("selection", "walk", { root: ask.id, a: "run/ephemeral" })
      const h1s = mk("hop", "walk", { phase: "started", kind: "run", call_id: `${tag}-1`, selection_ref: sel.id, pointer_type: "fs_read", args: { path: `${dir}/package.json` } })
      const h1e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: `${tag}-1`, selection_ref: sel.id, output: { shape: "fileContent", path: `${dir}/package.json` } })
      const h2s = mk("hop", "walk", { phase: "started", kind: "run", call_id: `${tag}-2`, selection_ref: sel.id, pointer_type: "fs_read", args: { path: `${dir}/src/config.ts` } })
      const h2e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: `${tag}-2`, selection_ref: sel.id, output: { shape: "fileContent", path: `${dir}/src/config.ts` } })
      const ans = mk("answer", "described", { root: ask.id, text: "done", input_refs: [ask.id] })
      const out = mk("outcome", "person", { r: 1, input_refs: [ans.id] })
      return [ask, sel, h1s, h1e, h2s, h2e, ans, out]
    }
    const epA = mkVesselEp("a", "/vessels/horizon-vessel")
    const epB = mkVesselEp("b", "/vessels/concept-db")
    const axisPool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...epA, ...epB]
    const tcAxis = await traceCompile({ selection_ref: "sel-tc-axis", rows: axisPool }, { write: async () => true })
    expect(tcAxis.written).toBe(0)

    const wAx: Array<Record<string, unknown>> = []
    const rAx = await posteriorDriftCheck({ rows: axisPool }, { write: async (row) => { wAx.push(row); return true } })
    expect(rAx.topology_count).toBe(1)
    expect(wAx.some((x) => x.gap_id === "topology:axis:world_changed:fs_read->fs_read" && x.category === "topology_expansion" && x.walkable === true)).toBe(true)

    // Once a described shape_schema refines world_changed after the gap opened, drift emits verified gapObservation and closes topology:axis
    const gAx = mk("gap", "detector", { gap_id: "topology:axis:world_changed:fs_read->fs_read", status: "open", category: "topology_expansion" })
    const sCoin = mk("selection", "walk", { root: gAx.id, a: "produce/shape_schema/open/ch1" })
    const schAx = mk("shape_schema", "described", { selection_ref: sCoin.id, target: "vessel_target", inputs: ["world_changed"], schema: { type: "object", properties: { dir: { type: "string" } } } })
    const wAxClose: Array<Record<string, unknown>> = []
    const rAxClose = await posteriorDriftCheck({ rows: [...axisPool, gAx, sCoin, schAx] }, { write: async (row) => { wAxClose.push(row); return true } })
    expect(rAxClose.topology_count).toBe(0)
    expect(rAxClose.closed).toBe(1)
    expect(wAxClose.some((x) => x.shape === "gapObservation" && x.operational_verified === true && x.verified_selection_ref === sCoin.id)).toBe(true)
    expect(wAxClose.some((x) => x.gap_id === "topology:axis:world_changed:fs_read->fs_read" && x.status === "closed")).toBe(true)

    // 2. Multi-instance 2-vessel trace slices into 1 clean 2-step template WITHOUT sig.where, and canonical-echo binds aliased repos/... path via step.out.path
    const askMulti = mk("world_changed", "person", { what: "Compare /vessels/horizon-vessel and /vessels/human-surface-vessel" })
    const sProj = mk("selection", "walk", { root: askMulti.id, a: "produce/vessel_target/ch1" })
    const pA = mk("vessel_target", "described", { root: askMulti.id, selection_ref: sProj.id, dir: "/vessels/horizon-vessel", input_refs: [askMulti.id] })
    const pB = mk("vessel_target", "described", { root: askMulti.id, selection_ref: sProj.id, dir: "/vessels/human-surface-vessel", input_refs: [askMulti.id] })
    const sM = mk("selection", "walk", { root: askMulti.id, a: "run/ephemeral" })
    const mh = (cid: string, rawPath: string, canonPath: string) => [
      mk("hop", "walk", { phase: "started", kind: "run", call_id: cid, selection_ref: sM.id, pointer_type: "fs_read", args: { path: rawPath } }),
      mk("hop", "walk", { phase: "ended", kind: "run", call_id: cid, selection_ref: sM.id, output: { shape: "fileContent", path: canonPath } }),
    ]
    const multiPool = [
      askMulti, sProj, pA, pB, sM,
      ...mh("m1", "repos/horizon-vessel/package.json", "/vessels/horizon-vessel/package.json"),
      ...mh("m2", "repos/horizon-vessel/src/config.ts", "/vessels/horizon-vessel/src/config.ts"),
      ...mh("m3", "/vessels/human-surface-vessel/package.json", "/vessels/human-surface-vessel/package.json"),
      ...mh("m4", "/vessels/human-surface-vessel/src/config.ts", "/vessels/human-surface-vessel/src/config.ts"),
    ]
    const multiCompiled = compileEpisodeTraces(multiPool, askMulti.id)
    expect(multiCompiled.length).toBe(1)
    expect(multiCompiled[0]?.sig).toEqual({ in: ["vessel_target"], out: ["fileContent"] })
    expect(multiCompiled[0]?.calls).toEqual([
      { shape: "fs_read", pointer: { path: "{{ sig.in[0].dir }}/package.json" } },
      { shape: "fs_read", pointer: { path: "{{ sig.in[0].dir }}/src/config.ts" } },
    ])

    // 3. Parameterless T_gov compiles cleanly even when a world_changed projection schema exists
    const projSchema = mk("shape_schema", "described", { target: "vessel_target", inputs: ["world_changed"] })
    const askGov = mk("world_changed", "person", { what: "Check active rhythm and credits" })
    const sGov = mk("selection", "walk", { root: askGov.id, a: "run/ephemeral" })
    const g1s = mk("hop", "walk", { phase: "started", kind: "run", call_id: "g1", selection_ref: sGov.id, pointer_type: "record_read", args: { shape: "rhythm" } })
    const g1e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: "g1", selection_ref: sGov.id, output: { shape: "recordReadResult" } })
    const g2s = mk("hop", "walk", { phase: "started", kind: "run", call_id: "g2", selection_ref: sGov.id, pointer_type: "record_read", args: { shape: "credits" } })
    const g2e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: "g2", selection_ref: sGov.id, output: { shape: "recordReadResult" } })
    const govCompiled = compileEpisodeTraces([projSchema, askGov, sGov, g1s, g1e, g2s, g2e], askGov.id)
    expect(govCompiled.length).toBe(1)
    expect(govCompiled[0]?.sig).toEqual({ in: ["world_changed"], out: ["recordReadResult"] })

    // 4. posteriorDriftCheck fires conflict-<id> on a bimodal template
    const wBi: Array<Record<string, unknown>> = []
    const tBimodal = mk("activity_template", "walk", { id: "tpl-bimodal-1234", sig: { in: ["vessel_target"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "{{ sig.in[0].dir }}/package.json" } }], own_stats: { n: 4, alpha: 3, beta: 3, from: "cell" } })
    const rBi = await posteriorDriftCheck({ rows: [projSchema, tBimodal] }, { write: async (row) => { wBi.push(row); return true } })
    expect(rBi.topology_count).toBe(1)
    expect(wBi.some((x) => x.gap_id === "topology:superposed:world_changed:conflict-tpl-bimo")).toBe(true)

    // 5. Key-order-invariant canonicalKey unifies swapped JSON key order under offer_at:2 and does not open a false topology:axis gap
    const mkGovKeyOrderEp = (tag: string, swap: boolean) => {
      const ask = mk("world_changed", "person", { what: `Check governance ${tag}` })
      const sel = mk("selection", "walk", { root: ask.id, a: "run/ephemeral" })
      const a1 = swap ? { shape: "rhythm", limit: 200 } : { limit: 200, shape: "rhythm" }
      const a2 = swap ? { shape: "credits", limit: 200 } : { limit: 200, shape: "credits" }
      const h1s = mk("hop", "walk", { phase: "started", kind: "run", call_id: `${tag}-1`, selection_ref: sel.id, pointer_type: "record_read", args: a1 })
      const h1e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: `${tag}-1`, selection_ref: sel.id, output: { shape: "recordReadResult" } })
      const h2s = mk("hop", "walk", { phase: "started", kind: "run", call_id: `${tag}-2`, selection_ref: sel.id, pointer_type: "record_read", args: a2 })
      const h2e = mk("hop", "walk", { phase: "ended", kind: "run", call_id: `${tag}-2`, selection_ref: sel.id, output: { shape: "recordReadResult" } })
      const ans = mk("answer", "described", { root: ask.id, text: "ok", input_refs: [ask.id] })
      const out = mk("outcome", "person", { r: 1, input_refs: [ans.id] })
      return [ask, sel, h1s, h1e, h2s, h2e, ans, out]
    }
    const koPool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...mkGovKeyOrderEp("ko1", false), ...mkGovKeyOrderEp("ko2", true)]
    const koWritten: Array<Record<string, unknown>> = []
    const koTc = await traceCompile({ selection_ref: "sel-tc-ko", rows: koPool }, { write: async (r) => { koWritten.push(r); return true } })
    expect(koTc.written).toBe(1)
    expect(koWritten.length).toBe(1)
    const koDriftW: Array<Record<string, unknown>> = []
    const koDrift = await posteriorDriftCheck({ rows: koPool }, { write: async (r) => { koDriftW.push(r); return true } })
    expect(koDrift.topology_count).toBe(0)
    expect(koDriftW.some((x) => String(x.gap_id ?? "").startsWith("topology:axis:world_changed:record_read"))).toBe(false)
  })

  test("[MUST-FAIL] maximal sub-chain extraction earns shared [A, B] across A->B->C and A->B->D, suppresses redundant sub-slices on identical A->B->C, folds existing T_AB via template_ref, and emits contrastive drift gaps", async () => {
    let sN = 1200
    const mk = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ id: `sc-${++sN}`, seq: sN, shape, role, ...extra })
    const mkChainEp = (tag: string, what: string, calls: Array<{ shape: string; args: Record<string, unknown>; outShape: string }>) => {
      const ask = mk("world_changed", "person", { what })
      const rows: TraceRow[] = [ask]
      const outIds: string[] = []
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!
        const sel = mk("selection", "walk", { root: ask.id, a: `call/${c.shape}` })
        const cid = `${tag}-${i}`
        const hs = mk("hop", "walk", { phase: "started", kind: "call", call_id: cid, selection_ref: sel.id, pointer_type: c.shape, args: c.args })
        const he = mk("hop", "walk", { phase: "ended", kind: "call", call_id: cid, selection_ref: sel.id, output: { shape: c.outShape } })
        const ansRow = mk(c.outShape, "walk", { call_id: cid, selection_ref: sel.id, input_refs: [ask.id] })
        rows.push(sel, hs, he, ansRow)
        outIds.push(ansRow.id)
      }
      const ans = mk("answer", "described", { root: ask.id, text: "ok", uses: outIds, input_refs: [ask.id, ...outIds] })
      const out = mk("outcome", "person", { r: 1, input_refs: [ans.id] })
      rows.push(ans, out)
      return rows
    }

    // 1. Episode 1 (A -> B -> C) + Episode 2 (A -> B -> D) under offer_at: 2 earns shared [A, B]
    const ep1 = mkChainEp("d1", "Purpose 1", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "gap" }, outShape: "recordSummary" },
    ])
    const ep2 = mkChainEp("d2", "Purpose 2", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "arm" }, outShape: "recordSummary" },
    ])
    const divPool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...ep1, ...ep2]
    const divWritten: Array<Record<string, unknown>> = []
    const divRes = await traceCompile({ selection_ref: "sel-tc-div", rows: divPool }, { write: async (r) => { divWritten.push(r); return true } })
    expect(divRes.written).toBe(1)
    expect((divWritten[0]!.calls as Array<{ shape: string }>).map((c) => c.shape)).toEqual(["record_read", "record_read"])

    // 2. Identical 3-step A -> B -> C twice emits ONLY [A, B, C] (no redundant [A, B] or [B, C])
    const ep3 = mkChainEp("same1", "Same 1", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "gap" }, outShape: "recordSummary" },
    ])
    const ep4 = mkChainEp("same2", "Same 2", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "gap" }, outShape: "recordSummary" },
    ])
    const samePool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...ep3, ...ep4]
    const sameWritten: Array<Record<string, unknown>> = []
    const sameRes = await traceCompile({ selection_ref: "sel-tc-same", rows: samePool }, { write: async (r) => { sameWritten.push(r); return true } })
    expect(sameRes.written).toBe(1)
    expect((sameWritten[0]!.calls as Array<{ shape: string }>).length).toBe(3)

    // 3. Existing T_AB in pool folds into { shape: "activity_template", pointer: { template_ref: T_AB.id } } when compiling A -> B -> E
    const tAB = mk("activity_template", "walk", {
      sig: { in: ["world_changed"], out: ["recordReadResult"] },
      calls: [
        { shape: "record_read", pointer: { shape: "rhythm" } },
        { shape: "record_read", pointer: { shape: "credits" } },
      ],
    })
    const epFold1 = mkChainEp("f1", "Compose 1", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "arm" }, outShape: "recordSummary" },
    ])
    const epFold2 = mkChainEp("f2", "Compose 2", [
      { shape: "record_read", args: { shape: "rhythm" }, outShape: "recordReadResult" },
      { shape: "record_read", args: { shape: "credits" }, outShape: "recordReadResult" },
      { shape: "record_summary", args: { shape: "arm" }, outShape: "recordSummary" },
    ])
    const foldPool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), tAB, ...epFold1, ...epFold2]
    const foldWritten: Array<Record<string, unknown>> = []
    const foldRes = await traceCompile({ selection_ref: "sel-tc-fold", rows: foldPool }, { write: async (r) => { foldWritten.push(r); return true } })
    expect(foldRes.written).toBe(1)
    expect(foldWritten[0]!.calls).toEqual([
      { shape: "activity_template", pointer: { template_ref: tAB.id } },
      { shape: "record_summary", pointer: { shape: "arm" } },
    ])

    // 4. Contrastive drift attaches contrast.{positive, negative} on sub-chain axis gaps and opens conflict-schema-* on bimodal coined shape_schema
    const epAx1 = mkChainEp("ax1", "Check service alpha", [
      { shape: "fs_read", args: { path: "/svc/alpha/package.json" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/alpha/src/config.ts" }, outShape: "fileContent" },
      { shape: "record_summary", args: { shape: "gap" }, outShape: "recordSummary" },
    ])
    const epAx2 = mkChainEp("ax2", "Check service beta", [
      { shape: "fs_read", args: { path: "/svc/beta/package.json" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/beta/src/config.ts" }, outShape: "fileContent" },
      { shape: "record_read", args: { shape: "arm" }, outShape: "recordReadResult" },
    ])
    const driftRows = [...epAx1, ...epAx2, ...ep1]
    const driftWritten: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: driftRows }, { write: async (r) => { driftWritten.push(r); return true } })
    const axGap = driftWritten.find((g) => g.gap_id === "topology:axis:world_changed:fs_read->fs_read") as Record<string, any> | undefined
    expect(axGap).toBeDefined()
    expect(axGap?.contrast?.positive?.length).toBe(2)
    expect(axGap?.contrast?.positive?.[0]?.varying_tokens).toEqual(["alpha"])
    expect(axGap?.contrast?.positive?.[1]?.varying_tokens).toEqual(["beta"])
    expect(axGap?.contrast?.negative?.length).toBeGreaterThanOrEqual(1)

    // Coining a schema on an unrelated axis (record_read->record_read) must NOT suppress fs_read->fs_read
    const gOther = mk("gap", "detector", { gap_id: "topology:axis:world_changed:record_read->record_read", status: "open", category: "topology_expansion" })
    const sOther = mk("selection", "walk", { root: gOther.id, a: "produce/shape_schema/open/ch1" })
    const schOther = mk("shape_schema", "described", { selection_ref: sOther.id, target: "owner_cfg", inputs: ["world_changed"], schema: { type: "object", properties: { k: { type: "string" } } } })
    const gOtherClosed = mk("gap", "detector", { gap_id: "topology:axis:world_changed:record_read->record_read", status: "closed", category: "topology_expansion" })
    const driftOther: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [...driftRows, gOther, sOther, schOther, gOtherClosed] }, { write: async (r) => { driftOther.push(r); return true } })
    expect(driftOther.some((g) => g.gap_id === "topology:axis:world_changed:fs_read->fs_read" && g.status === "open")).toBe(true)

    // Closing fs_read->fs_read ALSO suppresses super-skeleton fs_read->fs_read->fs_read on pre-schema episodes
    const epFs3a = mkChainEp("fs3a", "Check alpha service", [
      { shape: "fs_read", args: { path: "/svc/alpha/package.json" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/alpha/src/index.ts" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/alpha/src/config.ts" }, outShape: "fileContent" },
    ])
    const epFs3b = mkChainEp("fs3b", "Check beta service", [
      { shape: "fs_read", args: { path: "/svc/beta/package.json" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/beta/src/index.ts" }, outShape: "fileContent" },
      { shape: "fs_read", args: { path: "/svc/beta/src/config.ts" }, outShape: "fileContent" },
    ])
    const gFs2Closed = mk("gap", "detector", { gap_id: "topology:axis:world_changed:fs_read->fs_read", status: "closed", category: "topology_expansion" })
    const noSuperWritten: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [...epFs3a, ...epFs3b, gFs2Closed] }, { write: async (r) => { noSuperWritten.push(r); return true } })
    expect(noSuperWritten.some((g) => String(g.gap_id ?? "").startsWith("topology:axis:world_changed:fs_read"))).toBe(false)

    // Already-parameterized sub-chains consuming a coined projection shape must NOT re-open duplicate topology:axis gaps
    const epParam = (unit: string, secondFile: string) => {
      const ask = mk("world_changed", "person", { what: `Inspect ${unit} station` })
      const sInt = mk("selection", "walk", { root: ask.id, a: "produce/interpolate/world_changed/ch1" })
      const coord = mk("station_coord", "described", { root: ask.id, selection_ref: sInt.id, unit, input_refs: [ask.id] })
      const s1 = mk("selection", "walk", { root: ask.id, a: "call/fs_read" })
      const h1s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `p1-${unit}`, pointer_type: "fs_read", selection_ref: s1.id, args: { path: `stations/${unit}-station/package.json` } })
      const o1 = mk("fileContent", "walk", { root: ask.id, selection_ref: s1.id, call_id: `p1-${unit}`, input_refs: [ask.id] })
      const h1e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `p1-${unit}`, selection_ref: s1.id, output: o1 })
      const s2 = mk("selection", "walk", { root: ask.id, a: "call/fs_read" })
      const h2s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `p2-${unit}`, pointer_type: "fs_read", selection_ref: s2.id, args: { path: `stations/${unit}-station/${secondFile}` } })
      const o2 = mk("fileContent", "walk", { root: ask.id, selection_ref: s2.id, call_id: `p2-${unit}`, input_refs: [ask.id] })
      const h2e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `p2-${unit}`, selection_ref: s2.id, output: o2 })
      const ans = mk("answer", "described", { root: ask.id, text: "ok", uses: [o1.id, o2.id], input_refs: [ask.id, o1.id, o2.id] })
      const ok = mk("outcome", "person", { r: 1, input_refs: [ask.id, ans.id] })
      return [ask, sInt, coord, s1, h1s, o1, h1e, s2, h2s, o2, h2e, ans, ok]
    }
    const noDupWritten: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [...epParam("alpha", "index.ts"), ...epParam("bravo", "config.ts")] }, { write: async (r) => { noDupWritten.push(r); return true } })
    expect(noDupWritten.some((g) => String(g.gap_id ?? "").startsWith("topology:axis:world_changed:fs_read"))).toBe(false)

    const bimodalSch = mk("shape_schema", "described", {
      target: "broad_coord",
      inputs: ["world_changed"],
      schema: { type: "object", properties: { coord: { type: "string" } } },
      own_stats: { n: 5, alpha: 3, beta: 4, from: "cell" },
    })
    const biSchWritten: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [bimodalSch] }, { write: async (r) => { biSchWritten.push(r); return true } })
    expect(biSchWritten.some((g) => g.gap_id === "topology:superposed:world_changed:conflict-schema-broad_coord" && String(g.summary).includes('supersedes: "broad_coord"'))).toBe(true)
  })

  test("[MUST-FAIL] applyTok binds hyphen-delimited coordinate tokens (val.length >= 4) across episodes", async () => {
    let s = 0
    const mk = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ shape, role, id: `hy-${++s}`, seq: s, ...extra })
    const mkEp = (unit: string) => {
      const w = mk("world_changed", "person", { what: `Inspect ${unit} station` })
      const sInt = mk("selection", "walk", { root: w.id, a: "produce/interpolate/world_changed/ch1" })
      const coord = mk("station_prep", "described", { root: w.id, selection_ref: sInt.id, unit, input_refs: [w.id] })
      const s1 = mk("selection", "walk", { root: w.id, a: "call/fs_read" })
      const h1s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `c1-${unit}`, pointer_type: "fs_read", selection_ref: s1.id, args: { path: `stations/${unit}-station/spec` } })
      const out1 = mk("fileContent", "walk", { root: w.id, selection_ref: s1.id, call_id: `c1-${unit}`, input_refs: [w.id] })
      const h1e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `c1-${unit}`, selection_ref: s1.id, output: out1 })
      const s2 = mk("selection", "walk", { root: w.id, a: "call/fs_read" })
      const h2s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `c2-${unit}`, pointer_type: "fs_read", selection_ref: s2.id, args: { path: `stations/${unit}-station/config` } })
      const out2 = mk("fileContent", "walk", { root: w.id, selection_ref: s2.id, call_id: `c2-${unit}`, input_refs: [w.id] })
      const h2e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `c2-${unit}`, selection_ref: s2.id, output: out2 })
      const sAns = mk("selection", "walk", { root: w.id, a: "produce/answer/ch1" })
      const ans = mk("answer", "described", { root: w.id, selection_ref: sAns.id, text: "ok", uses: [out1.id, out2.id], input_refs: [w.id, out1.id, out2.id] })
      const ok = mk("outcome", "person", { r: 1, input_refs: [w.id, ans.id] })
      return [w, sInt, coord, s1, h1s, out1, h1e, s2, h2s, out2, h2e, sAns, ans, ok]
    }
    const pool = [
      mk("stability", "records", { keeps_up: true }),
      mk("credits", "owner", { target: "activity_template", offer_at: 2 }),
      ...mkEp("alpha"),
      ...mkEp("bravo"),
    ]
    const minted: Array<Record<string, unknown>> = []
    const res = await traceCompile({ selection_ref: "sel-tc-hy", rows: pool }, { write: async (r) => { minted.push(r); return true } })
    expect(res.written).toBe(1)
    expect(minted[0]?.sig).toEqual({ in: ["station_prep"], out: ["fileContent"] })
    expect(minted[0]?.calls).toEqual([
      { shape: "fs_read", pointer: { path: "stations/{{ sig.in[0].unit }}-station/spec" } },
      { shape: "fs_read", pointer: { path: "stations/{{ sig.in[0].unit }}-station/config" } },
    ])
  })

  test("[MUST-FAIL] exploration-to-1-step distillation opens topology:axis on pruned 1-call traces, compiles parameterized 1-call template, binds 1-level nested fields, and rejects constant 1-call templates", async () => {
    let s = 2000
    const mk = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ shape, role, id: `d1-${++s}`, seq: s, ...extra })

    // 1. Pre-schema Episodes 1 & 2: find / (unconsumed) + cat /workspace/observations/seismic/<id>/event.json (consumed)
    const mkExploreEp = (eid: string) => {
      const w = mk("world_changed", "person", { what: `Seismic event ${eid} arrived — report telemetry.` })
      const sel1 = mk("selection", "walk", { root: w.id, a: "call/bounded_shell" })
      const h1s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `f-${eid}`, selection_ref: sel1.id, pointer_type: "bounded_shell", args: { command: `find / -name "*${eid}*" 2>/dev/null` } })
      const o1 = mk("shellOutput", "walk", { root: w.id, selection_ref: sel1.id, call_id: `f-${eid}`, stdout: `/workspace/observations/seismic/${eid}/event.json\n`, exit_code: 0, input_refs: [w.id] })
      const h1e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `f-${eid}`, selection_ref: sel1.id, output: o1 })
      const sel2 = mk("selection", "walk", { root: w.id, a: "call/bounded_shell" })
      const h2s = mk("hop", "walk", { phase: "started", kind: "call", call_id: `c-${eid}`, selection_ref: sel2.id, pointer_type: "bounded_shell", args: { command: `cat /workspace/observations/seismic/${eid}/event.json` } })
      const o2 = mk("shellOutput", "walk", { root: w.id, selection_ref: sel2.id, call_id: `c-${eid}`, stdout: `{"mag":2.1}\n`, exit_code: 0, input_refs: [w.id] })
      const h2e = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `c-${eid}`, selection_ref: sel2.id, output: o2 })
      const sAns = mk("selection", "walk", { root: w.id, a: "produce/answer/ch1" })
      const ans = mk("answer", "described", { root: w.id, selection_ref: sAns.id, text: "mag 2.1", uses: [o2.id], input_refs: [w.id, o2.id] })
      const ok = mk("outcome", "person", { r: 1, input_refs: [w.id, ans.id] })
      return [w, sel1, h1s, o1, h1e, sel2, h2s, o2, h2e, sAns, ans, ok]
    }
    const ep1 = mkExploreEp("nc75475671")
    const ep2 = mkExploreEp("nc75475666")
    const prePool = [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...ep1, ...ep2]

    // Pre-schema: traceCompile must write 0 unparameterized 1-call templates
    const tcPre = await traceCompile({ selection_ref: "sel-tc-pre", rows: prePool }, { write: async () => true })
    expect(tcPre.written).toBe(0)

    // Pre-schema: posteriorDriftCheck opens topology:axis:world_changed:bounded_shell with varying_tokens
    const driftW: Array<Record<string, unknown>> = []
    const drPre = await posteriorDriftCheck({ rows: prePool }, { write: async (r) => { driftW.push(r); return true } })
    expect(drPre.topology_count).toBe(1)
    const axGap = driftW.find((g) => g.gap_id === "topology:axis:world_changed:bounded_shell") as Record<string, any> | undefined
    expect(axGap).toBeDefined()
    expect(axGap?.contrast?.positive?.map((p: any) => p.varying_tokens)).toEqual([["nc75475671"], ["nc75475666"]])

    // 2. Coin seismic_coord { event_id } -> closes topology:axis
    const gAx = mk("gap", "detector", { gap_id: "topology:axis:world_changed:bounded_shell", status: "open", category: "topology_expansion" })
    const sCoin = mk("selection", "walk", { root: gAx.id, a: "produce/shape_schema/open/ch1" })
    const sch = mk("shape_schema", "described", { selection_ref: sCoin.id, target: "seismic_coord", inputs: ["world_changed"], schema: { type: "object", properties: { event_id: { type: "string" } } } })
    const closeW: Array<Record<string, unknown>> = []
    const drClose = await posteriorDriftCheck({ rows: [...prePool, gAx, sCoin, sch] }, { write: async (r) => { closeW.push(r); return true } })
    expect(drClose.closed).toBe(1)
    expect(closeW.some((r) => r.gap_id === "topology:axis:world_changed:bounded_shell" && r.status === "closed")).toBe(true)

    // 3. Post-schema Episodes 3 (find+cat sliced to cat) & 4 (direct 1-step cat) -> traceCompile mints 1-call parameterized template
    const mkPostEp = (eid: string, withFind: boolean) => {
      const w = mk("world_changed", "person", { what: `Seismic event ${eid} arrived.` })
      const sInt = mk("selection", "walk", { root: w.id, a: "produce/interpolate/world_changed/ch1" })
      const coord = mk("seismic_coord", "described", { root: w.id, selection_ref: sInt.id, event_id: eid, input_refs: [w.id] })
      const rows: TraceRow[] = [w, sInt, coord]
      if (withFind) {
        const selF = mk("selection", "walk", { root: w.id, a: "call/bounded_shell" })
        const hFs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `pf-${eid}`, selection_ref: selF.id, pointer_type: "bounded_shell", args: { command: `find / -name "*${eid}*"` } })
        const oF = mk("shellOutput", "walk", { root: w.id, selection_ref: selF.id, call_id: `pf-${eid}`, stdout: `/workspace/observations/seismic/${eid}/event.json\n`, exit_code: 0, input_refs: [w.id] })
        const hFe = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `pf-${eid}`, selection_ref: selF.id, output: oF })
        rows.push(selF, hFs, oF, hFe)
      }
      const selC = mk("selection", "walk", { root: w.id, a: "call/bounded_shell" })
      const hCs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `pc-${eid}`, selection_ref: selC.id, pointer_type: "bounded_shell", args: { command: `cat /workspace/observations/seismic/${eid}/event.json` } })
      const oC = mk("shellOutput", "walk", { root: w.id, selection_ref: selC.id, call_id: `pc-${eid}`, stdout: `{"mag":1.9}\n`, exit_code: 0, input_refs: [w.id] })
      const hCe = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `pc-${eid}`, selection_ref: selC.id, output: oC })
      const sAns = mk("selection", "walk", { root: w.id, a: "produce/answer/ch1" })
      const ans = mk("answer", "described", { root: w.id, selection_ref: sAns.id, text: "mag 1.9", uses: [oC.id], input_refs: [w.id, oC.id] })
      const ok = mk("outcome", "person", { r: 1, input_refs: [w.id, ans.id] })
      rows.push(selC, hCs, oC, hCe, sAns, ans, ok)
      return rows
    }
    const postMinted: Array<Record<string, unknown>> = []
    const tcPost = await traceCompile({
      selection_ref: "sel-tc-post",
      rows: [...prePool, gAx, sCoin, sch, ...mkPostEp("nc75475661", true), ...mkPostEp("nc75475651", false)],
    }, { write: async (r) => { postMinted.push(r); return true } })
    expect(tcPost.written).toBe(1)
    expect(postMinted[0]?.sig).toEqual({ in: ["seismic_coord"], out: ["shellOutput"] })
    expect(postMinted[0]?.calls).toEqual([
      { shape: "bounded_shell", pointer: { command: "cat /workspace/observations/seismic/{{ sig.in[0].event_id }}/event.json" } },
    ])

    // 4. Structured gap episodes with nested observed.pending_event_id bind {{ sig.in[0].observed.pending_event_id }} directly
    const mkGapEp = (eid: string) => {
      const g = mk("gap", "detector", { gap_id: "horizon:drift:stream_status", status: "open", observed: { status: "degraded", pending_event_id: eid } })
      const sel = mk("selection", "walk", { root: g.id, a: "call/fs_read" })
      const hs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `gr-${eid}`, selection_ref: sel.id, pointer_type: "fs_read", args: { path: `/workspace/observations/seismic/${eid}/station.json` } })
      const o = mk("fileContent", "walk", { root: g.id, selection_ref: sel.id, call_id: `gr-${eid}`, content: "{}", input_refs: [g.id] })
      const he = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `gr-${eid}`, selection_ref: sel.id, output: o })
      const obs = mk("gapObservation", "detector", { gap_id: "horizon:drift:stream_status", operational_verified: true, verified_selection_ref: sel.id, before: "failed", after: "passed", input_refs: [g.id, sel.id] })
      const gc = mk("gap", "detector", { gap_id: "horizon:drift:stream_status", status: "closed", closed_reason: "external_state_reconciled" })
      return [g, sel, hs, o, he, obs, gc]
    }
    const gapMinted: Array<Record<string, unknown>> = []
    const tcGap = await traceCompile({
      selection_ref: "sel-tc-gap",
      rows: [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...mkGapEp("us6000uh5u"), ...mkGapEp("aka2026yhzrjq")],
    }, { write: async (r) => { gapMinted.push(r); return true } })
    expect(tcGap.written).toBe(1)
    expect(gapMinted[0]?.sig).toEqual({ in: ["gap"], out: ["fileContent"] })
    expect(gapMinted[0]?.calls).toEqual([
      { shape: "fs_read", pointer: { path: "/workspace/observations/seismic/{{ sig.in[0].observed.pending_event_id }}/station.json" } },
    ])

    // 5. Multi-step gap episodes (hasUsesSink=false: exploratory find + parameterized fs_read + diverging literal curl) distill shared 1-call fs_read template
    const mkMultiGapEp = (eid: string, net: string, rms: number) => {
      const g = mk("gap", "detector", { gap_id: "horizon:drift:stream_multi", status: "open", observed: { status: "degraded", pending_event_id: eid } })
      const sFind = mk("selection", "walk", { root: g.id, a: "call/bounded_shell" })
      const hFs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `gf-${eid}`, selection_ref: sFind.id, pointer_type: "bounded_shell", args: { command: `find /workspace -name "*${eid}*"` } })
      const oF = mk("shellOutput", "walk", { root: g.id, selection_ref: sFind.id, call_id: `gf-${eid}`, stdout: `/workspace/observations/seismic/${eid}/station.json\n`, input_refs: [g.id] })
      const hFe = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `gf-${eid}`, selection_ref: sFind.id, output: oF })
      const sRead = mk("selection", "walk", { root: g.id, a: "call/fs_read" })
      const hRs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `gr2-${eid}`, selection_ref: sRead.id, pointer_type: "fs_read", args: { path: `/workspace/observations/seismic/${eid}/station.json` } })
      const oR = mk("fileContent", "walk", { root: g.id, selection_ref: sRead.id, call_id: `gr2-${eid}`, content: `{"network":"${net}","rms_residual":${rms}}`, input_refs: [g.id] })
      const hRe = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `gr2-${eid}`, selection_ref: sRead.id, output: oR })
      const sPost = mk("selection", "walk", { root: g.id, a: "call/bounded_shell" })
      const hPs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `gp-${eid}`, selection_ref: sPost.id, pointer_type: "bounded_shell", args: { command: `curl -sS -X POST -d '{"event_id":"${eid}","network":"${net}","rms_residual":${rms}}' http://127.0.0.1:9410/reconcile` } })
      const oP = mk("shellOutput", "walk", { root: g.id, selection_ref: sPost.id, call_id: `gp-${eid}`, stdout: `{"ok":true}`, input_refs: [g.id] })
      const hPe = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `gp-${eid}`, selection_ref: sPost.id, output: oP })
      const obs = mk("gapObservation", "detector", { gap_id: "horizon:drift:stream_multi", operational_verified: true, verified_selection_ref: sPost.id, before: "failed", after: "passed", input_refs: [g.id, sPost.id] })
      const gc = mk("gap", "detector", { gap_id: "horizon:drift:stream_multi", status: "closed", closed_reason: "external_state_reconciled" })
      return [g, sFind, hFs, oF, hFe, sRead, hRs, oR, hRe, sPost, hPs, oP, hPe, obs, gc]
    }
    const multiGapMinted: Array<Record<string, unknown>> = []
    const tcMultiGap = await traceCompile({
      selection_ref: "sel-tc-mgap",
      rows: [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...mkMultiGapEp("ci41587616", "ci", 0.15), ...mkMultiGapEp("aka2026yijwjs", "ak", 0.5)],
    }, { write: async (r) => { multiGapMinted.push(r); return true } })
    expect(tcMultiGap.written).toBeGreaterThanOrEqual(1)
    expect(multiGapMinted.some((t) => JSON.stringify(t.calls) === JSON.stringify([
      { shape: "fs_read", pointer: { path: "/workspace/observations/seismic/{{ sig.in[0].observed.pending_event_id }}/station.json" } },
    ]))).toBe(true)

    // 6. Constant unparameterized 1-call episodes still mint 0 templates
    const mkConstEp = (tag: string) => {
      const w = mk("world_changed", "person", { what: `Check rhythm ${tag}` })
      const sel = mk("selection", "walk", { root: w.id, a: "call/record_read" })
      const hs = mk("hop", "walk", { phase: "started", kind: "call", call_id: `k-${tag}`, selection_ref: sel.id, pointer_type: "record_read", args: { shape: "rhythm" } })
      const o = mk("recordReadResult", "walk", { root: w.id, selection_ref: sel.id, call_id: `k-${tag}`, input_refs: [w.id] })
      const he = mk("hop", "walk", { phase: "ended", kind: "call", call_id: `k-${tag}`, selection_ref: sel.id, output: o })
      const ans = mk("answer", "described", { root: w.id, text: "ok", uses: [o.id], input_refs: [w.id, o.id] })
      const ok = mk("outcome", "person", { r: 1, input_refs: [w.id, ans.id] })
      return [w, sel, hs, o, he, ans, ok]
    }
    const tcConst = await traceCompile({
      selection_ref: "sel-tc-const",
      rows: [mk("stability", "records", { keeps_up: true }), mk("credits", "owner", { target: "activity_template", offer_at: 2 }), ...mkConstEp("1"), ...mkConstEp("2")],
    }, { write: async () => true })
    expect(tcConst.written).toBe(0)
  })

  test("[MUST-FAIL] posteriorDriftCheck never re-opens graduation:<tpl> after counterfactual_gap_recheck_passed even when gapObservation ages past from4k", async () => {
    const tpl = { shape: "activity_template", id: "tpl-grad-noreopen-1234", seq: 2, role: "walk", own_stats: { n: 10, alpha: 10, beta: 1, from: "cell" } }
    const gid = `graduation:${tpl.id.slice(0, 16)}`

    // 1. Opens once
    const w1: Array<Record<string, unknown>> = []
    const r1 = await posteriorDriftCheck({ rows: [tpl] }, { write: async (r) => { w1.push(r); return true } })
    expect(r1.graduation_count).toBe(1)
    expect(w1.some((g) => g.gap_id === gid && g.status === "open")).toBe(true)

    // 2. Closes on passing gapObservation without re-opening in the same sweep
    const openGap = { shape: "gap", id: "g-open-1", seq: 10, role: "detector", gap_id: gid, status: "open", category: "resolver_graduation", template_ref: tpl.id }
    const passObs = { shape: "gapObservation", id: "obs-pass-1", seq: 20, role: "walk", gap_id: gid, before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true }
    const w2: Array<Record<string, unknown>> = []
    const r2 = await posteriorDriftCheck({ rows: [tpl, openGap, passObs] }, { write: async (r) => { w2.push(r); return true } })
    expect(r2.closed).toBe(1)
    expect(r2.graduation_count).toBe(0)
    expect(w2.some((g) => g.gap_id === gid && g.status === "closed" && g.closed_reason === "counterfactual_gap_recheck_passed")).toBe(true)
    expect(w2.some((g) => g.gap_id === gid && g.status === "open")).toBe(false)

    // 3. Stays closed on later sweeps even when gapObservation has aged out (> 4000 rows later)
    const closedGap = { shape: "gap", id: "g-closed-1", seq: 25, role: "detector", gap_id: gid, status: "closed", category: "resolver_graduation", closed_reason: "counterfactual_gap_recheck_passed", template_ref: tpl.id }
    const w3: Array<Record<string, unknown>> = []
    const r3 = await posteriorDriftCheck({ rows: [tpl, openGap, closedGap] }, { write: async (r) => { w3.push(r); return true } })
    expect(r3.graduation_count).toBe(0)
    expect(r3.written).toBe(0)
    expect(w3.length).toBe(0)
  })

  test("[MUST-FAIL] posteriorDriftCheck ignores invalid legacy template inputs and auto-closes open topology:superposed:<invalid> gaps", async () => {
    const hexIn = "6aa83b8971f493d126807fb2613e0c9b926320b55a67e6d85e39761e10fbb2bf"
    const dirtyTpls = [
      { shape: "activity_template", id: "tpl-hop-1", seq: 1, role: "described", sig: { in: ["hop"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/a" } }] },
      { shape: "activity_template", id: "tpl-hop-2", seq: 2, role: "described", sig: { in: ["hop"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/b" } }] },
      { shape: "activity_template", id: "tpl-hex-1", seq: 3, role: "described", sig: { in: [hexIn], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/c" } }] },
      { shape: "activity_template", id: "tpl-hex-2", seq: 4, role: "described", sig: { in: [hexIn], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/d" } }] },
      { shape: "activity_template", id: "tpl-cwd-1", seq: 5, role: "described", sig: { in: ["cwd"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/e" } }] },
      { shape: "activity_template", id: "tpl-cwd-2", seq: 6, role: "described", sig: { in: ["cwd"], out: ["fileContent"] }, calls: [{ shape: "fs_read", pointer: { path: "/f" } }] },
    ]
    const openBadGaps = [
      { shape: "gap", id: "g-bad-hop", seq: 10, role: "detector", gap_id: "topology:superposed:hop", status: "open", category: "topology_expansion", walkable: true },
      { shape: "gap", id: "g-bad-sel", seq: 11, role: "detector", gap_id: "topology:superposed:selection", status: "open", category: "topology_expansion", walkable: true },
      { shape: "gap", id: "g-bad-hex", seq: 12, role: "detector", gap_id: `topology:superposed:${hexIn}`, status: "open", category: "topology_expansion", walkable: true },
      { shape: "gap", id: "g-bad-tool", seq: 13, role: "detector", gap_id: "topology:superposed:bounded_shell", status: "open", category: "topology_expansion", walkable: true },
      { shape: "gap", id: "g-bad-str", seq: 14, role: "detector", gap_id: "topology:superposed:string", status: "open", category: "topology_expansion", walkable: true },
    ]
    const written: Array<Record<string, unknown>> = []
    const res = await posteriorDriftCheck({ rows: [...dirtyTpls, ...openBadGaps] }, { write: async (r) => { written.push(r); return true } })
    expect(res.topology_count).toBe(0)
    expect(res.closed).toBe(5)
    expect(written.filter((r) => r.status === "closed" && r.closed_reason === "invalid_topology_input").length).toBe(5)
    expect(written.some((r) => r.status === "open" && String(r.gap_id ?? "").startsWith("topology:"))).toBe(false)
  })

  test("[MUST-FAIL] posteriorDriftCheck closes synthetic graduation, Not-checkable failing_test, converged pull-sync-runtime-behind-clone, and marks authority_widening walkable:false", async () => {
    const synthTpl = {
      shape: "activity_template", id: "tpl-synth-wh-1234", seq: 1, role: "walk",
      sig: { in: ["wh_463405b5_in"], out: ["wh_463405b5_out"] },
      calls: [{ shape: "wh_463405b5_armBC_s1", pointer: {} }],
      own_stats: { n: 20, alpha: 20, beta: 1, from: "cell" },
    }
    const gaps = [
      { shape: "gap", id: "g-grad", seq: 10, role: "detector", gap_id: "graduation:tpl-synth-wh-123", status: "open", walkable: true, category: "resolver_graduation", template_ref: synthTpl.id },
      { shape: "gap", id: "g-notcheck", seq: 11, role: "detector", gap_id: "failing-test-deleted", status: "open", walkable: true, category: "failing_test", summary: "Not checkable here: test file deleted" },
      { shape: "gap", id: "g-real-fail", seq: 12, role: "detector", gap_id: "failing-test-real", status: "open", walkable: true, category: "failing_test", summary: "1 failed in test/real.test.ts" },
      { shape: "gap", id: "g-sync", seq: 13, role: "detector", gap_id: "pull-sync-runtime-behind-clone-local-tools-vessel", status: "open", walkable: true, category: "pull_sync" },
      { shape: "gap", id: "g-wide", seq: 14, role: "detector", gap_id: "gate-candidate-widening-1", status: "open", category: "authority_widening" },
    ]
    const written: Array<Record<string, unknown>> = []
    const res = await posteriorDriftCheck({ rows: [synthTpl, ...gaps] }, { write: async (r) => { written.push(r); return true } })
    expect(res.graduation_count).toBe(0)
    expect(res.closed).toBe(3)
    expect(written.some((r) => r.gap_id === "graduation:tpl-synth-wh-123" && r.status === "closed" && r.closed_reason === "unserved_or_retired_template")).toBe(true)
    expect(written.some((r) => r.gap_id === "failing-test-deleted" && r.status === "closed" && r.closed_reason === "check_not_runnable")).toBe(true)
    expect(written.some((r) => r.gap_id === "pull-sync-runtime-behind-clone-local-tools-vessel" && r.status === "closed" && r.closed_reason === "superseded_by_pull_sync_convergence")).toBe(true)
    expect(written.some((r) => r.gap_id === "gate-candidate-widening-1" && r.status === "open" && r.walkable === false)).toBe(true)
    expect(written.some((r) => r.gap_id === "failing-test-real")).toBe(false)
  })

  test("[MUST-FAIL] traceCompile compiles reusable chains from detector-graded novelty asks and gitLand { pushed: true } autonomous landings", async () => {
    let seq = 2000
    const row = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({ shape, role, id: `mh-${++seq}`, seq, ...extra })

    // 1. Detector-graded external novelty ask -> outcome { role: "detector", r: 1 }
    const novAsk = row("world_changed", "detector", { target: "https://example.org/feed.json" })
    const sNov = row("selection", "walk", { root: novAsk.id, a: "run/ephemeral" })
    const h1s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-nov1", selection_ref: sNov.id, pointer_type: "target_inspect", args: { target: "https://example.org/feed.json" } })
    const h1e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-nov1", selection_ref: sNov.id, output: { shape: "targetDescriptor", endpoint: "/feed.json" } })
    const a1 = row("targetDescriptor", "walk", { call_id: "c-nov1", selection_ref: sNov.id, endpoint: "/feed.json", input_refs: [novAsk.id] })
    const h2s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-nov2", selection_ref: sNov.id, pointer_type: "target_probe", args: { endpoint: "/feed.json", format: "json" }, bound: [{ from: a1.id }] })
    const h2e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-nov2", selection_ref: sNov.id, output: { shape: "probeObservation", ok: true } })
    const a2 = row("probeObservation", "walk", { call_id: "c-nov2", selection_ref: sNov.id, ok: true, input_refs: [novAsk.id, a1.id] })
    const sAns = row("selection", "walk", { root: novAsk.id, a: "produce/answer/ch1" })
    const ans = row("answer", "described", { selection_ref: sAns.id, text: "Feed checked", uses: [a2.id], input_refs: [novAsk.id, a2.id] })
    const detOut = row("outcome", "detector", { r: 1, input_refs: [novAsk.id, ans.id] })

    const mintedNov: Array<Record<string, unknown>> = []
    const rNov = await traceCompile({
      selection_ref: "sel-tc-nov",
      rows: [row("stability", "records", { keeps_up: true }), novAsk, sNov, h1s, h1e, a1, h2s, h2e, a2, sAns, ans, detOut],
    }, { write: async (x) => { mintedNov.push(x); return true } })
    expect(rNov.written).toBe(1)

    // 2. Ungraded operator ask that landed a verified gitLand { pushed: true }
    const opAsk = row("world_changed", "operator", { repo: "local-tools-vessel" })
    const sOp = row("selection", "walk", { root: opAsk.id, a: "run/ephemeral" })
    const l1s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-op1", selection_ref: sOp.id, pointer_type: "git_worktree", args: { repo: "local-tools-vessel" } })
    const l1e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-op1", selection_ref: sOp.id, output: { shape: "gitWorktree", cwd: "/wt/r1" } })
    const l2s = row("hop", "walk", { phase: "started", kind: "run", call_id: "c-op2", selection_ref: sOp.id, pointer_type: "git_land", args: { cwd: "/wt/r1" } })
    const l2e = row("hop", "walk", { phase: "ended", kind: "run", call_id: "c-op2", selection_ref: sOp.id, output: { shape: "gitLand", pushed: true, head: "a".repeat(40) } })
    const mintedLand: Array<Record<string, unknown>> = []
    const rLand = await traceCompile({
      selection_ref: "sel-tc-land",
      rows: [row("stability", "records", { keeps_up: true }), opAsk, sOp, l1s, l1e, l2s, l2e],
    }, { write: async (x) => { mintedLand.push(x); return true } })
    expect(rLand.written).toBe(1)
  })
})


describe("A3 bookkeeping ctxRows never bind step args", () => {
  test("[MUST-FAIL] an outcome root row's fields stay literal while a non-bookkeeping ctx row still binds", () => {
    let seq = 0
    const row = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-${++seq}`, seq, input_refs: [], ...rest })
    const oc = row("outcome", "detector", { r: 0, note_path: "/run/this" })
    const sDf = row("selection", "walk", { root: oc.id, a: "call/git_diff" })
    const dRow = row("gitDiff", "walk", { call_id: "cb0", selection_ref: sDf.id, cwd: "/run/base", tree: "tr0", input_refs: [oc.id] })
    const hDfS = row("hop", "walk", { phase: "started", kind: "call", call_id: "cb0", pointer_type: "git_diff", selection_ref: sDf.id, args: { cwd: "/run/base" } })
    const hDfE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "cb0", selection_ref: sDf.id, output: { shape: "gitDiff", cwd: "/run/base", tree: "tr0" } })
    const sSt = row("selection", "walk", { root: oc.id, a: "call/git_status" })
    const hStS = row("hop", "walk", { phase: "started", kind: "call", call_id: "cb1", pointer_type: "git_status", selection_ref: sSt.id, args: { cwd: "/run/base", note: "/run/this" } })
    const hStE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "cb1", selection_ref: sSt.id, output: { shape: "gitStatus", cwd: "/run/base" } })
    const tpls = compileEpisodeTraces([oc, sDf, dRow, hDfS, hDfE, sSt, hStS, hStE], oc.id)

    expect(tpls.length).toBe(1)
    expect(tpls[0]!.sig.in).toEqual(["gitDiff"])
    expect(tpls[0]!.calls[0]!.pointer).toEqual({ cwd: "{{ sig.in[0].cwd }}" })
    expect(tpls[0]!.calls[1]!.pointer).toEqual({ cwd: "{{ calls.0.output.cwd }}", note: "/run/this" })
  })
})
