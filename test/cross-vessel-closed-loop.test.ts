// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { posteriorDriftCheck } from "../src/posterior-drift"
import { traceCompile } from "../src/trace-compile"

const REPOS_ROOT = process.env.SUBSTRATE_REPOS_DIR ?? resolve(import.meta.dir, "../..")
const VESSELS = ["records-vessel", "horizon-vessel", "walk-vessel", "described-shape-vessel", "local-tools-vessel"] as const
const hasAllVessels = VESSELS.every((v) => existsSync(join(REPOS_ROOT, v, "package.json")))

const ts = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

type WalRow = Record<string, unknown> & { id: string; seq: number; t: string; shape: string; role: string; writer: string }

describe.skipIf(!hasAllVessels)("unmocked 5-vessel cross-contract gates", () => {
  for (const [k, v] of Object.entries({
    WALK_VESSEL_ID: "walk-vessel",
    WALK_ENDPOINT: "http://127.0.0.1:1",
    WALK_PORT: "0",
    DESCRIBED_VESSEL_ID: "described-gate",
    DESCRIBED_PORT: "0",
    DESCRIBED_ENDPOINT: "http://127.0.0.1:1",
    DISCOVERY_URL: "http://127.0.0.1:1",
    DISCOVERY_ENDPOINT: "http://127.0.0.1:1",
    IDENTITY_VESSEL_URL: "http://127.0.0.1:1",
    METABOB_API_KEY: "cross-vessel-test-key",
    HORIZON_VESSEL_ID: "horizon-vessel",
  })) process.env[k] ??= v

  test("[MUST-FAIL] Gate 0: hard LOC ceilings, Walk Trio budget, and zero domain/prosthetic/external-URL cheats across 5 vessels", () => {
    const ceilings: Record<string, number> = {
      "records-vessel": 2615,
      "walk-vessel": 1618,
      "described-shape-vessel": 1170,
      "horizon-vessel": 2015,
    }
    const bannedTokens = [
      "READABLE_KEYS", "GRAD_SHAPE_RE", "matchedGradShape", "diffShapesByTree",
      "STATEFUL_CALL_SHAPES", "prior_episode_steps", "episode_requests", "cut_tails",
      "stripViewObj", "compactViewState", "EXPLORATORY_CALLS", "EXPLORATORY_SHAPES",
    ]
    const allowedHost = /^(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|localhost|\[::1\]|(?:[A-Za-z0-9-]+\.)*(?:test|example|invalid|localhost)|example\.(?:com|org|net)|(?:www\.)?w3\.org|json-schema\.org)$/i
    const locByRepo: Record<string, number> = {}
    for (const v of VESSELS) {
      const srcDir = join(REPOS_ROOT, v, "src")
      let loc = 0
      for (const f of readdirSync(srcDir)) {
        if (!f.endsWith(".ts") || /\.(test|spec)\.ts$/.test(f)) continue
        const text = readFileSync(join(srcDir, f), "utf8")
        loc += text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
        for (const tok of bannedTokens) {
          expect(text.includes(tok)).toBe(false)
        }
        for (const line of text.split("\n")) {
          const t = line.trimStart()
          if (t.startsWith("//") || t.startsWith("*")) continue
          for (const m of line.matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?=[/:?"'`)\s]|$)/g)) {
            const host = m[1] ?? ""
            expect(allowedHost.test(host) || (v === "local-tools-vessel" && host === "openrouter.ai")).toBe(true)
          }
        }
      }
      locByRepo[v] = loc
      if (v in ceilings) expect(loc).toBeLessThanOrEqual(ceilings[v]!)
    }
    const walkTrioLoc = locByRepo["records-vessel"]! + locByRepo["walk-vessel"]! + locByRepo["described-shape-vessel"]!
    expect(walkTrioLoc).toBeLessThanOrEqual(5390)
  })

  test("[MUST-FAIL] Gate 1: horizon abstain -> records standing.counted:false -> walk $0 run/wait-for quiescence -> posteriorDriftCheck opens 0 gaps & closes stale uncounted gap, while counted r=0 opens & closes provider_utility", async () => {
    const { grades, gapObservations, foldFrom } = await import(join(REPOS_ROOT, "records-vessel/src/fold.ts"))
    const { boundShapes, lastObservedDigests, lastEmittedDigests, lastObservedData, observedTargets } = await import(join(REPOS_ROOT, "horizon-vessel/src/bind.ts")).then(async (b) => ({
      ...b,
      ...(await import(join(REPOS_ROOT, "horizon-vessel/src/watch.ts"))),
    }))
    const { runWatch } = await import(join(REPOS_ROOT, "horizon-vessel/src/watch.ts"))
    const { applicable } = await import(join(REPOS_ROOT, "walk-vessel/src/applicable.ts"))
    const { choices, choose } = await import(join(REPOS_ROOT, "walk-vessel/src/loop.ts"))

    const origFetch = globalThis.fetch
    let seq = 1
    const wal: WalRow[] = []
    const append = (row: Record<string, unknown>, writer: string, role: string): WalRow => {
      const r: WalRow = {
        id: String(row.id ?? `r-${seq}`),
        seq: seq++,
        t: ts(seq),
        writer,
        role,
        shape: String(row.shape ?? "unknown"),
        input_refs: [],
        ...row,
      }
      wal.push(r)
      return r
    }

    append({ shape: "repository", repo: "horizon-vessel", vessel_id: "horizon-vessel", branch: "dev" }, "owner", "owner")
    append({ shape: "channel", id: "ch1", calls: [{ pointer: { type: "llm_completion", model: "m1" } }] }, "owner", "owner")
    append({ shape: "shape_schema", target: "request", inputs: ["world_changed"], schema: { type: "object" } }, "owner", "owner")
    append({ shape: "shape_schema", target: "answer", inputs: ["world_changed"], schema: { type: "object" } }, "owner", "owner")
    append({ shape: "credits", target: "travel", w_person: 1, w_lapse: 1, w_close: 1, gamma: 0.9, depth: 8 }, "owner", "owner")

    let feedVersion = 1
    const feedSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json([1000 + feedVersion, 2000 + feedVersion, 3000 + feedVersion])
      },
    })

    const savedBounds = new Map(boundShapes)
    boundShapes.clear()
    lastObservedDigests.clear()
    lastEmittedDigests.clear()
    lastObservedData.clear()
    observedTargets.clear()

    const feedUrl = `http://127.0.0.1:${feedSrv.port}/feed.json`
    boundShapes.set("hz_gate1_feed", {
      shape_name: "hz_gate1_feed",
      answer_shape: "hz_gate1_feedOut",
      target: feedUrl,
      driver_spec: { kind: "http", method: "GET", response_format: "json", mutates: false },
      input_schema: { type: "object", properties: {} },
      mutates: false,
      description: "Gate 1 feed",
    })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith(`http://127.0.0.1:${feedSrv.port}`)) return origFetch(input, init)
      const body = init?.body ? JSON.parse(String(init.body)) as { pointer?: Record<string, unknown> } : {}
      const p = body.pointer ?? {}
      if (p.type === "record_read") {
        if (p.head === true) return Response.json({ at_seq: wal.at(-1)?.seq ?? 0 })
        let res = [...wal]
        if (typeof p.shape === "string") res = res.filter((r) => r.shape === p.shape)
        if (typeof p.after_seq === "number") { const afterSeq = p.after_seq; res = res.filter((r) => r.seq > afterSeq) }
        if (p.where && typeof p.where === "object") {
          for (const [k, v] of Object.entries(p.where as Record<string, unknown>)) res = res.filter((r) => r[k] === v)
        }
        return Response.json(res)
      }
      if (p.type === "record_write") {
        const w = append(p.row as Record<string, unknown>, String(p.writer ?? "horizon-vessel"), String(p.role ?? "detector"))
        return Response.json(w)
      }
      if (p.type === "vesselCapability") return Response.json({ content: { vessels: [{ vesselId: "v1" }] } })
      if (p.type === "shapeDescriptions") return Response.json({ shape_inputs: {}, shape_answers: {} })
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    try {
      // Poll 1: baseline
      await runWatch({ type: "target_watch", write: true })
      // Poll 2..5: 4 passive world deltas handled by $0 run/<tpl> conceptStored sink -> detRunSettled offers 0 produce/* -> superseded passively -> abstain: true
      for (let k = 0; k < 4; k++) {
        feedVersion++
        await runWatch({ type: "target_watch", write: true })
        const latestWc = wal.filter((r) => r.shape === "world_changed" && r.bound_shape === "hz_gate1_feed").at(-1)!
        const sel = append({ shape: "selection", arm: "treated", root: latestWc.id, a: "run/tpl-g1-ingest", cell: "run/tpl-g1-ingest|det", input_refs: [latestWc.id] }, "walk-vessel", "walk")
        append({ shape: "hop", phase: "ended", kind: "run", root: latestWc.id, selection_ref: sel.id, call_id: `cg1-${k}`, pointer_type: "hz_gate1_ingestor", output: { shape: "conceptStored", concept_id: `concept_g1_${k}` }, input_refs: [latestWc.id] }, "walk-vessel", "walk")
        append({ shape: "conceptStored", root: latestWc.id, selection_ref: sel.id, call_id: `cg1-${k}`, concept_id: `concept_g1_${k}`, input_refs: [latestWc.id] }, "walk-vessel", "walk")
        // Verify walk-vessel settles at $0 after completed run/<tpl> (0 produce/request, 0 produce/answer)
        const cands = await applicable(wal as any, [], Date.now(), { root: latestWc.id }) as Array<{ id: string }>
        expect(cands.some((c) => c.id.startsWith("produce/request") || c.id.startsWith("produce/answer"))).toBe(false)
      }
      // One more delta to supersede the 4th ask, and verify $0 wait-for beats collapsed paid produce/* on unawaited detector feeds
      feedVersion++
      await runWatch({ type: "target_watch", write: true })
      const noiseWc = wal.filter((r) => r.shape === "world_changed" && r.bound_shape === "hz_gate1_feed").at(-1)!
      const optsNoise = await choices(wal.filter((r) => r.role === "owner") as any, [{ root: noiseWc as any, rows: [noiseWc as any], awaits: true }], Date.now())
      expect(optsNoise.some((o: any) => o.cand.kind === "wait-for")).toBe(true)
      const collapsedPosts = optsNoise.map((o: any) => o.cand.kind === "wait-for" ? { alpha: 1, beta: 1, usd: 0 } : { alpha: 1, beta: 6, usd: 0.005 })
      expect(optsNoise[choose(7, optsNoise, collapsedPosts)]!.cand.kind).toBe("wait-for")

      const abstainOuts = wal.filter((r) => r.shape === "outcome" && r.abstain === true)
      expect(abstainOuts.length).toBeGreaterThanOrEqual(4)

      // Real records-vessel fold marks every abstain outcome as refused: "abstain" (counted: false)
      const headSeq = wal.at(-1)!.seq
      const foldedGrades = grades(wal as any, headSeq, headSeq)
      const gradeById = new Map(foldedGrades.map((g: any) => [g.id, g]))
      const enrichedWal = wal.map((r) => {
        if (r.shape !== "outcome") return r
        const g = gradeById.get(r.id) as { ok?: boolean; refused?: string } | undefined
        return g ? { ...r, standing: g.ok ? { counted: true } : { counted: false, why: g.refused ?? "refused" } } : r
      })
      for (const ao of abstainOuts) {
        const g = gradeById.get(ao.id) as { ok?: boolean; refused?: string } | undefined
        expect(g?.ok).toBe(false)
        expect(g?.refused).toBe("abstain")
      }

      // Real posteriorDriftCheck opens 0 gaps on passive abstentions
      const driftW1: Array<Record<string, unknown>> = []
      await posteriorDriftCheck({ rows: enrichedWal, write: true }, { write: async (r) => { driftW1.push(r); return true } })
      expect(driftW1.some((r) => r.shape === "gap" && r.category === "provider_utility")).toBe(false)

      // Stale open provider_utility gap citing those uncounted outcomes auto-closes cleanly
      const staleGap = {
        id: "gap-stale-g1", seq: seq++, t: ts(seq), shape: "gap", role: "detector", writer: "posterior-drift-detector",
        gap_id: "provider-utility:horizon-vessel:hz_gate1_feed", status: "open", walkable: true, category: "provider_utility",
        vessel_id: "horizon-vessel", target_repo: "horizon-vessel", provided_shape: "hz_gate1_feed",
        input_refs: abstainOuts.slice(-3).map((o) => o.id),
      }
      const driftW2: Array<Record<string, unknown>> = []
      await posteriorDriftCheck({ rows: [...enrichedWal, staleGap], write: true }, { write: async (r) => { driftW2.push(r); return true } })
      expect(driftW2.some((r) => r.shape === "gap" && r.gap_id === staleGap.gap_id && r.status === "closed" && r.closed_reason === "uncounted_passive_outcomes")).toBe(true)

      // Counted r=0 collapse (3 losses) opens provider_utility (repo undefined) and 2 counted r=1 recoveries close it with operational_verified credited by records-vessel
      const mkCounted = (idx: number, rVal: 0 | 1) => {
        const w = append({ shape: "world_changed", what: `counted-${idx}` }, "u1", "person")
        const s = append({ shape: "selection", arm: "treated", root: w.id, a: "call/hz_broken", cell: "call/hz_broken|p", input_refs: [w.id] }, "walk-vessel", "walk")
        append({ shape: "hop", phase: "ended", kind: "call", root: w.id, selection_ref: s.id, call_id: `cb-${idx}`, pointer_type: "hz_broken", input_refs: [w.id] }, "walk-vessel", "walk")
        const out = append({ shape: "hzBrokenOut", root: w.id, selection_ref: s.id, call_id: `cb-${idx}`, ok: true, input_refs: [w.id] }, "horizon-vessel", "walk")
        append({ shape: "outcome", root: w.id, r: rVal, standing: { counted: true }, input_refs: [w.id, out.id] }, "u1", "person")
      }
      mkCounted(1, 0); mkCounted(2, 0); mkCounted(3, 0)
      const driftW3: Array<Record<string, unknown>> = []
      await posteriorDriftCheck({ rows: wal, write: true }, { write: async (r) => { driftW3.push(r); return true } })
      const openedPu = driftW3.find((r) => r.shape === "gap" && r.category === "provider_utility" && r.gap_id === "provider-utility:horizon-vessel:hz_broken")
      expect(openedPu).toBeDefined()
      expect(openedPu?.repo).toBeUndefined()

      const puGapRow = append(openedPu!, "posterior-drift-detector", "detector")
      const fixSel = append({ shape: "selection", arm: "treated", root: puGapRow.id, a: "call/git_land", cell: "call/git_land|pu", input_refs: [puGapRow.id] }, "walk-vessel", "walk")
      append({ shape: "hop", phase: "ended", kind: "call", root: puGapRow.id, selection_ref: fixSel.id, call_id: "c-fix-pu", pointer_type: "git_land", output: { shape: "gitLand", ok: true, pushed: true, repo: "horizon-vessel" }, input_refs: [puGapRow.id] }, "walk-vessel", "walk")
      mkCounted(4, 1); mkCounted(5, 1)

      const driftW4: Array<Record<string, unknown>> = []
      await posteriorDriftCheck({ rows: wal, write: true }, { write: async (r) => { driftW4.push(r); return true } })
      const obsRow = driftW4.find((r) => r.shape === "gapObservation" && r.operational_verified === true && r.verified_selection_ref === fixSel.id)
      expect(obsRow).toBeDefined()
      append(obsRow!, "posterior-drift-detector", "detector")
      const closedPu = driftW4.find((r) => r.shape === "gap" && r.gap_id === openedPu?.gap_id && r.status === "closed")
      expect(closedPu).toBeDefined()

      const finalSeq = wal.at(-1)!.seq
      const gapObsGrades = gapObservations(wal as any, finalSeq, finalSeq)
      expect(gapObsGrades.some((g: any) => g.ok === true && g.r === 1 && g.judged === fixSel.id)).toBe(true)
      const [post] = foldFrom(wal as any, ["call/git_land|pu"], finalSeq, finalSeq)
      expect(post!.alpha).toBeGreaterThan(1)
    } finally {
      globalThis.fetch = origFetch
      feedSrv.stop(true)
      boundShapes.clear()
      for (const [k, v] of savedBounds) boundShapes.set(k, v)
    }
  })

  test("[MUST-FAIL] Gate 2: intra-episode continuity preserves conceptStored summary/content, episode_requests, cut_tails omitted_keys, and skips detector-scoped interpolate on person ask", async () => {
    for (const [k, v] of Object.entries({
      DESCRIBED_VESSEL_ID: "described-gate2",
      DESCRIBED_PORT: "0",
      DISCOVERY_URL: "http://127.0.0.1:1",
      DESCRIBED_ENDPOINT: "http://127.0.0.1:1",
      IDENTITY_VESSEL_URL: "http://127.0.0.1:1",
      METABOB_API_KEY: "gate2-key",
    })) process.env[k] ??= v

    const { applicable } = await import(join(REPOS_ROOT, "walk-vessel/src/applicable.ts"))
    const { execute, shapeAnswers, forgetDeclaredInputs } = await import(join(REPOS_ROOT, "walk-vessel/src/calls.ts"))
    const { produce } = await import(join(REPOS_ROOT, "described-shape-vessel/src/produce.ts"))

    const origFetch = globalThis.fetch
    let seq = 1
    const wal: WalRow[] = []
    const append = (row: Record<string, unknown>, writer: string, role: string): WalRow => {
      const r: WalRow = {
        id: String(row.id ?? `g2-${seq}`),
        seq: seq++,
        t: ts(seq),
        writer,
        role,
        shape: String(row.shape ?? "unknown"),
        input_refs: [],
        ...row,
      }
      wal.push(r)
      return r
    }

    const ch = append({ shape: "channel", id: "ch-g2", calls: [{ pointer: { type: "llm_completion", model: "m-g2" }, input_field: "prompt", output_field: "text", producer_field: "model" }] }, "owner", "owner")
    append({ shape: "shape_schema", target: "request", inputs: ["world_changed"], schema: { type: "object" } }, "owner", "owner")
    append({
      shape: "shape_schema",
      target: "answer",
      description: "Answer the ask citing shown rows.",
      inputs: ["world_changed"],
      context: [{ answers_a_call: true, keep: true }],
      schema: { type: "object", required: ["text"], properties: { text: { type: "string" }, uses: { type: "array", items: { type: "string" } } } },
      keep_share: 0.5,
    }, "owner", "owner")
    // Detector-scoped coined schema + foreign detector world_changed row in pool
    append({ shape: "shape_schema", target: "rss_item_proj", inputs: [{ shape: "world_changed", where: { role: "detector" } }], schema: { type: "object", properties: { item_id: { type: "string" } } } }, "described-gate2", "described")
    append({ shape: "world_changed", id: "wc-det-foreign", bound_shape: "hz_hn", what: "HN tick" }, "horizon-vessel", "detector")
    const personAsk = append({ shape: "world_changed", id: "wc-person-g2", what: "Find claimable bounty and shape_bind it" }, "u1", "person")

    let capturedAnswerPrompt: Record<string, unknown> | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/auth") || url.includes("127.0.0.1:1/verify") || url.includes("/keys/")) {
        return Response.json({ valid: true, keyId: "k1", keyName: "node-self", is_self: true, self: true })
      }
      const body = init?.body ? JSON.parse(String(init.body)) as { pointer?: Record<string, unknown> } : {}
      const p = body.pointer ?? {}
      if (p.type === "vesselCapability") return Response.json({ content: { vessels: [{ vesselId: "concept-db-local" }] } })
      if (p.type === "shapeDescriptions") {
        return Response.json({
          shape_inputs: { concept_write: { type: "object", properties: { content: { type: "string" }, summary: { type: "string" } } } },
          shape_answers: { concept_write: "conceptStored" },
        })
      }
      if (p.type === "concept_write") {
        return Response.json({ shape: "conceptStored", concept_id: "concept_sjMpPB9dlpZ1", concept_shape: "finding" })
      }
      if (p.type === "record_write") {
        const w = append(p.row as Record<string, unknown>, String(p.writer ?? "walk-vessel"), String(p.role ?? "walk"))
        return Response.json(w)
      }
      if (p.type === "record_read") {
        let res = [...wal]
        if (Array.isArray(p.ids)) res = res.filter((r) => (p.ids as string[]).includes(r.id))
        if (typeof p.shape === "string") res = res.filter((r) => r.shape === p.shape)
        if (p.where && typeof p.where === "object") {
          for (const [k, v] of Object.entries(p.where as Record<string, unknown>)) res = res.filter((r) => r[k] === v)
        }
        return Response.json(res)
      }
      if (p.type === "llm_completion") {
        capturedAnswerPrompt = JSON.parse(String(p.prompt ?? "{}")) as Record<string, unknown>
        return Response.json({ text: JSON.stringify({ text: "Both source A and B reject external PRs.", uses: ["concept_sjMpPB9dlpZ1"] }), model: "m-g2" })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    try {
      forgetDeclaredInputs()
      await shapeAnswers()

      // Tick 0: person ask must NOT emit produce/interpolate/world_changed against detector-scoped schema
      const cands0 = await applicable(wal as any, [], Date.now(), { root: personAsk.id }) as Array<{ id: string }>
      expect(cands0.some((c) => c.id.startsWith("produce/interpolate/"))).toBe(false)

      // Step 1: request + walk execute concept_write -> conceptStored WAL row retains summary & content
      const req1 = append({
        shape: "request", root: personAsk.id,
        why: "Record that agent-conformance-quarantine rejects external PRs",
        pointer: { type: "concept_write", summary: "Bounty eligibility finding", content: "agent-conformance-quarantine and bounty-plaza reject external PRs" },
      }, "described-gate2", "described")
      const sel1 = append({ shape: "selection", arm: "treated", root: personAsk.id, from: req1.id, a: "call/concept_write", input_refs: [personAsk.id, req1.id] }, "walk-vessel", "walk")
      await execute({ id: "call/concept_write", kind: "call", pointer: req1.pointer as Record<string, unknown>, calls: [], t: ts(seq), from: req1.id }, sel1 as any, wal.map((r) => r.id))

      const stored = wal.find((r) => r.shape === "conceptStored" && r.concept_id === "concept_sjMpPB9dlpZ1")
      expect(stored).toBeDefined()
      expect(stored?.summary).toBe("Bounty eligibility finding")
      expect(stored?.content).toContain("reject external PRs")

      // Step 2: oversized (>9KB) structured JSON tool output (no single >400-char string)
      const sel2 = append({ shape: "selection", arm: "treated", root: personAsk.id, a: "call/target_inspect", input_refs: [personAsk.id] }, "walk-vessel", "walk")
      append({ shape: "hop", phase: "started", kind: "call", root: personAsk.id, selection_ref: sel2.id, call_id: "c-big-json", pointer_type: "target_inspect", input_refs: [personAsk.id] }, "walk-vessel", "walk")
      append({
        shape: "targetDescriptor", root: personAsk.id, selection_ref: sel2.id, call_id: "c-big-json",
        items: Array.from({ length: 350 }, (_, i) => ({ idx: i, tag: `item-${i}`, ok: true })),
        tail_policy_flag: "EXTERNAL_PRS_DISALLOWED",
        input_refs: [personAsk.id],
      }, "walk-vessel", "walk")

      // Step 3: produce/answer receives conceptStored summary/content, episode_requests, and cut_tails with omitted_keys
      const selAns = append({ shape: "selection", arm: "treated", root: personAsk.id, a: "produce/answer/ch-g2", input_refs: [personAsk.id] }, "walk-vessel", "walk")
      const resp = await produce(new Request("http://127.0.0.1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `ApiKey ${process.env.METABOB_API_KEY}` },
        body: JSON.stringify({
          impulse: {
            pointer: {
              shape: "answer",
              via_ref: ch.id,
              input_refs: wal.map((r) => r.id),
              selection_ref: selAns.id,
              call_id: "c-ans-g2",
            },
          },
        }),
      }))
      expect(resp.status).toBe(200)
      expect(capturedAnswerPrompt).toBeDefined()

      const shownInputs = (capturedAnswerPrompt!.inputs ?? []) as Array<Record<string, unknown>>
      const shownConcept = shownInputs.find((r) => r.shape === "conceptStored")
      expect(shownConcept?.summary).toBe("Bounty eligibility finding")
      expect(String(shownConcept?.content ?? "")).toContain("reject external PRs")

      // Deleted prompt prosthetics stay absent while written answer records strictly causal input_refs (excluding uncited targetDescriptor)
      expect(capturedAnswerPrompt!.episode_requests).toBeUndefined()
      expect(capturedAnswerPrompt!.cut_tails).toBeUndefined()
      expect(capturedAnswerPrompt!.prior_episode_steps).toBeUndefined()
      const writtenAns = wal.find((r) => r.shape === "answer" && r.selection_ref === selAns.id)!
      expect(writtenAns).toBeDefined()
      expect(writtenAns.input_refs).toContain(personAsk.id)
      expect(writtenAns.input_refs).toContain(stored!.id)
      const bigDesc = wal.find((r) => r.shape === "targetDescriptor" && r.call_id === "c-big-json")!
      expect((writtenAns.input_refs as string[]).includes(bigDesc.id)).toBe(false)
    } finally {
      globalThis.fetch = origFetch
      forgetDeclaredInputs()
    }
  })

  test("[MUST-FAIL] Gate 3: inspect + shape_bind infer output_schema -> Episode 1 fanout compiles to for_each activity_template -> Episode 2 executes at $0 with 0 graduation:fanout gaps", async () => {
    const { inspectTarget } = await import(join(REPOS_ROOT, "horizon-vessel/src/inspect.ts"))
    const { bindShape, boundShapes, executeBoundShape, observedTargets } = await import(join(REPOS_ROOT, "horizon-vessel/src/bind.ts"))
    const { applicable } = await import(join(REPOS_ROOT, "walk-vessel/src/applicable.ts"))
    const { execute, shapeAnswers, forgetDeclaredInputs } = await import(join(REPOS_ROOT, "walk-vessel/src/calls.ts"))

    const origFetch = globalThis.fetch
    const fetchedItemIds: number[] = []
    let batch = [101, 102, 103]
    const apiSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        if (u.pathname === "/items") return Response.json(batch)
        const m = u.pathname.match(/^\/item\/(\d+)$/)
        if (m) {
          const id = Number(m[1])
          fetchedItemIds.push(id)
          return Response.json({ id, title: `Story ${id}`, url: `https://example.test/story/${id}` })
        }
        return new Response("not found", { status: 404 })
      },
    })

    const savedBounds = new Map(boundShapes)
    boundShapes.clear()
    observedTargets.clear()

    let seq = 1
    const wal: WalRow[] = []
    const append = (row: Record<string, unknown>, writer: string, role: string): WalRow => {
      const r: WalRow = {
        id: String(row.id ?? `g3-${seq}`),
        seq: seq++,
        t: ts(seq),
        writer,
        role,
        shape: String(row.shape ?? "unknown"),
        input_refs: [],
        ...row,
      }
      wal.push(r)
      return r
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith(`http://127.0.0.1:${apiSrv.port}`)) return origFetch(input, init)
      if (url.endsWith("/register")) return Response.json({ ok: true })
      const body = init?.body ? JSON.parse(String(init.body)) as { pointer?: Record<string, unknown> } : {}
      const p = body.pointer ?? {}
      if (p.type === "record_write") {
        const w = append(p.row as Record<string, unknown>, String(p.writer ?? "walk-vessel"), String(p.role ?? "walk"))
        return Response.json(w)
      }
      if (p.type === "vesselCapability") return Response.json({ content: { vessels: [{ vesselId: "horizon-vessel" }] } })
      if (p.type === "shapeDescriptions") {
        return Response.json({
          shape_inputs: {
            hz_g3_items: { type: "object", properties: {} },
            hz_g3_item: { type: "object", properties: { id: { type: ["string", "number", "integer"] } } },
          },
          shape_answers: { hz_g3_items: "hz_g3_itemsOut", hz_g3_item: "hz_g3_itemOut" },
        })
      }
      if (p.type === "hz_g3_item") {
        const res = await executeBoundShape("hz_g3_item", p)
        return Response.json(res.body, { status: res.status })
      }
      return Response.json({ ok: true })
    }) as unknown as typeof fetch

    try {
      const baseUrl = `http://127.0.0.1:${apiSrv.port}`
      const descItems = await inspectTarget({ target: `${baseUrl}/items`, kind: "http" })
      expect(descItems.status).toBe(200)
      expect(descItems.body.output_schema).toEqual({ type: "array", items: { type: "integer" } })

      const bItems = await bindShape({
        shape_name: "hz_g3_items",
        answer_shape: "hz_g3_itemsOut",
        target: `${baseUrl}/items`,
        driver_spec: { kind: "http", method: "GET", response_format: "json", mutates: false },
      })
      expect(bItems.status).toBe(200)
      expect(bItems.body.output_schema).toEqual({ type: "array", items: { type: "integer" } })

      const bItem = await bindShape({
        shape_name: "hz_g3_item",
        answer_shape: "hz_g3_itemOut",
        target: `${baseUrl}/item/{id}`,
        sample_args: { id: 101 },
        driver_spec: { kind: "http", method: "GET", response_format: "json", mutates: false },
      })
      expect(bItem.status).toBe(200)
      expect(bItem.body.output_schema).toEqual({
        type: "object",
        required: ["id", "title", "url"],
        properties: {
          id: { type: "integer" },
          title: { type: "string" },
          url: { type: "string", format: "uri" },
        },
      })

      // Episode 1: fan-out over [101, 102, 103] -> settles r=1 -> traceCompile emits ONE for_each activity_template
      const w1 = append({ shape: "world_changed", bound_shape: "hz_g3_items", observed: [101, 102, 103] }, "horizon-vessel", "detector")
      for (const idVal of [101, 102, 103]) {
        const s = append({ shape: "selection", arm: "treated", root: w1.id, a: "call/hz_g3_item", input_refs: [w1.id] }, "walk-vessel", "walk")
        append({ shape: "hop", phase: "started", kind: "call", root: w1.id, selection_ref: s.id, call_id: `c1-${idVal}`, pointer_type: "hz_g3_item", args: { id: idVal }, input_refs: [w1.id] }, "walk-vessel", "walk")
        append({ shape: "hop", phase: "ended", kind: "call", root: w1.id, selection_ref: s.id, call_id: `c1-${idVal}`, pointer_type: "hz_g3_item", output: { shape: "hz_g3_itemOut", id: idVal, title: `Story ${idVal}` }, input_refs: [w1.id] }, "walk-vessel", "walk")
      }
      append({ shape: "outcome", root: w1.id, r: 1, input_refs: [w1.id] }, "horizon-vessel", "detector")

      const tcWritten: Array<Record<string, unknown>> = []
      await traceCompile({ rows: wal, write: true, selection_ref: "sel-tc-g3" }, {
        write: async (r) => {
          tcWritten.push(r)
          append(r, "walk-vessel", "walk")
          return true
        },
      })
      const tplRow = wal.find((r) => r.shape === "activity_template")
      expect(tplRow).toBeDefined()
      expect((tplRow!.calls as Array<Record<string, unknown>>)).toHaveLength(1)
      expect((tplRow!.calls as Array<Record<string, unknown>>)[0]).toMatchObject({
        shape: "hz_g3_item",
        for_each: { over: "sig.in[0].observed", as: "item" },
        pointer: { id: "{{ item }}" },
      })

      // posteriorDriftCheck opens 0 graduation:fanout gaps once for_each template covers hz_g3_item
      const driftOut: Array<Record<string, unknown>> = []
      await posteriorDriftCheck({ rows: wal, write: true }, { write: async (r) => { driftOut.push(r); return true } })
      expect(driftOut.some((r) => String(r.gap_id ?? "").startsWith("graduation:fanout:"))).toBe(false)

      // Episode 2: fresh unseen batch [201, 202, 203] -> real foldFrom + choose() selects $0 run/<tpl> over paid produce/*, executes [201, 202, 203], and settles with 0 follow-up produce/*
      const { foldFrom } = await import(join(REPOS_ROOT, "records-vessel/src/fold.ts"))
      const { choices, choose } = await import(join(REPOS_ROOT, "walk-vessel/src/loop.ts"))
      fetchedItemIds.length = 0
      batch = [201, 202, 203]
      const chG3 = append({ shape: "channel", id: "ch-g3", calls: [{ pointer: { type: "llm_completion", model: "m-g3" } }] }, "owner", "owner")
      const reqSchG3 = append({ shape: "shape_schema", target: "request", inputs: ["world_changed"], schema: { type: "object" } }, "owner", "owner")
      const sPaidHist = append({ shape: "selection", arm: "treated", root: w1.id, a: `produce/request/${chG3.id}`, cell: `produce/request/${chG3.id}|world_changed,bound:hz_g3_items,asker:detector` }, "walk-vessel", "walk")
      append({ shape: "request", selection_ref: sPaidHist.id, call_id: "c-paid-g3", spend: { model: "m-g3", cost_usd: 0.005 }, input_refs: [w1.id] }, "described", "described")
      const w2 = append({ shape: "world_changed", bound_shape: "hz_g3_items", observed: [201, 202, 203] }, "horizon-vessel", "detector")

      forgetDeclaredInputs()
      const ansMap = await shapeAnswers()
      const opts2 = await choices([chG3, reqSchG3, tplRow!] as any, [{ root: w2 as any, rows: [w2 as any], awaits: true }], Date.now(), ansMap)
      const head2 = wal.at(-1)!.seq
      const posts2 = foldFrom(wal as any, opts2.map((o: any) => o.cell), head2, head2, { psi: true })
      const pickedIdx = choose(1, opts2, posts2)
      expect(opts2[pickedIdx]!.cand.id).toBe(`run/${tplRow!.id}`)
      expect(posts2[pickedIdx]!.usd).toBe(0)
      const runCand = opts2[pickedIdx]!.cand

      const selRun = append({ shape: "selection", arm: "treated", root: w2.id, a: runCand.id, input_refs: [w2.id] }, "walk-vessel", "walk")
      await execute(runCand, selRun as any, wal.map((r) => r.id))
      expect(fetchedItemIds).toEqual([201, 202, 203])
      const postRunCands = await applicable(wal as any, [], Date.now(), { root: w2.id }) as Array<{ id: string }>
      expect(postRunCands.some((c) => c.id.startsWith("produce/"))).toBe(false)
    } finally {
      globalThis.fetch = origFetch
      apiSrv.stop(true)
      forgetDeclaredInputs()
      boundShapes.clear()
      for (const [k, v] of savedBounds) boundShapes.set(k, v)
    }
  })
})
