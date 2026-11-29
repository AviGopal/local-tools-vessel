// SPDX-License-Identifier: MIT
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { readRows, resolveRecords, writeRecord } from "./walk-rows"

type Row = Record<string, unknown> & { shape: string; id: string; seq: number }
const GAP_SHAPE = "gap", WRITER = "posterior-drift-detector", SKIP_META = new Set(["id", "seq", "t", "writer", "role", "by_key", "read_as_fact", "fields_omitted"]), NON_REQ_STATUS = new Set([401, 403, 408, 429])
const debitedFailure = (r: Row): boolean => {
  if (r.shape !== "failure" || r.role !== "walk") return false
  if (typeof r.blames === "string") return r.blames === "request"
  if (r.ends === "stall") return true
  if (r.kind !== undefined || r.waits_for === "person" || (typeof r.unserved === "string" && r.unserved !== "")) return false
  const st = Number(r.status); return st === 200 || (st >= 400 && st < 500 && !NON_REQ_STATUS.has(st))
}
const stripMeta = (g: Row): Record<string, unknown> => {
  const out = Object.fromEntries(Object.entries(g).filter(([k]) => !SKIP_META.has(k)))
  if (typeof out.meta === "object" && out.meta !== null && !Array.isArray(out.meta)) out.meta = Object.fromEntries(Object.entries(out.meta as Record<string, unknown>).filter(([k]) => k !== "read_as_fact" && k !== "fields_omitted"))
  return out
}
const tsFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((ent) => {
  const p = join(dir, ent.name)
  return ent.isDirectory() ? tsFiles(p) : ent.name.endsWith(".ts") && ![".test.ts", ".spec.ts", ".test-helper.ts", ".d.ts"].some((s) => ent.name.endsWith(s)) ? [p] : []
})

export const auditFleetSoundness = (vesselsGitDir: string, repos: string[]): { findings: Array<Record<string, unknown>>; scanned: Set<string> } => {
  const findings: Array<Record<string, unknown>> = [], scanned = new Set<string>()
  for (const repo of [...repos].sort()) {
    const src = join(vesselsGitDir, repo, "src"); if (!existsSync(src)) continue
    const files = tsFiles(src).map((f) => ({ rel: relative(src, f).replace(/\\/g, "/"), txt: readFileSync(f, "utf8") }))
    const total = files.reduce((n, f) => n + f.txt.split(/\r?\n/).length, 0); if (total === 0 || total > 5000) continue
    scanned.add(repo)
    for (const { rel, txt } of files) {
      const lines = txt.split(/\r?\n/); if (lines.length > 200) continue
      const ah = lines.map((ln) => ln.includes("for (") ? null : /typeof\s+([A-Za-z_$][\w$]*)\s*(?:===|!==)\s*"object"[^\n]*Object\.hasOwn\(\1\b/.exec(ln)).find((m) => m && !txt.includes(`Array.isArray(${m[1]})`))
      const pd = !ah && /\b(?:const|let)\s+\w+\s*:\s*Record<string,\s*string>\s*=\s*\{\s*\}/.test(txt) && !txt.includes("Object.create(null)")
      const nn = !ah && !pd ? `\n${txt}`.split(/\n(?=(?:export\s+)?(?:const|function|async\s+function)\s)/).filter((b) => b.trimStart().startsWith("export ")).map((b) => !b.includes("Number.isFinite") ? /typeof\s+([A-Za-z_$][\w$]*)(?:\?\.|\.)(\w+)\s*===\s*"number"\s*\?\s*\1(?:\?\.|\.)\2\s*:\s*undefined/.exec(b) : null).find(Boolean) : undefined
      const hit = ah ? { key: "array-hasown", summary: `In src/${rel}, Object.hasOwn(${ah[1]}, ...) guards typeof ${ah[1]} === "object" without !Array.isArray(${ah[1]}), accepting array index/length keys when ${ah[1]} is an array. Guard with !Array.isArray(${ah[1]}) and add a [MUST-FAIL] unit test.` }
        : pd ? { key: "proto-dict", summary: `In src/${rel}, Record<string, string> accumulator is initialized with {} instead of Object.create(null), leaking Object.prototype keys (e.g. toString/constructor) under "in" lookups. Initialize with Object.create(null) as Record<string, string> and add a [MUST-FAIL] unit test.` }
        : nn ? { key: "nan-number", summary: `In src/${rel}, exported helper accepts typeof ${nn[1]}.${nn[2]} === "number" without Number.isFinite, propagating NaN/Infinity as a valid numeric ${nn[2]}. Guard with Number.isFinite and add a [MUST-FAIL] unit test.` }
        : undefined
      if (hit) { findings.push({ shape: GAP_SHAPE, gap_id: `soundness:${repo}:${rel}`, status: "open", walkable: true, category: "code_soundness", severity: "medium", repo, rule: hit.key, summary: hit.summary, meta: { sources: [`repos/${repo}/src/${rel}`] } }); break }
    }
  }
  return { findings, scanned }
}

export const detectPosteriorDrift = (rows: Row[], windowRows = 400): { findings: Array<{ cell: string; repeats: number; open_gap: boolean }>; gaps: Array<Record<string, unknown>> } => {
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
  return { findings: hit.map((x) => ({ cell: x.cell, repeats: x.count, open_gap: true })), gaps: hit.map((x) => ({ shape: GAP_SHAPE, gap_id: `posterior-drift:${x.cell.slice(0, 64)}`, status: "open", walkable: false, category: "posterior_drift", severity: "medium", summary: `Failed selection cell "${x.cell}" repeated ${x.count}x without posterior movement`, input_refs: x.selIds.slice(-3) })) }
}

const passObsSeqByGap = (rows: Row[]): Map<string, number> => {
  const out = new Map<string, number>()
  const add = (o: Record<string, unknown>, seq: number) => { const gid = String(o.gap_id ?? ""); if (o.before === "failed" && o.after === "passed" && o.on_branch === true && o.range_is_walks === true && o.check_files_untouched === true && gid && seq > (out.get(gid) ?? -1)) out.set(gid, seq) }
  for (const r of rows) {
    if (r.role === "walk" && r.shape === "gapObservation") add(r, r.seq)
    if (r.role === "walk" && r.shape === "hop" && r.phase === "ended" && typeof r.output === "object" && r.output !== null && (r.output as Record<string, unknown>).shape === "gapObservation") add(r.output as Record<string, unknown>, r.seq)
  }
  return out
}

export const posteriorDriftCheck = async (pointer: Record<string, unknown>, deps: { write?: typeof writeRecord; vesselsGitDir?: string } = {}): Promise<Record<string, unknown>> => {
  const writeFn = deps.write ?? writeRecord
  let rows: Row[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as Row[]) : undefined, gapRows: Row[], repoRows: Row[], obsRows: Row[], head = 0
  if (rows === undefined) {
    const headRes = await resolveRecords({ head: true }); if ("error" in headRes) return { shape: "posteriorDriftReport", error: headRes.error }
    head = Number((headRes.body as { at_seq?: unknown })?.at_seq ?? 0)
    const from400 = Math.max(0, head - 400), from4k = Math.max(0, head - 4000)
    const bs = await Promise.all([readRows({ shape: "selection", after_seq: from400 }), readRows({ shape: "failure", after_seq: from400 }), readRows({ shape: GAP_SHAPE, stored: true }), readRows({ shape: "repository" }), readRows({ shape: "gapObservation", after_seq: from4k }), readRows({ shape: "hop", where: { phase: "ended" }, after_seq: from4k })])
    for (const b of bs) if (!Array.isArray(b)) return { shape: "posteriorDriftReport", error: b.error }
    rows = [...(bs[0] as Row[]), ...(bs[1] as Row[])]; gapRows = bs[2] as Row[]; repoRows = bs[3] as Row[]; obsRows = [...(bs[4] as Row[]), ...(bs[5] as Row[])]
  } else { gapRows = rows; repoRows = rows; obsRows = rows; head = rows.reduce((m, r) => Math.max(m, r.seq), 0) }
  const latestGap = new Map<string, Row>(), latestRepo = new Map<string, Row>()
  for (const g of gapRows.filter((r) => r.shape === GAP_SHAPE && typeof r.gap_id === "string" && r.gap_id !== "").sort((a, b) => a.seq - b.seq)) latestGap.set(String(g.gap_id), g)
  for (const r of repoRows.filter((x) => x.shape === "repository" && typeof x.repo === "string").sort((a, b) => a.seq - b.seq)) latestRepo.set(String(r.repo), r)
  const { findings, gaps } = detectPosteriorDrift(rows), activeDrift = new Set(gaps.map((g) => String(g.gap_id))), passObs = passObsSeqByGap(obsRows), hasSels = rows.some((r) => r.shape === "selection")
  const activeRepos = [...latestRepo.values()].filter((r) => r.retired !== true && String(r.repo) !== "" && String(r.repo) !== "super" && typeof r.branch === "string" && r.branch !== "").map((r) => String(r.repo))
  const soundness = (deps.vesselsGitDir !== undefined || Array.isArray(pointer.rows) === false) ? auditFleetSoundness(deps.vesselsGitDir ?? "/workspace/git/vessels", activeRepos) : { findings: [], scanned: new Set<string>() }
  const openSoundIds = new Set(soundness.findings.map((f) => String(f.gap_id)))
  let written = 0, closed = 0
  if (pointer.write !== false) {
    for (const [gid, g] of latestGap) {
      if (g.status !== "open") continue
      const row = g.category === "self_check" ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "self_check", closed_reason: "retired_self_check_detector" }
        : g.category === "posterior_drift" && !activeDrift.has(gid) && (hasSels || head - Number(g.seq ?? 0) >= 60) ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "posterior_drift", closed_reason: "cell_no_longer_repeating_in_window" }
        : (passObs.get(gid) ?? -1) > Number(g.seq ?? 0) ? { ...stripMeta(g), status: "closed", closed_reason: "counterfactual_gap_recheck_passed" }
        : g.category === "code_soundness" && soundness.scanned.has(String(g.repo ?? "")) && !openSoundIds.has(gid) ? { ...stripMeta(g), status: "closed", closed_reason: "soundness_check_clean_on_head" } : undefined
      if (row && await writeFn(row, WRITER, "detector")) { written++; closed++ }
    }
    for (const g of [...gaps, ...soundness.findings]) if (latestGap.get(String(g.gap_id))?.status !== "open" && await writeFn(g, WRITER, "detector")) written++
  }
  return { shape: "posteriorDriftReport", ok: true, findings, gaps_count: gaps.length, soundness_count: soundness.findings.length, closed, written }
}
