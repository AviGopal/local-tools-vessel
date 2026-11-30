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

  test("[MUST-FAIL] posteriorDriftCheck closes self_check gaps and opens/closes code_soundness gaps on active vesselsGitDir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p31-sound-"))
    try {
      mkdirSync(join(dir, "demo-vessel", "src"), { recursive: true })
      writeFileSync(join(dir, "demo-vessel", "src", "bad.ts"), "export const f = () => { const out: Record<string, string> = {}; return out }\n")
      const wrote: Array<Record<string, unknown>> = []
      const baseRows = [
        { shape: "repository", id: "repo-1", seq: 1, role: "owner", repo: "demo-vessel", branch: "dev", retired: false },
        { shape: "gap", id: "g-sc", seq: 2, role: "detector", gap_id: "self-check:old", category: "self_check", status: "open" },
      ]
      const r1 = await posteriorDriftCheck({ rows: baseRows }, { vesselsGitDir: dir, write: async (r) => { wrote.push(r); return true } })
      expect(r1.closed).toBe(1)
      expect(r1.soundness_count).toBe(1)
      expect(wrote.find((w) => w.gap_id === "self-check:old")?.status).toBe("closed")
      const sound = wrote.find((w) => w.gap_id === "soundness:demo-vessel:bad.ts")
      expect(sound).toMatchObject({ status: "open", walkable: true, category: "code_soundness", repo: "demo-vessel" })

      // Fixing the file closes the soundness gap cleanly and strips read_as_fact/fields_omitted view fields
      writeFileSync(join(dir, "demo-vessel", "src", "bad.ts"), "export const f = () => { const out: Record<string, string> = Object.create(null); return out }\n")
      const wrote2: Array<Record<string, unknown>> = []
      const r2 = await posteriorDriftCheck({
        rows: [...baseRows, { ...sound, id: "g-snd", seq: 3, role: "detector", read_as_fact: ["localized"], fields_omitted: ["x"], meta: { sources: ["repos/demo-vessel/src/bad.ts"], read_as_fact: ["localized"] } }],
      }, { vesselsGitDir: dir, write: async (r) => { wrote2.push(r); return true } })
      expect(r2.closed).toBe(2) // self-check still open in fixture + soundness now clean
      const sndClose = wrote2.find((w) => w.gap_id === "soundness:demo-vessel:bad.ts")
      expect(sndClose?.status).toBe("closed")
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
      expect(w1.some((x) => x.gap_id === "maintenance:walk-trees:records-vessel" && x.status === "open" && x.repo === undefined)).toBe(true)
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

      // 80-row grace window after gitLand delays soundness_check_clean_on_head so gap_recheck closes first
      const vDir = mkdtempSync(join(tmpdir(), "p32-grace-"))
      try {
        mkdirSync(join(vDir, "demo-vessel", "src"), { recursive: true })
        writeFileSync(join(vDir, "demo-vessel", "src", "ok.ts"), "export const x = 1\n")
        const wGrace: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "repository", id: "repo-1", seq: 1, role: "owner", repo: "demo-vessel", branch: "dev", retired: false },
            { shape: "gap", id: "g-s", seq: 2, role: "detector", gap_id: "soundness:demo-vessel:ok.ts", category: "code_soundness", repo: "demo-vessel", status: "open" },
            { shape: "hop", id: "h-land", seq: 50, role: "walk", phase: "ended", output: { shape: "gitLand" } },
          ],
        }, { vesselsGitDir: vDir, write: async (r) => { wGrace.push(r); return true } })
        expect(wGrace.some((x) => x.closed_reason === "soundness_check_clean_on_head")).toBe(false)
      } finally { rmSync(vDir, { recursive: true, force: true }) }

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
      expect(minted[0]?.sig).toEqual({ in: [], out: ["walkTreesReclaim", "posteriorDriftReport"] })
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
        expect(seenPtrs.some((p) => p.shape === "gitLand" && p.after_seq === 0)).toBe(true)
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
        expect(wReset.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "closed" && x.closed_reason === "stalled_episode_reset")).toBe(true)
        expect(wReset.some((x) => x.gap_id === "soundness:demo-vessel:bad.ts" && x.status === "open")).toBe(true)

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

        // Multi-declarator proto-dict (excluding function parameter defaults) and exported array-object soundness detection
        const sDir = mkdtempSync(join(tmpdir(), "p32e-snd-"))
        try {
          mkdirSync(join(sDir, "r-pd", "src"), { recursive: true })
          mkdirSync(join(sDir, "r-fn", "src"), { recursive: true })
          mkdirSync(join(sDir, "r-ao", "src"), { recursive: true })
          writeFileSync(join(sDir, "r-pd", "src", "sum.ts"), "export const f = () => { const n = 1, out: Record<string, number> = {}; return out }\n")
          writeFileSync(join(sDir, "r-fn", "src", "ok.ts"), "export function f(a: number, extra: Record<string, unknown> = {}) { return { a, ...extra } }\n")
          writeFileSync(join(sDir, "r-ao", "src", "arr.ts"), "export function g(p: unknown) { if (typeof p !== \"object\" || p === null) return null; return Object.values(p as Record<string, unknown>) }\n")
          const wSnd: Array<Record<string, unknown>> = []
          await posteriorDriftCheck({
            rows: [
              { shape: "repository", id: "rp1", seq: 1, role: "owner", repo: "r-pd", branch: "dev", retired: false },
              { shape: "repository", id: "rp2", seq: 2, role: "owner", repo: "r-fn", branch: "dev", retired: false },
              { shape: "repository", id: "rp3", seq: 3, role: "owner", repo: "r-ao", branch: "dev", retired: false },
            ],
          }, { vesselsGitDir: sDir, walkTreesDir: wtDir, write: async (rowObj) => { wSnd.push(rowObj); return true } })
          expect(wSnd.some((x) => x.gap_id === "soundness:r-pd:sum.ts" && x.rule === "proto-dict")).toBe(true)
          expect(wSnd.some((x) => x.gap_id === "soundness:r-fn:ok.ts")).toBe(false)
          expect(wSnd.some((x) => x.gap_id === "soundness:r-ao:arr.ts" && x.rule === "array-object")).toBe(true)
        } finally { rmSync(sDir, { recursive: true, force: true }) }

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

        // posteriorDriftCheck holds soundness_check_clean_on_head when a gitLand referencing g.id is <600 rows old without passObs
        mkdirSync(join(resetV, "clean-repo", "src"), { recursive: true })
        writeFileSync(join(resetV, "clean-repo", "src", "ok.ts"), "export const ok = 1\n")
        const wHold: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "repository", id: "repo-h", seq: 1, role: "owner", repo: "clean-repo", branch: "dev", retired: false },
            { shape: "gap", id: "g-hold", seq: 20, role: "detector", gap_id: "soundness:clean-repo:ok.ts", status: "open", category: "code_soundness", repo: "clean-repo" },
            { shape: "gitLand", id: "gl-hold", seq: 50, role: "walk", repo: "clean-repo", pushed: true, input_refs: ["g-hold"] },
            { shape: "selection", id: "s-head", seq: 180, role: "walk", root: "other", a: "run/x" },
          ],
        }, { walkTreesDir: wtDir, vesselsGitDir: resetV, write: async (rowObj) => { wHold.push(rowObj); return true } })
        expect(wHold.some((x) => x.gap_id === "soundness:clean-repo:ok.ts" && x.status === "closed")).toBe(false)
        const wExpire: Array<Record<string, unknown>> = []
        await posteriorDriftCheck({
          rows: [
            { shape: "repository", id: "repo-h", seq: 1, role: "owner", repo: "clean-repo", branch: "dev", retired: false },
            { shape: "gap", id: "g-hold", seq: 20, role: "detector", gap_id: "soundness:clean-repo:ok.ts", status: "open", category: "code_soundness", repo: "clean-repo" },
            { shape: "gitLand", id: "gl-hold", seq: 50, role: "walk", repo: "clean-repo", pushed: true, input_refs: ["g-hold"] },
            { shape: "selection", id: "s-head", seq: 700, role: "walk", root: "other", a: "run/x" },
          ],
        }, { walkTreesDir: wtDir, vesselsGitDir: resetV, write: async (rowObj) => { wExpire.push(rowObj); return true } })
        expect(wExpire.some((x) => x.gap_id === "soundness:clean-repo:ok.ts" && x.status === "closed" && x.closed_reason === "soundness_check_clean_on_head")).toBe(true)
      } finally { rmSync(resetWt, { recursive: true, force: true }); rmSync(resetV, { recursive: true, force: true }) }
    } finally { rmSync(wtDir, { recursive: true, force: true }) }
  })
})
