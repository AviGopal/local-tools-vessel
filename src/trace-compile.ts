// SPDX-License-Identifier: MIT
import { readRows, resolveRecords, writeRecord } from "./walk-rows"

export type TraceRow = Record<string, unknown> & { shape: string; id: string; seq: number }
export type CompiledTemplate = { sig: { in: string[]; out: string[] }; calls: Array<{ shape: string; pointer: Record<string, unknown> }> }

const ROOT_GATES = new Set(["outcome", "land_verdict", "world_changed", "gap", "change_wanted", "request_acts"])
const LITERAL_EDIT_TOOLS = new Set(["fs_edit", "fs_write", "code_replace_lines", "code_insert_after_line", "git_commit"])
const LITERAL_KEYS = new Set(["old_string", "new_string", "content", "text", "message"])
const STRIP_KEYS = new Set(["type", "writer", "role", "selection_ref", "input_refs"])
const CTX_ORDER = ["gitDiff", "gitCommitResult", "gitWorktree", "change_wanted"], CTX_SHAPES = new Set(CTX_ORDER)
const META_KEYS = new Set(["id", "t", "writer", "role", "shape", "selection_ref"])
const OUT_FIELDS = ["cwd", "tree", "sha", "commit", "head", "path", "repo", "call_id"]

const hasScratchPath = (v: unknown): boolean => { const s = JSON.stringify(v); return s.includes("/walk-trees/") || s.includes("/tmp/") }
const isPlaceholder = (v: unknown): boolean => typeof v === "string" && /^\{\{\s*.*\s*\}\}$/.test(v)
const isOneOffLiteralStep = (shape: string, ptr: Record<string, unknown>): boolean =>
  (LITERAL_EDIT_TOOLS.has(shape) && (Object.keys(ptr).length === 0 || Object.entries(ptr).some(([k, v]) => LITERAL_KEYS.has(k) && typeof v === "string" && v !== "" && !isPlaceholder(v)))) ||
  hasScratchPath(ptr)

const isLandVerdictRow = (r: TraceRow): boolean => r.shape === "land_verdict" || (r.shape === "hop" && r.phase === "ended" && (r.output as Record<string, unknown> | undefined)?.shape === "land_verdict")
const mapStr = (v: unknown, fn: (s: string) => string): unknown => typeof v === "string" ? fn(v) : Array.isArray(v) ? v.map((x) => mapStr(x, fn)) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mapStr(x, fn)])) : v

const precedingContextRows = (pool: TraceRow[], mine: Set<string>, rootRow: TraceRow | undefined, rootId: string, beforeSeq: number): Array<{ shape: string; row: Record<string, unknown> }> => {
  const found: Array<{ seq: number; shape: string; row: Record<string, unknown> }> = []
  for (const r of pool) {
    if (r.seq >= beforeSeq) continue
    if (CTX_SHAPES.has(r.shape) && isEpRow(r, rootId, mine)) found.push({ seq: r.seq, shape: r.shape, row: r })
    else if (r.shape === "hop" && r.phase === "ended" && mine.has(String(r.selection_ref)) && typeof r.output === "object" && r.output !== null && !Array.isArray(r.output)) {
      const out = r.output as Record<string, unknown>; if (typeof out.shape === "string" && CTX_SHAPES.has(out.shape)) found.push({ seq: r.seq, shape: out.shape, row: out })
    }
  }
  const out = found.sort((a, b) => CTX_ORDER.indexOf(a.shape) - CTX_ORDER.indexOf(b.shape) || b.seq - a.seq).map(({ shape, row }) => ({ shape, row }))
  if (rootRow && typeof rootRow.shape === "string" && rootRow.shape !== "") out.push({ shape: rootRow.shape, row: rootRow })
  return out
}

export const compileEpisodeTraces = (pool: TraceRow[], rootId: string): CompiledTemplate[] => {
  const byId = new Map(pool.map((r) => [r.id, r])), rootRow = byId.get(rootId)
  const mine = new Set(pool.filter((r) => r.shape === "selection" && r.role === "walk" && (String(r.root) === rootId || [r.pool_refs, r.input_refs].flat().map(String).includes(rootId))).map((r) => r.id))
  const failedCalls = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && typeof r.call_id === "string").map((r) => String(r.call_id)))
  const endedByCall = new Map(pool.filter((r) => r.shape === "hop" && r.role === "walk" && r.phase === "ended" && typeof r.call_id === "string").map((r) => [String(r.call_id), r]))
  const ansByCall = new Map(pool.filter((r) => r.role === "walk" && r.shape !== "hop" && r.shape !== "failure" && typeof r.call_id === "string").map((r) => [String(r.call_id), r]))
  const starts = pool.filter((r) => r.shape === "hop" && r.role === "walk" && r.phase === "started" && (r.kind === "call" || r.kind === "run") && String(r.pointer_type ?? "") !== "activity_template" && mine.has(String(r.selection_ref)))
    .filter((h) => !failedCalls.has(String(h.call_id)) && endedByCall.has(String(h.call_id))).sort((a, b) => a.seq - b.seq)
  if (starts.length < 2) return []

  const argsOf = (h: TraceRow): Record<string, unknown> => {
    if (typeof h.args === "object" && h.args !== null && !Array.isArray(h.args)) return h.args as Record<string, unknown>
    const sel = byId.get(String(h.selection_ref)), req = sel && typeof sel.from === "string" ? byId.get(sel.from) : undefined, ptr = req?.pointer
    if (typeof ptr === "object" && ptr !== null && !Array.isArray(ptr)) return Object.fromEntries(Object.entries(ptr as Record<string, unknown>).filter(([k]) => !STRIP_KEYS.has(k)))
    const fid = (sel?.frontier as { id?: unknown } | undefined)?.id, fRow = typeof fid === "string" ? byId.get(fid) : undefined
    if (String(h.pointer_type) === "gap_recheck" && typeof fRow?.call_id === "string" && fRow.call_id !== "") return { call_id: fRow.call_id }
    return {}
  }
  type Step = { seq: number; shape: string; rawArgs: Record<string, unknown>; out: Record<string, unknown>; outShape?: string }
  const steps: Step[] = starts.map((h) => {
    const cid = String(h.call_id), endH = endedByCall.get(cid), ans = ansByCall.get(cid)
    const endOut = typeof endH?.output === "object" && endH.output !== null && !Array.isArray(endH.output) ? (endH.output as Record<string, unknown>) : {}
    return { seq: h.seq, shape: String(h.pointer_type), rawArgs: argsOf(h), out: { call_id: cid, ...endOut, ...(ans ?? {}) }, outShape: typeof ans?.shape === "string" ? ans.shape : typeof endOut.shape === "string" ? String(endOut.shape) : undefined }
  })

  const strEntries = (row: Record<string, unknown>): Array<[string, string]> => Object.entries(row).filter(([k, v]) => typeof v === "string" && v !== "" && !META_KEYS.has(k)) as Array<[string, string]>
  const bindSegmentStr = (s: string, prevSteps: Step[], ctxRows: Array<{ shape: string; row: Record<string, unknown> }>, onCtx: (shape: string, field: string) => string): string => {
    for (let k = prevSteps.length - 1; k >= 0; k--) {
      const rec = prevSteps[k]!.out, cwd = rec.cwd
      if (typeof cwd === "string" && cwd !== "") {
        if (s === cwd) return `{{ calls.${k}.output.cwd }}`
        if (s.startsWith(`${cwd}/`)) return `{{ calls.${k}.output.cwd }}${s.slice(cwd.length)}`
      }
      for (const f of OUT_FIELDS) if (typeof rec[f] === "string" && rec[f] !== "" && s === rec[f]) return `{{ calls.${k}.output.${f} }}`
    }
    for (const { shape, row } of ctxRows) for (const [f, val] of strEntries(row)) {
      if (s === val) return onCtx(shape, f)
      if (f === "cwd" && s.startsWith(`${val}/`)) return `${onCtx(shape, "cwd")}${s.slice(val.length)}`
    }
    return s
  }
  const epIds = new Set<string>([rootId, ...mine, ...pool.filter((r) => isEpRow(r, rootId, mine)).map((r) => r.id)])
  const isEpLandVerdict = (r: TraceRow): boolean =>
    isLandVerdictRow(r) && (mine.has(String(r.selection_ref)) || [r.root, r.input_refs, r.pool_refs].flat().map(String).some((id) => epIds.has(id)))
  const segments: Step[][] = []
  let seg: Step[] = []
  const flush = () => { if (seg.length >= 2) segments.push(seg); seg = [] }
  for (const cur of steps) {
    if (seg.length > 0 && pool.some((r) => r.seq > seg.at(-1)!.seq && r.seq < cur.seq && isEpLandVerdict(r))) flush()
    const ctxRows = precedingContextRows(pool, mine, rootRow, rootId, (seg[0] ?? cur).seq)
    if (isOneOffLiteralStep(cur.shape, mapStr(cur.rawArgs, (s) => bindSegmentStr(s, seg, ctxRows, () => "{{ bound }}")) as Record<string, unknown>)) flush()
    else seg.push(cur)
  }
  flush()

  const out: CompiledTemplate[] = [], seen = new Set<string>()
  for (const g of segments) {
    const sigIn: string[] = [], calls: Array<{ shape: string; pointer: Record<string, unknown> }> = [], sigOut: string[] = []
    const ctxRows = precedingContextRows(pool, mine, rootRow, rootId, g[0]!.seq)
    const sigIdx = (shape: string): number => { const i = sigIn.indexOf(shape); if (i >= 0) return i; sigIn.push(shape); return sigIn.length - 1 }
    let bad = false
    for (let i = 0; i < g.length; i++) {
      const bound = mapStr(g[i]!.rawArgs, (s) => bindSegmentStr(s, g.slice(0, i), ctxRows, (sh, f) => `{{ sig.in[${sigIdx(sh)}].${f} }}`)) as Record<string, unknown>
      if (isOneOffLiteralStep(g[i]!.shape, bound)) { bad = true; break }
      calls.push({ shape: g[i]!.shape, pointer: bound })
      const os = g[i]!.outShape; if (os !== undefined && !ROOT_GATES.has(os) && !sigOut.includes(os)) sigOut.push(os)
    }
    const landStep = g.find((st) => st.shape === "git_land")
    if (!bad && landStep !== undefined && !sigIn.includes("land_verdict") && pool.some((r) => isEpLandVerdict(r) && r.seq < landStep.seq)) sigIn.push("land_verdict")
    if (!bad && calls.length >= 2 && sigOut.length > 0) { const tpl: CompiledTemplate = { sig: { in: sigIn, out: sigOut }, calls }, k = JSON.stringify(tpl); if (!seen.has(k)) { seen.add(k); out.push(tpl) } }
  }
  return out
}

const isEpRow = (r: TraceRow, rootId: string, mine: Set<string>): boolean =>
  String(r.root) === rootId || mine.has(String(r.selection_ref)) || [r.input_refs, r.pool_refs].flat().map(String).some((id) => id === rootId || mine.has(id))

const canonicalKey = (sig: unknown, calls: unknown): string => JSON.stringify({ sig, calls })

const isCodeObs = (o: Record<string, unknown>): boolean =>
  o.before === "failed" && o.after === "passed" && o.on_branch === true && o.range_is_walks === true && o.check_files_untouched === true
const isOpObs = (o: Record<string, unknown>): boolean =>
  o.operational_verified === true && o.before === "failed" && o.after === "passed"

const closedEpisodes = (pool: TraceRow[]): Map<string, string> => {
  const byId = new Map(pool.map((r) => [r.id, r])), out = new Map<string, string>(), epFirst = new Map<string, string>(), epKey = new Map<string, string>()
  const detGaps = pool.filter((x) => x.shape === "gap" && x.role === "detector" && x.gap_id !== undefined).sort((a, b) => a.seq - b.seq)
  for (const r of detGaps) { const gid = String(r.gap_id); if (r.status === "open") { const first = epFirst.get(gid) ?? r.id; epFirst.set(gid, first); epKey.set(r.id, `gap:${gid}:${first}`) } else epFirst.delete(gid) }
  const addPassingObs = (obs: Record<string, unknown>, seq: number, opAllowed: boolean): void => {
    const op = opAllowed && isOpObs(obs)
    if (!isCodeObs(obs) && !op) return
    const gid = String(obs.gap_id ?? ""), before = detGaps.filter((g) => String(g.gap_id) === gid && g.seq < seq && epKey.has(g.id)), targetEp = before.at(-1) ? epKey.get(before.at(-1)!.id) : undefined
    if (targetEp !== undefined) {
      const epRows = before.filter((g) => epKey.get(g.id) === targetEp)
      if (op && epRows.some((g) => typeof g.repo === "string" && g.repo !== "")) return
      for (const g of epRows) out.set(g.id, targetEp)
    } else if (!op) for (const id of [obs.input_refs].flat().map(String)) if (byId.get(id)?.shape === "gap") out.set(id, epKey.get(id) ?? `gap:${gid}:${id}`)
  }
  for (const r of pool) {
    if (r.role === "walk" && r.shape === "gapObservation") addPassingObs(r, r.seq, false)
    if (r.role === "detector" && r.shape === "gapObservation") addPassingObs(r, r.seq, true)
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gapObservation") addPassingObs(r.output as Record<string, unknown>, r.seq, false)
    if (r.shape === "outcome" && r.role === "person" && Number(r.r) === 1) for (const id of [r.input_refs].flat().map(String)) for (const root of [byId.get(id)?.input_refs].flat().map(String)) if (byId.has(root)) out.set(root, out.get(root) ?? root)
  }
  return out
}

export const traceCompile = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord } = {}): Promise<Record<string, unknown>> => {
  const rootId = typeof pointer.root === "string" ? pointer.root : "", writeFn = deps.write ?? writeRecord
  let pool: TraceRow[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as TraceRow[]) : undefined
  if (pool === undefined) {
    const headRes = await resolveRecords({ head: true })
    if ("error" in headRes) return { shape: "traceCompileResult", ok: false, error: headRes.error, templates: [], written: 0 }
    const hb = (headRes.body as { content?: { at_seq?: unknown }; at_seq?: unknown } | undefined), at = Number(hb?.content?.at_seq ?? hb?.at_seq ?? 0), from = Math.max(0, at - (rootId ? 500 : 4000))
    const batches = await Promise.all([
      ...(rootId ? [readRows({ ids: [rootId] }), readRows({ refs_to: rootId })] : [
        readRows({ shape: "stability", limit: 20 }), readRows({ shape: "credits", where: { target: "activity_template" } }), readRows({ shape: "activity_template" }),
        readRows({ shape: "gap" }), readRows({ shape: "gapObservation", limit: 200 }), readRows({ shape: "hop", where: { phase: "ended" }, limit: 400 }),
        readRows({ shape: "outcome", where: { role: "person" }, limit: 100 }),
        readRows({ shape: "gitDiff", after_seq: from }), readRows({ shape: "gitCommitResult", after_seq: from }), readRows({ shape: "gitWorktree", after_seq: from }), readRows({ shape: "land_verdict", after_seq: from }), readRows({ shape: "gitLand", after_seq: from }),
      ]),
      readRows({ shape: "request", after_seq: from }), readRows({ shape: "selection", after_seq: from }), readRows({ shape: "hop", after_seq: from }), readRows({ shape: "failure", after_seq: from }),
    ])
    const err = batches.find((b) => !Array.isArray(b)) as { error: string } | undefined
    if (err) return { shape: "traceCompileResult", ok: false, error: err.error, templates: [], written: 0 }
    const rowsMap = new Map((batches as unknown as TraceRow[][]).flat().map((r) => [r.id, r]))
    const addBatch = (bs: unknown[]): string[] => {
      const sels: string[] = []
      for (const b of bs) if (Array.isArray(b)) for (const r of b as TraceRow[]) { rowsMap.set(r.id, r); if (r.shape === "selection") sels.push(r.id) }
      return sels
    }
    if (!rootId) {
      const judgedIds = [...new Set([...rowsMap.values()].filter((r) => r.shape === "outcome" && r.role === "person" && Number(r.r) === 1).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
      if (judgedIds.length > 0) {
        const jRows = await readRows({ ids: judgedIds }); addBatch([jRows])
        const askIds = [...new Set((Array.isArray(jRows) ? jRows : []).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
        if (askIds.length > 0) addBatch([await readRows({ ids: askIds })])
      }
      const selByRoot = new Set([...rowsMap.values()].filter((r) => r.shape === "selection" && typeof r.root === "string").map((r) => String(r.root)))
      const missingRoots = [...closedEpisodes([...rowsMap.values()]).keys()].filter((rId) => !selByRoot.has(rId)).slice(0, 20)
      if (missingRoots.length > 0) {
        const extraSelIds = addBatch(await Promise.all(missingRoots.flatMap((rId) => [readRows({ refs_to: rId }), readRows({ shape: "selection", where: { root: rId } })])))
        if (extraSelIds.length > 0) addBatch(await Promise.all(extraSelIds.slice(0, 40).map((sid) => readRows({ shape: "hop", where: { selection_ref: sid } }))))
      }
    }
    pool = [...rowsMap.values()]
  }
  if (rootId) return { shape: "traceCompileResult", ok: true, root: rootId, templates: compileEpisodeTraces(pool, rootId), written: 0 }
  const stab = pool.filter((r) => r.shape === "stability").sort((a, b) => a.seq - b.seq).at(-1)
  if (stab?.keeps_up === false) return { shape: "traceCompileResult", ok: true, gated: "keeps_up_false", templates: [], written: 0 }
  const offerRule = pool.filter((r) => r.shape === "credits" && r.role === "owner" && r.target === "activity_template").sort((a, b) => a.seq - b.seq).at(-1)
  const offerAt = typeof offerRule?.offer_at === "number" && offerRule.offer_at >= 1 ? offerRule.offer_at : 2
  const groups = new Map<string, { tpl: CompiledTemplate; keys: Set<string>; roots: string[] }>()
  for (const [rId, key] of closedEpisodes(pool)) {
    for (const tpl of compileEpisodeTraces(pool, rId)) {
      const k = canonicalKey(tpl.sig, tpl.calls), g = groups.get(k) ?? { tpl, keys: new Set<string>(), roots: [] }
      g.keys.add(key); g.roots.push(rId); groups.set(k, g)
    }
  }
  const existing = new Set(pool.filter((r) => r.shape === "activity_template").map((r) => canonicalKey(r.sig, r.calls)))
  const ready = [...groups.entries()].filter(([k, g]) => g.keys.size >= offerAt && !existing.has(k)).map(([, g]) => g)
  const activeSel = pool.filter((r) => r.shape === "hop" && r.phase === "started" && r.pointer_type === "trace_compile" && typeof r.selection_ref === "string").sort((a, b) => a.seq - b.seq).at(-1)?.selection_ref
  const selRef = typeof pointer.selection_ref === "string" && pointer.selection_ref !== "" ? pointer.selection_ref : typeof activeSel === "string" ? activeSel : undefined
  const selWriter = String(pool.find((r) => r.id === selRef)?.writer ?? "walk-vessel")
  let written = 0
  if (pointer.write !== false && selRef !== undefined) {
    for (const g of ready) if (await writeFn({ shape: "activity_template", sig: g.tpl.sig, calls: g.tpl.calls, selection_ref: selRef, root: g.roots[0], input_refs: [...new Set(g.roots)] }, selWriter, "walk")) written++
  }
  return { shape: "traceCompileResult", ok: true, templates: ready.map((g) => g.tpl), written }
}
