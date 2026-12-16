// SPDX-License-Identifier: MIT
import { STALL, UNUSED, classesOf, useOf, type Klass, type Row } from "./walk-failure-classes";
import { cutInWindow } from "./infra-window";
import { resolveRecords, writeRecord } from "./walk-rows";

export const WRITER = "walk-failure-detector";
const ROLE = "detector";
const GAP_PREFIX = "walk-failure:";
const RULE_TARGET = "walk_failure";
const EVIDENCE = 10;

type Rule = { min_count: number; min_roots: number; window_rows: number; quiet_rows: number; write: boolean };
export type Filed = { gap_id: string; class: string; tool: string; count: number; roots: number; walkable: boolean;
  action: "opened" | "updated" | "reopened" | "closed" | "unchanged" | "below" | "quiet_unexercised" };
export type Report = { shape: "walkFailureReport"; head: number; window_from: number; rule: Rule; write: boolean;
  failures: number; classes: Filed[]; written: number } | { error: string };

const read = async (pointer: Record<string, unknown>): Promise<Row[] | { error: string }> => {
  const r = await resolveRecords(pointer);
  if ("error" in r) return { error: r.error };
  const rows = Array.isArray(r.body) ? r.body : (r.body as { content?: unknown })?.content;
  return Array.isArray(rows) ? (rows as Row[]) : { error: `records answered no list (${String(pointer.shape)})` };
};

const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const ruleOf = (rows: Row[]): Rule | { error: string } => {
  const r = rows.filter((x) => x.role === "owner" && x.target === RULE_TARGET).sort((a, b) => a.seq - b.seq).at(-1);
  if (r === undefined) return { error: `no owner failure_rule row for ${RULE_TARGET}: nothing to decide by` };
  const v = { min_count: num(r.min_count), min_roots: num(r.min_roots), window_rows: num(r.window_rows), quiet_rows: num(r.quiet_rows) };
  const missing = Object.entries(v).filter(([, x]) => x === undefined).map(([k]) => k);
  if (missing.length > 0) return { error: `the failure_rule row ${r.id} lacks ${missing.join(", ")}` };
  return { ...(v as Omit<Rule, "write">), write: r.write === true };
};

const writeGap = (row: Record<string, unknown>): Promise<boolean> => writeRecord({ shape: "gap", ...row }, WRITER, ROLE);

const exercised = (pool: Row[], k: Klass, after: number): boolean => {
  if (k.tool === STALL) return true
  if (k.kind === UNUSED) return pool.some((r) => r.seq > after && r.shape === "selection" && String(r.a) === k.tool &&
    (useOf(r) === 1 || (useOf(r) === undefined && pool.filter((x) => x.shape === "selection" && x.seq > r.seq).length >= 6)));
  const failed = new Set(pool.filter((r) => r.shape === "failure" && r.role === "walk").flatMap((f) => [String(f.call_id), String(f.selection_ref)]));
  return pool.some((r) => r.seq > after && r.role === "walk" && (
    (r.shape === "hop" && r.phase === "started" && String(r.pointer_type) === k.tool && !failed.has(String(r.call_id))) ||
    (r.shape === "selection" && String(r.a) === k.tool && !failed.has(r.id))));
};

export const detect = async (): Promise<Report> => {
  const head = await resolveRecords({ head: true });
  if ("error" in head) return { error: `the store's head could not be read: ${head.error}` };
  const at = num((head.body as { at_seq?: unknown } | undefined)?.at_seq);
  if (at === undefined) return { error: "records answered no head (record_read head: true)" };
  const rules = await read({ shape: "failure_rule" });
  if (!Array.isArray(rules)) return rules;
  const rule = ruleOf(rules);
  if ("error" in rule) return rule;
  const from = Math.max(0, at - Math.max(rule.window_rows, rule.quiet_rows));
  const parts = await Promise.all(["failure", "selection", "hop"].map((shape) => read({ shape, after_seq: from })));
  const bad = parts.find((p) => !Array.isArray(p)) as { error: string } | undefined;
  if (bad !== undefined) return bad;
  const windows = await read({ shape: "infra_window" });
  if (!Array.isArray(windows)) return windows;
  const cut = cutInWindow(windows), asRead = (parts as Row[][]).flat(), pool = asRead.filter((r) => !cut(r));
  const latestInfraSeqByRepo = new Map<string, number>();
  for (const w of windows) {
    if (w.role !== "owner" || w.retracted === true || w.retired === true) continue;
    const repos = [
      ...[w.installed ?? []].flat().map((x) => (typeof x === "object" && x !== null ? String((x as { repo?: unknown }).repo ?? "") : "")),
      ...[w.repos ?? []].flat().map(String),
    ].filter(Boolean);
    for (const rp of repos) {
      if (w.seq > (latestInfraSeqByRepo.get(rp) ?? 0)) latestInfraSeqByRepo.set(rp, w.seq);
    }
  }
  const fromIds = [...new Set(pool.filter((r) => r.shape === "selection" && typeof r.from === "string").map((r) => String(r.from)))];
  const asked = fromIds.length === 0 ? [] : await read({ ids: fromIds });
  if (!Array.isArray(asked)) return asked;
  const [gaps, cwRows, capObs, shapeServed, schemaRows, repoRows] = await Promise.all([read({ shape: "gap" }), read({ shape: "change_wanted" }), read({ shape: "capabilityObservation" }), read({ shape: "shape_served" }), read({ shape: "shape_schema" }), read({ shape: "repository" })]);
  if (!Array.isArray(gaps)) return gaps;
  if (!Array.isArray(cwRows)) return cwRows;
  const repoByVessel = new Map<string, string>();
  const ownerRepos = new Set<string>();
  for (const r of (Array.isArray(repoRows) ? repoRows : []).filter((x) => x.role === "owner" && x.retired !== true && typeof x.repo === "string" && x.repo !== "").sort((a, b) => a.seq - b.seq)) {
    const repoName = String(r.repo);
    ownerRepos.add(repoName);
    repoByVessel.set(repoName, repoName);
    if (Array.isArray(r.units)) {
      for (const u of r.units) {
        const clean = String(u).replace(/\.service$/, "").replace(/^substrate-/, "");
        if (clean) repoByVessel.set(clean, repoName);
      }
    }
  }
  const servedRows = [...(Array.isArray(capObs) ? capObs : []), ...(Array.isArray(shapeServed) ? shapeServed : [])];
  const SYNTH_BENCH_RE = /^(?:wh|z)_[0-9a-f]{8}_/;
  const latestSchemas = new Map<string, Row>();
  for (const s of (Array.isArray(schemaRows) ? schemaRows : []).filter((x) => typeof x.target === "string" && x.target !== "").sort((a, b) => a.seq - b.seq)) {
    latestSchemas.set(`${String(s.target)}|${String(s.variant ?? "")}`, s);
  }
  const retiredTargets = new Set([...latestSchemas.values()].filter((s) => s.retired === true).map((s) => String(s.target)));
  const isRetiredMove = (tool: string): boolean => {
    const clean = tool.replace(/^(?:call|produce|run)\//, "").split("/")[0] ?? tool;
    return SYNTH_BENCH_RE.test(clean) || retiredTargets.has(clean);
  };
  const latestByGapId = new Map<string, Row>();
  for (const g of [...gaps].sort((a, b) => a.seq - b.seq)) if (typeof g.gap_id === "string" && g.gap_id !== "") latestByGapId.set(g.gap_id, g);
  const openRootIds = new Set([...latestByGapId.values()].filter((g) => g.status === "open" && typeof g.id === "string").map((g) => String(g.id)));
  const mine = gaps.filter((g) => g.role === ROLE && String(g.gap_id ?? "").startsWith(GAP_PREFIX)).sort((a, b) => a.seq - b.seq);
  const latest = new Map<string, Row>(), rootsOf = new Map<string, Set<string>>(), episodeIdsOf = new Map<string, Set<string>>();
  for (const g of mine) {
    const id = String(g.gap_id); latest.set(id, g)
    rootsOf.set(id.slice(GAP_PREFIX.length), (rootsOf.get(id.slice(GAP_PREFIX.length)) ?? new Set()).add(g.id))
    if (g.status === "open") episodeIdsOf.set(id, (episodeIdsOf.get(id) ?? new Set<string>()).add(g.id)); else episodeIdsOf.delete(id)
  }
  const selsById = new Map(asRead.filter((r) => r.shape === "selection").map((r) => [r.id, r]));
  const citesAny = (r: Row, ep: ReadonlySet<string>): boolean =>
    (typeof r.root === "string" && ep.has(r.root)) || [r.input_refs].flat().map(String).some((id) => ep.has(id));
  const activeRepair = (gap_id: string): boolean => {
    const ep = episodeIdsOf.get(gap_id);
    if (ep === undefined || ep.size === 0) return false;
    const latestCw = cwRows.filter((r) => citesAny(r, ep)).sort((a, b) => a.seq - b.seq).at(-1);
    if (latestCw === undefined || latestCw.wanted !== true) return false;
    const cwSeq = Number(latestCw.seq), epSelIds = new Set(asRead.filter((r) => r.shape === "selection" && citesAny(r, ep)).map((r) => r.id));
    if (asRead.some((r) => r.shape === "failure" && r.role === "walk" && (r.kind === STALL || r.ends === STALL) && r.seq > cwSeq &&
      (citesAny(r, ep) || epSelIds.has(String(r.selection_ref ?? "")) || ep.has(String(selsById.get(String(r.selection_ref ?? ""))?.root ?? ""))))) return false;
    let lastActivitySeq = cwSeq;
    for (const r of asRead) if ((r.shape === "selection" && epSelIds.has(r.id)) || (r.shape === "hop" && (epSelIds.has(String(r.selection_ref ?? "")) || citesAny(r, ep)))) if (r.seq > lastActivitySeq) lastActivitySeq = r.seq
    return at - lastActivitySeq < rule.quiet_rows;
  };
  const windowFrom = Math.max(0, at - rule.window_rows);
  const recent = classesOf([...pool, ...asked].filter((r) => r.shape !== "failure" || r.seq > windowFrom), rootsOf, windowFrom);
  const all = new Map(classesOf([...pool, ...asked], rootsOf).map((k) => [k.key, k]));
  const out: Filed[] = [];
  let written = 0;
  const put = async (row: Record<string, unknown>) => { if (rule.write && await writeGap(row)) written++; };
  const seen = new Set<string>();
  for (const k of recent) {
    const gap_id = GAP_PREFIX + k.key;
    if (isRetiredMove(k.tool)) continue;
    if (at - k.last_seq >= rule.quiet_rows && latest.get(gap_id)?.status === "open" && !activeRepair(gap_id)) continue;
    seen.add(gap_id);
    const prev = latest.get(gap_id), due = k.failures.length >= rule.min_count && k.roots.length >= rule.min_roots;
    const filed: Filed = { gap_id, class: k.key, tool: k.tool, count: k.failures.length, roots: k.roots.length, walkable: !k.infra, action: "below" };
    if (prev !== undefined && prev.status !== "open" && k.last_seq <= prev.seq && !(k.unserved !== undefined && !k.infra && (activeRepair(gap_id) || k.roots.some((r) => openRootIds.has(r))))) { out.push({ ...filed, action: "unchanged" }); continue; }
    if (!due && (prev === undefined || prev.status !== "open")) { out.push(filed); continue; }
    const resolvedRepo = !k.infra
      ? (k.tool === STALL ? (ownerRepos.size === 0 || ownerRepos.has("walk-vessel") ? "walk-vessel" : undefined)
        : (k.vessel_id ? repoByVessel.get(k.vessel_id.split("@")[0]!) : undefined))
      : undefined;
    const infraSeq = resolvedRepo ? (latestInfraSeqByRepo.get(resolvedRepo) ?? 0) : 0;
    const postDeployRecurred = prev !== undefined && infraSeq > Number(prev.seq ?? 0) && k.last_seq > infraSeq;
    const reopened = Number(prev?.reopened ?? 0) + (prev !== undefined && (prev.status !== "open" || postDeployRecurred) ? 1 : 0);
    const row = { gap_id, status: "open", category: "walk_failure", walkable: !k.infra, ...(resolvedRepo ? { repo: resolvedRepo } : {}), ...(postDeployRecurred ? { post_deploy_falsified: true } : {}), tool: k.tool, ...(k.class !== undefined ? { class: k.class } : {}), ...(k.vessel_id !== undefined ? { vessel_id: k.vessel_id } : {}), ...(k.unserved !== undefined ? { unserved: k.unserved } : {}), kind: k.kind, refused: k.refused,
      blames: k.blames, waits_for: k.waits_for, status_band: k.status_band, signature: k.signature.slice(0, 500), example: k.example,
      count: k.failures.length, root_count: k.roots.length, roots: k.roots.slice(-EVIDENCE), evidence: k.failures.slice(-EVIDENCE),
      first_seq: k.first_seq, last_seq: k.last_seq, reopened, window_rows: rule.window_rows, head: at }
    const same = !postDeployRecurred && prev !== undefined && prev.status === "open" && prev.walkable === row.walkable && prev.class === row.class && prev.vessel_id === row.vessel_id && prev.unserved === row.unserved;
    filed.action = same ? "unchanged" : prev === undefined ? "opened" : (prev.status !== "open" || postDeployRecurred) ? "reopened" : "updated";
    if (!same) await put(row);
    out.push(filed);
  }
  const stripMeta = (g: Row): Record<string, unknown> =>
    Object.fromEntries(Object.entries(g).filter(([f]) => !["id", "seq", "t", "writer", "role", "by_key", "closed_reason"].includes(f)));
  for (const [gap_id, g] of latest) {
    if (seen.has(gap_id)) continue;
    const key = gap_id.slice(GAP_PREFIX.length), k = all.get(key), last = Number(k?.last_seq ?? g.last_seq ?? 0);
    const isWalkableCap = typeof g.unserved === "string" && g.unserved !== "" && g.walkable !== false;
    const capServed = isWalkableCap && servedRows.some((r) => r.role === "detector" && r.served === g.unserved && r.seq > last);
    const hasBlockedOpenRoot = isWalkableCap && !capServed && Array.isArray(g.roots) && g.roots.some((rid) => openRootIds.has(String(rid)));
    if (g.status !== "open") {
      if (hasBlockedOpenRoot) {
        const reopened = Number(g.reopened ?? 0) + 1;
        await put({ ...stripMeta(g), status: "open", reopened, head: at });
        out.push({ gap_id, class: key, tool: String(g.tool), count: Number(g.count ?? 0), roots: Number(g.root_count ?? 0), walkable: true, action: "reopened" });
      }
      continue;
    }
    const filed: Filed = { gap_id, class: key, tool: String(g.tool), count: Number(g.count ?? 0), roots: Number(g.root_count ?? 0), walkable: g.walkable !== false, action: "unchanged" };
    if (isRetiredMove(String(g.tool ?? "")) || (typeof g.unserved === "string" && isRetiredMove(g.unserved))) {
      filed.action = "closed";
      await put({ ...stripMeta(g), status: "closed", walkable: false, closed_reason: "tool_retired", head: at });
      out.push(filed);
      continue;
    }
    if (isWalkableCap) {
      if (capServed) {
        filed.action = "closed";
        await put({ ...stripMeta(g), status: "closed", closed_reason: `capability ${String(g.unserved)} verified served by detector`, head: at });
      } else {
        filed.action = "quiet_unexercised";
      }
      out.push(filed);
      continue;
    }
    if (at - last >= rule.quiet_rows && !activeRepair(gap_id)) {
      const tool = { kind: g.kind, ...(k ?? {}), tool: String(g.tool) } as Klass;
      if (exercised(asRead, tool, last)) {
        filed.action = "closed";
        await put({ ...stripMeta(g), status: "closed", closed_reason: `no failure of this class for ${at - last} rows, and its tool was called since without it`, head: at });
      } else if (at - last >= rule.quiet_rows * 10) {
        filed.action = "closed";
        await put({ ...stripMeta(g), status: "closed", walkable: false, closed_reason: `no failure of this class for ${at - last} rows (>= 10x quiet_rows, abandoned)`, head: at });
      } else filed.action = "quiet_unexercised";
    }
    out.push(filed);
  }
  return { shape: "walkFailureReport", head: at, window_from: windowFrom, rule, write: rule.write, failures: pool.filter((r) => r.shape === "failure").length, classes: out, written };
};
