// SPDX-License-Identifier: MIT
import { existsSync, readdirSync } from "node:fs"
import { readRows, resolveRecords, writeRecord } from "./walk-rows"
import { canonicalKey, closedEpisodes, compileEpisodeSubChains } from "./trace-compile"
import { SHAPE_ANSWERS, SHAPE_INPUTS } from "./shape-inputs"

type Row = Record<string, unknown> & { shape: string; id: string; seq: number }
const GAP_SHAPE = "gap", WRITER = "posterior-drift-detector", SKIP_META = new Set(["id", "seq", "t", "writer", "role", "by_key", "read_as_fact", "fields_omitted"]), NON_REQ_STATUS = new Set([401, 403, 408, 429])
const RESERVED_OPEN_TARGETS = new Set<string>([
  "answer", "due", "request", "world_changed", "request_acts", "owner_seeded", "owner_template_seed",
  "outcome", "activity_template", "gap", "gapObservation", "gap_observation", "stability", "person_wait",
  "ask_state", "authentication", "failure", "hop", "selection", "posterior", "record_lapsed", "record_read",
  "record_summary", "record_wait", "record_wait_exact", "record_write", "channel", "shape_schema",
  "shape_description", "arm", "prior", "requires", "credits", "repository", "rhythm", "failure_rule",
  "infra_window", "hold_fact", "wait_bound", "stall_rule", "suite_bound", "land_verdict",
  "attempt_explanation", "change_wanted", "interpolate", "produce", "llm_completion", "llmModelPolicy",
  "llmModelPolicy_write", "shapeDescriptions", "shapeProducers", "vesselCapability", "vesselEndpoint",
  "vesselHealth", "vesselList", "vesselRegistry", "conceptSearch", "capabilityObservation", "surface_watch",
  "target_watch", "target_probe", "uiView_write", "recordReadResult", "recordSummary", "posteriorResult",
  ...Object.keys(SHAPE_INPUTS), ...Object.values(SHAPE_ANSWERS),
])
const NON_PROJECTABLE_INPUTS = new Set<string>([...RESERVED_OPEN_TARGETS, "cwd", "event_ref", "string", "number", "integer", "boolean", "object", "array", "null", "undefined", "pool", "repo", "evidence_refs", "commit_message"].filter((x) => x !== "world_changed"))
const OPEN_TARGET_RE = /^[a-z][a-z0-9_]{2,63}$/, OPEN_INPUT_RE = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/, HEX_ID_RE = /^[0-9a-f]{16,}$/i, SYNTH_BENCH_RE = /^(?:wh|z)_[0-9a-f]{8}_/
export const isValidOpenTarget = (t: string): boolean => OPEN_TARGET_RE.test(t) && !RESERVED_OPEN_TARGETS.has(t)
export const isProjectableInputShape = (sh: string): boolean => OPEN_INPUT_RE.test(sh) && !HEX_ID_RE.test(sh) && !NON_PROJECTABLE_INPUTS.has(sh)
const isCleanTplForTopology = (t: Row): boolean => {
  if (t.role !== "walk") return false
  const sigIn = (t.sig as { in?: unknown } | undefined)?.in
  if (!Array.isArray(sigIn) || sigIn.length === 0 || sigIn.some((s) => typeof s !== "string" || !isProjectableInputShape(s))) return false
  const rawCalls = JSON.stringify(t.calls ?? [])
  return !rawCalls.includes("/walk-trees/") && !rawCalls.includes("/tmp/")
}
const debitedFailure = (r: Row): boolean => {
  if (r.shape !== "failure" || r.role !== "walk") return false
  if (typeof r.blames === "string") return r.blames === "request"
  if (r.ends === "stall") return true
  if (r.kind !== undefined || r.waits_for === "person" || (typeof r.unserved === "string" && r.unserved !== "")) return false
  const st = Number(r.status); return st === 200 || (st >= 400 && st < 500 && !NON_REQ_STATUS.has(st))
}
const stripMeta = (g: Row): Record<string, unknown> => { const out = Object.fromEntries(Object.entries(g).filter(([k]) => !SKIP_META.has(k))); if (typeof out.meta === "object" && out.meta !== null && !Array.isArray(out.meta)) out.meta = Object.fromEntries(Object.entries(out.meta as Record<string, unknown>).filter(([k]) => k !== "read_as_fact" && k !== "fields_omitted")); return out }

const betaUB95 = (a: number, b: number): number => {
  const s = a + b
  if (s <= 0) return 1
  const m = a / s, v = (a * b) / (s * s * (s + 1))
  return Math.min(1, m + 1.96 * Math.sqrt(Math.max(0, v)))
}
const resolveDriftRepo = (cell: string, repoByVessel?: Map<string, string>): string => {
  const move = cell.split("|")[0] ?? cell
  if (move.startsWith("call/")) {
    const at = move.indexOf("@")
    if (at >= 0) {
      const v = move.slice(at + 1).split("/")[0] ?? ""
      if (v && repoByVessel?.has(v)) return repoByVessel.get(v)!
      if (v) return v
    }
    return "local-tools-vessel"
  }
  if (move.startsWith("produce/")) return "described-shape-vessel"
  if (move.startsWith("run/")) return "local-tools-vessel"
  return "walk-vessel"
}
export const detectPosteriorDrift = (rows: Row[], windowRows = 400, repoByVessel?: Map<string, string>): { findings: Array<{ cell: string; repeats: number; open_gap: boolean }>; gaps: Array<Record<string, unknown>> } => {
  const head = rows.reduce((m, r) => Math.max(m, r.seq), 0), cutoff = Math.max(0, head - windowRows), failedSels = new Set(rows.filter(debitedFailure).map((r) => String(r.selection_ref)))
  const stagnant = new Map<string, { cell: string; count: number; lastPost?: { alpha: number; beta: number }; selIds: string[] }>()
  for (const s of rows.filter((r) => r.shape === "selection" && r.role === "walk" && r.seq >= cutoff && failedSels.has(r.id)).sort((a, b) => a.seq - b.seq)) {
    const cands = Array.isArray(s.cands) ? (s.cands as Array<{ id?: unknown; root?: unknown }>) : [], posts = Array.isArray(s.posts) ? (s.posts as Array<{ alpha?: unknown; beta?: unknown }>) : []
    const j = cands.findIndex((c) => c.id === s.a && (s.root === undefined || c.root === s.root)), p = j >= 0 ? posts[j] : undefined, cell = String(s.cell ?? s.a ?? "")
    if (cell === "" || typeof p?.alpha !== "number" || typeof p?.beta !== "number") continue
    const rec = stagnant.get(cell) ?? { cell, count: 0, selIds: [] }
    rec.count = rec.lastPost !== undefined && p.beta <= rec.lastPost.beta && (p.alpha / (p.alpha + p.beta)) >= (rec.lastPost.alpha / (rec.lastPost.alpha + rec.lastPost.beta)) ? rec.count + 1 : 1
    rec.lastPost = { alpha: p.alpha, beta: p.beta }; rec.selIds.push(s.id); stagnant.set(cell, rec)
  }
  const hit = [...stagnant.values()].filter((x) => x.count >= 3)
  return { findings: hit.map((x) => ({ cell: x.cell, repeats: x.count, open_gap: true })), gaps: hit.map((x) => ({ shape: GAP_SHAPE, gap_id: `posterior-drift:${x.cell.slice(0, 64)}`, status: "open", walkable: true, repo: resolveDriftRepo(x.cell, repoByVessel), category: "posterior_drift", severity: "medium", summary: `Failed selection cell "${x.cell}" repeated ${x.count}x without posterior movement`, input_refs: x.selIds.slice(-3) })) }
}

const passObsSeqByGap = (rows: Row[]): Map<string, number> => {
  const out = new Map<string, number>()
  const add = (o: Record<string, unknown>, seq: number) => { const gid = String(o.gap_id ?? ""); if (o.before === "failed" && o.after === "passed" && o.on_branch === true && o.range_is_walks === true && o.check_files_untouched === true && gid && seq > (out.get(gid) ?? -1)) out.set(gid, seq) }
  for (const r of rows) { if (r.role === "walk" && r.shape === "gapObservation") add(r, r.seq); if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gapObservation") add(r.output as Record<string, unknown>, r.seq) }
  return out
}
const scanWalkTrees = (dir: string): { byPrefix: Map<string, number>; total: number } => {
  const byPrefix = new Map<string, number>(); let total = 0; if (!existsSync(dir)) return { byPrefix, total }
  for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory() && !ent.name.startsWith(".")) { total++; const pfx = ent.name.replace(/-[a-z0-9]{8}-[0-9a-f]{8}$/, ""); byPrefix.set(pfx, (byPrefix.get(pfx) ?? 0) + 1) }
  return { byPrefix, total }
}
const hopHas = (r: Row, sh: string): boolean => r.shape === sh || (r.shape === "hop" && r.phase === "ended" && ((r.output as { shape?: unknown } | undefined)?.shape === sh || String((r.output as { start?: unknown } | undefined)?.start ?? "").startsWith(`{"shape":"${sh}"`)))
const unwrap = (b: unknown): Record<string, unknown> => { const c = (b as { content?: unknown } | null)?.content; return (typeof c === "object" && c !== null ? c : b ?? {}) as Record<string, unknown> }
export const posteriorDriftCheck = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord; vesselsGitDir?: string; walkTreesDir?: string } = {}): Promise<Record<string, unknown>> => {
  const writeFn = deps.write ?? writeRecord
  let rows: Row[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as Row[]) : undefined, gapRows: Row[], obsRows: Row[], tplRows: Row[] = [], rhythmRows: Row[] = [], schemaRows: Row[] = [], fullPool: Row[] = [], head = 0
  if (rows === undefined) {
    const headRes = await resolveRecords({ head: true }); if ("error" in headRes) return { shape: "posteriorDriftReport", error: headRes.error }
    head = Number(unwrap(headRes.body).at_seq ?? 0); const from4k = Math.max(0, head - 4000)
    const bs = await Promise.all([readRows({ shape: "selection", after_seq: from4k }), readRows({ shape: "failure", after_seq: from4k }), readRows({ shape: GAP_SHAPE, stored: true }), readRows({ shape: "gapObservation", after_seq: from4k }), readRows({ shape: "hop", where: { phase: "ended" }, after_seq: from4k }), readRows({ shape: "activity_template" }), readRows({ shape: "rhythm" }), readRows({ shape: "walkTreesReclaim", after_seq: from4k }), readRows({ shape: "shape_schema" }), readRows({ shape: "outcome", after_seq: from4k }), readRows({ shape: "hop", where: { phase: "started" }, after_seq: from4k }), readRows({ where: { role: "person" }, after_seq: from4k }), readRows({ where: { role: "described" }, after_seq: from4k }), readRows({ where: { role: "walk" }, after_seq: from4k }), readRows({ shape: "repository" }), readRows({ shape: "infra_window", after_seq: from4k }), readRows({ shape: "world_changed", after_seq: from4k }), readRows({ shape: "boundShape" })])
    for (const b of bs) if (!Array.isArray(b)) return { shape: "posteriorDriftReport", error: b.error }
    rows = [...(bs[0] as Row[]), ...(bs[1] as Row[])]; gapRows = bs[2] as Row[]; obsRows = [...(bs[3] as Row[]), ...(bs[4] as Row[]), ...(bs[7] as Row[])]; tplRows = bs[5] as Row[]; rhythmRows = bs[6] as Row[]; schemaRows = bs[8] as Row[]
    const pm = new Map<string, Row>(); for (const b of bs) for (const r of b as Row[]) pm.set(r.id, r)
    const missingRoots = [...new Set((bs[0] as Row[]).map((s) => typeof s.root === "string" ? s.root : "").filter((id) => id !== "" && !pm.has(id)))].slice(0, 100)
    if (missingRoots.length > 0) { const mr = await readRows({ ids: missingRoots }); if (Array.isArray(mr)) for (const r of mr as Row[]) pm.set(r.id, r) }
    fullPool = [...pm.values()]
  } else { gapRows = rows; obsRows = rows; tplRows = rows.filter((r) => r.shape === "activity_template"); rhythmRows = rows.filter((r) => r.shape === "rhythm"); schemaRows = rows.filter((r) => r.shape === "shape_schema"); fullPool = rows; head = rows.reduce((m, r) => Math.max(m, r.seq), 0) }
  const latestGap = new Map<string, Row>(), latestOpen = new Map<string, Row>()
  for (const g of gapRows.filter((r) => r.shape === GAP_SHAPE && typeof r.gap_id === "string" && r.gap_id !== "").sort((a, b) => a.seq - b.seq)) { latestGap.set(String(g.gap_id), g); if (g.status === "open") latestOpen.set(String(g.gap_id), g) }
  const { findings, gaps } = detectPosteriorDrift(rows), activeDrift = new Set(gaps.map((g) => String(g.gap_id))), passObs = passObsSeqByGap(obsRows), hasSels = rows.some((r) => r.shape === "selection")
  const wtScan = (deps.walkTreesDir !== undefined || !Array.isArray(pointer.rows)) ? scanWalkTrees(deps.walkTreesDir ?? "/workspace/git/walk-trees") : undefined
  const opFindings: Array<Record<string, unknown>> = []
  if (wtScan) for (const [pfx, cnt] of [...wtScan.byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))) if (cnt > 25) opFindings.push({ shape: GAP_SHAPE, gap_id: `maintenance:walk-trees:${pfx}`, status: "open", walkable: true, category: "operational_maintenance", severity: "medium", goal_vector: { walkTreesReclaim: 1, posteriorDriftReport: 0.8 }, summary: `/workspace/git/walk-trees holds ${cnt} scratch clones for ${pfx} (> 25 threshold).` })
  const latestRhythm = new Map<string, Row>()
  for (const r of rhythmRows.filter((x) => x.role === "owner" && (typeof x.template === "string" || typeof x.target === "string")).sort((a, b) => a.seq - b.seq)) latestRhythm.set(String(r.template ?? r.target), r)
  const scheduledTpls = new Set([...latestRhythm.entries()].filter(([, r]) => r.retired !== true).map(([k]) => k))
  const latestDescSchema = new Map<string, Row>()
  for (const s of schemaRows.filter((x) => x.role === "described" && typeof x.target === "string" && x.target !== "").sort((a, b) => a.seq - b.seq)) {
    latestDescSchema.set(`${String(s.target)}|${String(s.variant ?? "")}`, s)
  }
  const supersededTargets = new Set<string>()
  for (const s of latestDescSchema.values()) {
    if (s.retired === true) continue
    for (const sup of [s.supersedes ?? []].flat()) {
      if (typeof sup === "string" && sup.trim() !== "") supersededTargets.add(sup.trim())
    }
  }
  const MAX_ACTIVE_SCHEMAS_PER_INPUT = 8
  const refinedInputs = new Set<string>(), latestRefiningSchemaByIn = new Map<string, Row>(), activeCountByIn = new Map<string, number>(), targetToInput = new Map<string, string>()
  const activeDescSchemas: Row[] = []
  for (const s of latestDescSchema.values()) {
    if (s.retired === true) continue
    const tgt = String(s.target ?? "").trim()
    const ins = [s.inputs ?? []].flat().map((e) => typeof e === "object" && e !== null ? String((e as { shape?: unknown }).shape ?? "").trim() : String(e ?? "").trim()).filter(Boolean)
    if (!isValidOpenTarget(tgt) || supersededTargets.has(tgt) || ins.length === 0 || ins.some((sh) => !isProjectableInputShape(sh))) continue
    activeDescSchemas.push(s)
    for (const sh of ins) {
      refinedInputs.add(sh)
      const prev = latestRefiningSchemaByIn.get(sh)
      if (!prev || s.seq > prev.seq) latestRefiningSchemaByIn.set(sh, s)
      activeCountByIn.set(sh, (activeCountByIn.get(sh) ?? 0) + 1)
      targetToInput.set(tgt, sh)
    }
  }
  const latestSchemaAll = new Map<string, Row>()
  for (const s of schemaRows.filter((x) => typeof x.target === "string" && x.target !== "").sort((a, b) => a.seq - b.seq)) {
    latestSchemaAll.set(`${String(s.target)}|${String(s.variant ?? "")}`, s)
  }
  const retiredSchemaTargets = new Set<string>([...latestSchemaAll.values()].filter((s) => s.retired === true).map((s) => String(s.target)))
  const tplById = new Map(tplRows.map((t) => [t.id, t]))
  const isGraduatableTpl = (tpl: Row): boolean => {
    if (tpl.role !== "walk" || tpl.retired === true) return false
    const sigIn = (tpl.sig as { in?: unknown } | undefined)?.in
    if (Array.isArray(sigIn)) {
      if (sigIn.length === 0 || sigIn.some((s) => typeof s !== "string" || s.trim() === "" || SYNTH_BENCH_RE.test(s) || retiredSchemaTargets.has(s))) return false
    }
    if (Array.isArray(tpl.calls)) {
      const cs = tpl.calls as Array<{ shape?: unknown }>
      if (cs.length === 0 || cs.some((c) => typeof c?.shape !== "string" || c.shape.trim() === "" || SYNTH_BENCH_RE.test(c.shape) || retiredSchemaTargets.has(c.shape))) return false
    }
    return true
  }
  const failedSels = new Set(rows.filter(debitedFailure).map((r) => String(r.selection_ref)))
  const boundShapeNames = new Set(fullPool.filter((r) => r.shape === "boundShape" && typeof r.shape_name === "string").map((r) => String(r.shape_name)))
  const latestInfraSeqByRepo = new Map<string, number>()
  const infraSeqsByRepo = new Map<string, number[]>()
  for (const r of [...fullPool].filter((x) => x.shape === "infra_window" && x.role === "owner" && x.retired !== true && x.retracted !== true).sort((a, b) => a.seq - b.seq)) {
    const repos = [...new Set([
      ...[r.installed ?? []].flat().map((x) => (typeof x === "object" && x !== null ? String((x as { repo?: unknown }).repo ?? "") : "")),
      ...[r.repos ?? []].flat().map(String),
      typeof r.repo === "string" ? r.repo : "",
      typeof r.vessel_id === "string" ? r.vessel_id : "",
    ].filter(Boolean))]
    for (const rp of repos) {
      if (r.seq > (latestInfraSeqByRepo.get(rp) ?? 0)) latestInfraSeqByRepo.set(rp, r.seq)
      const seqs = infraSeqsByRepo.get(rp); if (seqs) seqs.push(r.seq); else infraSeqsByRepo.set(rp, [r.seq])
    }
  }
  const poolById = new Map(fullPool.map((r) => [r.id, r]))
  const repoByVessel = new Map<string, string>()
  for (const r of fullPool.filter((x) => x.shape === "repository" && x.role === "owner" && x.retired !== true).sort((a, b) => a.seq - b.seq)) {
    const repo = typeof r.repo === "string" ? r.repo : ""
    const vid = typeof r.vessel_id === "string" && r.vessel_id !== "" ? r.vessel_id : repo
    if (repo !== "" && vid !== "") repoByVessel.set(vid, repo)
  }
  const walkOutBySel = new Map<string, Row[]>()
  const endedHopBySel = new Map<string, Row[]>()
  const selsByRootId = new Map<string, Row[]>()
  const reposByCalledShape = new Map<string, Set<string>>()
  for (const r of fullPool) {
    if (r.shape === "selection" && r.role === "walk") {
      if (typeof r.root === "string") {
        const list = selsByRootId.get(r.root); if (list) list.push(r); else selsByRootId.set(r.root, [r])
      }
      if (String(r.a ?? "").startsWith("call/")) {
        const [sh = "", atVid = ""] = String(r.a).slice(5).split("@")
        const rawVid = typeof r.vessel_id === "string" && r.vessel_id !== "" ? r.vessel_id : atVid
        if (sh && rawVid) {
          const rp = repoByVessel.get(rawVid) ?? rawVid
          let set = reposByCalledShape.get(sh)
          if (!set) { set = new Set(); reposByCalledShape.set(sh, set) }
          set.add(rp)
        }
      }
    }
    if (typeof r.selection_ref === "string") {
      if (r.shape === "hop" && r.phase === "ended") {
        const list = endedHopBySel.get(r.selection_ref); if (list) list.push(r); else endedHopBySel.set(r.selection_ref, [r])
      } else if (r.role === "walk" && r.shape !== "hop" && r.shape !== "selection" && r.shape !== "failure") {
        const list = walkOutBySel.get(r.selection_ref); if (list) list.push(r); else walkOutBySel.set(r.selection_ref, [r])
      }
    }
  }
  const settledOutcomes = fullPool
    .filter((o) => o.shape === "outcome" && (o.role === "person" || o.role === "detector") && (o.r === 0 || o.r === 1) && o.why !== "superseded_novelty_ask")
    .sort((a, b) => a.seq - b.seq)
  const isPostDeployUnusedGraduation = (gid: string, prevG: Row | undefined): boolean => {
    if (!prevG || prevG.status === "open" || prevG.closed_reason !== "counterfactual_gap_recheck_passed") return false
    const repoName = String(prevG.repo ?? "horizon-vessel")
    const openEp = latestOpen.get(gid)
    let landSeq: number | undefined
    if (openEp) {
      for (const s of fullPool) {
        if (s.shape !== "selection" || s.role !== "walk") continue
        if (String(s.root) !== openEp.id && ![s.pool_refs, s.input_refs].flat().map(String).includes(openEp.id)) continue
        for (const h of endedHopBySel.get(s.id) ?? []) {
          const out = h.output as Record<string, unknown> | undefined
          if (out?.shape === "gitLand" && out.pushed === true && String(out.repo ?? "") === repoName && h.seq <= prevG.seq) {
            landSeq = Math.max(landSeq ?? -1, h.seq)
          }
        }
      }
    }
    const cutoffSeq = landSeq ?? Math.min(passObs.get(gid) ?? Infinity, Number(prevG.seq ?? 0))
    const latestInfraSeq = latestInfraSeqByRepo.get(repoName)
    const installSeq = latestInfraSeq !== undefined && latestInfraSeq > cutoffSeq ? latestInfraSeq : undefined
    if (installSeq === undefined) return false
    const fanoutSlug = gid.startsWith("graduation:fanout:") ? (gid.slice("graduation:fanout:".length).split(":")[0] ?? "") : ""
    const tplWhere = typeof prevG.template_ref === "string" ? (tplById.get(prevG.template_ref)?.sig as { where?: unknown } | undefined)?.where : undefined
    const expectedBound = Array.isArray(tplWhere)
      ? tplWhere.map((w) => (typeof w === "object" && w !== null && typeof (w as { bound_shape?: unknown }).bound_shape === "string" ? String((w as { bound_shape: string }).bound_shape) : "")).find(Boolean)
      : undefined
    const postEps: Array<{ rootId: string; r: 0 | 1 }> = []
    for (const o of settledOutcomes) {
      if (o.seq <= installSeq) continue
      const rootId = typeof o.root === "string" && o.root !== ""
        ? o.root
        : [o.input_refs ?? []].flat().map(String).find((id) => { const ref = poolById.get(id); return ref !== undefined && ref.shape === "world_changed" })
      if (!rootId) continue
      const rootRow = poolById.get(rootId)
      if (!rootRow || rootRow.shape !== "world_changed") continue
      if (fanoutSlug) {
        const bs = typeof rootRow.bound_shape === "string" && rootRow.bound_shape !== "" ? rootRow.bound_shape : ""
        const slug = (bs || rootRow.shape).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)
        if (slug !== fanoutSlug) continue
      } else if (expectedBound && String(rootRow.bound_shape ?? "") !== expectedBound) {
        continue
      }
      postEps.push({ rootId, r: o.r as 0 | 1 })
    }
    if (postEps.length < 3) return false
    const NON_GRADUATED_HORIZON_SHAPES = new Set(["target_inspect", "target_probe", "shape_bind", "target_watch"])
    const isGradShapeName = (sh: string): boolean =>
      sh !== "" && !RESERVED_OPEN_TARGETS.has(sh) && !NON_GRADUATED_HORIZON_SHAPES.has(sh) && !boundShapeNames.has(sh)
    const usedGrad = postEps.some((ep) => ep.r === 1 && (selsByRootId.get(ep.rootId) ?? []).some((s) => {
      if (failedSels.has(s.id)) return false
      const act = String(s.a ?? "")
      if (act.startsWith("call/")) {
        if ((endedHopBySel.get(s.id) ?? []).length === 0 && (walkOutBySel.get(s.id) ?? []).length === 0) return false
        const [sh = "", atVid = ""] = act.slice(5).split("@")
        if (!isGradShapeName(sh)) return false
        const rawVid = typeof s.vessel_id === "string" && s.vessel_id !== "" ? s.vessel_id : atVid
        if (rawVid !== "") return (repoByVessel.get(rawVid) ?? rawVid) === repoName
        const knownRepos = reposByCalledShape.get(sh)
        if (knownRepos && knownRepos.size > 0) return knownRepos.has(repoName)
        const outs = walkOutBySel.get(s.id) ?? []
        const foreignOut = outs.find((x) => typeof x.writer === "string" && x.writer !== "" && x.writer !== "walk-vessel" && (repoByVessel.get(x.writer) ?? x.writer) !== repoName)
        return foreignOut === undefined
      }
      if (act.startsWith("run/")) {
        return (endedHopBySel.get(s.id) ?? []).some((h) => {
          const sh = typeof h.pointer_type === "string" ? h.pointer_type : ""
          return isGradShapeName(sh) && reposByCalledShape.get(sh)?.has(repoName) === true
        })
      }
      return false
    }))
    return !usedGrad
  }
  const gradFindings: Array<Record<string, unknown>> = [], superposedFindings: Array<Record<string, unknown>> = [], decayedTplIds = new Set<string>()
  const earnedTpls = tplRows.filter((t) => (t.role === "walk" || t.role === "described") && t.retired !== true && !scheduledTpls.has(t.id))
  const statsByTpl = new Map<string, { n?: number; alpha?: number; beta?: number; from?: string }>()
  const statsBySchema = new Map<string, { n?: number; alpha?: number; beta?: number; from?: string }>()
  if (earnedTpls.length > 0 || activeDescSchemas.length > 0) {
    let posts: Array<{ n?: number; alpha?: number; beta?: number; from?: string }> | undefined
    const cellsToAsk = [
      ...earnedTpls.map((t) => `run/${t.id}`),
      ...activeDescSchemas.map((s) => `schema/${String(s.target)}`),
    ]
    if (!Array.isArray(pointer.rows) && cellsToAsk.length > 0) {
      const pRes = await resolveRecords({ type: "posterior", as_of_seq: head, cells: cellsToAsk })
      const pBody = "error" in pRes ? undefined : unwrap(pRes.body)
      if (Array.isArray(pBody?.posts)) posts = pBody.posts as Array<{ n?: number; alpha?: number; beta?: number; from?: string }>
    }
    earnedTpls.forEach((tpl, i) => {
      const st = (tpl.own_stats as { n?: number; alpha?: number; beta?: number; from?: string } | undefined) ?? posts?.[i]
      if (st) statsByTpl.set(tpl.id, st)
      if (!st || st.from === "kind" || st.from === "none") return
      const a = Number(st.alpha ?? 1), b = Number(st.beta ?? 1), n = typeof st.n === "number" ? Number(st.n) : Math.max(0, a + b - 2)
      if (n >= 6 && betaUB95(a, b) < 0.25) {
        decayedTplIds.add(tpl.id)
        return
      }
      if (!isGraduatableTpl(tpl)) return
      const gid = `graduation:${tpl.id.slice(0, 16)}`, prevG = latestGap.get(gid)
      const falsified = isPostDeployUnusedGraduation(gid, prevG)
      if (n >= 4 && a / (a + b) >= 0.80 && ((prevG?.closed_reason !== "counterfactual_gap_recheck_passed" && (passObs.get(gid) ?? -1) <= Number(prevG?.seq ?? -1)) || falsified)) {
        gradFindings.push({ shape: GAP_SHAPE, gap_id: gid, status: "open", walkable: true, repo: "horizon-vessel", category: "resolver_graduation", severity: "low", template_ref: tpl.id, ...(falsified ? { post_deploy_falsified: true, reopened: Number(prevG?.reopened ?? 0) + 1 } : {}), summary: `Compiled activity_template ${tpl.id} reached n=${n.toFixed(0)} and mean=${(a / (a + b)).toFixed(2)} (>= 0.80); graduate into a deterministic resolver.` })
      }
    })
    activeDescSchemas.forEach((sch, j) => {
      const st = (sch.own_stats as { n?: number; alpha?: number; beta?: number; from?: string } | undefined) ?? posts?.[earnedTpls.length + j]
      if (st) statsBySchema.set(String(sch.target), st)
    })
  }
  const inputExcerptOf = (row: Row | undefined): string => {
    if (!row) return ""
    const parts: string[] = []
    for (const [k, v] of Object.entries(row)) {
      if (SKIP_META.has(k) || k === "shape" || k === "user_id" || k === "input_refs" || k === "pool_refs") continue
      if (typeof v === "string" && v.trim() !== "") parts.push(`${k}=${v.trim().slice(0, 160)}`)
      else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
          if (!SKIP_META.has(k2) && typeof v2 === "string" && v2.trim() !== "") parts.push(`${k}.${k2}=${v2.trim().slice(0, 160)}`)
        }
      }
    }
    return parts.join("; ").slice(0, 240)
  }
  const rawInputStringsOf = (row: Row | undefined): string => {
    if (!row) return ""
    const parts: string[] = []
    for (const [k, v] of Object.entries(row)) {
      if (SKIP_META.has(k) || k === "shape" || k === "user_id" || k === "input_refs" || k === "pool_refs") continue
      if (typeof v === "string" && v.trim() !== "") parts.push(v.trim())
      else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
          if (!SKIP_META.has(k2) && typeof v2 === "string" && v2.trim() !== "") parts.push(v2.trim())
        }
      }
    }
    return parts.join(" ")
  }
  const callArgStringsOf = (chains: Array<{ tpl: { calls: Array<{ pointer?: Record<string, unknown> }> } }>): string[] => {
    const out: string[] = []
    const visit = (v: unknown): void => {
      if (typeof v === "string" && v !== "") out.push(v)
      else if (Array.isArray(v)) for (const x of v) visit(x)
      else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) visit(x)
    }
    for (const m of chains) for (const c of m.tpl.calls) visit(c.pointer)
    return out
  }
  const BOUND_CH = /[/:=@_.\s"'-]/
  const sharedInputCallTokens = (inputText: string, callStrings: string[]): string[] => {
    if (inputText === "" || callStrings.length === 0) return []
    const seen = new Set<string>(), out: string[] = []
    for (const m of inputText.matchAll(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/g)) {
      const tok = m[0]
      if (tok.length < 3 || /^\d+$/.test(tok) || seen.has(tok)) continue
      const hit = callStrings.some((s) => {
        let idx = s.indexOf(tok)
        while (idx >= 0) {
          const end = idx + tok.length
          const okL = idx === 0 || BOUND_CH.test(s[idx - 1]!)
          const okR = end === s.length || BOUND_CH.test(s[end]!)
          if (okL && okR) return true
          idx = s.indexOf(tok, idx + 1)
        }
        return false
      })
      if (hit) { seen.add(tok); out.push(tok) }
    }
    return out.slice(0, 4)
  }
  const unparamByIn = new Map<string, Row[]>()
  for (const tpl of earnedTpls) {
    if (decayedTplIds.has(tpl.id)) continue
    if (!isCleanTplForTopology(tpl)) continue
    const sigIn = (tpl.sig as { in?: unknown } | undefined)?.in
    if (!Array.isArray(sigIn) || sigIn.length !== 1) continue
    const inShape = String(sigIn[0] ?? "")
    if (!isProjectableInputShape(inShape)) continue
    if (!JSON.stringify(tpl.calls ?? []).includes("sig.in")) unparamByIn.set(inShape, [...(unparamByIn.get(inShape) ?? []), tpl])
  }
  const callSummaryOf = (tpl: { calls?: unknown } | Row): string => {
    const cs = Array.isArray(tpl.calls) ? (tpl.calls as Array<{ shape?: unknown; pointer?: Record<string, unknown> }>) : []
    return cs.slice(0, 3).map((c) => {
      const vals = Object.entries(c.pointer ?? {}).filter(([, v]) => typeof v === "string" && v !== "").slice(0, 2).map(([k, v]) => `${k}=${String(v).slice(0, 48)}`).join(",")
      return vals ? `${String(c.shape ?? "")}(${vals})` : String(c.shape ?? "")
    }).join("->")
  }
  const fullById = new Map(fullPool.map((r) => [r.id, r]))
  const latestSchemaSeqByAxis = new Map<string, number>()
  const unscopedSchemaSeqByIn = new Map<string, number>()
  for (const [gid, g] of latestGap) {
    if (gid.startsWith("topology:axis:") && g.status === "closed") {
      latestSchemaSeqByAxis.set(gid, Math.max(latestSchemaSeqByAxis.get(gid) ?? 0, Number(g.seq ?? 0)))
    }
  }
  for (const s of activeDescSchemas) {
    const sel = typeof s.selection_ref === "string" ? fullById.get(s.selection_ref) : undefined
    const candIds = [sel?.root, ...(Array.isArray(sel?.pool_refs) ? sel.pool_refs : []), ...(Array.isArray(sel?.input_refs) ? sel.input_refs : []), ...(Array.isArray(s.input_refs) ? s.input_refs : [])]
    let matchedAxis = false
    for (const cid of candIds) {
      const gr = typeof cid === "string" ? fullById.get(cid) : undefined
      const gid = typeof gr?.gap_id === "string" ? gr.gap_id : ""
      if (gid.startsWith("topology:axis:")) {
        latestSchemaSeqByAxis.set(gid, Math.max(latestSchemaSeqByAxis.get(gid) ?? 0, s.seq))
        matchedAxis = true
      }
    }
    if (!matchedAxis) {
      for (const e of [s.inputs ?? []].flat()) {
        const sh = typeof e === "object" && e !== null ? String((e as { shape?: unknown }).shape ?? "") : String(e ?? "")
        if (sh !== "") unscopedSchemaSeqByIn.set(sh, Math.max(unscopedSchemaSeqByIn.get(sh) ?? 0, s.seq))
      }
    }
  }
  const axisWatermarkOf = (inSh: string, sk: string): number => {
    let best = unscopedSchemaSeqByIn.get(inSh) ?? 0
    const pfx = `topology:axis:${inSh}:`
    for (const [gid, wSeq] of latestSchemaSeqByAxis) {
      if (!gid.startsWith(pfx) || wSeq <= best) continue
      const cSkel = gid.slice(pfx.length)
      if (cSkel !== "" && (sk.includes(cSkel) || cSkel.includes(sk))) best = wSeq
    }
    return best
  }
  const settledByInShape = new Map<string, Array<{ rootId: string; epKey: string; skels: Set<string>; callStrings: string[] }>>()
  const axisGroups = new Map<string, { inShape: string; skel: string; allEps: Set<string>; byCanon: Map<string, Set<string>>; sampleTpls: Map<string, { calls: unknown }>; roots: Set<string>; callStringsByRoot: Map<string, string[]> }>()
  let axisEpIdx = 0
  for (const [rId, epKey] of closedEpisodes(fullPool)) {
    if (++axisEpIdx % 4 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const rr = fullById.get(rId), inShape = typeof rr?.shape === "string" ? rr.shape : ""
    if (!isProjectableInputShape(inShape)) continue
    const epSkels = new Set<string>()
    const rrInputStr = rawInputStringsOf(rr)
    const subChains = compileEpisodeSubChains(fullPool, rId, { allowUnboundSingleForAxis: true }).filter((m) =>
      m.tpl.calls.length >= 2 ||
      JSON.stringify(m.tpl.calls).includes("sig.in[") ||
      sharedInputCallTokens(rrInputStr, callArgStringsOf([m])).length > 0,
    )
    for (const m of subChains) epSkels.add(m.tpl.calls.map((c) => c.shape).join("->"))
    settledByInShape.set(inShape, [...(settledByInShape.get(inShape) ?? []), { rootId: rId, epKey, skels: epSkels, callStrings: callArgStringsOf(subChains) }])
    for (const m of subChains) {
      const tpl = m.tpl
      if (tpl.sig.in.some((s) => s !== inShape) && JSON.stringify(tpl.calls).includes("sig.in[")) continue
      const skel = tpl.calls.map((c) => c.shape).join("->")
      const watermark = axisWatermarkOf(inShape, skel)
      if (Number(rr?.seq ?? 0) <= watermark) continue
      const canon = canonicalKey(tpl.sig, tpl.calls), gk = `${inShape}\0${skel}`
      let g = axisGroups.get(gk)
      if (!g) { g = { inShape, skel, allEps: new Set(), byCanon: new Map(), sampleTpls: new Map(), roots: new Set(), callStringsByRoot: new Map() }; axisGroups.set(gk, g) }
      g.allEps.add(epKey); g.roots.add(rId)
      const prevCs = g.callStringsByRoot.get(rId) ?? []
      g.callStringsByRoot.set(rId, [...prevCs, ...callArgStringsOf([m])])
      const cs = g.byCanon.get(canon) ?? new Set<string>(); cs.add(epKey); g.byCanon.set(canon, cs)
      if (g.sampleTpls.size < 4 && !g.sampleTpls.has(canon)) g.sampleTpls.set(canon, tpl)
    }
  }
  const axisEligible = [...axisGroups.values()]
    .filter((g) => g.allEps.size >= 2 && Math.max(0, ...[...g.byCanon.values()].map((s) => s.size)) < 2 && (activeCountByIn.get(g.inShape) ?? 0) < MAX_ACTIVE_SCHEMAS_PER_INPUT)
    .sort((a, b) => a.inShape.localeCompare(b.inShape) || b.skel.length - a.skel.length || a.skel.localeCompare(b.skel))
  const coveredAxisSkels = new Set<string>()
  for (const g of axisEligible) {
    if ([...coveredAxisSkels].some((sup) => sup.startsWith(`${g.inShape}\0`) && sup.slice(g.inShape.length + 1).includes(g.skel))) continue
    coveredAxisSkels.add(`${g.inShape}\0${g.skel}`)
    const sample = [...g.sampleTpls.values()].map(callSummaryOf).join("; ").slice(0, 360)
    const posRoots = [...g.roots].slice(0, 4)
    const rawToksByRoot = new Map(posRoots.map((id) => [id, sharedInputCallTokens(rawInputStringsOf(fullById.get(id)), g.callStringsByRoot.get(id) ?? [])]))
    const nonEmptyLists = [...rawToksByRoot.values()].filter((xs) => xs.length > 0)
    const commonToks = new Set(nonEmptyLists.length >= 2 ? nonEmptyLists[0]!.filter((t) => nonEmptyLists.every((xs) => xs.includes(t))) : [])
    const positive = posRoots.map((id) => {
      const raw = rawToksByRoot.get(id) ?? []
      const varying = posRoots.length >= 2 ? raw.filter((t) => !commonToks.has(t)) : raw
      const toks = varying.length > 0 ? varying : raw
      return {
        root: id,
        input: inputExcerptOf(fullById.get(id)),
        skeleton: g.skel,
        ...(toks.length > 0 ? { varying_tokens: toks } : {}),
      }
    })
    const skelTools = new Set(g.skel.split("->"))
    const rawNegs = (settledByInShape.get(g.inShape) ?? [])
      .filter((e) => !g.allEps.has(e.epKey) && !e.skels.has(g.skel))
      .map((e) => {
        const shared = sharedInputCallTokens(rawInputStringsOf(fullById.get(e.rootId)), e.callStrings)
        const epTools = new Set([...e.skels].flatMap((sk) => sk.split("->")))
        const overlap = [...epTools].filter((t) => skelTools.has(t)).length
        return { e, hasSharedParam: shared.length > 0 ? 1 : 0, overlap }
      })
      .sort((a, b) => a.hasSharedParam - b.hasSharedParam || a.overlap - b.overlap)
    const filteredNegs = rawNegs.some((x) => x.hasSharedParam === 0) ? rawNegs.filter((x) => x.hasSharedParam === 0) : rawNegs
    const negEntries = filteredNegs.slice(0, 2).map((x) => x.e)
    const negative = negEntries.map((e) => ({ root: e.rootId, input: inputExcerptOf(fullById.get(e.rootId)), skeletons: [...e.skels].slice(0, 2) }))
    superposedFindings.push({
      shape: GAP_SHAPE,
      gap_id: `topology:axis:${g.inShape}:${g.skel.slice(0, 48)}`,
      status: "open",
      walkable: true,
      category: "topology_expansion",
      severity: "medium",
      goal_vector: { shape_schema: 1 },
      input_refs: [...new Set([...posRoots, ...negEntries.map((e) => e.rootId)])],
      contrast: { positive, negative },
      summary: `Input shape "${g.inShape}" ran ${g.allEps.size} settled episodes sharing sub-chain skeleton "${g.skel}" with diverging literal arguments (${sample}). Coin ONE focused non-constitutional shape_schema with inputs: ["${g.inShape}"] and 1-2 flat optional scalar properties capturing the varying literal token from the input (see contrast.positive[*].varying_tokens) that parameterizes those call arguments: property values and examples MUST be exact substrings present verbatim in the input (never add suffixes, paths, or extensions absent from the input), and the shape is realized whenever that sub-task target appears in the input — even if a compound input also asks additional questions — and left unemitted only when no such target appears in the input.`,
    })
  }
  for (const inShape of [...unparamByIn.keys()].sort((a, b) => a.localeCompare(b))) {
    if (refinedInputs.has(inShape)) continue
    const group = unparamByIn.get(inShape) ?? []
    const hasMisfire = group.some((t) => Number(statsByTpl.get(t.id)?.beta ?? 1) > 1.2)
    if (group.length < 2 && !hasMisfire) continue
    const sample = group.slice(-4).map(callSummaryOf).join("; ").slice(0, 360)
    superposedFindings.push({
      shape: GAP_SHAPE,
      gap_id: `topology:superposed:${inShape}`,
      status: "open",
      walkable: true,
      category: "topology_expansion",
      severity: "medium",
      goal_vector: { shape_schema: 1 },
      input_refs: group.slice(-4).map((t) => t.id),
      summary: `Input shape "${inShape}" shows superposed work (${sample}). Coin ONE focused non-constitutional shape_schema with inputs: ["${inShape}"] and 1-2 flat optional scalar properties capturing the differentiating coordinate.`,
    })
  }
  const failedSelsAll = new Set(fullPool.filter(debitedFailure).map((r) => String(r.selection_ref)))
  for (const tpl of earnedTpls) {
    if (decayedTplIds.has(tpl.id)) continue
    const st = statsByTpl.get(tpl.id)
    if (!st || st.from === "kind" || st.from === "none") continue
    const a = Number(st.alpha ?? 1), b = Number(st.beta ?? 1), n = typeof st.n === "number" ? Number(st.n) : Math.max(0, a + b - 2)
    if (!(a >= 2 && b >= 2 && n >= 3)) continue
    const sigIn = (tpl.sig as { in?: unknown } | undefined)?.in
    const firstIn = Array.isArray(sigIn) && sigIn.length > 0 ? String(sigIn[0] ?? "") : ""
    const rootShape = targetToInput.get(firstIn) ?? firstIn
    if (!isProjectableInputShape(rootShape) || (activeCountByIn.get(rootShape) ?? 0) >= MAX_ACTIVE_SCHEMAS_PER_INPUT) continue
    const tplSels = fullPool.filter((r) => r.shape === "selection" && r.a === `run/${tpl.id}` && typeof r.root === "string")
    const posRoots = [...new Set(tplSels.filter((s) => !failedSelsAll.has(s.id)).map((s) => String(s.root)))].slice(0, 3)
    const negRoots = [...new Set(tplSels.filter((s) => failedSelsAll.has(s.id)).map((s) => String(s.root)))].slice(0, 3)
    const isCoinedInput = targetToInput.has(firstIn)
    superposedFindings.push({
      shape: GAP_SHAPE,
      gap_id: `topology:superposed:${rootShape}:conflict-${tpl.id.slice(0, 8)}`,
      status: "open",
      walkable: true,
      category: "topology_expansion",
      severity: "medium",
      goal_vector: { shape_schema: 1 },
      input_refs: [...new Set([tpl.id, ...posRoots, ...negRoots])],
      contrast: {
        positive: posRoots.map((id) => ({ root: id, input: inputExcerptOf(fullById.get(id)) })),
        negative: negRoots.map((id) => ({ root: id, input: inputExcerptOf(fullById.get(id)) })),
      },
      summary: `Template ${tpl.id} on "${firstIn}" is bimodal (alpha=${a.toFixed(1)}, beta=${b.toFixed(1)}). Coin ONE narrower non-constitutional shape_schema on inputs: ["${rootShape}"] separating contrast.positive from contrast.negative${isCoinedInput ? `, and set supersedes: "${firstIn}" if replacing the broad shape` : ""}.`,
    })
  }
  for (const sch of activeDescSchemas) {
    const target = String(sch.target ?? "")
    const st = statsBySchema.get(target)
    if (!st || st.from === "kind" || st.from === "none") continue
    const a = Number(st.alpha ?? 1), b = Number(st.beta ?? 1), n = typeof st.n === "number" ? Number(st.n) : Math.max(0, a + b - 2)
    if (!(a >= 2 && b >= 2 && n >= 3)) continue
    const rootShape = targetToInput.get(target) ?? ""
    if (!isProjectableInputShape(rootShape) || (activeCountByIn.get(rootShape) ?? 0) >= MAX_ACTIVE_SCHEMAS_PER_INPUT) continue
    const emittedRows = fullPool.filter((r) => r.role === "described" && r.shape === target && typeof r.root === "string")
    const badRootIds = new Set<string>()
    for (const r of fullPool) {
      if (r.shape === "outcome" && Number(r.r) === 0) {
        for (const ref of [r.input_refs].flat().map(String)) {
          const refRow = fullById.get(ref)
          if (typeof refRow?.root === "string") badRootIds.add(refRow.root)
          for (const rr of [refRow?.input_refs].flat().map(String)) if (fullById.has(rr)) badRootIds.add(rr)
        }
      }
      if (r.shape === "failure" && typeof r.root === "string" && r.ends === "stall") badRootIds.add(r.root)
      if (r.shape === "selection" && typeof r.root === "string" && failedSelsAll.has(r.id)) badRootIds.add(r.root)
    }
    const isBadRow = (r: Row) => failedSelsAll.has(String(r.selection_ref)) || badRootIds.has(String(r.root))
    const posRoots = [...new Set(emittedRows.filter((r) => !isBadRow(r)).map((r) => String(r.root)))].slice(0, 3)
    const negRoots = [...new Set(emittedRows.filter((r) => isBadRow(r)).map((r) => String(r.root)))].slice(0, 3)
    superposedFindings.push({
      shape: GAP_SHAPE,
      gap_id: `topology:superposed:${rootShape}:conflict-schema-${target.slice(0, 24)}`,
      status: "open",
      walkable: true,
      category: "topology_expansion",
      severity: "medium",
      goal_vector: { shape_schema: 1 },
      input_refs: [...new Set([sch.id, ...posRoots, ...negRoots])],
      contrast: {
        positive: posRoots.map((id) => ({ root: id, input: inputExcerptOf(fullById.get(id)) })),
        negative: negRoots.map((id) => ({ root: id, input: inputExcerptOf(fullById.get(id)) })),
      },
      summary: `Coined shape_schema "${target}" on "${rootShape}" is bimodal (alpha=${a.toFixed(1)}, beta=${b.toFixed(1)}). Coin a narrower differentiating shape_schema on inputs: ["${rootShape}"] with supersedes: "${target}" that separates contrast.positive from contrast.negative.`,
    })
  }
  const reclaimSels = new Set(obsRows.filter((r) => hopHas(r, "walkTreesReclaim")).map((r) => String(r.selection_ref)))
  const opVerified = new Set(obsRows.filter((r) => r.shape === "gapObservation" && r.role === "detector" && r.operational_verified === true && r.after === "passed").map((r) => `${String(r.gap_id)}|${String([r.input_refs].flat()[0] ?? "")}`))
  const stalledRoots = new Set(rows.filter((r) => r.shape === "failure" && r.ends === "stall" && typeof r.root === "string").map((r) => String(r.root)))

  // Provider utility evolution: detect sole/best shape providers whose 200 OK outputs repeatedly settle at r=0,
  // open walkable provider_utility gaps (without `repo`, using `target_repo` + `vessel_id`), and close via gapObservation on r=1 recovery.
  type ProviderEp = { rootId: string; outSeq: number; outId: string; selId: string; r: 0 | 1 }
  const epsByShapeProvider = new Map<string, Map<string, ProviderEp[]>>()
  for (const o of settledOutcomes) {
    const rootId = typeof o.root === "string" && o.root !== ""
      ? o.root
      : [o.input_refs ?? []].flat().map(String).find((id) => { const ref = poolById.get(id); return ref !== undefined && (ref.shape === "world_changed" || ref.shape === "gap" || selsByRootId.has(id)) })
    if (!rootId) continue
    const epSels = (selsByRootId.get(rootId) ?? []).filter((s) => !failedSels.has(s.id) && String(s.a ?? "").startsWith("call/"))
    const seenPair = new Set<string>()
    const recordPair = (shapeName: string, providerVessel: string, selId: string) => {
      if (!shapeName || !providerVessel || RESERVED_OPEN_TARGETS.has(shapeName)) return
      const pk = `${shapeName}|${providerVessel}`
      if (seenPair.has(pk)) return
      seenPair.add(pk)
      let byProv = epsByShapeProvider.get(shapeName)
      if (!byProv) { byProv = new Map(); epsByShapeProvider.set(shapeName, byProv) }
      const list = byProv.get(providerVessel) ?? []
      list.push({ rootId, outSeq: o.seq, outId: o.id, selId, r: o.r as 0 | 1 })
      byProv.set(providerVessel, list)
    }
    for (const s of epSels) {
      const shapeName = String(s.a).slice(5).split("@")[0] ?? ""
      if (!shapeName || RESERVED_OPEN_TARGETS.has(shapeName)) continue
      const outs = walkOutBySel.get(s.id) ?? []
      const hops = endedHopBySel.get(s.id) ?? []
      if (outs.length === 0 && hops.length === 0) continue
      const okOut = outs.find((x) => x.ok !== false && typeof x.writer === "string" && x.writer !== "")
      const providerVessel = typeof s.vessel_id === "string" && s.vessel_id !== ""
        ? s.vessel_id
        : okOut ? String(okOut.writer) : ""
      recordPair(shapeName, providerVessel, s.id)
    }
    const rootRow = poolById.get(rootId)
    if (rootRow?.shape === "world_changed" && rootRow.role === "detector" && typeof rootRow.bound_shape === "string" && rootRow.bound_shape !== "" && typeof rootRow.writer === "string" && rootRow.writer !== "") {
      recordPair(rootRow.bound_shape, rootRow.writer, rootId)
    }
  }
  const providerFindings: Array<Record<string, unknown>> = []
  const providerClosures: Array<{ gid: string; g: Row; openEp: Row; opSel?: Row }> = []
  for (const [shapeName, byProv] of epsByShapeProvider) {
    // Identify sole or best active provider for shapeName
    const ranked = [...byProv.entries()].map(([vessel, eps]) => {
      const recent = eps.slice(-8)
      const wins = recent.filter((e) => e.r === 1).length
      const rate = recent.length > 0 ? wins / recent.length : 0
      return { vessel, eps, rate }
    }).sort((a, b) => (b.rate - a.rate) || (b.eps.length - a.eps.length))
    const best = ranked[0]
    if (!best) continue
    const { vessel: providerVessel, eps } = best
    const gid = `provider-utility:${providerVessel}:${shapeName}`
    const prevG = latestGap.get(gid)
    const openEp = latestOpen.get(gid)
    if (prevG?.status === "open" && openEp) {
      const matchingSels = fullPool
        .filter((s) => s.shape === "selection" && s.role === "walk" && s.seq > openEp.seq && !failedSels.has(s.id) && (String(s.root) === openEp.id || [s.pool_refs, s.input_refs].flat().map(String).includes(openEp.id)))
        .sort((a, b) => a.seq - b.seq)
      const prefSel = matchingSels.filter((s) => String(s.a) === "call/git_land" || String(s.a).startsWith("run/")).at(-1)
      const opSel = prefSel ?? matchingSels.at(-1)
      const cutoffSeq = Math.max(openEp.seq, opSel?.seq ?? openEp.seq)
      const postEps = eps.filter((e) => e.outSeq > cutoffSeq)
      const postWins = postEps.filter((e) => e.r === 1).length
      const postLosses = postEps.filter((e) => e.r === 0).length
      if (postWins >= 2 && postWins > postLosses) {
        providerClosures.push({ gid, g: prevG, openEp, opSel })
      }
      continue
    }
    const targetRepo = repoByVessel.get(providerVessel) ?? providerVessel
    const sinceSeq = Math.max(prevG?.seq ?? 0, latestInfraSeqByRepo.get(targetRepo) ?? 0)
    const recent = eps.filter((e) => e.outSeq > sinceSeq).slice(-8)
    const wins = recent.filter((e) => e.r === 1).length
    const losses = recent.filter((e) => e.r === 0).length
    if (losses >= 3 && wins / (wins + losses) <= 0.25) {
      providerFindings.push({
        shape: GAP_SHAPE,
        gap_id: gid,
        status: "open",
        walkable: true,
        category: "provider_utility",
        severity: "medium",
        vessel_id: providerVessel,
        target_repo: targetRepo,
        provided_shape: shapeName,
        goal_vector: { gapObservation: 1, gitLand: 0.9 },
        input_refs: recent.filter((e) => e.r === 0).slice(-3).map((e) => e.outId),
        summary: `Shape "${shapeName}" provided by ${providerVessel} (target_repo: ${targetRepo}) returned 200 OK but settled at r=0 in ${losses}/${wins + losses} recent episodes. Improve how ${targetRepo} provides or structures "${shapeName}" so downstream episodes achieve r=1.`,
      })
    }
  }

  // Fan-out / repeated-call graduation: when >= 2 credited (r=1) episodes sharing an input signature each invoke
  // the same non-introspection shape >= 2 times, open a walkable resolver_graduation gap on horizon-vessel.
  const fanoutByKey = new Map<string, { groupLabel: string; groupSlug: string; shape: string; roots: string[]; maxCount: number }>()
  for (const o of settledOutcomes) {
    if (o.r !== 1) continue
    const rootId = typeof o.root === "string" && o.root !== ""
      ? o.root
      : [o.input_refs ?? []].flat().map(String).find((id) => { const ref = poolById.get(id); return ref !== undefined && (ref.shape === "world_changed" || ref.shape === "gap" || selsByRootId.has(id)) })
    if (!rootId) continue
    const rootRow = poolById.get(rootId)
    if (!rootRow) continue
    const bs = typeof rootRow.bound_shape === "string" && rootRow.bound_shape !== "" ? rootRow.bound_shape : ""
    const groupLabel = bs ? `${rootRow.shape}(${bs})` : rootRow.shape
    const groupSlug = (bs || rootRow.shape).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)
    const callCounts = new Map<string, number>()
    for (const s of (selsByRootId.get(rootId) ?? []).filter((x) => !failedSels.has(x.id) && String(x.a ?? "").startsWith("call/"))) {
      const sh = String(s.a).slice(5).split("@")[0] ?? ""
      if (!sh || RESERVED_OPEN_TARGETS.has(sh) || SYNTH_BENCH_RE.test(sh) || (SHAPE_INPUTS[sh] as Record<string, unknown> | undefined)?.["x-introspection"] === true) continue
      callCounts.set(sh, (callCounts.get(sh) ?? 0) + 1)
    }
    for (const [sh, cnt] of callCounts) {
      if (cnt < 2) continue
      const k = `${groupSlug}:${sh}`
      const rec = fanoutByKey.get(k) ?? { groupLabel, groupSlug, shape: sh, roots: [], maxCount: 0 }
      if (!rec.roots.includes(rootId)) rec.roots.push(rootId)
      rec.maxCount = Math.max(rec.maxCount, cnt)
      fanoutByKey.set(k, rec)
    }
  }
  for (const rec of fanoutByKey.values()) {
    if (rec.roots.length < 2) continue
    const gid = `graduation:fanout:${rec.groupSlug}:${rec.shape}`.slice(0, 80)
    const prevG = latestGap.get(gid)
    const falsified = isPostDeployUnusedGraduation(gid, prevG)
    if (!falsified && (prevG?.closed_reason === "counterfactual_gap_recheck_passed" || (passObs.get(gid) ?? -1) > Number(prevG?.seq ?? -1))) continue
    gradFindings.push({
      shape: GAP_SHAPE,
      gap_id: gid,
      status: "open",
      walkable: true,
      repo: "horizon-vessel",
      category: "resolver_graduation",
      severity: "medium",
      repeated_shape: rec.shape,
      ...(falsified ? { post_deploy_falsified: true, reopened: Number(prevG?.reopened ?? 0) + 1 } : {}),
      evidence_episodes: rec.roots.slice(-3),
      input_refs: rec.roots.slice(-3),
      summary: `Credited episodes on ${rec.groupLabel} repeatedly invoke ${rec.shape} (up to ${rec.maxCount}x per episode across ${rec.roots.length} episodes); synthesize a typed graduated resolver in horizon-vessel/src/graduated/ verified against the recorded WAL episodes.`,
    })
  }

  const gradShapesByRoot = new Map<string, Set<string>>()
  for (const r of fullPool) {
    if (r.shape !== "gitDiff" || typeof r.shape_name !== "string" || r.shape_name === "") continue
    const sel = typeof r.selection_ref === "string" ? poolById.get(r.selection_ref) : undefined
    const rid = typeof r.root === "string" && r.root !== "" ? r.root : typeof sel?.root === "string" ? sel.root : ""
    if (!rid) continue
    let set = gradShapesByRoot.get(rid)
    if (!set) { set = new Set(); gradShapesByRoot.set(rid, set) }
    set.add(r.shape_name)
  }
  const latestDeployedLandByRepo = new Map<string, { rowId: string; seq: number; repo: string; head: string; deploySeq: number; gradShapes: Set<string> }>()
  const landEntries: Array<{ rowId: string; seq: number; repo: string; head: string; rootId: string }> = []
  for (const r of fullPool) {
    if (r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null) {
      const out = r.output as Record<string, unknown>
      if (out.shape === "gitLand" && out.ok === true && out.pushed === true && typeof out.repo === "string" && out.repo !== "" && typeof out.head === "string" && out.head !== "") {
        const sel = typeof r.selection_ref === "string" ? poolById.get(r.selection_ref) : undefined
        const rid = typeof r.root === "string" && r.root !== "" ? r.root : typeof sel?.root === "string" ? sel.root : ""
        landEntries.push({ rowId: r.id, seq: r.seq, repo: out.repo, head: out.head, rootId: rid })
      }
    } else if (r.shape === "gitLand" && r.ok === true && r.pushed === true && typeof r.repo === "string" && r.repo !== "" && typeof r.head === "string" && r.head !== "") {
      const sel = typeof r.selection_ref === "string" ? poolById.get(r.selection_ref) : undefined
      const rid = typeof r.root === "string" && r.root !== "" ? r.root : typeof sel?.root === "string" ? sel.root : ""
      landEntries.push({ rowId: r.id, seq: r.seq, repo: r.repo, head: r.head, rootId: rid })
    }
  }
  for (const le of landEntries.sort((a, b) => a.seq - b.seq)) {
    const infraSeqs = infraSeqsByRepo.get(le.repo) ?? []
    const deploySeq = infraSeqs.find((s) => s > le.seq)
    if (deploySeq === undefined) continue
    latestDeployedLandByRepo.set(le.repo, {
      rowId: le.rowId,
      seq: le.seq,
      repo: le.repo,
      head: le.head,
      deploySeq,
      gradShapes: new Set(le.rootId ? (gradShapesByRoot.get(le.rootId) ?? []) : []),
    })
  }
  const producerFindings: Array<Record<string, unknown>> = []
  for (const [repo, land] of latestDeployedLandByRepo) {
    for (const o of settledOutcomes) {
      if (o.role !== "person" || o.r !== 0 || o.seq <= land.deploySeq) continue
      const rootId = typeof o.root === "string" && o.root !== ""
        ? o.root
        : [o.input_refs ?? []].flat().map(String).find((id) => { const ref = poolById.get(id); return ref !== undefined && (ref.shape === "world_changed" || ref.shape === "gap") })
      if (!rootId) continue
      const epSels = selsByRootId.get(rootId) ?? []
      let matchedCap: string | undefined
      for (const s of epSels) {
        if (!String(s.a ?? "").startsWith("call/")) continue
        const [sh = "", atVid = ""] = String(s.a).slice(5).split("@")
        if (sh && land.gradShapes.has(sh)) { matchedCap = sh; break }
        const rawVid = typeof s.vessel_id === "string" && s.vessel_id !== "" ? s.vessel_id : atVid
        const selRepo = rawVid ? (repoByVessel.get(rawVid) ?? rawVid) : ""
        if (selRepo === repo || (sh !== "" && reposByCalledShape.get(sh)?.has(repo))) { matchedCap = sh || repo; break }
      }
      if (!matchedCap) continue
      producerFindings.push({
        shape: GAP_SHAPE,
        gap_id: `producer-regression:${repo}:${land.head.slice(0, 12)}`,
        status: "open",
        walkable: true,
        category: "producer_regression",
        severity: "high",
        repo,
        landed_head: land.head,
        goal_vector: { gitLand: 1, gapObservation: 1 },
        summary: `Post-deploy person outcome r=0 (${o.id}) on ${matchedCap} after ${repo} commit ${land.head.slice(0, 12)}; inspect and repair the landed change.`,
        input_refs: [land.rowId, o.id],
      })
      break
    }
  }

  let written = 0, closed = 0
  if (pointer.write !== false) {
    for (const { gid, g, openEp, opSel } of providerClosures) {
      const epKey = `${gid}|${openEp.id}`
      if (opSel && !opVerified.has(epKey) && await writeFn({ shape: "gapObservation", gap_id: gid, operational_verified: true, verified_selection_ref: opSel.id, before: "failed", after: "passed", input_refs: [openEp.id, opSel.id] }, WRITER, "detector")) {
        opVerified.add(epKey); written++
      }
      if (await writeFn({ ...stripMeta(g), status: "closed", walkable: false, closed_reason: "provider_utility_recovered" }, WRITER, "detector")) {
        written++; closed++
        latestGap.set(gid, { ...g, status: "closed" })
      }
    }
    for (const [gid, g] of latestGap) {
      if (gid.startsWith("topology:superposed:") || gid.startsWith("topology:axis:")) {
        const isAxis = gid.startsWith("topology:axis:")
        const rest = isAxis ? gid.slice(14) : gid.slice(20)
        const cIdx = isAxis ? rest.indexOf(":") : rest.indexOf(":conflict-")
        const inShape = cIdx >= 0 ? rest.slice(0, cIdx) : rest
        if (!isProjectableInputShape(inShape)) {
          if (g.status === "open" && await writeFn({ ...stripMeta(g), status: "closed", walkable: false, closed_reason: "invalid_topology_input" }, WRITER, "detector")) { written++; closed++ }
          continue
        }
        const openEp = latestOpen.get(gid), epKey = openEp ? `${gid}|${openEp.id}` : ""
        const axisSch = isAxis && openEp
          ? activeDescSchemas.filter((s) => {
              if (s.seq <= openEp.seq) return false
              const sel = typeof s.selection_ref === "string" ? fullById.get(s.selection_ref) : undefined
              if (!sel) return false
              if (sel.root === openEp.id) return true
              const rRow = typeof sel.root === "string" ? fullById.get(sel.root) : undefined
              return rRow?.gap_id === gid
            }).sort((a, b) => b.seq - a.seq)[0]
          : undefined
        const sch = isAxis && openEp ? axisSch : latestRefiningSchemaByIn.get(inShape)
        const resolved = sch !== undefined && ((!isAxis && cIdx < 0) || !openEp || sch.seq > openEp.seq)
        const opSel = openEp && resolved && typeof sch.selection_ref === "string" ? rows.find((s) => s.shape === "selection" && s.role === "walk" && s.id === sch.selection_ref && s.seq > openEp.seq && !failedSels.has(s.id)) : undefined
        if (resolved) {
          if (openEp && opSel && !opVerified.has(epKey) && await writeFn({ shape: "gapObservation", gap_id: gid, operational_verified: true, verified_selection_ref: opSel.id, before: "failed", after: "passed", coined_target: sch.target, input_refs: [openEp.id, opSel.id] }, WRITER, "detector")) { opVerified.add(epKey); written++ }
          if (g.status === "open" && await writeFn({ ...stripMeta(g), status: "closed", closed_reason: "projection_schema_coined" }, WRITER, "detector")) { written++; closed++ }
        }
        continue
      }
      if (wtScan && gid.startsWith("maintenance:walk-trees:")) {
        const pfx = gid.slice(23), cnt = wtScan.byPrefix.get(pfx) ?? 0, openEp = latestOpen.get(gid), epKey = openEp ? `${gid}|${openEp.id}` : ""
        const opSel = openEp ? rows.filter((s) => s.shape === "selection" && s.role === "walk" && s.seq > openEp.seq && (g.status === "open" || s.seq <= g.seq) && !failedSels.has(s.id) && reclaimSels.has(s.id) && (String(s.root) === openEp.id || [s.pool_refs, s.input_refs].flat().map(String).includes(openEp.id))).sort((a, b) => a.seq - b.seq).at(-1) : undefined
        if (g.status !== "open") {
          if (g.closed_reason === "operational_backlog_cleared" && cnt <= 25 && openEp && opSel && !opVerified.has(epKey) && await writeFn({ shape: "gapObservation", gap_id: gid, operational_verified: true, verified_selection_ref: opSel.id, before: "failed", after: "passed", clones_remaining: cnt, input_refs: [openEp.id, opSel.id] }, WRITER, "detector")) { opVerified.add(epKey); written++ }
          continue
        }
        if (cnt <= 25) {
          if (openEp && opSel && !opVerified.has(epKey) && await writeFn({ shape: "gapObservation", gap_id: gid, operational_verified: true, verified_selection_ref: opSel.id, before: "failed", after: "passed", clones_remaining: cnt, input_refs: [openEp.id, opSel.id] }, WRITER, "detector")) { opVerified.add(epKey); written++ }
          if (await writeFn({ ...stripMeta(g), status: "closed", closed_reason: "operational_backlog_cleared" }, WRITER, "detector")) { written++; closed++ }
        } else if (stalledRoots.has(g.id) || (!opSel && head - Number(g.seq ?? 0) >= 600)) {
          const cr = { ...stripMeta(g), status: "closed", closed_reason: "operational_episode_reset" }
          if (await writeFn(cr, WRITER, "detector")) { written++; closed++; latestGap.set(gid, cr as unknown as Row) }
        }
        continue
      }
      if (g.status !== "open") continue
      if (g.category === "authority_widening" && g.walkable === undefined) {
        if (await writeFn({ ...stripMeta(g), walkable: false }, WRITER, "detector")) written++
        continue
      }
      if (g.category === "resolver_graduation" && (passObs.get(gid) ?? -1) <= Number(g.seq ?? 0)) {
        const gradRepo = String(g.repo ?? "horizon-vessel")
        if ((latestInfraSeqByRepo.get(gradRepo) ?? 0) > Number(g.seq ?? 0) && (stalledRoots.has(g.id) || head - Number(g.seq ?? 0) >= 600)) {
          const cr = { ...stripMeta(g), status: "closed", closed_reason: "operational_episode_reset" }
          if (await writeFn(cr, WRITER, "detector")) { written++; closed++; latestGap.set(gid, cr as unknown as Row) }
          continue
        }
      }
      const gradTpl = gid.startsWith("graduation:") && typeof g.template_ref === "string" ? tplById.get(g.template_ref) : undefined
      const prodRegRepo = (g.category === "producer_regression" || gid.startsWith("producer-regression:")) && typeof g.repo === "string" ? g.repo : ""
      const prodRegLatest = prodRegRepo ? latestDeployedLandByRepo.get(prodRegRepo) : undefined
      const prodRegSuperseded = prodRegLatest !== undefined && typeof g.landed_head === "string" && prodRegLatest.head !== g.landed_head && prodRegLatest.deploySeq > Number(g.seq ?? 0)
      const row = g.category === "self_check" ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "self_check", closed_reason: "retired_self_check_detector" }
        : prodRegSuperseded ? { ...stripMeta(g), status: "closed", walkable: false, closed_reason: "superseded_by_newer_git_land" }
        : g.category !== "walk_failure" && (passObs.get(gid) ?? -1) > Number(g.seq ?? 0) ? { ...stripMeta(g), status: "closed", closed_reason: "counterfactual_gap_recheck_passed" }
        : g.category === "code_soundness" ? { ...stripMeta(g), status: "closed", walkable: false, closed_reason: "retired_soundness_detector" }
        : gid.startsWith("graduation:") && typeof g.template_ref === "string" && (!gradTpl || !isGraduatableTpl(gradTpl)) ? { ...stripMeta(g), status: "closed", walkable: false, closed_reason: "unserved_or_retired_template" }
        : g.category === "failing_test" && typeof g.summary === "string" && g.summary.startsWith("Not checkable here:") ? { ...stripMeta(g), status: "closed", walkable: false, closed_reason: "check_not_runnable" }
        : gid.startsWith("pull-sync-runtime-behind-clone-") ? { ...stripMeta(g), status: "closed", walkable: false, closed_reason: "superseded_by_pull_sync_convergence" }
        : g.category === "posterior_drift" && !activeDrift.has(gid) && (hasSels || head - Number(g.seq ?? 0) >= 60) ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "posterior_drift", closed_reason: "cell_no_longer_repeating_in_window" }
        : gid === "pull-sync-walk-trees-unreclaimed" && wtScan !== undefined && wtScan.total <= 50 ? { ...stripMeta(g), status: "closed", closed_reason: "walk_trees_reclaimed_below_threshold" } : undefined
      if (row && await writeFn(row, WRITER, "detector")) { written++; closed++ }
    }
    for (const g of [...gaps, ...opFindings, ...gradFindings, ...superposedFindings, ...providerFindings, ...producerFindings]) if (latestGap.get(String(g.gap_id))?.status !== "open" && await writeFn(g, WRITER, "detector")) written++
  }
  return { shape: "posteriorDriftReport", ok: true, findings, gaps_count: gaps.length, soundness_count: 0, operational_count: opFindings.length, graduation_count: gradFindings.length, topology_count: superposedFindings.length, provider_utility_count: providerFindings.length, closed, written }
}
