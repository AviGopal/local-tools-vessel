// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { type TraceRow, closedEpisodes, compileEpisodeTraces, traceCompile } from "../src/trace-compile"

const mk = (id: string, seq: number, shape: string, role: string, extra: Record<string, unknown> = {}): TraceRow => ({
  id,
  seq,
  t: new Date(1700000000000 + seq * 1000).toISOString(),
  writer: role === "walk" ? "walk-vessel" : role,
  role,
  shape,
  ...extra,
})

describe("Compounding guarded trace compilation & live WAL seam regressions", () => {
  test("preserves request.uses chain before uiView_write, tokenizes delimiters in answer(13), resolves standing outcomes, and closes cross-episode producers", () => {
    const pool: TraceRow[] = [
      mk("g-surf", 1, "gap", "detector", { gap_id: "surface:perception:landing", status: "open", detail: "unrepresented_shape:answer(13)" }),
      // Step 0: uiViewState (referenced via request.uses on step 1)
      mk("req-0", 2, "request", "described", { root: "g-surf", pointer: { type: "uiViewState", target: "landing" } }),
      mk("sel-0", 3, "selection", "walk", { a: "call/uiViewState", from: "req-0", root: "g-surf" }),
      mk("h0-s", 4, "hop", "walk", { phase: "started", kind: "call", call_id: "c0", selection_ref: "sel-0", pointer_type: "uiViewState", args: { target: "landing" } }),
      mk("h0-e", 5, "hop", "walk", { phase: "ended", kind: "call", call_id: "c0", selection_ref: "sel-0", pointer_type: "uiViewState", output: { shape: "uiViewState", target: "landing", view_id: "v-landing" } }),
      mk("ans-0", 6, "uiViewState", "walk", { selection_ref: "sel-0", call_id: "c0", root: "g-surf", target: "landing", view_id: "v-landing" }),
      // Step 1: uiView_write (LLM-drafted request with uses: ["ans-0"], empty boundRefs)
      mk("req-1", 7, "request", "described", { root: "g-surf", uses: ["ans-0"], pointer: { type: "uiView_write", target: "landing", add_shape: "answer" } }),
      mk("sel-1", 8, "selection", "walk", { a: "call/uiView_write", from: "req-1", root: "g-surf" }),
      mk("h1-s", 9, "hop", "walk", { phase: "started", kind: "call", call_id: "c1", selection_ref: "sel-1", pointer_type: "uiView_write", args: { target: "landing", add_shape: "answer" } }),
      mk("h1-e", 10, "hop", "walk", { phase: "ended", kind: "call", call_id: "c1", selection_ref: "sel-1", pointer_type: "uiView_write", output: { shape: "uiViewWriteResult", ok: true } }),
      mk("ans-1", 11, "uiViewWriteResult", "walk", { selection_ref: "sel-1", call_id: "c1", root: "g-surf", ok: true }),
      // Described answer uses ans-1 (triggers hasUsesSink)
      mk("desc-ans", 12, "answer", "described", { root: "g-surf", uses: ["ans-1"], text: "updated" }),
      // Standing outcome test: r=1 at seq 13 replaced by r=0 at seq 14 on g-retracted; r=0 at seq 15 replaced by r=1 at seq 16 on g-surf
      mk("g-retracted", 13, "world_changed", "detector", { target: "old" }),
      mk("o-old-1", 14, "outcome", "person", { writer: "person", r: 1, input_refs: ["g-retracted"] }),
      mk("o-old-0", 15, "outcome", "person", { writer: "person", r: 0, input_refs: ["g-retracted"] }),
      mk("o-surf-0", 16, "outcome", "detector", { writer: "detector", r: 0, input_refs: ["g-surf"] }),
      mk("o-surf-1", 17, "outcome", "detector", { writer: "detector", r: 1, input_refs: ["g-surf"] }),
      // Cross-episode consumption producer (zero person rows)
      mk("w-prod", 18, "world_changed", "detector", { target: "feed" }),
      mk("s-prod", 19, "selection", "walk", { a: "call/fetch_feed", root: "w-prod" }),
      mk("row-prod", 20, "feedRow", "walk", { selection_ref: "s-prod", call_id: "cp", root: "w-prod", input_refs: ["w-prod"] }),
      mk("w-cons", 21, "world_changed", "detector", { target: "summary" }),
      mk("s-cons", 22, "selection", "walk", { a: "call/summarize", root: "w-cons", input_refs: ["w-cons", "row-prod"] }),
    ]

    const closed = closedEpisodes(pool)
    expect(closed.has("g-surf")).toBe(true)
    expect(closed.has("g-retracted")).toBe(false)
    expect(closed.has("w-prod")).toBe(true)

    const compiled = compileEpisodeTraces(pool, "g-surf")
    expect(compiled).toHaveLength(1)
    expect(compiled[0]!.calls.map((c) => c.shape)).toEqual(["uiViewState", "uiView_write"])
  })

  test("synthesizes 4-branch Ville-guarded macro_0 from landing@8-shaped defect episodes and recursively folds macro_1 -> macro_0", async () => {
    const pool: TraceRow[] = [
      mk("cred-1", 1, "credits", "owner", { target: "activity_template", offer_at: 2 }),
    ]
    let seq = 2
    const defects = ["a", "b", "c", "d"] as const
    // 12 closed episodes (3 per defect) with noisy metadata fields on uiViewState
    for (let rep = 0; rep < 3; rep++) {
      for (const d of defects) {
        const gid = `g-${d}-${rep}`
        const defObj = { a: d === "a", b: d === "b", c: d === "c", d: d === "d" }
        pool.push(mk(gid, seq++, "gap", "detector", { gap_id: `gap:${d}:${rep}`, status: "open", target: "landing" }))
        const s0 = `s0-${gid}`, c0 = `c0-${gid}`
        pool.push(mk(s0, seq++, "selection", "walk", { a: "call/uiViewState", root: gid }))
        pool.push(mk(`h0s-${gid}`, seq++, "hop", "walk", { phase: "started", kind: "call", call_id: c0, selection_ref: s0, pointer_type: "uiViewState", args: { target: "landing" } }))
        pool.push(mk(`h0e-${gid}`, seq++, "hop", "walk", { phase: "ended", kind: "call", call_id: c0, selection_ref: s0, pointer_type: "uiViewState", output: { shape: "uiViewState", target: "landing", noise_flag: rep % 2 === 0, noise_num: rep, defects: defObj } }))
        const s1 = `s1-${gid}`, c1 = `c1-${gid}`, fixShape = `fix_${d}`
        pool.push(mk(s1, seq++, "selection", "walk", { a: `call/${fixShape}`, root: gid }))
        pool.push(mk(`h1s-${gid}`, seq++, "hop", "walk", { phase: "started", kind: "call", call_id: c1, selection_ref: s1, pointer_type: fixShape, args: { target: "landing" } }))
        pool.push(mk(`h1e-${gid}`, seq++, "hop", "walk", { phase: "ended", kind: "call", call_id: c1, selection_ref: s1, pointer_type: fixShape, output: { shape: "fixResult", ok: true } }))
        pool.push(mk(`o-${gid}`, seq++, "outcome", "detector", { r: 1, input_refs: [gid] }))
      }
    }

    const res0 = await traceCompile({ rows: pool, write: false })
    const tpls0 = res0.templates as Array<{ sig: { in: string[]; out: string[] }; calls: Array<{ shape: string; pointer: Record<string, unknown>; when?: Record<string, unknown> }> }>
    const macro0 = tpls0.find((t) => t.calls.some((c) => c.when !== undefined))
    expect(macro0).toBeDefined()
    expect(macro0!.calls).toHaveLength(5)
    expect(macro0!.calls[0]!.shape).toBe("uiViewState")
    expect(macro0!.calls[0]!.when).toBeUndefined()
    for (const d of defects) {
      const step = macro0!.calls.find((c) => c.shape === `fix_${d}`)
      expect(step).toBeDefined()
      expect(step!.when).toEqual({ [`calls.0.output.defects.${d}`]: true })
    }

    // Now add macro_0 to the pool as an admitted activity_template and add 2 closed 3-step episodes [uiViewState, fix_a/b, verify_view]
    const macro0Id = "tpl-macro-0"
    pool.push(mk(macro0Id, seq++, "activity_template", "walk", { sig: macro0!.sig, calls: macro0!.calls }))
    for (const [idx, d] of (["a", "b"] as const).entries()) {
      const gid = `g-l2-${idx}`
      const defObj = { a: d === "a", b: d === "b", c: false, d: false }
      pool.push(mk(gid, seq++, "gap", "detector", { gap_id: `gap:l2:${idx}`, status: "open", target: "landing" }))
      const s0 = `s0-${gid}`, c0 = `c0-${gid}`
      pool.push(mk(s0, seq++, "selection", "walk", { a: "call/uiViewState", root: gid }))
      pool.push(mk(`h0s-${gid}`, seq++, "hop", "walk", { phase: "started", kind: "call", call_id: c0, selection_ref: s0, pointer_type: "uiViewState", args: { target: "landing" } }))
      pool.push(mk(`h0e-${gid}`, seq++, "hop", "walk", { phase: "ended", kind: "call", call_id: c0, selection_ref: s0, pointer_type: "uiViewState", output: { shape: "uiViewState", target: "landing", defects: defObj } }))
      const s1 = `s1-${gid}`, c1 = `c1-${gid}`, fixShape = `fix_${d}`
      pool.push(mk(s1, seq++, "selection", "walk", { a: `call/${fixShape}`, root: gid }))
      pool.push(mk(`h1s-${gid}`, seq++, "hop", "walk", { phase: "started", kind: "call", call_id: c1, selection_ref: s1, pointer_type: fixShape, args: { target: "landing" } }))
      pool.push(mk(`h1e-${gid}`, seq++, "hop", "walk", { phase: "ended", kind: "call", call_id: c1, selection_ref: s1, pointer_type: fixShape, output: { shape: "fixResult", ok: true } }))
      const s2 = `s2-${gid}`, c2 = `c2-${gid}`
      pool.push(mk(s2, seq++, "selection", "walk", { a: "call/verify_view", root: gid }))
      pool.push(mk(`h2s-${gid}`, seq++, "hop", "walk", { phase: "started", kind: "call", call_id: c2, selection_ref: s2, pointer_type: "verify_view", args: { target: "landing" } }))
      pool.push(mk(`h2e-${gid}`, seq++, "hop", "walk", { phase: "ended", kind: "call", call_id: c2, selection_ref: s2, pointer_type: "verify_view", output: { shape: "verifyResult", ok: true } }))
      pool.push(mk(`o-${gid}`, seq++, "outcome", "detector", { r: 1, input_refs: [gid] }))
    }

    const res1 = await traceCompile({ rows: pool, write: false })
    const tpls1 = res1.templates as Array<{ sig: { in: string[]; out: string[] }; calls: Array<{ shape: string; pointer: Record<string, unknown> }> }>
    const macro1 = tpls1.find((t) => t.calls.length === 2 && t.calls[0]!.shape === "activity_template" && t.calls[0]!.pointer.template_ref === macro0Id && t.calls[1]!.shape === "verify_view")
    expect(macro1).toBeDefined()
  })

  test("[MUST-FAIL] specializes unselective multi-step walk templates with sig.where + supersedes while preserving selective parameterized templates idempotently", async () => {
    const written: Array<Record<string, unknown>> = []
    let seq = 1
    const pool: TraceRow[] = [
      mk("cred-1", seq++, "credits", "owner", { target: "activity_template", offer_at: 2 }),
      mk("sel-tc", seq++, "selection", "walk", { a: "call/trace_compile", writer: "walk-vessel" }),
      mk("hop-tc", seq++, "hop", "walk", { phase: "started", kind: "call", call_id: "ctc", selection_ref: "sel-tc", pointer_type: "trace_compile" }),
      // 2 surface_perception origin gaps across distinct surface regions sharing category
      mk("g-ui-1", seq++, "gap", "detector", { gap_id: "surface:perception:landing", status: "open", category: "surface_perception" }),
      mk("g-ui-2", seq++, "gap", "detector", { gap_id: "surface:perception:detail", status: "open", category: "surface_perception" }),
      // 2 unmodeled_horizon origin gaps (have selective kind + target fields)
      mk("g-hz-1", seq++, "gap", "detector", { gap_id: "horizon:unmodeled:tcp-9478", status: "open", category: "unmodeled_horizon", kind: "tcp", target: "127.0.0.1:9478" }),
      mk("g-hz-2", seq++, "gap", "detector", { gap_id: "horizon:unmodeled:http-8080", status: "open", category: "unmodeled_horizon", kind: "http", target: "http://127.0.0.1:8080" }),
    ]
    // 25 heterogeneous non-surface open gap rows
    for (let i = 0; i < 25; i++) {
      pool.push(mk(`g-other-${i}`, seq++, "gap", "detector", { gap_id: `drift:tpl:${i}`, status: "open", category: "posterior_drift", repo: i % 2 === 0 ? "walk-vessel" : "records-vessel", template_ref: `tpl-${i}` }))
    }
    // Pre-existing unselective 2-step template (zero sig.in[0] placeholders) + composite wrapper around it
    pool.push(mk("tpl-broad-ui", seq++, "activity_template", "walk", {
      sig: { in: ["gap"], out: ["uiViewState", "boundedShellResult"] },
      calls: [
        { shape: "uiViewState", pointer: { region: "landing" } },
        { shape: "bounded_shell", pointer: { command: "grep -rn unrepresented /vessels/human-surface-vessel" } },
      ],
      input_refs: ["g-ui-1", "g-ui-2"],
    }))
    pool.push(mk("tpl-wrap-ui", seq++, "activity_template", "walk", {
      sig: { in: ["gap"], out: ["uiViewState", "boundedShellResult", "codeReadResult"] },
      calls: [
        { shape: "activity_template", pointer: { template_ref: "tpl-broad-ui" } },
        { shape: "code_read_lines", pointer: { path: "/vessels/human-surface-vessel/src/surface-watch.ts", start_line: 1, end_line: 50 } },
      ],
      input_refs: ["g-ui-1", "g-ui-2"],
    }))
    // Pre-existing selective template (binds kind + target, absent on 100% of drift gaps) -> MUST NOT be locked to category
    pool.push(mk("tpl-selective-hz", seq++, "activity_template", "walk", {
      sig: { in: ["gap"], out: ["targetDescriptor"] },
      calls: [{ shape: "target_inspect", pointer: { kind: "{{ sig.in[0].kind }}", target: "{{ sig.in[0].target }}" } }],
      input_refs: ["g-hz-1", "g-hz-2"],
    }))

    const res1 = await traceCompile({ rows: pool, selection_ref: "sel-tc" }, {
      write: async (row) => {
        written.push(row)
        pool.push(mk(`tpl-new-${written.length}`, seq++, "activity_template", "walk", row))
        return true
      },
    })
    expect(res1.written).toBe(1)
    expect(written).toHaveLength(1)
    expect(written[0]!.supersedes).toEqual(["tpl-broad-ui"])
    expect((written[0]!.sig as { where?: unknown }).where).toEqual([{ category: "surface_perception" }])

    // Second tick on updated pool is 100% idempotent (0 writes, wrapper skipped, selective template untouched)
    const res2 = await traceCompile({ rows: pool, selection_ref: "sel-tc" }, {
      write: async (row) => { written.push(row); return true },
    })
    expect(res2.written).toBe(0)
  })
})
