// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { posteriorDriftCheck } from "./posterior-drift"
import { closedEpisodes, traceCompile } from "./trace-compile"

const ts = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

describe("Phase 1 standing.counted parity and provider_utility consolidation", () => {
  test("[MUST-FAIL] abstain/uncounted outcomes never open provider_utility and auto-close stale uncounted provider_utility gaps", async () => {
    const repoRow = { id: "rp-hz", seq: 1, t: ts(1), shape: "repository", role: "owner", writer: "owner", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev", input_refs: [] }
    const abstainEps = [1, 2, 3, 4].flatMap((idx) => {
      const b = idx * 10
      return [
        { id: `dw-${idx}`, seq: b, t: ts(b), shape: "world_changed", role: "detector", writer: "horizon-vessel", bound_shape: "hz_hn_top", input_refs: [] },
        { id: `do-${idx}`, seq: b + 1, t: ts(b + 1), shape: "outcome", role: "detector", writer: "horizon-vessel", root: `dw-${idx}`, r: 0, abstain: true, why: "unconsumed_passive_supersession", standing: { counted: false, why: "abstain" }, input_refs: [`dw-${idx}`] },
      ]
    })

    const w1: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [repoRow, ...abstainEps], write: true }, { write: async (r) => { w1.push(r); return true } })
    expect(w1.some((r) => r.shape === "gap" && r.category === "provider_utility")).toBe(false)

    // Pre-existing open provider_utility gap citing uncounted/abstain outcomes auto-closes with 0 gapObservations
    const staleOpenGap = {
      id: "gap-stale-1", seq: 60, t: ts(60), shape: "gap", role: "detector", writer: "posterior-drift-detector",
      gap_id: "provider-utility:horizon-vessel:hz_hn_top", status: "open", walkable: true, category: "provider_utility",
      vessel_id: "horizon-vessel", target_repo: "horizon-vessel", provided_shape: "hz_hn_top",
      input_refs: ["do-2", "do-3", "do-4"],
    }
    const w2: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: [repoRow, ...abstainEps, staleOpenGap], write: true }, { write: async (r) => { w2.push(r); return true } })
    expect(w2.some((r) => r.shape === "gapObservation")).toBe(false)
    expect(w2.some((r) => r.shape === "gap" && r.gap_id === staleOpenGap.gap_id && r.status === "closed" && r.closed_reason === "uncounted_passive_outcomes")).toBe(true)
  })

  test("[MUST-FAIL] counted r=0 post-deploy opens provider_utility (repo undefined) and closes with operational_verified on recovery", async () => {
    const mkEp = (idx: number, b: number, r: 0 | 1) => [
      { id: `wc-${idx}`, seq: b, t: ts(b), shape: "world_changed", role: "person", writer: "u1", what: `q${idx}`, input_refs: [] },
      { id: `sel-${idx}`, seq: b + 1, t: ts(b + 1), shape: "selection", role: "walk", writer: "walk-vessel", root: `wc-${idx}`, a: "call/hz_digest", input_refs: [`wc-${idx}`] },
      { id: `hop-${idx}`, seq: b + 2, t: ts(b + 2), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", root: `wc-${idx}`, selection_ref: `sel-${idx}`, pointer_type: "hz_digest", input_refs: [`wc-${idx}`] },
      { id: `res-${idx}`, seq: b + 3, t: ts(b + 3), shape: "hzDigestOut", role: "walk", writer: "horizon-vessel", root: `wc-${idx}`, selection_ref: `sel-${idx}`, ok: true, input_refs: [`wc-${idx}`] },
      { id: `out-${idx}`, seq: b + 4, t: ts(b + 4), shape: "outcome", role: "person", writer: "u1", root: `wc-${idx}`, r, standing: { counted: true }, input_refs: [`wc-${idx}`, `res-${idx}`] },
    ]
    const base = [
      { id: "rp-hz", seq: 1, t: ts(1), shape: "repository", role: "owner", writer: "owner", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev", input_refs: [] },
      { id: "iw-1", seq: 5, t: ts(5), shape: "infra_window", role: "owner", writer: "owner", installed: [{ repo: "horizon-vessel", head: "aaa111" }], input_refs: [] },
      ...mkEp(1, 10, 0),
      ...mkEp(2, 20, 0),
      ...mkEp(3, 30, 0),
    ]
    const w1: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({ rows: base, write: true }, { write: async (r) => { w1.push(r); return true } })
    expect(w1.some((r) => r.category === "producer_regression")).toBe(false)
    const opened = w1.find((r) => r.shape === "gap" && r.category === "provider_utility")
    expect(opened).toBeDefined()
    expect(opened?.repo).toBeUndefined()
    expect(opened?.target_repo).toBe("horizon-vessel")

    const w2: Array<Record<string, unknown>> = []
    await posteriorDriftCheck({
      rows: [
        ...base,
        { id: "g-pu", seq: 50, t: ts(50), role: "detector", writer: "posterior-drift-detector", ...opened },
        { id: "sel-fix", seq: 55, t: ts(55), shape: "selection", role: "walk", writer: "walk-vessel", root: "g-pu", a: "call/git_land", input_refs: ["g-pu"] },
        ...mkEp(4, 70, 1),
        ...mkEp(5, 80, 1),
      ],
      write: true,
    }, { write: async (r) => { w2.push(r); return true } })
    expect(w2.some((r) => r.shape === "gapObservation" && r.operational_verified === true && r.verified_selection_ref === "sel-fix")).toBe(true)
    expect(w2.some((r) => r.shape === "gap" && r.gap_id === opened?.gap_id && r.status === "closed")).toBe(true)
  })

  test("[MUST-FAIL] traceCompile ignores abstain outcomes in rejectedIds and closes upstream conceptStored root on concept_id consumption", async () => {
    const pool = [
      { id: "w-prod", seq: 1, t: ts(1), shape: "world_changed", role: "detector", bound_shape: "hz_feed", observed: [101, 102, 103] },
      { id: "s-prod", seq: 2, t: ts(2), shape: "selection", role: "walk", root: "w-prod", a: "call/concept_write" },
      { id: "cs-1", seq: 3, t: ts(3), shape: "conceptStored", role: "walk", root: "w-prod", selection_ref: "s-prod", call_id: "c-1", concept_id: "concept_abc123", input_refs: ["w-prod"] },
      // Passive abstain does not poison w-prod in rejectedIds
      { id: "o-abs", seq: 4, t: ts(4), shape: "outcome", role: "detector", root: "w-prod", r: 0, abstain: true, standing: { counted: false, why: "abstain" }, input_refs: ["w-prod"] },
      // Downstream non-stalled episode consumes concept_abc123 via uses
      { id: "w-cons", seq: 10, t: ts(10), shape: "world_changed", role: "person", what: "use feed" },
      { id: "s-cons", seq: 11, t: ts(11), shape: "selection", role: "walk", root: "w-cons", a: "produce/answer/ch1" },
      { id: "ans-cons", seq: 12, t: ts(12), shape: "answer", role: "described", root: "w-cons", selection_ref: "s-cons", uses: ["concept_abc123"], text: "ok" },
    ]
    const closed = closedEpisodes(pool)
    expect(closed.has("w-prod")).toBe(true)

    // Fan-out traceCompile collapses >= 2 indexed calls into one for_each step
    const fanPool = [
      { id: "w-fan", seq: 20, t: ts(20), shape: "world_changed", role: "detector", writer: "horizon-vessel", bound_shape: "hz_items", observed: [101, 102, 103] },
      ...[0, 1, 2].flatMap((k) => {
        const idVal = 101 + k
        return [
          { id: `sf-${k}`, seq: 21 + k * 3, t: ts(21 + k * 3), shape: "selection", role: "walk", root: "w-fan", a: "call/hz_item" },
          { id: `hfs-${k}`, seq: 22 + k * 3, t: ts(22 + k * 3), shape: "hop", phase: "started", kind: "call", role: "walk", root: "w-fan", selection_ref: `sf-${k}`, call_id: `cf-${k}`, pointer_type: "hz_item", args: { id: idVal } },
          { id: `hfe-${k}`, seq: 23 + k * 3, t: ts(23 + k * 3), shape: "hop", phase: "ended", kind: "call", role: "walk", root: "w-fan", selection_ref: `sf-${k}`, call_id: `cf-${k}`, pointer_type: "hz_item", output: { shape: "hzItemOut", id: idVal, title: `t-${idVal}` } },
        ]
      }),
      { id: "o-fan", seq: 35, t: ts(35), shape: "outcome", role: "detector", root: "w-fan", r: 1, input_refs: ["w-fan"] },
    ]
    const written: Array<Record<string, unknown>> = []
    await traceCompile({ rows: fanPool, write: true, selection_ref: "sel-tc-fan" }, { write: async (r) => { written.push(r); return true } })
    const tpl = written.find((r) => r.shape === "activity_template") as { calls?: Array<{ shape: string; for_each?: { over: string; as?: string }; pointer: Record<string, unknown> }> } | undefined
    expect(tpl).toBeDefined()
    expect(tpl?.calls).toHaveLength(1)
    expect(tpl?.calls?.[0]).toMatchObject({
      shape: "hz_item",
      for_each: { over: "sig.in[0].observed", as: "item" },
      pointer: { id: "{{ item }}" },
    })
  })

  test("[MUST-FAIL] posteriorDriftCheck closes internal gap-diagnostic graduation templates and superseded pull-sync-unhealthy gaps", async () => {
    const gapDiagTpl = {
      id: "bce1dec4d3d57cb922265d5a2d3cea62354b7ac9831ecc9564f4c0e80f3d5326",
      seq: 1,
      t: ts(1),
      shape: "activity_template",
      role: "walk",
      sig: { in: ["gap"], out: ["uiViewState", "boundedShellResult"] },
      calls: [
        { shape: "uiViewState", pointer: { region: "landing" } },
        { shape: "bounded_shell", pointer: { command: "echo ok" } },
      ],
      own_stats: { n: 10, alpha: 10, beta: 1, from: "cell" },
    }
    const openGradGap = {
      id: "g-grad-diag",
      seq: 10,
      t: ts(10),
      shape: "gap",
      role: "detector",
      gap_id: "graduation:bce1dec4d3d57cb9",
      status: "open",
      walkable: true,
      repo: "horizon-vessel",
      category: "resolver_graduation",
      template_ref: gapDiagTpl.id,
    }
    const openUnhealthy = {
      id: "g-ps-unhealthy",
      seq: 10,
      t: ts(10),
      shape: "gap",
      role: "detector",
      gap_id: "pull-sync-unhealthy-local-tools-vessel",
      status: "open",
      category: "service_failure",
    }
    const openUnhealthyNoInfra = {
      id: "g-ps-unhealthy-other",
      seq: 10,
      t: ts(10),
      shape: "gap",
      role: "detector",
      gap_id: "pull-sync-unhealthy-records-vessel",
      status: "open",
      category: "service_failure",
    }
    const iwHz = {
      id: "iw-hz",
      seq: 700,
      t: ts(700),
      shape: "infra_window",
      role: "owner",
      installed: [{ repo: "horizon-vessel", commit: "newsha" }],
    }
    const iwLt = {
      id: "iw-lt",
      seq: 20,
      t: ts(20),
      shape: "infra_window",
      role: "owner",
      installed: [{ repo: "local-tools-vessel", commit: "newsha" }],
    }

    const written: Array<Record<string, unknown>> = []
    const rep = await posteriorDriftCheck(
      { rows: [gapDiagTpl, openGradGap, openUnhealthy, openUnhealthyNoInfra, iwLt, iwHz], write: true },
      { write: async (r) => { written.push(r); return true } },
    )
    expect(rep.graduation_count).toBe(0)
    expect(written.some((r) => r.gap_id === "graduation:bce1dec4d3d57cb9" && r.status === "closed" && r.walkable === false && r.closed_reason === "unserved_or_retired_template")).toBe(true)
    expect(written.some((r) => r.gap_id === "pull-sync-unhealthy-local-tools-vessel" && r.status === "closed" && r.walkable === false && r.closed_reason === "superseded_by_pull_sync_convergence")).toBe(true)
    expect(written.some((r) => r.gap_id === "pull-sync-unhealthy-records-vessel")).toBe(false)
  })
})
