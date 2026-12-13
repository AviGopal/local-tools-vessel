// SPDX-License-Identifier: MIT
import { readRows, resolveRecords, writeRecord } from "./walk-rows"
export type TraceRow = Record<string, unknown> & { shape: string; id: string; seq: number }
export type CompiledTemplate = { sig: { in: string[]; out: string[] }; calls: Array<{ shape: string; pointer: Record<string, unknown> }> }
const ROOT_GATES = new Set(["outcome", "world_changed", "gap", "request_acts"]), BOOKKEEPING = new Set(["selection", "hop", "failure", "request", "activity_template", "outcome"])
const STRIP_KEYS = new Set(["type", "writer", "role", "selection_ref", "input_refs", "vessel_id", "target_vessel_id"]), META_KEYS = new Set(["id", "t", "writer", "role", "shape", "selection_ref", "seq", "root", "pool_refs", "input_refs"])
const hasScratchPath = (v: unknown): boolean => { const s = JSON.stringify(v); return s.includes("/walk-trees/") || s.includes("/tmp/") }
const hasUnboundLiteral = (v: unknown): boolean => typeof v === "string" ? (v.length > 0 && !v.includes("{{")) : Array.isArray(v) ? v.some(hasUnboundLiteral) : typeof v === "object" && v !== null ? Object.values(v as Record<string, unknown>).some(hasUnboundLiteral) : false
const ONE_OFF_SHAPES = new Set(["fs_edit", "fs_write", "code_replace_lines", "code_insert_after_line", "code_add_import", "git_commit"])
const EPHEMERAL_ID = /\b[0-9a-f]{32,64}\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const isOneOffLiteralStep = (shape: string, ptr: Record<string, unknown>): boolean => {
  if (shape === "activity_template" && typeof ptr.template_ref === "string" && ptr.template_ref !== "") return false
  return hasScratchPath(ptr) || EPHEMERAL_ID.test(JSON.stringify(ptr).replace(/\{\{[\s\S]*?\}\}/g, "")) || (ONE_OFF_SHAPES.has(shape) && hasUnboundLiteral(ptr))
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
const pushIdx = (m: Map<string, TraceRow[]>, k: string, r: TraceRow): void => {
  if (k === "") return
  const l = m.get(k)
  if (l) l.push(r)
  else m.set(k, [r])
}
const poolIndexOf = (pool: TraceRow[]): PoolIndex => {
  const hit = poolIdxCache.get(pool)
  if (hit !== undefined && hit.len === pool.length) return hit
  const byId = new Map<string, TraceRow>(), failedCalls = new Set<string>(), endedByCall = new Map<string, TraceRow>(), ansByCall = new Map<string, TraceRow>()
  const hopsBySel = new Map<string, TraceRow[]>(), reqMap = new Map<string, TraceRow>(), existingTplByKey = new Map<string, TraceRow>()
  const rejectedIds = new Set<string>(), selsByRef = new Map<string, TraceRow[]>(), rowsByRef = new Map<string, TraceRow[]>(), byTree = new Map<string, TraceRow[]>()
  for (const r of pool) {
    byId.set(r.id, r)
    if (r.shape === "outcome" && Number(r.r) === 0) for (const id of [r.input_refs ?? []].flat()) rejectedIds.add(String(id))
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
    if (r.shape === "activity_template" && r.retired !== true && r.sig !== undefined && Array.isArray(r.calls) && r.calls.length >= 1) {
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
  type Step = { seq: number; selId: string; callId: string; ansId?: string; allCallIds: string[]; allAnsIds: string[]; boundRefs: string[]; shape: string; rawArgs: Record<string, unknown>; out: Record<string, unknown>; outShapes: string[]; coveredKeys?: Set<string> }
  const steps: Step[] = []
  const outShapeOf = (h: TraceRow): string | undefined => { const cid = String(h.call_id), endH = endedByCall.get(cid), ans = ansByCall.get(cid), rawOut = endH?.output, endOut = typeof rawOut === "object" && rawOut !== null && !Array.isArray(rawOut) && (rawOut as { cut?: unknown }).cut !== true ? (rawOut as Record<string, unknown>) : {}; return typeof ans?.shape === "string" ? ans.shape : typeof endOut.shape === "string" ? String(endOut.shape) : undefined }
  for (const sel of mineSels) {
    const selHops = (hopsBySel.get(sel.id) ?? []).sort((a, b) => a.seq - b.seq)
    if (selHops.length === 0) continue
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
        allCallIds: [cid], allAnsIds: ans ? [ans.id] : [], boundRefs: boundRefsOf(h),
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
    const out: Array<[string, string]> = []
    const walk = (obj: Record<string, unknown>, prefix: string, depth: number): void => {
      if (depth > 4) return
      for (const [k, v] of Object.entries(obj)) {
        if (!FIELD_KEY.test(k) || META_KEYS.has(k)) continue
        const path = prefix ? `${prefix}.${k}` : k
        if (typeof v === "string" && v !== "") out.push([path, v])
        else if (Array.isArray(v)) {
          for (let i = 0; i < Math.min(v.length, 6); i++) {
            const el = v[i]
            if (typeof el === "string" && el !== "") out.push([`${path}.${i}`, el])
            else if (typeof el === "object" && el !== null && !Array.isArray(el)) walk(el as Record<string, unknown>, `${path}.${i}`, depth + 1)
          }
        } else if (typeof v === "object" && v !== null) {
          walk(v as Record<string, unknown>, path, depth + 1)
        }
      }
    }
    walk(row, "", 1)
    return out.sort(([ka, a], [kb, b]) => (Number(/\s/.test(a)) - Number(/\s/.test(b))) || (b.length - a.length) || (Number(ka.includes(".")) - Number(kb.includes("."))))
  }
  const applyTok = (s: string, val: string, repl: () => string): string => {
    if (s === val) return repl()
    if (val.startsWith("/") && s.startsWith(`${val}/`)) return `${repl()}${s.slice(val.length)}`
    if (val.length >= 3 && !/\s/.test(val) && !val.includes("{{")) {
      const re = val.length >= 4
        ? new RegExp(`(^|[\\s"'/:=@_-])${segEsc(val)}(?=$|[\\s"'/:?&#._-])`, "g")
        : new RegExp(`(^|[\\s"'/:=@])${segEsc(val)}(?=$|[\\s"'/:?&#.])`, "g")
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
    for (const { id, shape, row } of ctxRows) for (const [f, val] of strEntries(row)) { const next = applyTok(cur, val, () => onCtx(shape, f, id)); if (next !== cur) cur = next }
    return cur
  }
  const bindStepArgs = (st: Step, prev: Step[], ctxRows: Array<{ id: string; shape: string; row: Record<string, unknown> }>, onCtx: (shape: string, field: string, rowId: string) => string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(st.rawArgs).map(([k, v]) => {
      const b = mapStr(v, (s) => bindSegmentStr(s, prev, ctxRows, onCtx))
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
      const bad = isOneOffLiteralStep(cur.shape, bound)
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

  const compileSliceRaw = (g: Step[], allowUnboundSingle = false): CompiledTemplate | undefined => {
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
      if (isOneOffLiteralStep(g[i]!.shape, bound)) { bad = true; break }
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
    if (calls.length >= 2) return { sig: { in: sigIn, out: sigOut }, calls }
    if (calls.length === 1) {
      const hasInputParam = JSON.stringify(calls[0]!.pointer).includes("{{ sig.in[")
      const allNonWalkInputs = [...slotRowIds.values()].every((rid) => rid === rootId || byId.get(rid)?.role === "described")
      const verdictGated = prevVerdict !== undefined && Number(prevVerdict.r) === 1
      if ((hasInputParam && (allNonWalkInputs || verdictGated)) || (allowUnboundSingle && slotRowIds.size === 0)) return { sig: { in: sigIn, out: sigOut }, calls }
    }
    return undefined
  }

  const foldExistingSubTemplates = (slice: Step[]): Step[] => {
    if (existingTplByKey.size === 0 || slice.length < 2) return slice
    let cur = slice
    let changed = true
    while (changed && cur.length >= 2) {
      changed = false
      for (let len = cur.length - 1; len >= 1 && !changed; len--) {
        for (let start = 0; start + len <= cur.length; start++) {
          if (len === 1 && cur[start]!.shape === "activity_template") continue
          const sub = cur.slice(start, start + len)
          const subTpl = compileSliceRaw(sub)
          if (!subTpl) continue
          const existingRow = existingTplByKey.get(canonicalKey(subTpl.sig, subTpl.calls))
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
        prev.outShapes = [...new Set([...prev.outShapes, ...st.outShapes])]
        if (st.coveredKeys) prev.coveredKeys = new Set([...(prev.coveredKeys ?? []), ...st.coveredKeys])
        prev.out = st.out
      } else {
        const copy: Step = { ...st, allCallIds: [...st.allCallIds], allAnsIds: [...st.allAnsIds], boundRefs: [...st.boundRefs], outShapes: [...st.outShapes], ...(st.coveredKeys ? { coveredKeys: new Set(st.coveredKeys) } : {}) }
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
          const valHit = !refHit && !isFailedProbeOut(deduped[j]!.out) && strEntries(deduped[j]!.out).some(([, val]) => applyTok(rawStr, val, () => "{{ x }}") !== rawStr)
          if (refHit || valHit) keep.add(j)
        }
      }
      g = deduped.filter((_, idx) => keep.has(idx))
    }
    if (g.length === 0) continue
    if (opts?.includeSubSlices === true) {
      const ranges: Array<[number, number]> = []
      for (let len = g.length; len >= 1; len--) {
        for (let start = 0; start + len <= g.length; start++) {
          ranges.push([start, start + len])
        }
      }
      for (const [start, end] of ranges) {
        const rawSlice = g.slice(start, end)
        const folded = foldExistingSubTemplates(rawSlice)
        const tpl = compileSliceRaw(folded, g.length === 1 && opts?.allowUnboundSingleForAxis === true)
        if (tpl) {
          out.push({ tpl, segIdx, start, end, len: end - start })
        }
      }
    } else {
      const folded = foldExistingSubTemplates(g)
      const tpl = compileSliceRaw(folded, false)
      if (tpl) {
        const k = canonicalKey(tpl.sig, tpl.calls)
        if (!seen.has(k)) {
          seen.add(k)
          out.push({ tpl, segIdx, start: 0, end: g.length, len: g.length })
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
  const rejectedIds = new Set(pool.filter((r) => r.shape === "outcome" && Number(r.r) === 0).flatMap((r) => [r.input_refs ?? []].flat().map(String)))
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
    if ((r.shape === "outcome" || r.role === "detector" || r.role === "person") && Number(r.r) === 1) {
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
        const hadWalk = opens.some((o) => (pIdx.selsByRef.get(o.id) ?? []).some((s) => s.seq > openFirstSeq && s.seq < r.seq))
        if (r.status === "closed" && hadWalk && cr !== "operational_episode_reset" && !cr.startsWith("retired_")) {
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
    if (r.shape === "outcome" && (r.role === "person" || r.role === "detector") && Number(r.r) > 0) {
      const refs = [...new Set([...(typeof r.event_ref === "string" && r.event_ref !== "" ? [r.event_ref] : []), ...[r.input_refs ?? []].flat().map(String)])]
      for (const id of refs) {
        const tgt = byId.get(id)
        if (!tgt) continue
        if (typeof tgt.root === "string" && tgt.root !== "" && byId.has(tgt.root)) { out.set(tgt.root, out.get(tgt.root) ?? tgt.root); continue }
        if (tgt.shape === "world_changed" || tgt.shape === "gap") { out.set(tgt.id, out.get(tgt.id) ?? tgt.id); continue }
        if (tgt.role === "described") {
          for (const root of [tgt.input_refs ?? []].flat().map(String)) {
            const rr = byId.get(root)
            if (rr && (rr.shape === "world_changed" || rr.shape === "gap")) out.set(root, out.get(root) ?? root)
          }
        }
      }
    }
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gitLand" && (r.output as Record<string, unknown>).pushed === true) {
      const sel = byId.get(String(r.selection_ref ?? "")), rid = typeof sel?.root === "string" ? sel.root : ""
      if (rid !== "" && byId.get(rid)?.shape !== "gap" && !pIdx.rejectedIds.has(rid)) out.set(rid, out.get(rid) ?? rid)
    }
    if (r.role === "detector" && r.shape !== "outcome" && Number(r.r) === 1) for (const id of [r.input_refs].flat().map(String)) if (byId.has(id)) out.set(id, out.get(id) ?? id)
  }
  return out
}
export const traceCompile = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord } = {}): Promise<Record<string, unknown>> => {
  const rootId = typeof pointer.root === "string" ? pointer.root : "", writeFn = deps.write ?? writeRecord
  let pool: TraceRow[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as TraceRow[]) : undefined
  if (pool === undefined) {
    const headRes = await resolveRecords({ head: true }); if ("error" in headRes) return { shape: "traceCompileResult", ok: false, error: headRes.error, templates: [], written: 0 }
    const hb = (headRes.body as { content?: { at_seq?: unknown }; at_seq?: unknown } | undefined), at = Number(hb?.content?.at_seq ?? hb?.at_seq ?? 0), from = Math.max(0, at - (rootId ? 500 : 4000))
    const batches = await Promise.all([...(rootId ? [readRows({ ids: [rootId] }), readRows({ refs_to: rootId })] : [readRows({ shape: "stability", limit: 20 }), readRows({ shape: "credits", where: { target: "activity_template" } }), readRows({ shape: "activity_template" }), readRows({ shape: "shape_schema" }), readRows({ shape: "requires" }), readRows({ shape: "gap" }), readRows({ shape: "gapObservation", limit: 200 }), readRows({ shape: "hop", where: { phase: "ended" }, limit: 400 }), readRows({ shape: "outcome", limit: 100 }), readRows({ where: { role: "detector" }, has: "r", after_seq: from })]), readRows({ where: { role: "walk" }, after_seq: from }), readRows({ where: { role: "described" }, after_seq: from })])
    const err = batches.find((b) => !Array.isArray(b)) as { error: string } | undefined; if (err) return { shape: "traceCompileResult", ok: false, error: err.error, templates: [], written: 0 }
    const rowsMap = new Map((batches as unknown as TraceRow[][]).flat().map((r) => [r.id, r]))
    const addBatch = (bs: unknown[]): string[] => { const sels: string[] = []; for (const b of bs) if (Array.isArray(b)) for (const r of b as TraceRow[]) { rowsMap.set(r.id, r); if (r.shape === "selection") sels.push(r.id) }; return sels }
    if (!rootId) {
      const missingSelectionRoots = [...new Set([...rowsMap.values()].filter((r) => r.shape === "selection" && typeof r.root === "string").map((r) => String(r.root)).filter((id) => id !== "" && !rowsMap.has(id)))]
      if (missingSelectionRoots.length > 0) addBatch([await readRows({ ids: missingSelectionRoots.slice(0, 100) })])
      const judgedIds = [...new Set([...rowsMap.values()].filter((r) => r.shape === "outcome" && Number(r.r) === 1).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
      if (judgedIds.length > 0) { const jRows = await readRows({ ids: judgedIds }); addBatch([jRows]); const askIds = [...new Set((Array.isArray(jRows) ? jRows : []).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]; if (askIds.length > 0) addBatch([await readRows({ ids: askIds })]) }
      const detRefIds = [...new Set([...rowsMap.values()].filter((r) => r.role === "detector" && r.shape !== "outcome" && Number(r.r) === 1).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
      if (detRefIds.length > 0) addBatch([await readRows({ ids: detRefIds })])
      const selByRoot = new Set([...rowsMap.values()].filter((r) => r.shape === "selection" && typeof r.root === "string").map((r) => String(r.root))), missingRoots = [...closedEpisodes([...rowsMap.values()]).keys()].filter((rId) => !selByRoot.has(rId)).slice(0, 20)
      if (missingRoots.length > 0) { const extraSelIds = addBatch(await Promise.all(missingRoots.flatMap((rId) => [readRows({ refs_to: rId }), readRows({ shape: "selection", where: { root: rId } })]))); if (extraSelIds.length > 0) addBatch(await Promise.all(extraSelIds.slice(0, 40).flatMap((sid) => [readRows({ shape: "hop", where: { selection_ref: sid } }), readRows({ refs_to: sid })]))) }
    }
    pool = [...rowsMap.values()]
  }
  if (rootId) return { shape: "traceCompileResult", ok: true, root: rootId, templates: compileEpisodeTraces(pool, rootId), written: 0 }
  const stab = pool.filter((r) => r.shape === "stability").sort((a, b) => a.seq - b.seq).at(-1); if (stab?.keeps_up === false) return { shape: "traceCompileResult", ok: true, gated: "keeps_up_false", templates: [], written: 0 }
  const offerRule = pool.filter((r) => r.shape === "credits" && r.role === "owner" && r.target === "activity_template").sort((a, b) => a.seq - b.seq).at(-1), offerAt = typeof offerRule?.offer_at === "number" && offerRule.offer_at >= 1 ? offerRule.offer_at : 1
  type GroupOcc = { epKey: string; segIdx: number; start: number; end: number; len: number }
  const groups = new Map<string, { tpl: CompiledTemplate; keys: Set<string>; roots: string[]; occs: GroupOcc[] }>()
  const candidateEpisodes = closedEpisodes(pool)
  for (const [rId, epKey] of candidateEpisodes) {
    for (const m of compileEpisodeSubChains(pool, rId)) {
      const k = canonicalKey(m.tpl.sig, m.tpl.calls)
      const g = groups.get(k) ?? { tpl: m.tpl, keys: new Set<string>(), roots: [], occs: [] }
      g.keys.add(epKey)
      g.roots.push(rId)
      g.occs.push({ epKey, segIdx: m.segIdx, start: m.start, end: m.end, len: m.len })
      groups.set(k, g)
    }
  }
  const existing = new Set(pool.filter((r) => r.shape === "activity_template").map((r) => canonicalKey(r.sig, r.calls)))
  const eligible = [...groups.entries()].filter(([, g]) => g.keys.size >= offerAt)
  const coveringGroups = eligible.map(([k, g]) => ({ k, occs: g.occs }))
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
  const ready = eligible
    .filter(([k, g]) => !existing.has(k) && !isStrictlyCovered(k, g.occs))
    .map(([, g]) => g)
  const activeSel = pool.filter((r) => r.shape === "hop" && r.phase === "started" && r.pointer_type === "trace_compile" && typeof r.selection_ref === "string").sort((a, b) => a.seq - b.seq).at(-1)?.selection_ref
  const selRef = typeof pointer.selection_ref === "string" && pointer.selection_ref !== "" ? pointer.selection_ref : typeof activeSel === "string" ? activeSel : undefined, selWriter = String(pool.find((r) => r.id === selRef)?.writer ?? "walk-vessel")
  let written = 0
  if (pointer.write !== false && selRef !== undefined) for (const g of ready) if (await writeFn({ shape: "activity_template", sig: g.tpl.sig, calls: g.tpl.calls, selection_ref: selRef, root: g.roots[0], input_refs: [...new Set(g.roots)] }, selWriter, "walk")) written++
  return { shape: "traceCompileResult", ok: true, templates: ready.map((g) => g.tpl), written }
}
