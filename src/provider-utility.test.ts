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
})
