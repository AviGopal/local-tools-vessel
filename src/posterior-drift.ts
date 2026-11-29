// SPDX-License-Identifier: MIT
import { readRows, resolveRecords, writeRecord } from "./walk-rows"

type Row = Record<string, unknown> & { shape: string; id: string; seq: number }
const GAP_SHAPE = "gap"

const NON_REQ_STATUS = new Set([401, 403, 408, 429])
const debitedFailure = (r: Row): boolean => {
  if (r.shape !== "failure" || r.role !== "walk") return false
  if (typeof r.blames === "string") return r.blames === "request"
  if (r.ends === "stall") return true
  if (r.kind !== undefined || r.waits_for === "person" || (typeof r.unserved === "string" && r.unserved !== "")) return false
  const st = Number(r.status)
  return st === 200 || (st >= 400 && st < 500 && !NON_REQ_STATUS.has(st))
}

const latestOpenDrift = (rows: Row[]): Set<string> => {
  const latest = new Map<string, string>()
  for (const g of rows.filter((r) => r.shape === GAP_SHAPE).sort((a, b) => a.seq - b.seq)) latest.set(String(g.gap_id), String(g.status))
  return new Set([...latest.entries()].filter(([, s]) => s === "open").map(([id]) => id))
}

export const detectPosteriorDrift = (rows: Row[], windowRows = 400): { findings: Array<{ cell: string; repeats: number; open_gap: boolean }>; gaps: Array<Record<string, unknown>> } => {
  const head = rows.reduce((m, r) => Math.max(m, r.seq), 0), cutoff = Math.max(0, head - windowRows)
  const failedSels = new Set(rows.filter(debitedFailure).map((r) => String(r.selection_ref)))
  const stagnant = new Map<string, { cell: string; count: number; lastPost?: { alpha: number; beta: number }; selIds: string[] }>()
  for (const s of rows.filter((r) => r.shape === "selection" && r.role === "walk" && r.seq >= cutoff && failedSels.has(r.id)).sort((a, b) => a.seq - b.seq)) {
    const cands = Array.isArray(s.cands) ? (s.cands as Array<{ id?: unknown; root?: unknown }>) : [], posts = Array.isArray(s.posts) ? (s.posts as Array<{ alpha?: unknown; beta?: unknown }>) : []
    const j = cands.findIndex((c) => c.id === s.a && (s.root === undefined || c.root === s.root)), p = j >= 0 ? posts[j] : undefined, cell = String(s.cell ?? s.a ?? "")
    if (cell === "" || typeof p?.alpha !== "number" || typeof p?.beta !== "number") continue
    const rec = stagnant.get(cell) ?? { cell, count: 0, selIds: [] }
    const unmoved = rec.lastPost !== undefined && p.beta <= rec.lastPost.beta && (p.alpha / (p.alpha + p.beta)) >= (rec.lastPost.alpha / (rec.lastPost.alpha + rec.lastPost.beta))
    rec.count = unmoved ? rec.count + 1 : 1
    rec.lastPost = { alpha: p.alpha, beta: p.beta }; rec.selIds.push(s.id); stagnant.set(cell, rec)
  }
  const findings = [...stagnant.values()].filter((x) => x.count >= 3).map((x) => ({ cell: x.cell, repeats: x.count, open_gap: true }))
  const gaps = [...stagnant.values()].filter((x) => x.count >= 3).map((x) => ({
    shape: GAP_SHAPE, gap_id: `posterior-drift:${x.cell.slice(0, 64)}`, status: "open", walkable: false,
    category: "posterior_drift", severity: "medium", summary: `Failed selection cell "${x.cell}" repeated ${x.count}x without posterior movement`,
    input_refs: x.selIds.slice(-3),
  }))
  return { findings, gaps }
}

export const posteriorDriftCheck = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord } = {}): Promise<Record<string, unknown>> => {
  const writeFn = deps.write ?? writeRecord
  let rows: Row[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as Row[]) : undefined
  let openDrift: Set<string>
  if (rows === undefined) {
    const headRes = await resolveRecords({ head: true })
    if ("error" in headRes) return { shape: "posteriorDriftReport", error: headRes.error }
    const at = Number((headRes.body as { at_seq?: unknown })?.at_seq ?? 0), from = Math.max(0, at - 400)
    const [sels, fails, existing] = await Promise.all([
      readRows({ shape: "selection", after_seq: from }), readRows({ shape: "failure", after_seq: from }), readRows({ shape: GAP_SHAPE, where: { category: "posterior_drift" } }),
    ])
    for (const b of [sels, fails, existing]) if (!Array.isArray(b)) return { shape: "posteriorDriftReport", error: b.error }
    openDrift = latestOpenDrift(existing as Row[])
    rows = [...(sels as Row[]), ...(fails as Row[])]
  } else openDrift = latestOpenDrift(rows)
  const { findings, gaps } = detectPosteriorDrift(rows)
  let written = 0
  if (pointer.write !== false) for (const g of gaps) if (!openDrift.has(String(g.gap_id)) && await writeFn(g, "posterior-drift-detector", "detector")) written++
  return { shape: "posteriorDriftReport", ok: true, findings, gaps_count: gaps.length, written }
}
