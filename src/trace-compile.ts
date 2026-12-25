// SPDX-License-Identifier: MIT
import { readRows, resolveRecords, writeRecord } from "./walk-rows"
import { SHAPE_INPUTS } from "./shape-inputs"
export type TraceRow = Record<string, unknown> & { shape: string; id: string; seq: number }
export type CompiledTemplate = {
  sig: { in: string[]; out: string[]; where?: Array<Record<string, unknown> | null> }
  calls: Array<{ shape: string; pointer: Record<string, unknown>; when?: Record<string, unknown>; for_each?: { over: string; as?: string; max_items?: number } }>
}
const ROOT_GATES = new Set(["outcome", "world_changed", "gap", "request_acts"]), BOOKKEEPING = new Set(["selection", "hop", "failure", "request", "activity_template", "outcome"])
const STRIP_KEYS = new Set(["type", "writer", "role", "selection_ref", "input_refs", "vessel_id", "target_vessel_id"]), META_KEYS = new Set(["id", "t", "writer", "role", "shape", "selection_ref", "seq", "root", "pool_refs", "input_refs"])
const hasScratchPath = (v: unknown): boolean => { const s = JSON.stringify(v); return s.includes("/walk-trees/") || s.includes("/tmp/") }
const hasUnboundLiteral = (v: unknown): boolean => typeof v === "string" ? (v.length > 0 && !v.includes("{{")) : Array.isArray(v) ? v.some(hasUnboundLiteral) : typeof v === "object" && v !== null ? Object.values(v as Record<string, unknown>).some(hasUnboundLiteral) : false
const EPHEMERAL_ID = /\b[0-9a-f]{32,64}\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const isMutatingShape = (shape: string, stepOut?: Record<string, unknown>, shapeMeta?: Record<string, Record<string, unknown>>): boolean =>
  (shapeMeta?.[shape] ?? (SHAPE_INPUTS[shape] as Record<string, unknown> | undefined))?.["x-mutates"] === true
  || stepOut?.shape === "boundShape"
const isIntrospectionOrBindStep = (shape: string, stepOut?: Record<string, unknown>, outShapes: string[] = [], shapeMeta?: Record<string, Record<string, unknown>>): boolean =>
  (shapeMeta?.[shape] ?? (SHAPE_INPUTS[shape] as Record<string, unknown> | undefined))?.["x-introspection"] === true
  || stepOut?.shape === "boundShape"
  || outShapes.length === 0
  || stepOut?.queried_shape !== undefined
  || Array.isArray(stepOut?.rows)
const isOneOffLiteralStep = (shape: string, ptr: Record<string, unknown>, stepOut?: Record<string, unknown>, shapeMeta?: Record<string, Record<string, unknown>>): boolean => {
  if (shape === "activity_template" && typeof ptr.template_ref === "string" && ptr.template_ref !== "") return false
  return hasScratchPath(ptr) || EPHEMERAL_ID.test(JSON.stringify(ptr).replace(/\{\{[\s\S]*?\}\}/g, "")) || (isMutatingShape(shape, stepOut, shapeMeta) && hasUnboundLiteral(ptr))
}
const isVerdictObj = (o: Record<string, unknown> | null | undefined): boolean => o !== undefined && o !== null && o.shape !== "outcome" && (o.r === 0 || o.r === 1) && (o.role === "described" || o.role === "person" || typeof o.tree === "string")
const isVerdictRow = (r: TraceRow): boolean => isVerdictObj(r) || (r.shape === "outcome" && (r.role === "person" || r.role === "detector") && Number(r.r) === 0) || (r.shape === "hop" && r.phase === "ended" && isVerdictObj(r.output as Record<string, unknown> | undefined))
const mapStr = (v: unknown, fn: (s: string) => string): unknown => typeof v === "string" ? fn(v) : Array.isArray(v) ? v.map((x) => mapStr(x, fn)) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mapStr(x, fn)])) : v
const isEpRow = (r: TraceRow, rootId: string, mine: Set<string>): boolean => String(r.root) === rootId || mine.has(String(r.selection_ref)) || [r.input_refs, r.pool_refs].flat().map(String).some((id) => id === rootId || mine.has(id))
const precedingContextRows = (pool: TraceRow[], mine: Set<string>, rootRow: TraceRow | undefined, rootId: string, beforeSeq: number, preferredIds?: Set<string>): Array<{ id: string; shape: string; row: Record<string, unknown> }> => {
  const found: Array<{ id: string; seq: number; pref: number; shape: string; row: Record<string, unknown> }> = []
  for (const r of pool) {
    if (r.seq >= beforeSeq) continue
    if (!BOOKKEEPING.has(r.shape) && r.id !== rootId && isEpRow(r, rootId, mine) && (r.role === "walk" || r.role === "described")) found.push({ id: r.id, seq: r.seq, pref: preferredIds?.has(r.id) ? 0 : 1, shape: r.shape, row: r })
    else if (r.shape === "hop" && r.phase === "ended" && mine.has(String(r.selection_ref)) && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output)) { const out = r.output as Record<string, unknown>; if (typeof out.shape === "string" && !BOOKKEEPING.has(out.shape)) found.push({ id: r.id, seq: r.seq, pref: preferredIds?.has(r.id) ? 0 : 1, shape: out.shape, row: out }) }
  }
  const out = found.sort((a, b) => a.pref - b.pref || b.seq - a.seq).map(({ id, shape, row }) => ({ id, shape, row }))
  if (rootRow && typeof rootRow.shape === "string" && rootRow.shape !== "") out.push({ id: rootRow.id, shape: rootRow.shape, row: rootRow })
  return out
}
export type SubChainMatch = {
  tpl: CompiledTemplate
  segIdx: number
  start: number
  end: number
  len: number
  stepOuts?: Array<Record<string, unknown>>
  slotRows?: Array<Record<string, unknown> | undefined>
}

type PoolIndex = {
  len: number
  byId: Map<string, TraceRow>
  failedCalls: Set<string>
  endedByCall: Map<string, TraceRow>
  ansByCall: Map<string, TraceRow>
  hopsBySel: Map<string, TraceRow[]>
  activeReqs: TraceRow[]
  existingTplByKey: Map<string, TraceRow>
  rejectedIds: Set<string>
  extCons: Map<string, Array<{ seq: number; consumerCallId?: string }>>
  usesTargets: Set<string>
  selsByRef: Map<string, TraceRow[]>
  rowsByRef: Map<string, TraceRow[]>
  byTree: Map<string, TraceRow[]>
}
const poolIdxCache = new WeakMap<TraceRow[], PoolIndex>()
const strEntriesCache = new WeakMap<object, Array<[string, string]>>()
const pushIdx = (m: Map<string, TraceRow[]>, k: string, r: TraceRow): void => {
  if (k === "") return
  const l = m.get(k)
  if (l) l.push(r)
  else m.set(k, [r])
}
const lgamma = (z: number): number => {
  const g = 7
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z)
  const z1 = z - 1
  let x = c[0]!
  for (let i = 1; i < g + 2; i++) x += c[i]! / (z1 + i)
  const t = z1 + g + 0.5
  return 0.5 * Math.log(2 * Math.PI) + (z1 + 0.5) * Math.log(t) - t + Math.log(x)
}
const logBeta = (a: number, b: number): number => lgamma(a) + lgamma(b) - lgamma(a + b)
export const betaBinomialLogBF = (kPos: number, nPos: number, kNeg: number, nNeg: number): number => {
  if (nPos <= 0 || nNeg <= 0) return -Infinity
  const a = 0.5, b = 0.5
  return logBeta(kPos + a, nPos - kPos + b) + logBeta(kNeg + a, nNeg - kNeg + b) - logBeta(a, b) - logBeta(kPos + kNeg + a, nPos + nNeg - kPos - kNeg + b)
}
const GUARD_FIELD_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/
const GUARD_META_KEYS = new Set([...META_KEYS, "call_id", "ts", "timestamp", "at_seq", "posts_seq", "duration_ms", "ms"])
export const scalarLeaves = (obj: unknown): Array<[string, string | number | boolean]> => {
  const out: Array<[string, string | number | boolean]> = []
  const walk = (cur: unknown, prefix: string, depth: number): void => {
    if (depth > 4 || typeof cur !== "object" || cur === null) return
    if (Array.isArray(cur)) {
      for (let i = 0; i < Math.min(cur.length, 6); i++) {
        const el = cur[i], p = prefix ? `${prefix}.${i}` : String(i)
        if (typeof el === "boolean" || (typeof el === "number" && Number.isFinite(el))) out.push([p, el])
        else if (typeof el === "string" && el.length > 0 && el.length <= 64 && !EPHEMERAL_ID.test(el)) out.push([p, el])
        else if (typeof el === "object" && el !== null) walk(el, p, depth + 1)
      }
      return
    }
    for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
      if (!GUARD_FIELD_KEY.test(k) || GUARD_META_KEYS.has(k)) continue
      const p = prefix ? `${prefix}.${k}` : k
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out.push([p, v])
      else if (typeof v === "string" && v.length > 0 && v.length <= 64 && !EPHEMERAL_ID.test(v)) out.push([p, v])
      else if (typeof v === "object" && v !== null) walk(v, p, depth + 1)
    }
  }
  walk(obj, "", 1)
  return out
}
export const findVilleGuard = (
  posRows: Array<Record<string, unknown>>,
  negRows: Array<Record<string, unknown>>,
  pathPrefix = "",
): Record<string, unknown> | undefined => {
  if (posRows.length < 2 || negRows.length < 1) return undefined
  const posLeaves = posRows.map((r) => new Map(scalarLeaves(r)))
  const negLeaves = negRows.map((r) => new Map(scalarLeaves(r)))
  const candPaths = new Set<string>()
  for (const m of posLeaves) for (const k of m.keys()) candPaths.add(k)
  const M = candPaths.size
  if (M === 0) return undefined
  const thresh = Math.log(20 * M)
  let best: { path: string; val: string | number | boolean; bf: number } | undefined
  for (const p of candPaths) {
    const firstVal = posLeaves[0]!.get(p)
    if (firstVal === undefined) continue
    const firstJson = JSON.stringify(firstVal)
    let kPos = 0
    for (const m of posLeaves) if (m.has(p) && JSON.stringify(m.get(p)) === firstJson) kPos++
    if (kPos !== posLeaves.length) continue
    let kNeg = 0
    for (const m of negLeaves) if (m.has(p) && JSON.stringify(m.get(p)) === firstJson) kNeg++
    if (kPos / posLeaves.length <= kNeg / negLeaves.length) continue
    const bf = betaBinomialLogBF(kPos, posLeaves.length, kNeg, negLeaves.length)
    if (bf > thresh) {
      if (!best || bf > best.bf + 1e-9 || (Math.abs(bf - best.bf) <= 1e-9 && (p.length < best.path.length || (p.length === best.path.length && p < best.path)))) {
        best = { path: p, val: firstVal, bf }
      }
    }
  }
  if (!best) return undefined
  return { [pathPrefix ? `${pathPrefix}.${best.path}` : best.path]: best.val }
}
const standingOutcomesOf = (pool: TraceRow[]): { standing: Map<string, TraceRow>; rejectedIds: Set<string>; standingOutcomeIds: Set<string> } => {
  const standing = new Map<string, TraceRow>()
  for (const r of [...pool].sort((a, b) => a.seq - b.seq)) {
    if (r.shape !== "outcome" || r.abstain === true || (r.standing as { counted?: unknown } | undefined)?.counted === false) continue
    const writer = String(r.writer ?? "")
    const targets = [...new Set([...(typeof r.event_ref === "string" && r.event_ref !== "" ? [r.event_ref] : []), ...[r.input_refs ?? []].flat().map(String)])].filter(Boolean)
    for (const tid of targets) standing.set(`${writer}\0${tid}`, r)
  }
  const rejectedIds = new Set<string>(), standingOutcomeIds = new Set<string>()
  for (const [key, o] of standing) {
    standingOutcomeIds.add(o.id)
    if (Number(o.r) === 0) rejectedIds.add(key.slice(key.indexOf("\0") + 1))
  }
  return { standing, rejectedIds, standingOutcomeIds }
}
const propagateDeadTemplates = (pool: TraceRow[], dead: Set<string>): void => {
  for (let chg = true; chg;) {
    chg = false
    for (const r of pool) {
      if (r.shape === "activity_template" && !dead.has(r.id) && Array.isArray(r.calls) && r.calls.some((c) => (c as { shape?: unknown })?.shape === "activity_template" && dead.has(String((c as { pointer?: { template_ref?: unknown } })?.pointer?.template_ref ?? "")))) {
        dead.add(r.id); chg = true
      }
    }
  }
}
const deadTemplateIdsOf = (pool: TraceRow[], byId: Map<string, TraceRow>): Set<string> => {
  const supIds = new Set<string>()
  for (const r of pool) if (r.shape === "activity_template" && r.retired !== true) for (const s of [r.supersedes ?? []].flat()) if (typeof s === "string" && s.trim() !== "") supIds.add(s.trim())
  const supKeys = new Set<string>()
  for (const id of supIds) { const old = byId.get(id); if (old?.shape === "activity_template" && old.sig !== undefined && Array.isArray(old.calls)) supKeys.add(canonicalKey(old.sig, old.calls)) }
  const dead = new Set<string>()
  for (const r of pool) if (r.shape === "activity_template" && (r.retired === true || supIds.has(r.id) || (r.sig !== undefined && Array.isArray(r.calls) && supKeys.has(canonicalKey(r.sig, r.calls))))) dead.add(r.id)
  propagateDeadTemplates(pool, dead)
  return dead
}
const slotBoundPaths = (calls: unknown[], slotIdx: number, byId: Map<string, TraceRow>, seen = new Set<string>()): string[] => {
  const out = new Set<string>(), re = new RegExp(`\\{\\{\\s*sig\\.in(?:\\[${slotIdx}\\]|\\.${slotIdx})\\.([A-Za-z0-9_.[\\]-]+?)\\s*\\}\\}`, "g")
  const scanStr = (s: string): void => { for (const m of s.matchAll(re)) if (m[1]) out.add(m[1].replace(/\[(\d+)\]/g, ".$1")) }
  const walkVal = (v: unknown): void => { if (typeof v === "string") scanStr(v); else if (Array.isArray(v)) v.forEach(walkVal); else if (typeof v === "object" && v !== null) Object.values(v).forEach(walkVal) }
  for (const raw of calls) {
    const c = raw as { shape?: unknown; pointer?: Record<string, unknown>; for_each?: { over?: unknown } } | undefined
    if (c?.shape === "activity_template" && typeof c.pointer?.template_ref === "string") {
      const ref = c.pointer.template_ref
      if (!seen.has(ref) && byId.has(ref)) for (const p of slotBoundPaths((byId.get(ref)!.calls as unknown[]) ?? [], slotIdx, byId, new Set([...seen, ref]))) out.add(p)
    } else {
      walkVal(c?.pointer)
      if (typeof c?.for_each?.over === "string") scanStr(`{{ ${c.for_each.over} }}`)
    }
  }
  return [...out]
}
const hasBoundPath = (obj: Record<string, unknown>, path: string): boolean => {
  let cur: unknown = obj
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return false
    cur = Array.isArray(cur) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg]
  }
  return cur !== undefined && cur !== null && cur !== ""
}
const poolIndexOf = (pool: TraceRow[]): PoolIndex => {
  const hit = poolIdxCache.get(pool)
  if (hit !== undefined && hit.len === pool.length) return hit
  const byId = new Map<string, TraceRow>(), failedCalls = new Set<string>(), endedByCall = new Map<string, TraceRow>(), ansByCall = new Map<string, TraceRow>()
  const hopsBySel = new Map<string, TraceRow[]>(), reqMap = new Map<string, TraceRow>(), existingTplByKey = new Map<string, TraceRow>()
  const { rejectedIds } = standingOutcomesOf(pool)
  const selsByRef = new Map<string, TraceRow[]>(), rowsByRef = new Map<string, TraceRow[]>(), byTree = new Map<string, TraceRow[]>()
  for (const r of pool) byId.set(r.id, r)
  const deadTpls = deadTemplateIdsOf(pool, byId)
  for (const r of pool) {
    if (r.role === "walk") {
      if (r.shape === "failure" && typeof r.call_id === "string") failedCalls.add(r.call_id)
      else if (r.shape === "hop" && r.phase === "ended" && typeof r.call_id === "string") endedByCall.set(r.call_id, r)
      else if (r.shape === "hop" && r.phase === "started" && (r.kind === "call" || r.kind === "run") && typeof r.selection_ref === "string") pushIdx(hopsBySel, r.selection_ref, r)
      else if (!BOOKKEEPING.has(r.shape) && typeof r.call_id === "string") ansByCall.set(r.call_id, r)
      if (r.shape === "selection") {
        const refs = new Set<string>([...(typeof r.root === "string" ? [r.root] : []), ...[r.pool_refs ?? [], r.input_refs ?? []].flat().map(String)])
        for (const k of refs) pushIdx(selsByRef, k, r)
      }
    }
    if (r.shape === "requires" && r.role === "owner" && typeof r.for === "string" && typeof r.needs === "string") {
      const k = `${r.for}|${r.needs}`, prev = reqMap.get(k)
      if (!prev || r.seq >= prev.seq) reqMap.set(k, r)
    }
    if (r.shape === "activity_template" && !deadTpls.has(r.id) && r.sig !== undefined && Array.isArray(r.calls) && r.calls.length >= 1) {
      existingTplByKey.set(canonicalKey(r.sig, r.calls), r)
    }
    if (typeof r.tree === "string" && !isVerdictRow(r)) pushIdx(byTree, r.tree, r)
    const rRefs = new Set<string>([...(typeof r.root === "string" ? [r.root] : []), ...(typeof r.selection_ref === "string" ? [r.selection_ref] : []), ...[r.input_refs ?? [], r.pool_refs ?? []].flat().map(String)])
    for (const k of rRefs) pushIdx(rowsByRef, k, r)
  }
  const usesTargets = new Set<string>()
  for (const r of pool) if (r.role === "described" && !rejectedIds.has(r.id) && r.uses !== undefined) for (const u of [r.uses].flat()) usesTargets.add(String(u))
  const activeReqs = [...reqMap.values()].filter((r) => r.retired !== true)
  const extCons = externalConsumersOf(pool)
  const idx: PoolIndex = { len: pool.length, byId, failedCalls, endedByCall, ansByCall, hopsBySel, activeReqs, existingTplByKey, rejectedIds, extCons, usesTargets, selsByRef, rowsByRef, byTree }
  poolIdxCache.set(pool, idx)
  return idx
}

const extractEpisodeSegments = (
  pool: TraceRow[],
  rootId: string,
  opts?: { requireExternalConsumption?: boolean; includeSubSlices?: boolean; allowUnboundSingleForAxis?: boolean },
): SubChainMatch[] => {
  const pIdx = poolIndexOf(pool), { byId, failedCalls, endedByCall, ansByCall, hopsBySel, activeReqs, existingTplByKey, extCons, usesTargets } = pIdx
  const rootRow = byId.get(rootId)
  const mineSels = [...new Map((pIdx.selsByRef.get(rootId) ?? []).map((s) => [s.id, s])).values()].sort((a, b) => a.seq - b.seq)
  const mine = new Set(mineSels.map((r) => r.id))
  const argsOf = (h: TraceRow): Record<string, unknown> => {
    if (typeof h.args === "object" && h.args !== null && !Array.isArray(h.args) && (h.args as { cut?: unknown }).cut !== true) return Object.fromEntries(Object.entries(h.args as Record<string, unknown>).filter(([k]) => !STRIP_KEYS.has(k)))
    const sel = byId.get(String(h.selection_ref)), req = sel && typeof sel.from === "string" ? byId.get(sel.from) : undefined, ptr = req?.pointer
    if (typeof ptr === "object" && ptr !== null && !Array.isArray(ptr)) return Object.fromEntries(Object.entries(ptr as Record<string, unknown>).filter(([k]) => !STRIP_KEYS.has(k)))
    const fid = (sel?.frontier as { id?: unknown } | undefined)?.id, fRow = typeof fid === "string" ? byId.get(fid) : undefined
    return typeof fRow?.call_id === "string" && fRow.call_id !== "" ? { call_id: fRow.call_id } : {}
  }
  const boundRefsOf = (h: TraceRow): string[] => [h.bound ?? []].flat().map((b) => String((b as { from?: unknown } | null)?.from ?? "")).filter(Boolean)
  const selUsedOf = (sel: TraceRow): string[] => {
    const req = typeof sel.from === "string" ? byId.get(sel.from) : undefined
    const fid = (sel.frontier as { id?: unknown } | undefined)?.id
    return [...new Set([
      ...[req?.uses ?? []].flat().map(String),
      ...[sel.input_refs ?? []].flat().map(String),
      ...(typeof fid === "string" && fid !== "" ? [fid] : []),
    ])].filter(Boolean)
  }
  type Step = { seq: number; selId: string; callId: string; ansId?: string; allCallIds: string[]; allAnsIds: string[]; boundRefs: string[]; selUsedIds: string[]; shape: string; rawArgs: Record<string, unknown>; out: Record<string, unknown>; outShapes: string[]; coveredKeys?: Set<string> }
  const steps: Step[] = []
  const outShapeOf = (h: TraceRow): string | undefined => { const cid = String(h.call_id), endH = endedByCall.get(cid), ans = ansByCall.get(cid), rawOut = endH?.output, endOut = typeof rawOut === "object" && rawOut !== null && !Array.isArray(rawOut) && (rawOut as { cut?: unknown }).cut !== true ? (rawOut as Record<string, unknown>) : {}; return typeof ans?.shape === "string" ? ans.shape : typeof endOut.shape === "string" ? String(endOut.shape) : undefined }
  for (const sel of mineSels) {
    const selHops = (hopsBySel.get(sel.id) ?? []).sort((a, b) => a.seq - b.seq)
    if (selHops.length === 0) continue
    const selUsed = selUsedOf(sel)
    const aStr = String(sel.a ?? ""), isTplRun = aStr.startsWith("run/") && aStr !== "run/ephemeral"
    if (isTplRun) {
      const tplId = aStr.slice(4), leafHops = selHops.filter((h) => String(h.pointer_type ?? "") !== "activity_template")
      if (tplId !== "" && leafHops.length > 0 && !selHops.some((h) => failedCalls.has(String(h.call_id))) && leafHops.every((h) => endedByCall.has(String(h.call_id)))) {
        const lastH = leafHops.at(-1)!, lastCid = String(lastH.call_id), lastEnd = endedByCall.get(lastCid), lastAns = ansByCall.get(lastCid)
        const lastOut = typeof lastEnd?.output === "object" && lastEnd.output !== null && !Array.isArray(lastEnd.output) ? (lastEnd.output as Record<string, unknown>) : {}
        const tplRow = byId.get(tplId), tplOut = Array.isArray((tplRow?.sig as { out?: unknown } | undefined)?.out) ? ((tplRow!.sig as { out: unknown[] }).out.map(String)) : []
        const outShapes = [...new Set([...leafHops.map(outShapeOf).filter((x): x is string => x !== undefined), ...tplOut])]
        steps.push({
          seq: selHops[0]!.seq, selId: sel.id, callId: lastCid, ansId: lastAns?.id,
          allCallIds: selHops.map((h) => String(h.call_id)),
          allAnsIds: selHops.map((h) => ansByCall.get(String(h.call_id))?.id).filter((x): x is string => typeof x === "string"),
          boundRefs: [...new Set(selHops.flatMap(boundRefsOf))],
          selUsedIds: selUsed,
          shape: "activity_template", rawArgs: { template_ref: tplId },
          out: { call_id: lastCid, ...lastOut, ...(lastAns ?? {}) }, outShapes,
          coveredKeys: new Set(leafHops.map((h) => `${String(h.pointer_type)}\0${JSON.stringify(canonVal(argsOf(h)))}`)),
        })
        continue
      }
    }
    const skipRanges: Array<[number, number]> = []
    for (const h of selHops) {
      if (skipRanges.some(([lo, hi]) => h.seq > lo && h.seq < hi)) continue
      const cid = String(h.call_id)
      if (failedCalls.has(cid) || !endedByCall.has(cid)) continue
      const endH = endedByCall.get(cid)!
      if (String(h.pointer_type ?? "") === "activity_template" && typeof h.template_ref === "string" && h.template_ref !== "") {
        skipRanges.push([h.seq, endH.seq])
        const nested = selHops.filter((x) => x.seq > h.seq && x.seq < endH.seq && String(x.pointer_type ?? "") !== "activity_template")
        const endOut = typeof endH.output === "object" && endH.output !== null && !Array.isArray(endH.output) ? (endH.output as Record<string, unknown>) : {}
        const tplRow = byId.get(h.template_ref), tplOut = Array.isArray((tplRow?.sig as { out?: unknown } | undefined)?.out) ? ((tplRow!.sig as { out: unknown[] }).out.map(String)) : []
        const outShapes = [...new Set([...nested.map(outShapeOf).filter((x): x is string => x !== undefined), ...tplOut])]
        steps.push({
          seq: h.seq, selId: sel.id, callId: cid, ansId: nested.map((x) => ansByCall.get(String(x.call_id))?.id).filter((x): x is string => typeof x === "string").at(-1),
          allCallIds: [cid, ...nested.map((x) => String(x.call_id))],
          allAnsIds: nested.map((x) => ansByCall.get(String(x.call_id))?.id).filter((x): x is string => typeof x === "string"),
          boundRefs: [...new Set([...boundRefsOf(h), ...nested.flatMap(boundRefsOf)])],
          selUsedIds: selUsed,
          shape: "activity_template", rawArgs: { template_ref: h.template_ref },
          out: { call_id: cid, ...endOut }, outShapes,
          coveredKeys: new Set(nested.map((x) => `${String(x.pointer_type)}\0${JSON.stringify(canonVal(argsOf(x)))}`)),
        })
        continue
      }
      if (String(h.pointer_type ?? "") === "activity_template") continue
      const ans = ansByCall.get(cid), endOut = typeof endH.output === "object" && endH.output !== null && !Array.isArray(endH.output) ? (endH.output as Record<string, unknown>) : {}
      const os = outShapeOf(h)
      const hasCallId = ans?.call_id !== undefined || endOut.call_id !== undefined
      steps.push({
        seq: h.seq, selId: sel.id, callId: cid, ansId: ans?.id,
        allCallIds: [cid], allAnsIds: ans ? [ans.id] : [], boundRefs: boundRefsOf(h), selUsedIds: selUsed,
        shape: String(h.pointer_type), rawArgs: argsOf(h),
        out: { ...(hasCallId ? { call_id: cid } : {}), ...endOut, ...(ans ?? {}) }, outShapes: os ? [os] : [],
      })
    }
  }
  steps.sort((a, b) => a.seq - b.seq)
  if (steps.length === 0) return []
  const FIELD_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/, segEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const isFailedProbeOut = (o: Record<string, unknown>): boolean => o.ok === false || (typeof o.exit_code === "number" && o.exit_code !== 0)
  const strEntries = (row: Record<string, unknown>): Array<[string, string]> => {
    const cached = strEntriesCache.get(row)
    if (cached !== undefined) return cached
    const out: Array<[string, string]> = []
    const walk = (obj: Record<string, unknown>, prefix: string, depth: number): void => {
      if (depth > 4) return
      for (const [k, v] of Object.entries(obj)) {
        if (!FIELD_KEY.test(k) || META_KEYS.has(k)) continue
        const path = prefix ? `${prefix}.${k}` : k
        if (typeof v === "string" && v !== "") out.push([path, v])
        else if (typeof v === "number" && Number.isFinite(v) && String(v).length >= 3) out.push([path, String(v)])
        else if (Array.isArray(v)) {
          for (let i = 0; i < Math.min(v.length, 12); i++) {
            const el = v[i]
            if (typeof el === "string" && el !== "") out.push([`${path}.${i}`, el])
            else if (typeof el === "number" && Number.isFinite(el) && String(el).length >= 3) out.push([`${path}.${i}`, String(el)])
            else if (typeof el === "object" && el !== null && !Array.isArray(el)) walk(el as Record<string, unknown>, `${path}.${i}`, depth + 1)
          }
        } else if (typeof v === "object" && v !== null) {
          walk(v as Record<string, unknown>, path, depth + 1)
        }
      }
    }
    walk(row, "", 1)
    const sorted = out.sort(([ka, a], [kb, b]) => (Number(/\s/.test(a)) - Number(/\s/.test(b))) || (b.length - a.length) || (Number(ka.includes(".")) - Number(kb.includes("."))))
    strEntriesCache.set(row, sorted)
    return sorted
  }
  const applyTok = (s: string, val: string, repl: () => string): string => {
    if (s === val) return repl()
    if (val.startsWith("/") && s.startsWith(`${val}/`)) return `${repl()}${s.slice(val.length)}`
    if (val.length >= 3 && !/\s/.test(val) && !val.includes("{{")) {
      const re = val.length >= 4
        ? new RegExp(`(^|[\\s"'/:=@_\\-()\\[\\]{},;<>])${segEsc(val)}(?=$|[\\s"'/:?&#._\\-()\\[\\]{},;<>])`, "g")
        : new RegExp(`(^|[\\s"'/:=@()\\[\\]{},;<>])${segEsc(val)}(?=$|[\\s"'/:?&#.()\\[\\]{},;<>])`, "g")
      if (re.test(s)) return s.replace(re, (_m, pre: string) => `${pre}${repl()}`)
    }
    return s
  }
  const bindSegmentStr = (s: string, prevSteps: Step[], ctxRows: Array<{ id: string; shape: string; row: Record<string, unknown> }>, onCtx: (shape: string, field: string, rowId: string) => string): string => {
    let cur = s
    for (let k = prevSteps.length - 1; k >= 0; k--) {
      if (isFailedProbeOut(prevSteps[k]!.out)) continue
      for (const [f, val] of strEntries(prevSteps[k]!.out)) { const next = applyTok(cur, val, () => `{{ calls.${k}.output.${f} }}`); if (next !== cur) return next }
    }
    for (const { id, shape, row } of ctxRows) { if (BOOKKEEPING.has(shape)) continue; for (const [f, val] of strEntries(row)) { const next = applyTok(cur, val, () => onCtx(shape, f, id)); if (next !== cur) cur = next } }
    return cur
  }
  const mapScalar = (v: unknown, fn: (s: string) => string): unknown => {
    if (typeof v === "string") return fn(v)
    if (typeof v === "number" && Number.isFinite(v) && String(v).length >= 3) {
      const orig = String(v), bound = fn(orig)
      return bound !== orig ? bound : v
    }
    if (Array.isArray(v)) return v.map((el) => mapScalar(el, fn))
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, mapScalar(val, fn)]))
    return v
  }
  const bindStepArgs = (st: Step, prev: Step[], ctxRows: Array<{ id: string; shape: string; row: Record<string, unknown> }>, onCtx: (shape: string, field: string, rowId: string) => string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(st.rawArgs).map(([k, v]) => {
      const b = mapScalar(v, (s) => bindSegmentStr(s, prev, ctxRows, onCtx))
      if (typeof b === "string" && !b.includes("{{") && typeof st.out[k] === "string") {
        const echo = bindSegmentStr(st.out[k] as string, [], ctxRows, onCtx)
        if (echo.includes("{{")) return [k, echo]
      }
      return [k, b]
    }))
  const epRowMap = new Map<string, TraceRow>()
  if (rootRow) epRowMap.set(rootRow.id, rootRow)
  for (const r of pIdx.rowsByRef.get(rootId) ?? []) epRowMap.set(r.id, r)
  for (const sid of mine) { const s = byId.get(sid); if (s) epRowMap.set(s.id, s); for (const r of pIdx.rowsByRef.get(sid) ?? []) epRowMap.set(r.id, r) }
  const epRows = [...epRowMap.values()].sort((a, b) => a.seq - b.seq)
  const epIds = new Set<string>([rootId, ...mine, ...epRows.map((r) => r.id)])
  const epVerdictsMap = new Map<string, TraceRow>()
  for (const eid of epIds) for (const r of pIdx.rowsByRef.get(eid) ?? []) if (isVerdictRow(r)) epVerdictsMap.set(r.id, r)
  for (const r of epRows) if (isVerdictRow(r)) epVerdictsMap.set(r.id, r)
  const epVerdicts = [...epVerdictsMap.values()].sort((a, b) => a.seq - b.seq)
  const segments: Step[][] = []; let seg: Step[] = [], segSlotRowIds = new Map<string, string>()
  const flush = () => { if (seg.length >= 1) segments.push(seg); seg = []; segSlotRowIds = new Map() }
  for (const cur of steps) {
    if (seg.length > 0 && epVerdicts.some((r) => r.seq > seg.at(-1)!.seq && r.seq < cur.seq)) flush()
    const checkStep = (prev: Step[], curSlots: Map<string, string>): { bad: boolean; switched: boolean; nextSlots: Map<string, string> } => {
      if (cur.shape === "activity_template") return { bad: false, switched: false, nextSlots: curSlots }
      const ctxRows = precedingContextRows(epRows, mine, rootRow, rootId, (prev[0] ?? cur).seq)
      const seenSlots = new Map(curSlots); let switched = false
      const bound = bindStepArgs(cur, prev, ctxRows, (sh, _f, rid) => {
        const locked = seenSlots.get(sh)
        if (locked !== undefined && locked !== rid) switched = true
        else if (locked === undefined) seenSlots.set(sh, rid)
        return "{{ bound }}"
      })
      const bad = isOneOffLiteralStep(cur.shape, bound, cur.out)
      return { bad, switched, nextSlots: seenSlots }
    }
    let chk = checkStep(seg, segSlotRowIds)
    if (chk.switched && seg.length > 0) {
      flush()
      chk = checkStep(seg, segSlotRowIds)
    }
    if (chk.bad) flush()
    else { seg.push(cur); segSlotRowIds = chk.nextSlots }
  }
  flush()

  const compileSliceWithMeta = (g: Step[], allowUnboundSingle = false): { tpl: CompiledTemplate; stepOuts: Array<Record<string, unknown>>; slotRows: Array<Record<string, unknown> | undefined> } | undefined => {
    if (g.length === 0 || (g.length === 1 && g[0]!.shape === "activity_template")) return undefined
    const sigIn: string[] = [], slotRowIds = new Map<number, string>(), calls: Array<{ shape: string; pointer: Record<string, unknown> }> = [], sigOut: string[] = []
    const prevVerdict = epVerdicts.filter((r) => r.seq < g[0]!.seq).at(-1)
    const prefIds = new Set<string>([...[prevVerdict?.input_refs ?? []].flat().map(String), ...(typeof prevVerdict?.tree === "string" ? (pIdx.byTree.get(prevVerdict.tree) ?? []).filter((r) => r.seq < g[0]!.seq).map((r) => r.id) : [])])
    const ctxRows = precedingContextRows(epRows, mine, rootRow, rootId, g[0]!.seq, prefIds)
    const sigIdx = (shape: string, rowId?: string): number => {
      let idx = sigIn.indexOf(shape)
      if (idx < 0) { sigIn.push(shape); idx = sigIn.length - 1 }
      if (rowId !== undefined) {
        const locked = slotRowIds.get(idx)
        if (locked !== undefined && locked !== rowId) bad = true
        else slotRowIds.set(idx, rowId)
      }
      return idx
    }
    let bad = false
    for (let i = 0; i < g.length; i++) {
      if (g[i]!.shape === "activity_template") {
        const childTpl = byId.get(String(g[i]!.rawArgs.template_ref ?? "")), childSig = childTpl?.sig as { in?: unknown } | undefined
        const childIn = Array.isArray(childSig?.in) ? childSig!.in.map(String) : []
        for (const sh of childIn) if (sh !== "" && !BOOKKEEPING.has(sh) && ctxRows.some((c) => c.shape === sh)) sigIdx(sh)
      }
      const bound = g[i]!.shape === "activity_template" ? g[i]!.rawArgs : bindStepArgs(g[i]!, g.slice(0, i), ctxRows, (sh, f, rid) => `{{ sig.in[${sigIdx(sh, rid)}].${f} }}`)
      if (isOneOffLiteralStep(g[i]!.shape, bound, g[i]!.out)) { bad = true; break }
      calls.push({ shape: g[i]!.shape, pointer: bound })
      for (const os of g[i]!.outShapes) if (!ROOT_GATES.has(os) && !sigOut.includes(os)) sigOut.push(os)
    }
    if (!bad) {
      for (const st of g) for (const req of activeReqs) if (String(req.for) === st.shape && !sigIn.includes(String(req.needs)) && epRows.some((r) => r.shape === String(req.needs) && r.seq < st.seq)) sigIn.push(String(req.needs))
      if (prevVerdict !== undefined && prevVerdict.r === 1 && !sigIn.includes(prevVerdict.shape)) sigIn.push(prevVerdict.shape)
      if (g.some((st) => st.shape === "git_land") && !sigIn.includes("land_verdict")) {
        const landVerdict = epVerdicts.filter((r) => r.shape === "land_verdict" && Number(r.r) === 1 && r.seq < g.at(-1)!.seq).at(-1)
        if (landVerdict !== undefined) sigIn.push("land_verdict")
      }
      if (sigIn.length === 0 && typeof rootRow?.shape === "string" && rootRow.shape !== "" && !BOOKKEEPING.has(rootRow.shape)) sigIn.push(rootRow.shape)
    }
    if (bad || sigOut.length === 0) return undefined
    const slotRows = sigIn.map((sh, idx) => {
      const rid = slotRowIds.get(idx)
      return (rid ? byId.get(rid) : undefined) ?? ctxRows.find((c) => c.shape === sh)?.row
    })
    const stepOuts = g.map((s) => s.out)
    const ARR_ELEM_RE = /\{\{\s*((?:sig\.in\[\d+\]|calls\.\d+\.output)(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)\.(\d+)((?:\.[A-Za-z_][A-Za-z0-9_-]*)*)\s*\}\}/g
    const extractElemPattern = (ptr: Record<string, unknown>): { arrPath: string; idx: number; genPtr: Record<string, unknown> } | undefined => {
      let arrPath: string | undefined, idx: number | undefined, badMatch = false
      const scan = (v: unknown): void => {
        if (badMatch) return
        if (typeof v === "string") {
          for (const m of v.matchAll(ARR_ELEM_RE)) {
            const p = m[1]!, n = Number(m[2]!)
            if (arrPath === undefined) { arrPath = p; idx = n }
            else if (arrPath !== p || idx !== n) { badMatch = true; return }
          }
        } else if (Array.isArray(v)) { for (const x of v) scan(x) }
        else if (typeof v === "object" && v !== null) { for (const x of Object.values(v)) scan(x) }
      }
      scan(ptr)
      if (badMatch || arrPath === undefined || idx === undefined) return undefined
      const genPtr = mapStr(ptr, (s) => s.replace(ARR_ELEM_RE, (_m, _p: string, _n: string, sub: string) => `{{ item${sub} }}`)) as Record<string, unknown>
      return { arrPath, idx, genPtr }
    }
    const collapseForEachRuns = (rawCalls: CompiledTemplate["calls"]): CompiledTemplate["calls"] => {
      const collapsed: CompiledTemplate["calls"] = []
      const idxMap = new Map<number, number>()
      let anyCollapsed = false
      let i = 0
      while (i < rawCalls.length) {
        const c = rawCalls[i]!
        const pat = c.shape !== "activity_template" && c.when === undefined && c.for_each === undefined && !isMutatingShape(c.shape)
          ? extractElemPattern(c.pointer) : undefined
        if (pat) {
          const genKey = JSON.stringify(canonVal(pat.genPtr))
          const seenIdxs = new Set<number>([pat.idx])
          let j = i + 1
          while (j < rawCalls.length) {
            const cj = rawCalls[j]!
            if (cj.shape !== c.shape || cj.when !== undefined || cj.for_each !== undefined) break
            const pj = extractElemPattern(cj.pointer)
            if (!pj || pj.arrPath !== pat.arrPath || seenIdxs.has(pj.idx) || JSON.stringify(canonVal(pj.genPtr)) !== genKey) break
            seenIdxs.add(pj.idx)
            j++
          }
          const m = j - i
          if (m >= 2) {
            const outIdx = collapsed.length
            for (let k = i; k < j; k++) idxMap.set(k, outIdx)
            collapsed.push({
              shape: c.shape,
              for_each: { over: pat.arrPath, as: "item", max_items: Math.min(16, Math.max(m, 8)) },
              pointer: pat.genPtr,
            })
            anyCollapsed = true
            i = j
            continue
          }
        }
        idxMap.set(i, collapsed.length)
        collapsed.push(c)
        i++
      }
      if (!anyCollapsed) return rawCalls
      const remapStr = (s: string): string => s.replace(/\{\{\s*calls\.(\d+)\./g, (m, d: string) => {
        const mapped = idxMap.get(Number(d))
        return mapped !== undefined ? `{{ calls.${mapped}.` : m
      })
      return collapsed.map((c) => ({
        ...c,
        pointer: mapStr(c.pointer, remapStr) as Record<string, unknown>,
        ...(c.for_each ? { for_each: { ...c.for_each, over: c.for_each.over.replace(/^calls\.(\d+)\./, (m, d: string) => { const mapped = idxMap.get(Number(d)); return mapped !== undefined ? `calls.${mapped}.` : m }) } } : {}),
      }))
    }
    const finalCalls = collapseForEachRuns(calls)
    const detBoundWhere = (rootRow?.role === "detector" && typeof rootRow.bound_shape === "string" && rootRow.bound_shape !== "" && sigIn.includes(rootRow.shape))
      ? sigIn.map((sh) => (sh === rootRow.shape ? { bound_shape: rootRow.bound_shape } : null))
      : undefined
    const mkSig = () => ({ in: sigIn, out: sigOut, ...(detBoundWhere ? { where: detBoundWhere } : {}) })
    if (finalCalls.length >= 2) return { tpl: { sig: mkSig(), calls: finalCalls }, stepOuts, slotRows }
    if (finalCalls.length === 1) {
      const hasInputParam = JSON.stringify(finalCalls[0]!).includes("sig.in[")
      const allNonWalkInputs = [...slotRowIds.values()].every((rid) => rid === rootId || byId.get(rid)?.role === "described")
      const verdictGated = prevVerdict !== undefined && Number(prevVerdict.r) === 1
      if ((hasInputParam && (allNonWalkInputs || verdictGated)) || (allowUnboundSingle && slotRowIds.size === 0)) return { tpl: { sig: mkSig(), calls: finalCalls }, stepOuts, slotRows }
      if (detBoundWhere && !isIntrospectionOrBindStep(finalCalls[0]!.shape, g[0]!.out, g[0]!.outShapes)) {
        return { tpl: { sig: mkSig(), calls: finalCalls }, stepOuts, slotRows }
      }
    }
    return undefined
  }
  const compileSliceRaw = (g: Step[], allowUnboundSingle = false): CompiledTemplate | undefined => compileSliceWithMeta(g, allowUnboundSingle)?.tpl

  const matchExistingTemplateRow = (subTpl: CompiledTemplate): TraceRow | undefined => {
    const exact = existingTplByKey.get(canonicalKey(subTpl.sig, subTpl.calls))
    if (exact) return exact
    for (const row of existingTplByKey.values()) {
      const rowCalls = Array.isArray(row.calls) ? (row.calls as Array<{ shape: string; pointer: Record<string, unknown>; when?: Record<string, unknown> }>) : []
      if (!rowCalls.some((c) => c.when !== undefined)) continue
      const prefix: Array<{ shape: string; pointer: Record<string, unknown> }> = []
      let idx = 0
      while (idx < rowCalls.length && rowCalls[idx]!.when === undefined) {
        prefix.push({ shape: rowCalls[idx]!.shape, pointer: rowCalls[idx]!.pointer })
        idx++
      }
      if (prefix.length === 0 || subTpl.calls.length <= prefix.length) continue
      const subPrefix = subTpl.calls.slice(0, prefix.length).map((c) => ({ shape: c.shape, pointer: c.pointer }))
      if (JSON.stringify(canonVal(subPrefix)) !== JSON.stringify(canonVal(prefix))) continue
      const groups = new Map<string, Array<{ origIdx: number; shape: string; pointer: Record<string, unknown> }>>()
      for (let k = idx; k < rowCalls.length; k++) {
        const c = rowCalls[k]!
        if (c.when === undefined) continue
        const wk = JSON.stringify(canonVal(c.when))
        groups.set(wk, [...(groups.get(wk) ?? []), { origIdx: k, shape: c.shape, pointer: c.pointer }])
      }
      const subSuffix = subTpl.calls.slice(prefix.length).map((c) => ({ shape: c.shape, pointer: c.pointer }))
      for (const grp of groups.values()) {
        if (grp.length !== subSuffix.length) continue
        const normGrp = grp.map((c) => ({
          shape: c.shape,
          pointer: mapStr(c.pointer, (s) => s.replace(/\{\{\s*calls\.(\d+)\./g, (m, d: string) => {
            const n = Number(d)
            if (n < prefix.length) return m
            const pos = grp.findIndex((x) => x.origIdx === n)
            return pos >= 0 ? `{{ calls.${prefix.length + pos}.` : m
          })) as Record<string, unknown>,
        }))
        if (JSON.stringify(canonVal(normGrp)) === JSON.stringify(canonVal(subSuffix))) return row
      }
    }
    return undefined
  }

  const foldExistingSubTemplates = (slice: Step[]): Step[] => {
    if (existingTplByKey.size === 0 || slice.length < 2) return slice
    let cur = slice
    let changed = true
    while (changed && cur.length >= 2) {
      changed = false
      for (let len = Math.min(cur.length - 1, 8); len >= 1 && !changed; len--) {
        for (let start = 0; start + len <= cur.length; start++) {
          if (len === 1 && cur[start]!.shape === "activity_template") continue
          const sub = cur.slice(start, start + len)
          const subTpl = compileSliceRaw(sub)
          if (!subTpl) continue
          const existingRow = matchExistingTemplateRow(subTpl)
          if (!existingRow) continue
          const lastSub = sub[sub.length - 1]!
          const foldedStep: Step = {
            seq: sub[0]!.seq,
            selId: sub[0]!.selId,
            callId: lastSub.callId,
            ansId: lastSub.ansId,
            allCallIds: [...new Set(sub.flatMap((x) => x.allCallIds))],
            allAnsIds: [...new Set(sub.flatMap((x) => x.allAnsIds))],
            boundRefs: [...new Set(sub.flatMap((x) => x.boundRefs))],
            selUsedIds: [...new Set(sub.flatMap((x) => x.selUsedIds))],
            shape: "activity_template",
            rawArgs: { template_ref: existingRow.id },
            out: lastSub.out,
            outShapes: [...new Set(sub.flatMap((x) => x.outShapes))],
          }
          cur = [...cur.slice(0, start), foldedStep, ...cur.slice(start + len)]
          changed = true
          break
        }
      }
    }
    return cur
  }

  const out: SubChainMatch[] = []
  const seen = new Set<string>()
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const rawG = segments[segIdx]!
    const dedupMap = new Map<string, Step>(), deduped0: Step[] = []
    for (const st of rawG) {
      const dk = `${st.shape}\0${JSON.stringify(canonVal(st.rawArgs))}`, prev = dedupMap.get(dk)
      if (prev) {
        prev.allCallIds = [...new Set([...prev.allCallIds, ...st.allCallIds])]
        prev.allAnsIds = [...new Set([...prev.allAnsIds, ...st.allAnsIds])]
        prev.boundRefs = [...new Set([...prev.boundRefs, ...st.boundRefs])]
        prev.selUsedIds = [...new Set([...prev.selUsedIds, ...st.selUsedIds])]
        prev.outShapes = [...new Set([...prev.outShapes, ...st.outShapes])]
        if (st.coveredKeys) prev.coveredKeys = new Set([...(prev.coveredKeys ?? []), ...st.coveredKeys])
        prev.out = st.out
      } else {
        const copy: Step = { ...st, allCallIds: [...st.allCallIds], allAnsIds: [...st.allAnsIds], boundRefs: [...st.boundRefs], selUsedIds: [...st.selUsedIds], outShapes: [...st.outShapes], ...(st.coveredKeys ? { coveredKeys: new Set(st.coveredKeys) } : {}) }
        dedupMap.set(dk, copy); deduped0.push(copy)
      }
    }
    const tplSteps = deduped0.filter((s) => s.shape === "activity_template"), deduped: Step[] = []
    for (const st of deduped0) {
      if (st.shape !== "activity_template") {
        const owner = tplSteps.find((t) => t.coveredKeys?.has(`${st.shape}\0${JSON.stringify(canonVal(st.rawArgs))}`))
        if (owner) {
          owner.allCallIds = [...new Set([...owner.allCallIds, ...st.allCallIds])]
          owner.allAnsIds = [...new Set([...owner.allAnsIds, ...st.allAnsIds])]
          owner.boundRefs = [...new Set([...owner.boundRefs, ...st.boundRefs])]
          owner.selUsedIds = [...new Set([...owner.selUsedIds, ...st.selUsedIds])]
          owner.outShapes = [...new Set([...owner.outShapes, ...st.outShapes])]
          continue
        }
      }
      deduped.push(st)
    }
    if (deduped.length === 0) continue
    const segCallIds = new Set(deduped.flatMap((st) => st.allCallIds))
    const sinkIdxs: number[] = []
    deduped.forEach((st, idx) => {
      const targets = [...st.allAnsIds, ...st.allCallIds].filter((x) => x !== "")
      if (targets.some((tid) => (extCons.get(tid) ?? []).some((c) => c.seq > st.seq && (c.consumerCallId === undefined || !segCallIds.has(c.consumerCallId))))) sinkIdxs.push(idx)
    })
    if (opts?.requireExternalConsumption === true && sinkIdxs.length === 0) continue
    const hasUsesSink = deduped.some((st) => st.allAnsIds.some((id) => usesTargets.has(id)) || st.allCallIds.some((id) => usesTargets.has(id)))
    let g = deduped
    if (hasUsesSink && sinkIdxs.length > 0) {
      const keep = new Set<number>(sinkIdxs)
      for (let i = deduped.length - 1; i >= 0; i--) {
        if (!keep.has(i)) continue
        const rawStr = JSON.stringify(deduped[i]!.rawArgs)
        for (let j = i - 1; j >= 0; j--) {
          if (keep.has(j)) continue
          const refHit = deduped[i]!.boundRefs.some((id) => deduped[j]!.allAnsIds.includes(id) || deduped[j]!.allCallIds.includes(id))
          const reqUseHit = !refHit && deduped[i]!.selUsedIds.some((id) => deduped[j]!.allAnsIds.includes(id) || deduped[j]!.allCallIds.includes(id))
          const valHit = !refHit && !reqUseHit && !isFailedProbeOut(deduped[j]!.out) && strEntries(deduped[j]!.out).some(([, val]) => applyTok(rawStr, val, () => "{{ x }}") !== rawStr)
          if (refHit || reqUseHit || valHit) keep.add(j)
        }
      }
      g = deduped.filter((_, idx) => keep.has(idx))
    }
    if (g.length === 0) continue
    if (g.length > 20) g = g.slice(-20)
    if (opts?.includeSubSlices === true) {
      const fg = foldExistingSubTemplates(g)
      const ranges: Array<[number, number]> = []
      if (fg.length > 10 && fg.length <= 16) ranges.push([0, fg.length])
      for (let len = Math.min(fg.length, 10); len >= 1; len--) {
        for (let start = 0; start + len <= fg.length; start++) {
          ranges.push([start, start + len])
        }
      }
      for (const [start, end] of ranges) {
        const res = compileSliceWithMeta(fg.slice(start, end), fg.length === 1 && opts?.allowUnboundSingleForAxis === true)
        if (res) {
          out.push({ tpl: res.tpl, segIdx, start, end, len: end - start, stepOuts: res.stepOuts, slotRows: res.slotRows })
        }
      }
    } else {
      const folded = foldExistingSubTemplates(g)
      const res = compileSliceWithMeta(folded, false)
      if (res) {
        const k = canonicalKey(res.tpl.sig, res.tpl.calls)
        if (!seen.has(k)) {
          seen.add(k)
          out.push({ tpl: res.tpl, segIdx, start: 0, end: g.length, len: g.length, stepOuts: res.stepOuts, slotRows: res.slotRows })
        }
      }
    }
  }
  return out
}

export const compileEpisodeSubChains = (
  pool: TraceRow[],
  rootId: string,
  opts?: { requireExternalConsumption?: boolean; allowUnboundSingleForAxis?: boolean },
): SubChainMatch[] => extractEpisodeSegments(pool, rootId, { ...opts, includeSubSlices: true })

export const compileEpisodeTraces = (
  pool: TraceRow[],
  rootId: string,
  opts?: { requireExternalConsumption?: boolean },
): CompiledTemplate[] => extractEpisodeSegments(pool, rootId, { ...opts, includeSubSlices: false }).map((m) => m.tpl)
export const canonVal = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonVal)
  : typeof v === "object" && v !== null ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonVal((v as Record<string, unknown>)[k])]))
  : v
export const canonicalKey = (sig: unknown, calls: unknown): string => JSON.stringify(canonVal({ sig, calls }))
const isCodeObs = (o: Record<string, unknown>): boolean => { const bools = Object.values(o).filter((v): v is boolean => typeof v === "boolean"); return o.before === "failed" && o.after === "passed" && bools.length >= 2 && bools.every(Boolean) }
const isOpObs = (o: Record<string, unknown>): boolean => typeof o.verified_selection_ref === "string" && o.verified_selection_ref !== "" && o.before === "failed" && o.after === "passed"
const externalConsumersOf = (pool: TraceRow[]): Map<string, Array<{ consumerCallId?: string; seq: number }>> => {
  const byId = new Map(pool.map((r) => [r.id, r]))
  const failedSels = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && r.kind !== "skip" && typeof r.selection_ref === "string").map((r) => String(r.selection_ref)))
  const failedCalls = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && typeof r.call_id === "string").map((r) => String(r.call_id)))
  const { rejectedIds, standingOutcomeIds } = standingOutcomesOf(pool)
  const latestDesc = new Map<string, string>()
  const executedReqIds = new Set(pool.filter((r) => r.shape === "selection" && r.role === "walk" && !failedSels.has(r.id) && typeof r.from === "string").map((r) => String(r.from)))
  for (const r of [...pool].sort((a, b) => a.seq - b.seq)) {
    if (r.role !== "described" || failedSels.has(String(r.selection_ref ?? "")) || rejectedIds.has(r.id)) continue
    const sel = byId.get(String(r.selection_ref ?? "")), rk = String(sel?.root ?? r.root ?? "")
    latestDesc.set(`${rk}\0${r.shape}`, r.id)
  }
  const out = new Map<string, Array<{ consumerCallId?: string; seq: number }>>()
  const add = (targetId: unknown, seq: number, consumerCallId?: string) => {
    if (typeof targetId !== "string" || targetId === "") return
    const l = out.get(targetId); if (l) l.push({ consumerCallId, seq }); else out.set(targetId, [{ consumerCallId, seq }])
  }
  for (const r of pool) {
    const cid = typeof r.call_id === "string" && r.call_id !== "" ? r.call_id : undefined
    if (r.role === "described" && !failedSels.has(String(r.selection_ref ?? "")) && !rejectedIds.has(r.id)) {
      const sel = byId.get(String(r.selection_ref ?? "")), rk = String(sel?.root ?? r.root ?? "")
      if (latestDesc.get(`${rk}\0${r.shape}`) === r.id || (r.shape === "request" && executedReqIds.has(r.id))) for (const id of [r.uses ?? []].flat()) add(id, r.seq)
    }
    if (r.shape === "hop" && r.role === "walk" && r.phase === "started" && !failedCalls.has(String(r.call_id ?? ""))) {
      for (const b of [r.bound ?? []].flat()) add((b as { from?: unknown } | null)?.from, r.seq, cid)
    }
    if (r.shape === "selection" && r.role === "walk" && !failedSels.has(r.id)) {
      add((r.frontier as { id?: unknown } | undefined)?.id, r.seq)
      for (const id of [r.input_refs ?? []].flat()) add(id, r.seq)
    }
    if (r.role === "walk" && !BOOKKEEPING.has(r.shape) && !failedSels.has(String(r.selection_ref ?? "")) && !failedCalls.has(String(r.call_id ?? ""))) {
      for (const id of [r.input_refs ?? []].flat()) add(id, r.seq, cid)
    }
    if (((r.shape === "outcome" && standingOutcomeIds.has(r.id)) || (r.shape !== "outcome" && (r.role === "detector" || r.role === "person"))) && Number(r.r) === 1) {
      for (const id of [r.input_refs ?? []].flat()) add(id, r.seq)
    }
    if (r.shape === "hop" && r.role === "walk" && r.phase === "ended" && (r.output as { shape?: unknown; pushed?: unknown } | undefined)?.shape === "gitLand" && (r.output as { pushed?: unknown }).pushed === true) {
      add(r.call_id, r.seq)
      add(r.id, r.seq)
    }
    if (r.shape === "gapObservation" || (r.shape === "hop" && r.phase === "ended" && (r.output as { shape?: unknown } | undefined)?.shape === "gapObservation")) {
      const o = (r.shape === "gapObservation" ? r : r.output) as Record<string, unknown>
      if (isCodeObs(o) || isOpObs(o)) {
        for (const [k, v] of Object.entries(o)) if (k === "call_id" || k.endsWith("_call_id")) add(v, r.seq)
        for (const id of [r.input_refs ?? []].flat()) add(id, r.seq)
      }
    }
  }
  return out
}
export const closedEpisodes = (pool: TraceRow[]): Map<string, string> => {
  const pIdx = poolIndexOf(pool), byId = pIdx.byId, out = new Map<string, string>(), epFirst = new Map<string, string>(), epKey = new Map<string, string>()
  const { standing, rejectedIds } = standingOutcomesOf(pool)
  const detGaps = pool.filter((x) => x.shape === "gap" && x.role === "detector" && x.gap_id !== undefined).sort((a, b) => a.seq - b.seq)
  const latestByGap = new Map<string, TraceRow>(), epOpens = new Map<string, TraceRow[]>()
  for (const r of detGaps) {
    const gid = String(r.gap_id); latestByGap.set(gid, r)
    if (r.status === "open") { const first = epFirst.get(gid) ?? r.id; epFirst.set(gid, first); const ek = `gap:${gid}:${first}`; epKey.set(r.id, ek); epOpens.set(ek, [...(epOpens.get(ek) ?? []), r]) }
    else {
      const first = epFirst.get(gid)
      if (first !== undefined) {
        const ek = `gap:${gid}:${first}`, opens = epOpens.get(ek) ?? [], openFirstSeq = opens[0]?.seq ?? Infinity
        const cr = typeof r.closed_reason === "string" ? r.closed_reason : ""
        const passiveClose = cr === "operational_episode_reset" || cr === "tool_retired" || cr.startsWith("retired_") || cr.includes("abandoned") || cr.startsWith("no failure of this class for ")
        const hadWalk = opens.some((o) => (pIdx.selsByRef.get(o.id) ?? []).some((s) => s.seq > openFirstSeq && s.seq < r.seq))
        if (r.status === "closed" && hadWalk && !passiveClose) {
          // Recorded provisionally; pruned below if this gap_id later reopened
          for (const g of opens) out.set(g.id, ek)
        }
      }
      epFirst.delete(gid)
    }
  }
  // Prune detector-only closes whose gap_id is currently open again (unless verified by gapObservation below)
  for (const [id] of [...out]) { const g = byId.get(id); if (g?.shape === "gap" && latestByGap.get(String(g.gap_id))?.status !== "closed") out.delete(id) }
  const addPassingObs = (obs: Record<string, unknown>, seq: number, opAllowed: boolean): void => {
    const op = opAllowed && isOpObs(obs); if (!isCodeObs(obs) && !op) return
    const gid = String(obs.gap_id ?? ""), before = detGaps.filter((g) => String(g.gap_id) === gid && g.seq < seq && epKey.has(g.id)), targetEp = before.at(-1) ? epKey.get(before.at(-1)!.id) : undefined
    if (targetEp !== undefined) { const epRows = before.filter((g) => epKey.get(g.id) === targetEp); if (op && epRows.some((g) => typeof g.repo === "string" && g.repo !== "")) return; for (const g of epRows) out.set(g.id, targetEp) }
    else if (!op) for (const id of [obs.input_refs].flat().map(String)) if (byId.get(id)?.shape === "gap") out.set(id, epKey.get(id) ?? `gap:${gid}:${id}`)
  }
  for (const r of pool) {
    if (r.role === "walk" && r.shape === "gapObservation") addPassingObs(r, r.seq, false)
    if (r.role === "detector" && r.shape === "gapObservation") addPassingObs(r, r.seq, true)
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gapObservation") addPassingObs(r.output as Record<string, unknown>, r.seq, false)
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gitLand" && (r.output as Record<string, unknown>).pushed === true) {
      const sel = byId.get(String(r.selection_ref ?? "")), rid = typeof sel?.root === "string" ? sel.root : ""
      if (rid !== "" && byId.get(rid)?.shape !== "gap" && !rejectedIds.has(rid)) out.set(rid, out.get(rid) ?? rid)
    }
    if (r.role === "detector" && r.shape !== "outcome" && Number(r.r) === 1) for (const id of [r.input_refs].flat().map(String)) if (byId.has(id) && !rejectedIds.has(id)) out.set(id, out.get(id) ?? id)
  }
  for (const [key, r] of standing) {
    if (!((r.role === "person" || r.role === "detector") && Number(r.r) > 0)) continue
    const id = key.slice(key.indexOf("\0") + 1)
    if (rejectedIds.has(id)) continue
    const tgt = byId.get(id)
    if (!tgt) continue
    if (typeof tgt.root === "string" && tgt.root !== "" && byId.has(tgt.root) && !rejectedIds.has(tgt.root)) { out.set(tgt.root, out.get(tgt.root) ?? tgt.root); continue }
    if (tgt.shape === "world_changed" || tgt.shape === "gap") { out.set(tgt.id, out.get(tgt.id) ?? tgt.id); continue }
    if (tgt.role === "described") {
      for (const root of [tgt.input_refs ?? []].flat().map(String)) {
        const rr = byId.get(root)
        if (rr && (rr.shape === "world_changed" || rr.shape === "gap") && !rejectedIds.has(root)) out.set(root, out.get(root) ?? root)
      }
    }
  }
  // Cross-episode consumption closure: non-GAP, non-ARM producer root whose non-bookkeeping output is consumed by a non-failed downstream episode
  const failedSels = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && r.kind !== "skip" && typeof r.selection_ref === "string").map((r) => String(r.selection_ref)))
  const NON_PROD_SHAPES = new Set([...BOOKKEEPING, "gapObservation", "gap_observation", "arm", "stability", "rhythm", "credits", "requires", "shape_schema", "channel"])
  const rootOfRow = (r: TraceRow | undefined): string => {
    if (!r) return ""
    if (typeof r.root === "string" && r.root !== "") return r.root
    if (typeof r.selection_ref === "string") { const s = byId.get(r.selection_ref); if (typeof s?.root === "string" && s.root !== "") return s.root }
    return ""
  }
  const stalledRoots = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && r.ends === "stall" && typeof r.root === "string").map((r) => String(r.root)))
  const prodRootById = new Map<string, string>()
  for (const r of pool) {
    if ((r.role !== "walk" && r.role !== "described") || NON_PROD_SHAPES.has(r.shape) || rejectedIds.has(r.id)) continue
    if (typeof r.selection_ref === "string" && failedSels.has(r.selection_ref)) continue
    if (typeof r.call_id === "string" && pIdx.failedCalls.has(r.call_id)) continue
    const rid = rootOfRow(r), rRow = byId.get(rid)
    if (rid === "" || !rRow || rRow.shape === "gap" || rRow.shape === "arm" || rejectedIds.has(rid)) continue
    prodRootById.set(r.id, rid)
    if (r.shape === "conceptStored" && typeof r.concept_id === "string" && r.concept_id !== "") prodRootById.set(r.concept_id, rid)
  }
  for (const c of pool) {
    if (c.shape === "failure" || (c.role !== "walk" && c.role !== "described") || rejectedIds.has(c.id)) continue
    if (typeof c.selection_ref === "string" && failedSels.has(c.selection_ref)) continue
    if (typeof c.call_id === "string" && pIdx.failedCalls.has(c.call_id)) continue
    const cRoot = rootOfRow(c)
    if (cRoot === "" || rejectedIds.has(cRoot) || stalledRoots.has(cRoot)) continue
    const cited = [
      ...[c.input_refs ?? []].flat().map(String),
      ...[c.uses ?? []].flat().map(String),
      ...(typeof (c.frontier as { id?: unknown } | undefined)?.id === "string" ? [String((c.frontier as { id: string }).id)] : []),
      ...(Array.isArray(c.bound) ? (c.bound as Array<{ from?: unknown }>).map((b) => String(b?.from ?? "")) : []),
    ].filter(Boolean)
    for (const refId of cited) {
      const pRoot = prodRootById.get(refId)
      if (pRoot !== undefined && pRoot !== cRoot && !out.has(pRoot)) out.set(pRoot, pRoot)
    }
  }
  return out
}
export const traceCompile = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord } = {}): Promise<Record<string, unknown>> => {
  const rootId = typeof pointer.root === "string" ? pointer.root : "", writeFn = deps.write ?? writeRecord
  let pool: TraceRow[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as TraceRow[]) : undefined
  if (pool === undefined) {
    const headRes = await resolveRecords({ head: true }); if ("error" in headRes) return { shape: "traceCompileResult", ok: false, error: headRes.error, templates: [], written: 0 }
    const hb = (headRes.body as { content?: { at_seq?: unknown }; at_seq?: unknown } | undefined), at = Number(hb?.content?.at_seq ?? hb?.at_seq ?? 0), from = Math.max(0, at - (rootId ? 500 : 4000))
    const batches = await Promise.all([...(rootId ? [readRows({ ids: [rootId] }), readRows({ refs_to: rootId })] : [readRows({ shape: "stability", limit: 20 }), readRows({ shape: "credits", where: { target: "activity_template" } }), readRows({ shape: "activity_template" }), readRows({ shape: "shape_schema" }), readRows({ shape: "requires" }), readRows({ shape: "gap" }), readRows({ shape: "gapObservation", limit: 200 }), readRows({ shape: "hop", where: { phase: "ended" }, limit: 400 }), readRows({ shape: "outcome" }), readRows({ where: { role: "detector" }, has: "r", after_seq: from })]), readRows({ where: { role: "walk" }, after_seq: from }), readRows({ where: { role: "described" }, after_seq: from })])
    const err = batches.find((b) => !Array.isArray(b)) as { error: string } | undefined; if (err) return { shape: "traceCompileResult", ok: false, error: err.error, templates: [], written: 0 }
    const rowsMap = new Map((batches as unknown as TraceRow[][]).flat().map((r) => [r.id, r]))
    const addBatch = (bs: unknown[]): string[] => { const sels: string[] = []; for (const b of bs) if (Array.isArray(b)) for (const r of b as TraceRow[]) { rowsMap.set(r.id, r); if (r.shape === "selection") sels.push(r.id) }; return sels }
    if (!rootId) {
      const missingSelectionRoots = [...new Set([...rowsMap.values()].filter((r) => r.shape === "selection" && typeof r.root === "string").map((r) => String(r.root)).filter((id) => id !== "" && !rowsMap.has(id)))]
      if (missingSelectionRoots.length > 0) addBatch([await readRows({ ids: missingSelectionRoots.slice(0, 100) })])
      const missingTplRoots = [...new Set([...rowsMap.values()].filter((r) => r.shape === "activity_template" && r.role === "walk" && r.retired !== true && (r.sig as { where?: unknown } | undefined)?.where === undefined).flatMap((r) => [r.input_refs ?? []].flat().map(String)).filter((id) => id !== "" && !rowsMap.has(id)))]
      if (missingTplRoots.length > 0) addBatch([await readRows({ ids: missingTplRoots.slice(0, 200) })])
      const judgedIds = [...new Set([...rowsMap.values()].filter((r) => r.shape === "outcome" && Number(r.r) > 0).flatMap((r) => [...(typeof r.event_ref === "string" && r.event_ref !== "" ? [r.event_ref] : []), ...[r.input_refs ?? []].flat().map(String)]).filter((id) => id !== "" && !rowsMap.has(id)))]
      if (judgedIds.length > 0) { const jRows = await readRows({ ids: judgedIds.slice(0, 200) }); addBatch([jRows]); const askIds = [...new Set((Array.isArray(jRows) ? jRows : []).flatMap((r) => [...(typeof r.root === "string" ? [r.root] : []), ...[r.input_refs ?? []].flat().map(String)]).filter((id) => id !== "" && !rowsMap.has(id)))]; if (askIds.length > 0) addBatch([await readRows({ ids: askIds.slice(0, 200) })]) }
      const detRefIds = [...new Set([...rowsMap.values()].filter((r) => r.role === "detector" && r.shape !== "outcome" && Number(r.r) === 1).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
      if (detRefIds.length > 0) addBatch([await readRows({ ids: detRefIds })])
      const curRows = [...rowsMap.values()]
      const closedIds = [...closedEpisodes(curRows).keys()].sort((a, b) => (rowsMap.get(b)?.seq ?? 0) - (rowsMap.get(a)?.seq ?? 0))
      const selByRoot = new Set(curRows.filter((r) => r.shape === "selection" && typeof r.root === "string").map((r) => String(r.root)))
      const straddlingRoots = closedIds.filter((rId) => !selByRoot.has(rId) || (rowsMap.get(rId)?.seq ?? Infinity) < from).slice(0, 40)
      if (straddlingRoots.length > 0) {
        const extraSelIds = addBatch(await Promise.all(straddlingRoots.flatMap((rId) => [readRows({ refs_to: rId }), readRows({ shape: "selection", where: { root: rId } })])))
        if (extraSelIds.length > 0) addBatch(await Promise.all(extraSelIds.slice(0, 80).flatMap((sid) => [readRows({ shape: "hop", where: { selection_ref: sid } }), readRows({ refs_to: sid })])))
        const missingFromReqs = [...new Set([...rowsMap.values()].filter((r) => r.shape === "selection" && typeof r.from === "string" && r.from !== "" && !rowsMap.has(r.from)).map((r) => String(r.from)))]
        if (missingFromReqs.length > 0) addBatch([await readRows({ ids: missingFromReqs.slice(0, 100) })])
      }
    }
    pool = [...rowsMap.values()]
  }
  if (rootId) return { shape: "traceCompileResult", ok: true, root: rootId, templates: compileEpisodeTraces(pool, rootId), written: 0 }
  const stab = pool.filter((r) => r.shape === "stability").sort((a, b) => a.seq - b.seq).at(-1); if (stab?.keeps_up === false) return { shape: "traceCompileResult", ok: true, gated: "keeps_up_false", templates: [], written: 0 }
  const offerRule = pool.filter((r) => r.shape === "credits" && r.role === "owner" && r.target === "activity_template").sort((a, b) => a.seq - b.seq).at(-1), offerAt = typeof offerRule?.offer_at === "number" && offerRule.offer_at >= 1 ? offerRule.offer_at : 1
  type GroupOcc = { epKey: string; rootId: string; segIdx: number; start: number; end: number; len: number; stepOuts?: Array<Record<string, unknown>>; slotRows?: Array<Record<string, unknown> | undefined> }
  const groups = new Map<string, { tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[] }>()
  const yieldLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  let epIdx = 0
  const candidateEpisodes = closedEpisodes(pool)
  for (const [rId, epKey] of candidateEpisodes) {
    if (++epIdx % 4 === 0) await yieldLoop()
    for (const m of compileEpisodeSubChains(pool, rId)) {
      const k = canonicalKey(m.tpl.sig, m.tpl.calls)
      const g = groups.get(k) ?? { tpl: m.tpl, keys: new Set<string>(), roots: [], occs: [] }
      g.keys.add(epKey)
      g.roots.push(rId)
      g.occs.push({ epKey, rootId: rId, segIdx: m.segIdx, start: m.start, end: m.end, len: m.len, stepOuts: m.stepOuts, slotRows: m.slotRows })
      groups.set(k, g)
    }
  }
  const existing = new Set(pool.filter((r) => r.shape === "activity_template").map((r) => canonicalKey(r.sig, r.calls)))
  const eligible = [...groups.entries()].filter(([, g]) => g.keys.size >= offerAt)

  // Synthesize multi-branch guarded templates (calls[].when) when >= 2 sibling branches share an unconditional prefix
  const losingMatches: SubChainMatch[] = []
  const pIdx = poolIndexOf(pool)
  const losingRoots = new Set<string>()
  for (const r of pool) {
    if (r.shape === "selection" && typeof r.root === "string" && r.root !== "" && !candidateEpisodes.has(r.root)) losingRoots.add(r.root)
  }
  for (const rId of pIdx.rejectedIds) if (!candidateEpisodes.has(rId)) losingRoots.add(rId)
  const cappedLosing = [...losingRoots].slice(-25)
  for (const rId of cappedLosing) {
    if (++epIdx % 4 === 0) await yieldLoop()
    for (const m of compileEpisodeSubChains(pool, rId)) losingMatches.push(m)
  }

  const branchReady: Array<{ tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[] }> = []
  const coveredByBranch = new Set<string>()
  type PrefixEntry = { key: string; g: { tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[] }; suffixKey: string }
  const byPrefix = new Map<string, { prefixLen: number; sigIn: string[]; prefixCalls: CompiledTemplate["calls"]; entries: PrefixEntry[] }>()
  for (const [k, g] of eligible) {
    if (g.tpl.calls.length < 2 || g.tpl.calls.some((c) => c.when !== undefined)) continue
    for (let L = 1; L < g.tpl.calls.length; L++) {
      const prefixCalls = g.tpl.calls.slice(0, L)
      const pKey = `${L}\0${JSON.stringify(canonVal(g.tpl.sig.in))}\0${JSON.stringify(canonVal(prefixCalls))}`
      const suffixKey = JSON.stringify(canonVal(g.tpl.calls.slice(L)))
      const bucket = byPrefix.get(pKey) ?? { prefixLen: L, sigIn: g.tpl.sig.in, prefixCalls, entries: [] }
      if (!bucket.entries.some((e) => e.suffixKey === suffixKey)) bucket.entries.push({ key: k, g, suffixKey })
      byPrefix.set(pKey, bucket)
    }
  }
  for (const bucket of [...byPrefix.values()].sort((a, b) => b.prefixLen - a.prefixLen)) {
    if (bucket.entries.length < 2) continue
    const L = bucket.prefixLen
    const pCallsCanon = JSON.stringify(canonVal(bucket.prefixCalls))
    const guardedBranches: Array<{ entry: PrefixEntry; when: Record<string, unknown> }> = []
    for (const entry of bucket.entries) {
      const others = bucket.entries.filter((e) => e.suffixKey !== entry.suffixKey)
      const losingSame = losingMatches.filter((m) =>
        m.tpl.calls.length > L &&
        JSON.stringify(canonVal(m.tpl.calls.slice(0, L))) === pCallsCanon &&
        JSON.stringify(canonVal(m.tpl.calls.slice(L))) === entry.suffixKey,
      )
      let foundWhen: Record<string, unknown> | undefined
      for (let stepIdx = L - 1; stepIdx >= 0 && !foundWhen; stepIdx--) {
        const posOuts = entry.g.occs.map((o) => o.stepOuts?.[stepIdx]).filter((x): x is Record<string, unknown> => x !== undefined)
        const negOuts = [
          ...others.flatMap((o) => o.g.occs.map((oc) => oc.stepOuts?.[stepIdx])),
          ...losingSame.map((m) => m.stepOuts?.[stepIdx]),
        ].filter((x): x is Record<string, unknown> => x !== undefined)
        foundWhen = findVilleGuard(posOuts, negOuts, `calls.${stepIdx}.output`)
      }
      if (!foundWhen) {
        for (let slotIdx = 0; slotIdx < bucket.sigIn.length && !foundWhen; slotIdx++) {
          const posSlots = entry.g.occs.map((o) => o.slotRows?.[slotIdx]).filter((x): x is Record<string, unknown> => x !== undefined)
          const negSlots = [
            ...others.flatMap((o) => o.g.occs.map((oc) => oc.slotRows?.[slotIdx])),
            ...losingSame.map((m) => m.slotRows?.[slotIdx]),
          ].filter((x): x is Record<string, unknown> => x !== undefined)
          foundWhen = findVilleGuard(posSlots, negSlots, `sig.in.${slotIdx}`)
        }
      }
      if (foundWhen) guardedBranches.push({ entry, when: foundWhen })
    }
    const distinctWhens = new Set(guardedBranches.map((b) => JSON.stringify(canonVal(b.when))))
    if (guardedBranches.length >= 2 && distinctWhens.size === guardedBranches.length) {
      guardedBranches.sort((a, b) => a.entry.suffixKey.localeCompare(b.entry.suffixKey))
      const sigOut = [...new Set(guardedBranches.flatMap((b) => b.entry.g.tpl.sig.out))]
      const calls: CompiledTemplate["calls"] = bucket.prefixCalls.map((c) => ({ shape: c.shape, pointer: c.pointer }))
      for (const b of guardedBranches) {
        const offset = calls.length
        const suffix = b.entry.g.tpl.calls.slice(L)
        for (const c of suffix) {
          const reindexedPtr = mapStr(c.pointer, (s) => s.replace(/\{\{\s*calls\.(\d+)\./g, (m, d: string) => {
            const n = Number(d)
            return n >= L ? `{{ calls.${offset + (n - L)}.` : m
          })) as Record<string, unknown>
          calls.push({ shape: c.shape, pointer: reindexedPtr, when: b.when })
        }
      }
      const bTpl: CompiledTemplate = { sig: { in: [...bucket.sigIn], out: sigOut }, calls }
      const bKey = canonicalKey(bTpl.sig, bTpl.calls)
      for (const b of guardedBranches) coveredByBranch.add(b.entry.key)
      if (!existing.has(bKey) && !branchReady.some((x) => canonicalKey(x.tpl.sig, x.tpl.calls) === bKey)) {
        const keys = new Set<string>(guardedBranches.flatMap((b) => [...b.entry.g.keys]))
        const roots = [...new Set(guardedBranches.flatMap((b) => b.entry.g.roots))]
        const occs = guardedBranches.flatMap((b) => b.entry.g.occs)
        branchReady.push({ tpl: bTpl, keys, roots, occs })
      }
    }
  }

  // Synthesize guarded templates (sig.where) for competing siblings (1+ steps) and unselective-parameter templates, superseding unguarded predecessors
  type ReadyGroup = { tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[]; supersedes?: string[] }
  const guardedByWhere: ReadyGroup[] = []
  const deadTpls = deadTemplateIdsOf(pool, pIdx.byId)
  const unguardedActiveByKey = new Map<string, TraceRow>()
  for (const r of [...pool].sort((a, b) => a.seq - b.seq)) {
    if (r.shape === "activity_template" && !deadTpls.has(r.id) && r.sig !== undefined && (r.sig as { where?: unknown }).where === undefined && Array.isArray(r.calls) && r.calls.length >= 1) {
      unguardedActiveByKey.set(canonicalKey(r.sig, r.calls), r)
    }
  }
  const retireUnguardedKey = (uk: string): void => {
    for (const r of pool) if (r.shape === "activity_template" && r.sig !== undefined && Array.isArray(r.calls) && canonicalKey(r.sig, r.calls) === uk) deadTpls.add(r.id)
    propagateDeadTemplates(pool, deadTpls)
  }
  const groupsByIn = new Map<string, Array<{ key: string; g: { tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[] } }>>()
  for (const [k, g] of eligible) {
    if (coveredByBranch.has(k) || g.tpl.calls.length < 1 || g.tpl.sig.in.length === 0 || g.tpl.sig.where !== undefined) continue
    const inKey = JSON.stringify(g.tpl.sig.in)
    groupsByIn.set(inKey, [...(groupsByIn.get(inKey) ?? []), { key: k, g }])
  }
  for (const list of groupsByIn.values()) {
    for (const item of list) {
      const others = list.filter((x) => x.key !== item.key)
      const posIds = new Set(item.g.roots)
      for (let slotIdx = 0; slotIdx < item.g.tpl.sig.in.length; slotIdx++) {
        const inShape = item.g.tpl.sig.in[slotIdx]!
        const posRows = item.g.occs.map((o) => o.slotRows?.[slotIdx]).filter((x): x is Record<string, unknown> => x !== undefined)
        const sibNegRows = others.flatMap((o) => o.g.occs.map((oc) => oc.slotRows?.[slotIdx])).filter((x): x is Record<string, unknown> => x !== undefined)
        const poolNegRows = pool.filter((r) => r.shape === inShape && (inShape !== "gap" || r.status === "open") && !posIds.has(r.id))
        const bPaths = slotBoundPaths(item.g.tpl.calls, slotIdx, pIdx.byId)
        const unselective = poolNegRows.length >= 5 && (bPaths.length === 0 || poolNegRows.filter((r) => bPaths.every((p) => hasBoundPath(r, p))).length / poolNegRows.length >= 0.9)
        const negRows = sibNegRows.length > 0 ? sibNegRows : unselective ? poolNegRows : []
        if (negRows.length === 0) continue
        const guard = findVilleGuard(posRows, negRows)
        if (guard) {
          const where = item.g.tpl.sig.in.map((_, idx) => (idx === slotIdx ? guard : null))
          const gTpl: CompiledTemplate = { sig: { ...item.g.tpl.sig, where }, calls: item.g.tpl.calls }
          const gk = canonicalKey(gTpl.sig, gTpl.calls)
          coveredByBranch.add(item.key)
          const oldUnguarded = unguardedActiveByKey.get(item.key)
          if (oldUnguarded) retireUnguardedKey(item.key)
          if (!existing.has(gk)) {
            guardedByWhere.push({ tpl: gTpl, keys: item.g.keys, roots: item.g.roots, occs: item.g.occs, ...(oldUnguarded ? { supersedes: [oldUnguarded.id] } : {}) })
            existing.add(gk)
          }
          break
        }
      }
    }
  }
  for (const [uk, t] of unguardedActiveByKey) {
    if (t.role !== "walk" || deadTpls.has(t.id)) continue
    const sigIn = Array.isArray((t.sig as { in?: unknown })?.in) ? ((t.sig as { in: unknown[] }).in).map(String) : []
    const sigOut = Array.isArray((t.sig as { out?: unknown })?.out) ? ((t.sig as { out: unknown[] }).out).map(String) : []
    for (let slotIdx = 0; slotIdx < sigIn.length; slotIdx++) {
      const inShape = sigIn[slotIdx]!
      const posIds = new Set([t.input_refs ?? []].flat().map(String).filter(Boolean))
      const posRows = [...posIds].map((id) => pIdx.byId.get(id)).filter((r): r is TraceRow => r !== undefined && r.shape === inShape)
      if (posRows.length < 2) continue
      const negRows = pool.filter((r) => r.shape === inShape && (inShape !== "gap" || r.status === "open") && !posIds.has(r.id))
      if (negRows.length < 5) continue
      const bPaths = slotBoundPaths(t.calls as unknown[], slotIdx, pIdx.byId)
      const matchFrac = bPaths.length === 0 ? 1 : negRows.filter((r) => bPaths.every((p) => hasBoundPath(r, p))).length / negRows.length
      if (matchFrac < 0.9) continue
      const guard = findVilleGuard(posRows, negRows)
      if (guard) {
        const where = sigIn.map((_, idx) => (idx === slotIdx ? guard : null))
        const gTpl: CompiledTemplate = { sig: { in: sigIn, out: sigOut, where }, calls: t.calls as CompiledTemplate["calls"] }
        const gk = canonicalKey(gTpl.sig, gTpl.calls)
        retireUnguardedKey(uk)
        if (!existing.has(gk)) {
          guardedByWhere.push({ tpl: gTpl, keys: new Set(posRows.map((r) => r.id)), roots: posRows.map((r) => r.id), occs: [], supersedes: [t.id] })
          existing.add(gk)
        }
        break
      }
    }
  }

  const coveringGroups = [...eligible.map(([k, g]) => ({ k, occs: g.occs })), ...branchReady.map((g) => ({ k: canonicalKey(g.tpl.sig, g.tpl.calls), occs: g.occs }))]
  const isStrictlyCovered = (key: string, occs: GroupOcc[]): boolean =>
    occs.length > 0 &&
    occs.every((o) =>
      coveringGroups.some(
        (sup) =>
          sup.k !== key &&
          sup.occs.some(
            (so) =>
              so.epKey === o.epKey &&
              so.segIdx === o.segIdx &&
              so.start <= o.start &&
              so.end >= o.end &&
              so.len > o.len,
          ),
      ),
    )
  const ready: ReadyGroup[] = [
    ...branchReady,
    ...guardedByWhere,
    ...eligible
      .filter(([k, g]) => !coveredByBranch.has(k) && !existing.has(k) && !isStrictlyCovered(k, g.occs))
      .map(([, g]) => g),
  ]
  const activeSel = pool.filter((r) => r.shape === "hop" && r.phase === "started" && r.pointer_type === "trace_compile" && typeof r.selection_ref === "string").sort((a, b) => a.seq - b.seq).at(-1)?.selection_ref
  const selRef = typeof pointer.selection_ref === "string" && pointer.selection_ref !== "" ? pointer.selection_ref : typeof activeSel === "string" ? activeSel : undefined, selWriter = String(pool.find((r) => r.id === selRef)?.writer ?? "walk-vessel")
  let written = 0
  if (pointer.write !== false && selRef !== undefined) for (const g of ready) if (await writeFn({ shape: "activity_template", sig: g.tpl.sig, calls: g.tpl.calls, ...(g.supersedes && g.supersedes.length > 0 ? { supersedes: g.supersedes } : {}), selection_ref: selRef, root: g.roots[0], input_refs: [...new Set(g.roots)] }, selWriter, "walk")) written++
  return { shape: "traceCompileResult", ok: true, templates: ready.map((g) => g.tpl), written }
}
