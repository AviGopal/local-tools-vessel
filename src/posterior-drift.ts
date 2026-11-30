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
const stripMeta = (g: Row): Record<string, unknown> => { const out = Object.fromEntries(Object.entries(g).filter(([k]) => !SKIP_META.has(k))); if (typeof out.meta === "object" && out.meta !== null && !Array.isArray(out.meta)) out.meta = Object.fromEntries(Object.entries(out.meta as Record<string, unknown>).filter(([k]) => k !== "read_as_fact" && k !== "fields_omitted")); return out }
const tsFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((ent) => { const p = join(dir, ent.name); return ent.isDirectory() ? tsFiles(p) : ent.name.endsWith(".ts") && ![".test.ts", ".spec.ts", ".test-helper.ts", ".d.ts"].some((s) => ent.name.endsWith(s)) ? [p] : [] })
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
      const pd = !ah && lines.some((ln) => /^\s*(?:export\s+)?(?:const|let)\b/.test(ln) && /\b\w+\s*:\s*Record<string,\s*[^\n=;]+>\s*=\s*\{\s*\}/.test(ln)) && !txt.includes("Object.create(null)")
      const expBlocks = !ah && !pd ? `\n${txt}`.split(/\n(?=(?:export\s+)?(?:const|function|async\s+function)\s)/).filter((b) => b.trimStart().startsWith("export ")) : []
      const ao = expBlocks.map((b) => { const m = /typeof\s+([A-Za-z_$][\w$]*)\s*(?:===|!==)\s*"object"/.exec(b); return m && new RegExp(`\\b${m[1]}\\s+as\\s+Record<string,`).test(b) && !b.includes(`Array.isArray(${m[1]})`) ? m : null }).find(Boolean)
      const nn = !ao ? expBlocks.map((b) => !b.includes("Number.isFinite") ? /typeof\s+([A-Za-z_$][\w$]*)(?:\?\.|\.)(\w+)\s*===\s*"number"\s*\?\s*\1(?:\?\.|\.)\2\s*:\s*undefined/.exec(b) : null).find(Boolean) : undefined
      const hit = ah ? { key: "array-hasown", summary: `In src/${rel}, Object.hasOwn(${ah[1]}, ...) guards typeof ${ah[1]} === "object" without !Array.isArray(${ah[1]}), accepting array index/length keys when ${ah[1]} is an array. Guard with !Array.isArray(${ah[1]}) and add a [MUST-FAIL] unit test.` }
        : pd ? { key: "proto-dict", summary: `In src/${rel}, Record<string, ...> accumulator is initialized with {} instead of Object.create(null), leaking Object.prototype keys (e.g. toString/constructor) under "in" lookups. Initialize with Object.create(null) as Record<string, ...> and add a [MUST-FAIL] unit test.` }
        : ao ? { key: "array-object", summary: `In src/${rel}, exported helper checks typeof ${ao[1]} against "object" and casts ${ao[1]} as Record<string, ...> without Array.isArray(${ao[1]}), accepting arrays as plain objects. Reject arrays with Array.isArray(${ao[1]}) and add a [MUST-FAIL] unit test.` }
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
  let rows: Row[] | undefined = Array.isArray(pointer.rows) ? (pointer.rows as Row[]) : undefined, gapRows: Row[], repoRows: Row[], obsRows: Row[], tplRows: Row[] = [], rhythmRows: Row[] = [], head = 0
  if (rows === undefined) {
    const headRes = await resolveRecords({ head: true }); if ("error" in headRes) return { shape: "posteriorDriftReport", error: headRes.error }
    head = Number(unwrap(headRes.body).at_seq ?? 0); const from4k = Math.max(0, head - 4000)
    const bs = await Promise.all([readRows({ shape: "selection", after_seq: from4k }), readRows({ shape: "failure", after_seq: from4k }), readRows({ shape: GAP_SHAPE, stored: true }), readRows({ shape: "repository" }), readRows({ shape: "gapObservation", after_seq: from4k }), readRows({ shape: "hop", where: { phase: "ended" }, after_seq: from4k }), readRows({ shape: "activity_template" }), readRows({ shape: "rhythm" }), readRows({ shape: "walkTreesReclaim", after_seq: from4k }), readRows({ shape: "gitLand", after_seq: from4k })])
    for (const b of bs) if (!Array.isArray(b)) return { shape: "posteriorDriftReport", error: b.error }
    rows = [...(bs[0] as Row[]), ...(bs[1] as Row[])]; gapRows = bs[2] as Row[]; repoRows = bs[3] as Row[]; obsRows = [...(bs[4] as Row[]), ...(bs[5] as Row[]), ...(bs[8] as Row[]), ...(bs[9] as Row[])]; tplRows = bs[6] as Row[]; rhythmRows = bs[7] as Row[]
  } else { gapRows = rows; repoRows = rows; obsRows = rows; tplRows = rows.filter((r) => r.shape === "activity_template"); rhythmRows = rows.filter((r) => r.shape === "rhythm"); head = rows.reduce((m, r) => Math.max(m, r.seq), 0) }
  const latestGap = new Map<string, Row>(), latestOpen = new Map<string, Row>(), latestRepo = new Map<string, Row>()
  for (const g of gapRows.filter((r) => r.shape === GAP_SHAPE && typeof r.gap_id === "string" && r.gap_id !== "").sort((a, b) => a.seq - b.seq)) { latestGap.set(String(g.gap_id), g); if (g.status === "open") latestOpen.set(String(g.gap_id), g) }
  for (const r of repoRows.filter((x) => x.shape === "repository" && typeof x.repo === "string").sort((a, b) => a.seq - b.seq)) latestRepo.set(String(r.repo), r)
  const { findings, gaps } = detectPosteriorDrift(rows), activeDrift = new Set(gaps.map((g) => String(g.gap_id))), passObs = passObsSeqByGap(obsRows), hasSels = rows.some((r) => r.shape === "selection")
  const activeRepos = [...latestRepo.values()].filter((r) => r.retired !== true && String(r.repo) !== "" && String(r.repo) !== "super" && typeof r.branch === "string" && r.branch !== "").map((r) => String(r.repo))
  const soundness = (deps.vesselsGitDir !== undefined || !Array.isArray(pointer.rows)) ? auditFleetSoundness(deps.vesselsGitDir ?? "/workspace/git/vessels", activeRepos) : { findings: [], scanned: new Set<string>() }
  const openSoundIds = new Set(soundness.findings.map((f) => String(f.gap_id)))
  const wtScan = (deps.walkTreesDir !== undefined || !Array.isArray(pointer.rows)) ? scanWalkTrees(deps.walkTreesDir ?? "/workspace/git/walk-trees") : undefined
  const opFindings: Array<Record<string, unknown>> = []
  if (wtScan) for (const [pfx, cnt] of [...wtScan.byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))) if (cnt > 25) opFindings.push({ shape: GAP_SHAPE, gap_id: `maintenance:walk-trees:${pfx}`, status: "open", walkable: true, category: "operational_maintenance", severity: "medium", goal_vector: { walkTreesReclaim: 1, posteriorDriftReport: 0.8 }, summary: `/workspace/git/walk-trees holds ${cnt} scratch clones for ${pfx} (> 25 threshold). Reclaim closed scratch clones with walk_trees_reclaim ({ prune_closed: true }) and verify clearance with posterior_drift_check (e.g. a 2-step request.calls [walk_trees_reclaim, posterior_drift_check]).` })
  const latestRhythm = new Map<string, Row>()
  for (const r of rhythmRows.filter((x) => x.role === "owner" && typeof x.template === "string").sort((a, b) => a.seq - b.seq)) latestRhythm.set(String(r.template), r)
  const scheduledTpls = new Set([...latestRhythm.entries()].filter(([, r]) => r.retired !== true).map(([k]) => k))
  const gradFindings: Array<Record<string, unknown>> = []
  const earnedTpls = tplRows.filter((t) => (t.role === "walk" || t.role === "described") && t.retired !== true && !scheduledTpls.has(t.id))
  if (earnedTpls.length > 0) {
    let posts: Array<{ n?: number; alpha?: number; beta?: number; from?: string }> | undefined
    if (!Array.isArray(pointer.rows)) {
      const pRes = await resolveRecords({ type: "posterior", as_of_seq: head, cells: earnedTpls.map((t) => `run/${t.id}`) })
      const pBody = "error" in pRes ? undefined : unwrap(pRes.body)
      if (Array.isArray(pBody?.posts)) posts = pBody.posts as Array<{ n?: number; alpha?: number; beta?: number; from?: string }>
    }
    earnedTpls.forEach((tpl, i) => {
      const st = (tpl.own_stats as { n?: number; alpha?: number; beta?: number; from?: string } | undefined) ?? posts?.[i]
      if (!st || st.from === "kind" || st.from === "none") return
      const a = Number(st.alpha ?? 1), b = Number(st.beta ?? 1), n = typeof st.n === "number" ? Number(st.n) : Math.max(0, a + b - 2)
      if (n >= 8 && a / (a + b) >= 0.85) gradFindings.push({ shape: GAP_SHAPE, gap_id: `graduation:${tpl.id.slice(0, 16)}`, status: "open", walkable: true, category: "resolver_graduation", severity: "low", repo: "local-tools-vessel", template_ref: tpl.id, summary: `Compiled activity_template ${tpl.id} reached n=${n.toFixed(0)} and mean=${(a / (a + b)).toFixed(2)} (>= 0.85); graduate into a deterministic local-tools-vessel resolver.` })
    })
  }
  const lastLandSeq = obsRows.filter((r) => hopHas(r, "gitLand")).reduce((m, r) => Math.max(m, Number(r.seq ?? 0)), -1)
  const landSeqByRoot = new Map<string, number>()
  for (const r of obsRows) if (r.shape === "gitLand") for (const ref of [r.input_refs].flat().map(String)) if (Number(r.seq ?? 0) > (landSeqByRoot.get(ref) ?? -1)) landSeqByRoot.set(ref, Number(r.seq ?? 0))
  const reclaimSels = new Set(obsRows.filter((r) => hopHas(r, "walkTreesReclaim")).map((r) => String(r.selection_ref)))
  const opVerified = new Set(obsRows.filter((r) => r.shape === "gapObservation" && r.role === "detector" && r.operational_verified === true && r.after === "passed").map((r) => `${String(r.gap_id)}|${String([r.input_refs].flat()[0] ?? "")}`))
  const failedSels = new Set(rows.filter(debitedFailure).map((r) => String(r.selection_ref)))
  const stalledRoots = new Set(rows.filter((r) => r.shape === "failure" && r.ends === "stall" && typeof r.root === "string").map((r) => String(r.root)))
  let written = 0, closed = 0
  if (pointer.write !== false) {
    for (const [gid, g] of latestGap) {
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
      const row = g.category === "self_check" ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "self_check", closed_reason: "retired_self_check_detector" }
        : g.category === "posterior_drift" && !activeDrift.has(gid) && (hasSels || head - Number(g.seq ?? 0) >= 60) ? { shape: GAP_SHAPE, gap_id: g.gap_id, status: "closed", walkable: false, category: "posterior_drift", closed_reason: "cell_no_longer_repeating_in_window" }
        : gid === "pull-sync-walk-trees-unreclaimed" && wtScan !== undefined && wtScan.total <= 50 ? { ...stripMeta(g), status: "closed", closed_reason: "walk_trees_reclaimed_below_threshold" }
        : (passObs.get(gid) ?? -1) > Number(g.seq ?? 0) ? { ...stripMeta(g), status: "closed", closed_reason: "counterfactual_gap_recheck_passed" }
        : g.category === "code_soundness" && openSoundIds.has(gid) && stalledRoots.has(g.id) ? { ...stripMeta(g), status: "closed", closed_reason: "stalled_episode_reset" }
        : g.category === "code_soundness" && soundness.scanned.has(String(g.repo ?? "")) && !openSoundIds.has(gid) && (lastLandSeq < 0 || head - lastLandSeq >= 80) && !((landSeqByRoot.get(g.id) ?? -1) > Number(g.seq ?? 0) && head - (landSeqByRoot.get(g.id) ?? 0) < 600) ? { ...stripMeta(g), status: "closed", closed_reason: "soundness_check_clean_on_head" } : undefined
      if (row && await writeFn(row, WRITER, "detector")) { written++; closed++; if (row.closed_reason === "stalled_episode_reset") latestGap.set(gid, row as unknown as Row) }
    }
    for (const g of [...gaps, ...soundness.findings, ...opFindings, ...gradFindings]) if (latestGap.get(String(g.gap_id))?.status !== "open" && await writeFn(g, WRITER, "detector")) written++
  }
  return { shape: "posteriorDriftReport", ok: true, findings, gaps_count: gaps.length, soundness_count: soundness.findings.length, operational_count: opFindings.length, graduation_count: gradFindings.length, closed, written }
}
