// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileEpisodeTraces, traceCompile } from "./trace-compile"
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
})
