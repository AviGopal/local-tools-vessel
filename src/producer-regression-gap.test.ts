// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { posteriorDriftCheck } from "./posterior-drift"

const ts = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

describe("Stage 1 producer_regression walkable gap detector", () => {
  test("[MUST-FAIL] opens walkable producer_regression gap on post-deploy person r=0 and auto-closes when a newer gitLand deploys", async () => {
    const baseRows = [
      { id: "rp-1", seq: 1, t: ts(1), shape: "repository", role: "owner", writer: "owner", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev", input_refs: [] },
      // Walk lands a graduated resolver in horizon-vessel
      { id: "g-grad", seq: 5, t: ts(5), shape: "gap", role: "detector", writer: "posterior-drift-detector", gap_id: "grad-hn", status: "open", input_refs: [] },
      { id: "sel-diff", seq: 6, t: ts(6), shape: "selection", role: "walk", writer: "walk-vessel", root: "g-grad", a: "call/trace_compile_graduated_resolver", input_refs: ["g-grad"] },
      { id: "diff-1", seq: 7, t: ts(7), shape: "gitDiff", role: "walk", writer: "local-tools-vessel", root: "g-grad", selection_ref: "sel-diff", repo: "horizon-vessel", shape_name: "hz_hn_digest", input_refs: ["g-grad"] },
      { id: "sel-land-1", seq: 8, t: ts(8), shape: "selection", role: "walk", writer: "walk-vessel", root: "g-grad", a: "call/git_land", input_refs: ["g-grad", "diff-1"] },
      { id: "hop-land-1", seq: 9, t: ts(9), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", selection_ref: "sel-land-1", output: { shape: "gitLand", ok: true, pushed: true, repo: "horizon-vessel", head: "aaa111222333444" }, input_refs: ["sel-land-1"] },
      { id: "iw-1", seq: 10, t: ts(10), shape: "infra_window", role: "owner", writer: "owner", installed: [{ repo: "horizon-vessel", head: "aaa111222333444" }], input_refs: [] },
      // Post-deploy person episode uses the graduated resolver and gets r=0
      { id: "wc-1", seq: 20, t: ts(20), shape: "world_changed", role: "person", writer: "u1", what: "show hn digest", input_refs: [] },
      { id: "sel-use-1", seq: 21, t: ts(21), shape: "selection", role: "walk", writer: "walk-vessel", root: "wc-1", a: "call/hz_hn_digest", input_refs: ["wc-1"] },
      { id: "out-0", seq: 22, t: ts(22), shape: "outcome", role: "person", writer: "u1", root: "wc-1", r: 0, input_refs: ["wc-1"] },
    ]

    const written1: Array<Record<string, unknown>> = []
    const r1 = await posteriorDriftCheck({ rows: baseRows, write: true }, { write: async (row) => { written1.push(row); return true } })
    expect(r1.ok).toBe(true)
    const openedGap = written1.find((g) => g.shape === "gap" && g.category === "producer_regression")
    expect(openedGap).toBeDefined()
    expect(openedGap).toMatchObject({
      gap_id: "producer-regression:horizon-vessel:aaa111222333",
      status: "open",
      walkable: true,
      category: "producer_regression",
      repo: "horizon-vessel",
      landed_head: "aaa111222333444",
      input_refs: ["hop-land-1", "out-0"],
    })

    // Now a newer gitLand on horizon-vessel lands and deploys via infra_window -> auto-closes the old gap
    const written2: Array<Record<string, unknown>> = []
    const r2 = await posteriorDriftCheck({
      rows: [
        ...baseRows,
        { id: "gap-pr-1", seq: 30, t: ts(30), role: "detector", writer: "posterior-drift-detector", ...openedGap },
        { id: "sel-land-2", seq: 40, t: ts(40), shape: "selection", role: "walk", writer: "walk-vessel", root: "gap-pr-1", a: "call/git_land", input_refs: ["gap-pr-1"] },
        { id: "hop-land-2", seq: 41, t: ts(41), shape: "hop", phase: "ended", kind: "call", role: "walk", writer: "walk-vessel", selection_ref: "sel-land-2", output: { shape: "gitLand", ok: true, pushed: true, repo: "horizon-vessel", head: "bbb555666777888" }, input_refs: ["sel-land-2"] },
        { id: "iw-2", seq: 42, t: ts(42), shape: "infra_window", role: "owner", writer: "owner", installed: [{ repo: "horizon-vessel", head: "bbb555666777888" }], input_refs: [] },
      ],
      write: true,
    }, { write: async (row) => { written2.push(row); return true } })
    expect(r2.ok).toBe(true)
    const closedGap = written2.find((g) => g.shape === "gap" && g.gap_id === "producer-regression:horizon-vessel:aaa111222333" && g.status === "closed")
    expect(closedGap).toBeDefined()
    expect(closedGap).toMatchObject({
      status: "closed",
      walkable: false,
      closed_reason: "superseded_by_newer_git_land",
    })
  })
})
