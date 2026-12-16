// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { posteriorDriftCheck } from "./posterior-drift"
import { traceCompile } from "./trace-compile"

const ts = (n: number) => new Date(1700000000000 + n * 1000).toISOString()

describe("local-tools numeric trace-compile and provider_utility evolution", () => {
  test("[MUST-FAIL] traceCompile parameterizes numeric JSON API IDs while keeping small unparameterized numbers numeric", async () => {
    const mkEp = (idx: number, base: number, id: number) => [
      { id: `r-${idx}`, seq: base + 0, t: ts(base + 0), shape: "world_changed", role: "detector", writer: "horizon-vessel", what: `tick ${idx}`, input_refs: [] },
      { id: `s0-${idx}`, seq: base + 1, t: ts(base + 1), shape: "selection", role: "walk", writer: "walk-vessel", root: `r-${idx}`, a: "call/hn_top", input_refs: [`r-${idx}`] },
      { id: `h0s-${idx}`, seq: base + 2, t: ts(base + 2), shape: "hop", role: "walk", writer: "walk-vessel", phase: "started", kind: "call", root: `r-${idx}`, selection_ref: `s0-${idx}`, call_id: `c0-${idx}`, pointer_type: "hn_top", args: { limit: 5 }, input_refs: [`r-${idx}`, `s0-${idx}`] },
      { id: `a0-${idx}`, seq: base + 3, t: ts(base + 3), shape: "hnTopResult", role: "walk", writer: "horizon-vessel", root: `r-${idx}`, selection_ref: `s0-${idx}`, call_id: `c0-${idx}`, data: [id, id + 1], input_refs: [`r-${idx}`, `s0-${idx}`] },
      { id: `h0e-${idx}`, seq: base + 4, t: ts(base + 4), shape: "hop", role: "walk", writer: "walk-vessel", phase: "ended", kind: "call", root: `r-${idx}`, selection_ref: `s0-${idx}`, call_id: `c0-${idx}`, pointer_type: "hn_top", output_shape: "hnTopResult", output: { shape: "hnTopResult", data: [id, id + 1] }, input_refs: [`r-${idx}`, `s0-${idx}`, `a0-${idx}`] },
      { id: `s1-${idx}`, seq: base + 5, t: ts(base + 5), shape: "selection", role: "walk", writer: "walk-vessel", root: `r-${idx}`, a: "call/hn_story", input_refs: [`r-${idx}`, `a0-${idx}`] },
      { id: `h1s-${idx}`, seq: base + 6, t: ts(base + 6), shape: "hop", role: "walk", writer: "walk-vessel", phase: "started", kind: "call", root: `r-${idx}`, selection_ref: `s1-${idx}`, call_id: `c1-${idx}`, pointer_type: "hn_story", args: { id, limit: 10 }, input_refs: [`r-${idx}`, `s1-${idx}`, `a0-${idx}`] },
      { id: `a1-${idx}`, seq: base + 7, t: ts(base + 7), shape: "hnStoryResult", role: "walk", writer: "horizon-vessel", root: `r-${idx}`, selection_ref: `s1-${idx}`, call_id: `c1-${idx}`, title: `t-${id}`, input_refs: [`r-${idx}`, `s1-${idx}`, `a0-${idx}`] },
      { id: `h1e-${idx}`, seq: base + 8, t: ts(base + 8), shape: "hop", role: "walk", writer: "walk-vessel", phase: "ended", kind: "call", root: `r-${idx}`, selection_ref: `s1-${idx}`, call_id: `c1-${idx}`, pointer_type: "hn_story", output_shape: "hnStoryResult", output: { shape: "hnStoryResult", title: `t-${id}` }, input_refs: [`r-${idx}`, `s1-${idx}`, `a1-${idx}`] },
      { id: `o-${idx}`, seq: base + 9, t: ts(base + 9), shape: "outcome", role: "person", writer: "u1", root: `r-${idx}`, r: 1, input_refs: [`r-${idx}`, `a1-${idx}`] },
    ]
    const written: Array<Record<string, unknown>> = []
    const res = await traceCompile({ rows: [...mkEp(1, 10, 50883914), ...mkEp(2, 30, 60994021)], write: true, selection_ref: "sel-tc-1" }, {
      write: async (row) => {
        written.push(row)
        return true
      },
    })
    expect(res.written).toBeGreaterThanOrEqual(1)
    const tpl = written.find((r) => r.shape === "activity_template") as { calls: Array<{ pointer?: Record<string, unknown> }> }
    expect(tpl.calls[1]!.pointer?.id).toBe("{{ calls.0.output.data.0 }}")
    expect(tpl.calls[1]!.pointer?.limit).toBe(10)
  })

  test("[MUST-FAIL] posteriorDriftCheck opens walkable provider_utility gap without repo field and closes via gapObservation on r=1 recovery", async () => {
    const mkEp = (idx: number, base: number, rVal: 0 | 1) => [
      { id: `e-${idx}`, seq: base + 0, t: ts(base + 0), shape: "world_changed", role: "person", writer: "u1", what: `w${idx}`, input_refs: [] },
      { id: `s-${idx}`, seq: base + 1, t: ts(base + 1), shape: "selection", role: "walk", writer: "walk-vessel", root: `e-${idx}`, a: "call/ext_feed", input_refs: [`e-${idx}`] },
      { id: `h-${idx}`, seq: base + 2, t: ts(base + 2), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", root: `e-${idx}`, selection_ref: `s-${idx}`, pointer_type: "ext_feed", input_refs: [`e-${idx}`, `s-${idx}`] },
      { id: `x-${idx}`, seq: base + 3, t: ts(base + 3), shape: "extFeedResult", role: "walk", writer: "horizon-vessel", root: `e-${idx}`, selection_ref: `s-${idx}`, ok: true, input_refs: [`e-${idx}`, `s-${idx}`] },
      { id: `o-${idx}`, seq: base + 4, t: ts(base + 4), shape: "outcome", role: "person", writer: "u1", root: `e-${idx}`, r: rVal, input_refs: [`e-${idx}`, `x-${idx}`] },
    ]
    const baseRows = [
      { id: "rp-1", seq: 1, t: ts(1), shape: "repository", role: "owner", writer: "owner", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev", input_refs: [] },
      ...mkEp(1, 10, 0),
      ...mkEp(2, 20, 0),
      ...mkEp(3, 30, 0),
    ]
    const out1: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: baseRows, write: true }, { write: async (r) => { out1.push(r); return true } })
    const g = out1.find((r) => r.shape === "gap" && r.category === "provider_utility")
    expect(g).toBeDefined()
    expect(g?.gap_id).toBe("provider-utility:horizon-vessel:ext_feed")
    expect(g?.walkable).toBe(true)
    expect(g?.target_repo).toBe("horizon-vessel")
    expect(g?.repo).toBeUndefined()

    const out2: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [
        ...baseRows,
        { id: "g-1", seq: 50, t: ts(50), role: "detector", writer: "posterior-drift-detector", ...g },
        { id: "sel-land", seq: 55, t: ts(55), shape: "selection", role: "walk", writer: "walk-vessel", root: "g-1", a: "call/git_land", input_refs: ["g-1"] },
        ...mkEp(4, 70, 1),
        ...mkEp(5, 80, 1),
      ],
      write: true,
    }, { write: async (r) => { out2.push(r); return true } })

    expect(out2.some((r) => r.shape === "gapObservation" && r.operational_verified === true && r.verified_selection_ref === "sel-land")).toBe(true)
    expect(out2.some((r) => r.shape === "gap" && r.gap_id === "provider-utility:horizon-vessel:ext_feed" && r.status === "closed")).toBe(true)
  })

  test("[MUST-FAIL] posteriorDriftCheck attributes detector world_changed bound_shape r=0 streaks, suppresses pre-infra_window losses, and traceCompile attaches sig.where on detector bound_shape roots", async () => {
    const mkDetLoss = (idx: number, base: number) => [
      { id: `dw-${idx}`, seq: base + 0, t: ts(base + 0), shape: "world_changed", role: "detector", writer: "horizon-vessel", bound_shape: "hz_feed", what: `tick ${idx}`, input_refs: [] },
      { id: `do-${idx}`, seq: base + 1, t: ts(base + 1), shape: "outcome", role: "detector", writer: "horizon-vessel", root: `dw-${idx}`, r: 0, input_refs: [`dw-${idx}`] },
    ]
    const repoRow = { id: "rp-hz", seq: 1, t: ts(1), shape: "repository", role: "owner", writer: "owner", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev", input_refs: [] }
    const lossRows = [repoRow, ...mkDetLoss(1, 10), ...mkDetLoss(2, 20), ...mkDetLoss(3, 30)]

    const openOut: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: lossRows, write: true }, { write: async (r) => { openOut.push(r); return true } })
    expect(openOut.some((r) => r.shape === "gap" && r.gap_id === "provider-utility:horizon-vessel:hz_feed" && r.walkable === true)).toBe(true)

    const infraRow = { id: "iw-1", seq: 40, t: ts(40), shape: "infra_window", role: "owner", writer: "owner", installed: [{ repo: "horizon-vessel", vessel: "horizon-vessel" }], input_refs: [] }
    const suppressedOut: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [...lossRows, infraRow], write: true }, { write: async (r) => { suppressedOut.push(r); return true } })
    expect(suppressedOut.some((r) => r.gap_id === "provider-utility:horizon-vessel:hz_feed")).toBe(false)

    const mkDetWin = (idx: number, base: number, itemId: number) => [
      { id: `rw-${idx}`, seq: base + 0, t: ts(base + 0), shape: "world_changed", role: "detector", writer: "horizon-vessel", bound_shape: "hz_feed", observed: [itemId, itemId + 1], input_refs: [] },
      { id: `sb-${idx}`, seq: base + 1, t: ts(base + 1), shape: "selection", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, a: "call/shape_bind", input_refs: [`rw-${idx}`] },
      { id: `hbs-${idx}`, seq: base + 2, t: ts(base + 2), shape: "hop", phase: "started", kind: "call", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, selection_ref: `sb-${idx}`, call_id: `cb-${idx}`, pointer_type: "shape_bind", args: { shape_name: `hz_one_${idx}`, target: `https://example.test/${idx}` }, input_refs: [`rw-${idx}`] },
      { id: `hbe-${idx}`, seq: base + 3, t: ts(base + 3), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, selection_ref: `sb-${idx}`, call_id: `cb-${idx}`, pointer_type: "shape_bind", output: { shape: "boundShape", shape_name: `hz_one_${idx}` }, input_refs: [`rw-${idx}`] },
      { id: `si-${idx}`, seq: base + 4, t: ts(base + 4), shape: "selection", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, a: "call/hz_item", input_refs: [`rw-${idx}`] },
      { id: `his-${idx}`, seq: base + 5, t: ts(base + 5), shape: "hop", phase: "started", kind: "call", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, selection_ref: `si-${idx}`, call_id: `ci-${idx}`, pointer_type: "hz_item", args: { id: itemId }, input_refs: [`rw-${idx}`] },
      { id: `hie-${idx}`, seq: base + 6, t: ts(base + 6), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", root: `rw-${idx}`, selection_ref: `si-${idx}`, call_id: `ci-${idx}`, pointer_type: "hz_item", output: { shape: "hzItemOut", title: `t-${itemId}` }, input_refs: [`rw-${idx}`] },
      { id: `ro-${idx}`, seq: base + 7, t: ts(base + 7), shape: "outcome", role: "detector", writer: "horizon-vessel", root: `rw-${idx}`, r: 1, input_refs: [`rw-${idx}`] },
    ]
    const tcWritten: Array<Record<string, unknown>> = []
    await traceCompile({ rows: [...mkDetWin(1, 100, 50888574), ...mkDetWin(2, 130, 50889233)], write: true, selection_ref: "sel-tc-det" }, {
      write: async (r) => { tcWritten.push(r); return true },
    })
    const tpl = tcWritten.find((r) => r.shape === "activity_template") as { sig?: { where?: unknown }; calls?: Array<{ shape: string }> } | undefined
    expect(tpl).toBeDefined()
    expect(tpl?.sig?.where).toEqual([{ bound_shape: "hz_feed" }])
    expect(tpl?.calls?.some((c) => c.shape === "shape_bind")).toBe(false)
  })

  test("[MUST-FAIL] traceCompile stays bounded (<250ms) on a 60-step episode with existing activity_templates in pool", async () => {
    const existingTpl = {
      id: "tpl-existing-1", seq: 1, t: ts(1), shape: "activity_template", role: "walk", writer: "walk-vessel",
      sig: { in: ["world_changed"], out: ["stepOut"] },
      calls: [{ shape: "step_tool", pointer: { arg: "{{ sig.in[0].what }}" } }],
      input_refs: [],
    }
    const rows: Array<Record<string, unknown>> = [
      existingTpl,
      { id: "root-long", seq: 2, t: ts(2), shape: "world_changed", role: "person", writer: "u1", what: "long-debug", input_refs: [] },
    ]
    let s = 10
    for (let i = 0; i < 60; i++) {
      rows.push(
        { id: `sel-${i}`, seq: s++, t: ts(s), shape: "selection", role: "walk", writer: "walk-vessel", root: "root-long", a: "call/step_tool", input_refs: ["root-long"] },
        { id: `hs-${i}`, seq: s++, t: ts(s), shape: "hop", phase: "started", kind: "call", role: "walk", writer: "walk-vessel", root: "root-long", selection_ref: `sel-${i}`, call_id: `c-${i}`, pointer_type: "step_tool", args: { idx: i, cmd: `inspect-${i}` }, input_refs: ["root-long"] },
        { id: `he-${i}`, seq: s++, t: ts(s), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", root: "root-long", selection_ref: `sel-${i}`, call_id: `c-${i}`, pointer_type: "step_tool", output: { shape: "stepOut", ok: true, val: `out-${i}` }, input_refs: ["root-long"] },
      )
    }
    rows.push({ id: "out-long", seq: s++, t: ts(s), shape: "outcome", role: "person", writer: "u1", root: "root-long", r: 1, input_refs: ["root-long"] })
    const t0 = Date.now()
    const res = await traceCompile({ rows, write: false })
    const elapsed = Date.now() - t0
    expect(res.ok).toBe(true)
    expect(elapsed).toBeLessThan(250)
  })

  test("[MUST-FAIL] Path 2 anti-cheating: zero ONE_OFF_SHAPES/NON_COMPILABLE_SINGLE blocklists, walkable posterior_drift, and fan-out graduation trigger", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const tcSrc = readFileSync(join(import.meta.dir, "trace-compile.ts"), "utf8")
    expect(tcSrc).not.toContain("ONE_OFF_SHAPES")
    expect(tcSrc).not.toContain("NON_COMPILABLE_SINGLE")

    const { detectPosteriorDrift } = await import("./posterior-drift")
    const driftRows: any[] = [1, 2, 3].flatMap((i) => [
      { id: `s-${i}`, seq: i * 2, shape: "selection", role: "walk", a: "call/demo_tool@horizon-vessel", cell: "call/demo_tool@horizon-vessel|x", cands: [{ id: "call/demo_tool@horizon-vessel" }], posts: [{ alpha: 1, beta: 2 }] },
      { id: `f-${i}`, seq: i * 2 + 1, shape: "failure", role: "walk", selection_ref: `s-${i}`, blames: "request" },
    ])
    const drift = detectPosteriorDrift(driftRows)
    expect(drift.gaps.length).toBe(1)
    expect(drift.gaps[0]).toMatchObject({ walkable: true, repo: "horizon-vessel", category: "posterior_drift" })

    const fanRows: any[] = []
    let s = 1
    for (const ep of [1, 2]) {
      const rootId = `w-fan-${ep}`
      fanRows.push({ id: rootId, seq: s++, shape: "world_changed", role: "detector", bound_shape: "hz_feed" })
      for (const k of [1, 2, 3]) {
        const sid = `sel-${ep}-${k}`
        fanRows.push({ id: sid, seq: s++, shape: "selection", role: "walk", root: rootId, a: "call/hz_item" })
        fanRows.push({ id: `he-${ep}-${k}`, seq: s++, shape: "hop", role: "walk", phase: "ended", selection_ref: sid, output: { shape: "hzItemResult", title: `Item ${ep}-${k}` } })
      }
      fanRows.push({ id: `out-${ep}`, seq: s++, shape: "outcome", role: "detector", root: rootId, r: 1, input_refs: [rootId] })
    }
    const writes: Array<Record<string, unknown>> = []
    const rep = await posteriorDriftCheck({ rows: fanRows }, { write: async (r) => { writes.push(r); return true } })
    expect(rep.graduation_count).toBeGreaterThanOrEqual(1)
    const fanGap = writes.find((w) => w.shape === "gap" && String(w.gap_id ?? "").startsWith("graduation:fanout:"))
    expect(fanGap).toBeDefined()
    expect(fanGap).toMatchObject({ walkable: true, repo: "horizon-vessel", category: "resolver_graduation", repeated_shape: "hz_item" })
  })

  test("[MUST-FAIL] posteriorDriftCheck leaves walk_failure closure to runtime, resets stalled graduation on new infra_window, and falsifies unused post-deploy graduations", async () => {
    // 1. Open walk_failure gap is NOT closed by passObs in posteriorDriftCheck
    const wfRows: any[] = [
      { id: "g-wf", seq: 10, t: ts(10), shape: "gap", role: "detector", gap_id: "walk-failure:abc", status: "open", category: "walk_failure", repo: "walk-vessel" },
      { id: "obs-wf", seq: 20, t: ts(20), shape: "gapObservation", role: "walk", gap_id: "walk-failure:abc", before: "failed", after: "passed", on_branch: true, range_is_walks: true, check_files_untouched: true },
    ]
    const wWf: Array<Record<string, unknown>> = []
    const rWf = await posteriorDriftCheck({ rows: wfRows }, { write: async (r) => { wWf.push(r); return true } })
    expect(rWf.closed).toBe(0)
    expect(wWf.some((r) => r.gap_id === "walk-failure:abc" && r.status === "closed")).toBe(false)

    // 2. Stalled graduation gap resets via operational_episode_reset and re-opens after a new horizon-vessel infra_window
    const tpl = { shape: "activity_template", id: "tpl-grad-reset-1234", seq: 2, t: ts(2), role: "walk", own_stats: { n: 8, alpha: 8, beta: 1, from: "cell" } }
    const gid = `graduation:${tpl.id.slice(0, 16)}`
    const resetRows: any[] = [
      tpl,
      { id: "g-stalled", seq: 10, t: ts(10), shape: "gap", role: "detector", gap_id: gid, status: "open", category: "resolver_graduation", repo: "horizon-vessel", template_ref: tpl.id },
      { id: "f-stalled", seq: 15, t: ts(15), shape: "failure", role: "walk", root: "g-stalled", ends: "stall" },
      { id: "iw-hz-new", seq: 20, t: ts(20), shape: "infra_window", role: "owner", installed: [{ repo: "horizon-vessel", commit: "newsha" }] },
    ]
    const wReset: Array<Record<string, unknown>> = []
    const rReset = await posteriorDriftCheck({ rows: resetRows }, { write: async (r) => { wReset.push(r); return true } })
    expect(rReset.closed).toBe(1)
    expect(wReset.some((r) => r.gap_id === gid && r.status === "closed" && r.closed_reason === "operational_episode_reset")).toBe(true)
    expect(wReset.some((r) => r.gap_id === gid && r.status === "open")).toBe(true)

    // 3. Closed graduation gap is falsified (reopened with post_deploy_falsified: true) if >= 3 post-infra_window world_changed episodes settle without calling a graduated shape
    const mkWorldEp = (idx: number, base: number, callShape: string, rVal: 0 | 1) => [
      { id: `wc-${idx}`, seq: base, t: ts(base), shape: "world_changed", role: "detector", bound_shape: "hz_feed" },
      { id: `sw-${idx}`, seq: base + 1, t: ts(base + 1), shape: "selection", role: "walk", root: `wc-${idx}`, a: `call/${callShape}` },
      { id: `hw-${idx}`, seq: base + 2, t: ts(base + 2), shape: "hop", role: "walk", phase: "ended", selection_ref: `sw-${idx}`, output: { shape: "out", ok: true } },
      { id: `ow-${idx}`, seq: base + 3, t: ts(base + 3), shape: "outcome", role: "detector", root: `wc-${idx}`, r: rVal, input_refs: [`wc-${idx}`] },
    ]
    const baseClosedGrad: any[] = [
      tpl,
      { id: "bs-1", seq: 3, t: ts(3), shape: "boundShape", role: "detector", shape_name: "hz_feed" },
      { id: "g-open-u", seq: 10, t: ts(10), shape: "gap", role: "detector", gap_id: gid, status: "open", category: "resolver_graduation", repo: "horizon-vessel", template_ref: tpl.id },
      { id: "g-closed-u", seq: 20, t: ts(20), shape: "gap", role: "detector", gap_id: gid, status: "closed", category: "resolver_graduation", closed_reason: "counterfactual_gap_recheck_passed", repo: "horizon-vessel", template_ref: tpl.id },
      { id: "iw-hz-deploy", seq: 30, t: ts(30), shape: "infra_window", role: "owner", installed: [{ repo: "horizon-vessel", commit: "gradsha" }] },
    ]
    const wUnused: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [...baseClosedGrad, ...mkWorldEp(1, 40, "target_inspect", 1), ...mkWorldEp(2, 50, "hz_feed", 0), ...mkWorldEp(3, 60, "target_inspect", 1)],
    }, { write: async (r) => { wUnused.push(r); return true } })
    expect(wUnused.some((r) => r.gap_id === gid && r.status === "open" && r.post_deploy_falsified === true && r.reopened === 1)).toBe(true)

    // 4. Stays closed when an r=1 post-deploy episode actually invokes a graduated shape
    const wUsed: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [...baseClosedGrad, ...mkWorldEp(1, 40, "target_inspect", 0), ...mkWorldEp(2, 50, "hn_batch_resolver", 1), ...mkWorldEp(3, 60, "target_inspect", 1)],
    }, { write: async (r) => { wUsed.push(r); return true } })
    expect(wUsed.some((r) => r.gap_id === gid && r.status === "open")).toBe(false)

    // 5. Foreign vessel call (concept_write on concept-db-local) does NOT mask an unused horizon-vessel graduation
    const mkWorldEpWithVessel = (idx: number, base: number, callShape: string, vesselId: string, rVal: 0 | 1) => [
      { id: `wcv-${idx}`, seq: base, t: ts(base), shape: "world_changed", role: "detector", bound_shape: "hz_feed" },
      { id: `swv-${idx}`, seq: base + 1, t: ts(base + 1), shape: "selection", role: "walk", root: `wcv-${idx}`, a: `call/${callShape}`, vessel_id: vesselId },
      { id: `hwv-${idx}`, seq: base + 2, t: ts(base + 2), shape: "hop", role: "walk", phase: "ended", selection_ref: `swv-${idx}`, pointer_type: callShape, output: { shape: "out", ok: true } },
      { id: `owv-${idx}`, seq: base + 3, t: ts(base + 3), shape: "outcome", role: "detector", root: `wcv-${idx}`, r: rVal, input_refs: [`wcv-${idx}`] },
    ]
    const wForeign: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [
        ...baseClosedGrad,
        ...mkWorldEpWithVessel(1, 40, "concept_write", "concept-db-local", 1),
        ...mkWorldEpWithVessel(2, 50, "concept_write", "concept-db-local", 1),
        ...mkWorldEpWithVessel(3, 60, "concept_write", "concept-db-local", 1),
      ],
    }, { write: async (r) => { wForeign.push(r); return true } })
    expect(wForeign.some((r) => r.gap_id === gid && r.status === "open" && r.post_deploy_falsified === true && r.reopened === 1)).toBe(true)

    // 6. Newer horizon-vessel infra_window resets evaluation window; direct horizon-vessel call or run/ macro wrapping it keeps graduation closed
    const wAfterUpgrade: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [
        ...baseClosedGrad,
        ...mkWorldEpWithVessel(1, 40, "concept_write", "concept-db-local", 1),
        ...mkWorldEpWithVessel(2, 50, "concept_write", "concept-db-local", 1),
        ...mkWorldEpWithVessel(3, 60, "concept_write", "concept-db-local", 1),
        { id: "iw-hz-upgrade", seq: 70, t: ts(70), shape: "infra_window", role: "owner", installed: [{ repo: "horizon-vessel", commit: "unmasksha" }] },
        ...mkWorldEpWithVessel(4, 80, "concept_write", "concept-db-local", 1),
        ...mkWorldEpWithVessel(5, 90, "concept_write", "concept-db-local", 1),
      ],
    }, { write: async (r) => { wAfterUpgrade.push(r); return true } })
    expect(wAfterUpgrade.some((r) => r.gap_id === gid && r.status === "open")).toBe(false)

    const wMacroUsed: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [
        ...baseClosedGrad,
        { id: "sel-known-grad", seq: 35, t: ts(35), shape: "selection", role: "walk", root: "other", a: "call/hn_batch_resolver", vessel_id: "horizon-vessel" },
        ...mkWorldEpWithVessel(1, 40, "concept_write", "concept-db-local", 1),
        { id: "wcm-2", seq: 50, t: ts(50), shape: "world_changed", role: "detector", bound_shape: "hz_feed" },
        { id: "swm-2", seq: 51, t: ts(51), shape: "selection", role: "walk", root: "wcm-2", a: "run/tpl-grad-macro" },
        { id: "hwm-2", seq: 52, t: ts(52), shape: "hop", role: "walk", phase: "ended", selection_ref: "swm-2", pointer_type: "hn_batch_resolver", output: { shape: "out", ok: true } },
        { id: "owm-2", seq: 53, t: ts(53), shape: "outcome", role: "detector", root: "wcm-2", r: 1, input_refs: ["wcm-2"] },
        ...mkWorldEpWithVessel(3, 60, "concept_write", "concept-db-local", 1),
      ],
    }, { write: async (r) => { wMacroUsed.push(r); return true } })
    expect(wMacroUsed.some((r) => r.gap_id === gid && r.status === "open")).toBe(false)
  })
})
