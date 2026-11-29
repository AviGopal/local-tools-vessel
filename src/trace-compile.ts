// SPDX-License-Identifier: MIT
import { readRows, resolveRecords, writeRecord } from "./walk-rows"

export type TraceRow = Record<string, unknown> & { shape: string; id: string; seq: number }
export type CompiledTemplate = { sig: { in: string[]; out: string[] }; calls: Array<{ shape: string; pointer: Record<string, unknown> }> }

const ROOT_GATES = new Set(["outcome", "land_verdict", "world_changed", "gap", "change_wanted", "request_acts"])
const LITERAL_EDIT_TOOLS = new Set(["fs_edit", "fs_write", "code_replace_lines", "code_insert_after_line"])
const LITERAL_KEYS = new Set(["old_string", "new_string", "content", "text"])
const STRIP_KEYS = new Set(["type", "writer", "role", "selection_ref", "input_refs", "call_id"])
const OUT_FIELDS = ["cwd", "tree", "sha", "commit", "head", "path", "repo", "call_id"]

const hasScratchPath = (v: unknown): boolean => { const s = JSON.stringify(v); return s.includes("/walk-trees/") || s.includes("/tmp/") }
const isPlaceholder = (v: unknown): boolean => typeof v === "string" && /^\{\{\s*.*\s*\}\}$/.test(v)
const isOneOffLiteralStep = (shape: string, ptr: Record<string, unknown>): boolean =>
  (LITERAL_EDIT_TOOLS.has(shape) && (Object.keys(ptr).length === 0 || Object.entries(ptr).some(([k, v]) => LITERAL_KEYS.has(k) && typeof v === "string" && v !== "" && !isPlaceholder(v)))) ||
  hasScratchPath(ptr)

export const compileEpisodeTraces = (pool: TraceRow[], rootId: string): CompiledTemplate[] => {
  const byId = new Map(pool.map((r) => [r.id, r])), rootRow = byId.get(rootId)
  const mine = new Set(pool.filter((r) => r.shape === "selection" && r.role === "walk" && (String(r.root) === rootId || [r.pool_refs, r.input_refs].flat().map(String).includes(rootId))).map((r) => r.id))
  const failedCalls = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk" && typeof r.call_id === "string").map((r) => String(r.call_id)))
  const endedByCall = new Map(pool.filter((r) => r.shape === "hop" && r.role === "walk" && r.phase === "ended" && typeof r.call_id === "string").map((r) => [String(r.call_id), r]))
  const ansByCall = new Map(pool.filter((r) => r.role === "walk" && r.shape !== "hop" && r.shape !== "failure" && typeof r.call_id === "string").map((r) => [String(r.call_id), r]))
  const starts = pool.filter((r) => r.shape === "hop" && r.role === "walk" && r.phase === "started" && (r.kind === "call" || r.kind === "run") && String(r.pointer_type ?? "") !== "activity_template" && mine.has(String(r.selection_ref)))
    .filter((h) => !failedCalls.has(String(h.call_id)) && endedByCall.has(String(h.call_id))).sort((a, b) => a.seq - b.seq)
  if (starts.length < 2) return []

  const rootShape = typeof rootRow?.shape === "string" && rootRow.shape !== "" ? rootRow.shape : undefined
  const rootStrings = rootRow ? Object.entries(rootRow).filter(([k, v]) => typeof v === "string" && v !== "" && !["id", "t", "writer", "role", "shape"].includes(k)) as Array<[string, string]> : []
  const argsOf = (h: TraceRow): Record<string, unknown> => {
    if (typeof h.args === "object" && h.args !== null && !Array.isArray(h.args)) return h.args as Record<string, unknown>
    const sel = byId.get(String(h.selection_ref)), req = sel && typeof sel.from === "string" ? byId.get(sel.from) : undefined, ptr = req?.pointer
    return typeof ptr === "object" && ptr !== null && !Array.isArray(ptr) ? Object.fromEntries(Object.entries(ptr as Record<string, unknown>).filter(([k]) => !STRIP_KEYS.has(k))) : {}
  }
  type Step = { shape: string; rawArgs: Record<string, unknown>; out: Record<string, unknown>; outShape?: string }
  const steps: Step[] = starts.map((h) => {
    const cid = String(h.call_id), endH = endedByCall.get(cid), ans = ansByCall.get(cid)
    const endOut = typeof endH?.output === "object" && endH.output !== null && !Array.isArray(endH.output) ? (endH.output as Record<string, unknown>) : {}
    return { shape: String(h.pointer_type), rawArgs: argsOf(h), out: { ...endOut, ...(ans ?? {}) }, outShape: typeof ans?.shape === "string" ? ans.shape : typeof endOut.shape === "string" ? String(endOut.shape) : undefined }
  })
  const kept: Array<{ origIdx: number; step: Step }> = []
  for (let i = 0; i < steps.length; i++) {
    const cur = steps[i]!
    const probeStr = (s: string): boolean => {
      for (const prev of [...kept].reverse()) {
        const rec = prev.step.out, cwd = rec.cwd
        if (typeof cwd === "string" && cwd !== "" && (s === cwd || s.startsWith(`${cwd}/`))) return true
        for (const f of OUT_FIELDS) if (typeof rec[f] === "string" && rec[f] !== "" && s === rec[f]) return true
      }
      return rootShape !== undefined && rootStrings.some(([, val]) => s === val)
    }
    const checkVal = (v: unknown): unknown => typeof v === "string" ? (probeStr(v) ? "{{ bound }}" : v) : Array.isArray(v) ? v.map(checkVal) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, checkVal(val)])) : v
    if (!isOneOffLiteralStep(cur.shape, checkVal(cur.rawArgs) as Record<string, unknown>)) kept.push({ origIdx: i, step: cur })
  }
  if (kept.length < 2) return []
  const calls: Array<{ shape: string; pointer: Record<string, unknown> }> = [], sigOut: string[] = []
  for (let i = 0; i < kept.length; i++) {
    const bindStr = (s: string): string => {
      for (let k = i - 1; k >= 0; k--) {
        const rec = kept[k]!.step.out, cwd = rec.cwd
        if (typeof cwd === "string" && cwd !== "") {
          if (s === cwd) return `{{ calls.${k}.output.cwd }}`
          if (s.startsWith(`${cwd}/`)) return `{{ calls.${k}.output.cwd }}${s.slice(cwd.length)}`
        }
        for (const f of OUT_FIELDS) if (typeof rec[f] === "string" && rec[f] !== "" && s === rec[f]) return `{{ calls.${k}.output.${f} }}`
      }
      if (rootShape !== undefined) for (const [f, val] of rootStrings) if (s === val) return `{{ sig.in[0].${f} }}`
      return s
    }
    const bindVal = (v: unknown): unknown => typeof v === "string" ? bindStr(v) : Array.isArray(v) ? v.map(bindVal) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, bindVal(val)])) : v
    const bound = bindVal(kept[i]!.step.rawArgs) as Record<string, unknown>
    if (isOneOffLiteralStep(kept[i]!.step.shape, bound)) return []
    calls.push({ shape: kept[i]!.step.shape, pointer: bound })
    const os = kept[i]!.step.outShape
    if (os !== undefined && !ROOT_GATES.has(os) && !sigOut.includes(os)) sigOut.push(os)
  }
  return calls.length < 2 || sigOut.length === 0 ? [] : [{ sig: { in: rootShape ? [rootShape] : [], out: sigOut }, calls }]
}

const canonicalKey = (sig: unknown, calls: unknown): string => JSON.stringify({ sig, calls })

const closedEpisodes = (pool: TraceRow[]): Map<string, string> => {
  const byId = new Map(pool.map((r) => [r.id, r])), out = new Map<string, string>(), epFirst = new Map<string, string>(), epKey = new Map<string, string>()
  const detGaps = pool.filter((x) => x.shape === "gap" && x.role === "detector" && x.gap_id !== undefined).sort((a, b) => a.seq - b.seq)
  for (const r of detGaps) {
    const gid = String(r.gap_id)
    if (r.status === "open") { const first = epFirst.get(gid) ?? r.id; epFirst.set(gid, first); epKey.set(r.id, `gap:${gid}:${first}`) }
    else epFirst.delete(gid)
  }
  const addPassingObs = (obs: Record<string, unknown>, seq: number): void => {
    if (obs.before !== "failed" || obs.after !== "passed" || obs.on_branch !== true || obs.range_is_walks !== true || obs.check_files_untouched !== true) return
    const gid = String(obs.gap_id ?? ""), before = detGaps.filter((g) => String(g.gap_id) === gid && g.seq < seq && epKey.has(g.id))
    const targetEp = before.at(-1) ? epKey.get(before.at(-1)!.id) : undefined
    if (targetEp !== undefined) for (const g of before) if (epKey.get(g.id) === targetEp) out.set(g.id, targetEp)
    else for (const id of [obs.input_refs].flat().map(String)) if (byId.get(id)?.shape === "gap") out.set(id, epKey.get(id) ?? `gap:${gid}:${id}`)
  }
  for (const r of pool) {
    if (r.role === "walk" && r.shape === "gapObservation") addPassingObs(r, r.seq)
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gapObservation") {
      addPassingObs(r.output as Record<string, unknown>, r.seq)
    }
    if (r.shape === "outcome" && r.role === "person" && Number(r.r) === 1) {
      for (const id of [r.input_refs].flat().map(String)) {
        const j = byId.get(id)
        for (const root of [j?.input_refs].flat().map(String)) if (byId.has(root)) out.set(root, out.get(root) ?? root)
      }
    }
  }
  return out
}

export const traceCompile = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord } = {}): Promise<Record<string, unknown>> => {
  const rootId = typeof pointer.root === "string" ? pointer.root : "", writeFn = deps.write ?? writeRecord
  let pool: TraceRow[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as TraceRow[]) : undefined
  if (pool === undefined) {
    const headRes = await resolveRecords({ head: true })
    if ("error" in headRes) return { shape: "traceCompileResult", ok: false, error: headRes.error, templates: [], written: 0 }
    const at = Number((headRes.body as { at_seq?: unknown })?.at_seq ?? 0), from = Math.max(0, at - (rootId ? 500 : 1500))
    const batches = await Promise.all([
      ...(rootId ? [readRows({ ids: [rootId] }), readRows({ refs_to: rootId })] : [readRows({ shape: "stability", limit: 20 }), readRows({ shape: "credits", where: { target: "activity_template" } }), readRows({ shape: "activity_template" }), readRows({ shape: "gapObservation", after_seq: from }), readRows({ shape: "outcome", after_seq: from }), readRows({ shape: "gap" })]),
      readRows({ shape: "request", after_seq: from }), readRows({ shape: "selection", after_seq: from }), readRows({ shape: "hop", after_seq: from }), readRows({ shape: "failure", after_seq: from }),
    ])
    const err = batches.find((b) => !Array.isArray(b)) as { error: string } | undefined
    if (err) return { shape: "traceCompileResult", ok: false, error: err.error, templates: [], written: 0 }
    const rowsMap = new Map((batches as unknown as TraceRow[][]).flat().map((r) => [r.id, r]))
    if (!rootId) {
      const judgedIds = [...new Set([...rowsMap.values()].filter((r) => r.shape === "outcome" && r.role === "person" && Number(r.r) === 1).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
      if (judgedIds.length > 0) {
        const jRows = await readRows({ ids: judgedIds })
        if (Array.isArray(jRows)) for (const r of jRows as unknown as TraceRow[]) rowsMap.set(r.id, r)
        const askIds = [...new Set((Array.isArray(jRows) ? jRows : []).flatMap((r) => [r.input_refs].flat().map(String)).filter((id) => !rowsMap.has(id)))]
        if (askIds.length > 0) {
          const aRows = await readRows({ ids: askIds })
          if (Array.isArray(aRows)) for (const r of aRows as unknown as TraceRow[]) rowsMap.set(r.id, r)
        }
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
    for (const g of ready) {
      if (await writeFn({ shape: "activity_template", sig: g.tpl.sig, calls: g.tpl.calls, selection_ref: selRef, root: g.roots[0], input_refs: [...new Set(g.roots)] }, selWriter, "walk")) written++
    }
  }
  return { shape: "traceCompileResult", ok: true, templates: ready.map((g) => g.tpl), written }
}
