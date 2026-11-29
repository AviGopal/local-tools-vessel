// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { compileEpisodeTraces, traceCompile } from "./trace-compile"
import { detectPosteriorDrift, posteriorDriftCheck } from "./posterior-drift"

describe("A3 trace_compile deterministic sub-chain compiler", () => {
  test("[MUST-FAIL] slices around one-off literal fs_edit steps, preserves git_worktree->cwd->git_commit->git_diff->git_land dataflow, and deduplicates", () => {
    let seq = 0
    const row = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-${++seq}`, seq, input_refs: [], ...rest })
    const g = row("gap", "detector", { gap_id: "g-a3", status: "open", repo: "walk-vessel" })
    const sWt = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_worktree" })
    const hWtS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c1", pointer_type: "git_worktree", selection_ref: sWt.id, args: { repo: "walk-vessel" } })
    const hWtE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c1", selection_ref: sWt.id, output: { shape: "gitWorktree", cwd: "/walk-trees/walk-vessel-1" } })

    const sEdit = row("selection", "walk", { arm: "treated", root: g.id, a: "call/fs_edit" })
    const hEdS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c2", pointer_type: "fs_edit", selection_ref: sEdit.id, args: { path: "/walk-trees/walk-vessel-1/src/a.ts", old_string: "const x = 1", new_string: "const x = 2" } })
    const hEdE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c2", selection_ref: sEdit.id, output: { shape: "fileEditResult", ok: true } })

    const sCm = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_commit" })
    const hCmS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c3", pointer_type: "git_commit", selection_ref: sCm.id, args: { cwd: "/walk-trees/walk-vessel-1", message: "fix" } })
    const hCmE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c3", selection_ref: sCm.id, output: { shape: "gitCommitResult", cwd: "/walk-trees/walk-vessel-1", sha: "abc123", tree: "tr123" } })

    const sLand = row("selection", "walk", { arm: "treated", root: g.id, a: "call/git_land" })
    const hLnS = row("hop", "walk", { phase: "started", kind: "call", call_id: "c4", pointer_type: "git_land", selection_ref: sLand.id, args: { cwd: "/walk-trees/walk-vessel-1", tree: "tr123" } })
    const hLnE = row("hop", "walk", { phase: "ended", kind: "call", call_id: "c4", selection_ref: sLand.id, output: { shape: "gitLand", head: "hd1", tree: "tr123" } })

    const tpls = compileEpisodeTraces([g, sWt, hWtS, hWtE, sEdit, hEdS, hEdE, sCm, hCmS, hCmE, sLand, hLnS, hLnE], g.id)
    expect(tpls.length).toBe(1)
    expect(tpls[0]!.sig).toEqual({ in: ["gap"], out: ["gitWorktree", "gitCommitResult", "gitLand"] })
    expect(tpls[0]!.calls).toEqual([
      { shape: "git_worktree", pointer: { repo: "{{ sig.in[0].repo }}" } },
      { shape: "git_commit", pointer: { cwd: "{{ calls.0.output.cwd }}", message: "fix" } },
      { shape: "git_land", pointer: { cwd: "{{ calls.1.output.cwd }}", tree: "{{ calls.1.output.tree }}" } },
    ])
  })

  test("[MUST-FAIL] rhythm mode gates on stability.keeps_up, requires offer_at=2 distinct episodes, deduplicates existing templates, and writes earned activity_template", async () => {
    let seq = 0
    const row = (shape: string, role: string, rest: Record<string, unknown>) =>
      ({ shape, role, id: `${shape}-${++seq}`, seq, input_refs: [], ...rest })
    const ep = (gid: string, repo: string) => {
      const g = row("gap", "detector", { gap_id: gid, status: "open", repo })
      const s1 = row("selection", "walk", { root: g.id, a: "call/git_worktree" })
      const h1s = row("hop", "walk", { phase: "started", kind: "call", call_id: `w-${gid}`, pointer_type: "git_worktree", selection_ref: s1.id, args: { repo } })
      const h1e = row("hop", "walk", { phase: "ended", kind: "call", call_id: `w-${gid}`, selection_ref: s1.id, output: { shape: "gitWorktree", cwd: `/walk-trees/${repo}-1` } })
      const s2 = row("selection", "walk", { root: g.id, a: "call/git_commit" })
      const h2s = row("hop", "walk", { phase: "started", kind: "call", call_id: `c-${gid}`, pointer_type: "git_commit", selection_ref: s2.id, args: { cwd: `/walk-trees/${repo}-1`, message: "fix" } })
      const h2e = row("hop", "walk", { phase: "ended", kind: "call", call_id: `c-${gid}`, selection_ref: s2.id, output: { shape: "gitCommitResult", cwd: `/walk-trees/${repo}-1`, tree: `t-${gid}` } })
      const obs = row("gapObservation", "walk", { gap_id: gid, before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true })
      return [g, s1, h1s, h1e, s2, h2s, h2e, obs]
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
    const sa = row2("selection", "walk", { root: g1a.id, a: "call/git_worktree" })
    const h1as = row2("hop", "walk", { phase: "started", kind: "call", call_id: "ca1", pointer_type: "git_worktree", selection_ref: sa.id, args: { repo: "r1" } })
    const h1ae = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "ca1", selection_ref: sa.id, output: { shape: "gitWorktree", cwd: "/walk-trees/r1-1" } })
    const h2as = row2("hop", "walk", { phase: "started", kind: "call", call_id: "ca2", pointer_type: "git_commit", selection_ref: sa.id, args: { cwd: "/walk-trees/r1-1", message: "fix" } })
    const h2ae = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "ca2", selection_ref: sa.id, output: { shape: "gitCommitResult", cwd: "/walk-trees/r1-1", tree: "tr1" } })
    const sb = row2("selection", "walk", { root: g1b.id, a: "call/git_worktree" })
    const h1bs = row2("hop", "walk", { phase: "started", kind: "call", call_id: "cb1", pointer_type: "git_worktree", selection_ref: sb.id, args: { repo: "r1" } })
    const h1be = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "cb1", selection_ref: sb.id, output: { shape: "gitWorktree", cwd: "/walk-trees/r1-2" } })
    const h2bs = row2("hop", "walk", { phase: "started", kind: "call", call_id: "cb2", pointer_type: "git_commit", selection_ref: sb.id, args: { cwd: "/walk-trees/r1-2", message: "fix" } })
    const h2be = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "cb2", selection_ref: sb.id, output: { shape: "gitCommitResult", cwd: "/walk-trees/r1-2", tree: "tr2" } })
    const obsHop = row2("hop", "walk", { phase: "ended", kind: "call", call_id: "cb3", pointer_type: "gap_recheck", output: { shape: "gapObservation", gap_id: "g-re", before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true } })
    const sc = row2("selection", "walk", { writer: "walk-vessel", a: "call/trace_compile" })
    const rReopen = await traceCompile({ rows: [row2("credits", "owner", { target: "activity_template", offer_at: 2 }), g1a, g1c, g1b, sa, h1as, h1ae, h2as, h2ae, sb, h1bs, h1be, h2bs, h2be, obsHop, sc], selection_ref: sc.id }, { write: async () => true })
    expect(rReopen.written).toBe(0)

    const secondViaHop = [...ep("g-second", "r2"), g1b, sb, h1bs, h1be, h2bs, h2be, obsHop, row2("credits", "owner", { target: "activity_template", offer_at: 2 }), sc]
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
})
