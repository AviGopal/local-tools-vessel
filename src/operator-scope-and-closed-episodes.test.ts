// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { SHAPE_INPUTS } from "./shape-inputs"
import { closedEpisodes, type TraceRow } from "./trace-compile"

describe("operator REPO_SCOPE and verified closedEpisodes", () => {
  test("[MUST-FAIL] REPO_SCOPE tools admit role: operator asks while rhythm-only tools do not", () => {
    for (const tool of ["git_worktree", "fs_read", "fs_edit", "fs_write", "git_commit", "git_diff", "git_land", "bounded_shell"]) {
      const reqAny = (SHAPE_INPUTS[tool] as Record<string, unknown>)?.["x-requires-any"] as Array<Record<string, unknown>>
      expect(Array.isArray(reqAny)).toBe(true)
      expect(reqAny).toContainEqual({ role: "operator" })
    }
    for (const rhythmTool of ["walk_failure_detect", "trace_compile", "posterior_drift_check", "walk_trees_reclaim"]) {
      const reqAny = (SHAPE_INPUTS[rhythmTool] as Record<string, unknown>)?.["x-requires-any"] as Array<Record<string, unknown>>
      expect(reqAny).not.toContainEqual({ role: "operator" })
    }
  })

  test("[MUST-FAIL] closedEpisodes excludes tool_retired, abandoned, and passive quiet-expired detector gaps without verified resolution", () => {
    let seq = 0
    const mk = (shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({
      id: `row-${++seq}`,
      seq,
      shape,
      role,
      ...extra,
    })

    // 1. tool_retired gap closure after walk attempt -> excluded
    const gRet = mk("gap", "detector", { gap_id: "walk-failure:old_tool", status: "open" })
    const sRet = mk("selection", "walk", { root: gRet.id, a: "call/fs_read" })
    const cRet = mk("gap", "detector", { gap_id: "walk-failure:old_tool", status: "closed", walkable: false, closed_reason: "tool_retired" })

    // 2. abandoned 10x quiet_rows gap closure after walk attempt -> excluded
    const gAbn = mk("gap", "detector", { gap_id: "walk-failure:abandoned_tool", status: "open" })
    const sAbn = mk("selection", "walk", { root: gAbn.id, a: "call/fs_read" })
    const cAbn = mk("gap", "detector", {
      gap_id: "walk-failure:abandoned_tool",
      status: "closed",
      walkable: false,
      closed_reason: "no failure of this class for 20000 rows (>= 10x quiet_rows, abandoned)",
    })

    // 3. passive quiet-window expiry without gapObservation -> excluded
    const gQuiet = mk("gap", "detector", { gap_id: "walk-failure:quiet_tool", status: "open" })
    const sQuiet = mk("selection", "walk", { root: gQuiet.id, a: "call/fs_read" })
    const cQuiet = mk("gap", "detector", {
      gap_id: "walk-failure:quiet_tool",
      status: "closed",
      closed_reason: "no failure of this class for 2050 rows, and its tool was called since without it",
    })

    // 4. verified gap closure with passing detector gapObservation -> admitted
    const gOk = mk("gap", "detector", { gap_id: "horizon:unmodeled:tcp-9080", status: "open" })
    const sOk = mk("selection", "walk", { root: gOk.id, a: "call/shape_bind" })
    const obsOk = mk("gapObservation", "detector", {
      gap_id: "horizon:unmodeled:tcp-9080",
      operational_verified: true,
      verified_selection_ref: sOk.id,
      before: "failed",
      after: "passed",
      input_refs: [gOk.id, sOk.id],
    })
    const cOk = mk("gap", "detector", {
      gap_id: "horizon:unmodeled:tcp-9080",
      status: "closed",
      walkable: false,
      closed_reason: "bound_shape_verified_live",
    })

    // 5. capability verified served by detector after non-failed walk selection -> admitted
    const gCap = mk("gap", "detector", { gap_id: "walk-failure:unserved_cap", status: "open", unserved: "new_cap" })
    const sCap = mk("selection", "walk", { root: gCap.id, a: "call/git_land" })
    const cCap = mk("gap", "detector", {
      gap_id: "walk-failure:unserved_cap",
      status: "closed",
      closed_reason: "capability new_cap verified served by detector",
    })

    const closed = closedEpisodes([
      gRet, sRet, cRet,
      gAbn, sAbn, cAbn,
      gQuiet, sQuiet, cQuiet,
      gOk, sOk, obsOk, cOk,
      gCap, sCap, cCap,
    ])

    expect(closed.has(gRet.id)).toBe(false)
    expect(closed.has(gAbn.id)).toBe(false)
    expect(closed.has(gQuiet.id)).toBe(false)
    expect(closed.has(gOk.id)).toBe(true)
    expect(closed.has(gCap.id)).toBe(true)
  })
})
