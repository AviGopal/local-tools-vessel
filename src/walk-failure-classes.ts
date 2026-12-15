// SPDX-License-Identifier: MIT
// Groups walk failures into normalized structural classes from row fields & redacted tool bodies.

export type Row = { id: string; seq: number; shape: string; role?: string; [k: string]: unknown }
export const STALL = "stall"
export const UNUSED = "unused"
export const useOf = (s: Row): unknown => (s.use as { r?: unknown } | undefined)?.r
export type ClassKey = string
export type Klass = { key: ClassKey; tool: string; class?: string; kind?: string; refused?: string; blames?: string; waits_for?: string; vessel_id?: string; unserved?: string;
  status_band: string; signature: string; example: string; failures: string[]; roots: string[]; first_seq: number; last_seq: number; infra: boolean }
const blamesOf = (f: Row): string => typeof f.blames === "string" ? f.blames : "unstamped"
const band = (s: unknown): string => typeof s === "number" ? (s >= 500 ? "5xx" : s >= 400 ? "4xx" : s === 200 ? "200" : String(s)) : "none"

// Replaces each known value with its field name, longest values first.
export const signatureOf = (body: string, known: Array<[string, string]>): string => {
  let out = body
  for (const [name, value] of [...known].filter(([, v]) => v.length >= 3).sort((a, b) => b[1].length - a[1].length)) {
    out = out.split(value).join(`<${name}>`)
  }
  return out
}

const flatArgs = (args: unknown, prefix = ""): Array<[string, string]> => {
  if (typeof args !== "object" || args === null) return []
  return Object.entries(args as Record<string, unknown>).flatMap(([k, v]) => typeof v === "string" ? [[prefix + k, v] as [string, string]]
    : typeof v === "number" ? [[prefix + k, String(v)] as [string, string]] : flatArgs(v, `${prefix}${k}.`))
}

/** Groups walk failures into normalized structural classes; excludes each gap's own repair roots (`ownRoots`). */
export const classesOf = (pool: Row[], ownRoots: Map<ClassKey, ReadonlySet<string>> = new Map(), unusedAfter = -1): Klass[] => {
  const started = new Map(pool.filter((r) => r.shape === "hop" && r.role === "walk" && r.phase === "started").map((h) => [String(h.call_id), h]))
  const sels = new Map(pool.filter((r) => r.shape === "selection").map((s) => [s.id, s]))
  const byId = new Map(pool.map((r) => [r.id, r]))
  const out = new Map<ClassKey, Klass>()
  for (const f of pool.filter((r) => r.shape === "failure" && r.role === "walk" && (typeof r.call_id === "string" || r.kind === STALL)).sort((a, b) => a.seq - b.seq)) {
    if (f.kind === STALL) {
      const key = new Bun.CryptoHasher("sha256").update(JSON.stringify([STALL, STALL])).digest("hex").slice(0, 24)
      const root = typeof f.root === "string" && f.root !== "" ? f.root : "move:stall"
      if (ownRoots.get(key)?.has(root) === true) continue
      const k = out.get(key) ?? { key, tool: STALL, kind: STALL, status_band: band(f.status), signature: "", example: "",
        failures: [], roots: [], first_seq: f.seq, last_seq: f.seq, infra: false }
      k.failures.push(f.id)
      if (!k.roots.includes(root)) k.roots.push(root)
      k.last_seq = f.seq
      out.set(key, k)
      continue
    }
    const h = started.get(String(f.call_id))
    const sel = sels.get(String(f.selection_ref))
    const tool = h !== undefined ? String(h.pointer_type) : String(sel?.a ?? "unknown")
    const sent = h?.args !== undefined ? h.args : byId.get(String(sel?.from ?? ""))?.pointer
    const known: Array<[string, string]> = [
      ...flatArgs(sent),
      ["call_id", String(f.call_id)], ["selection_ref", String(f.selection_ref)],
      ...[f.input_refs].flat().filter((x) => typeof x === "string").map((x, i) => [`input_ref.${i}`, String(x)] as [string, string]),
    const raw = typeof f.body === "string" ? f.body : JSON.stringify(f.body ?? "")
    let body = raw
    try {
      const p = JSON.parse(raw) as { failure?: { body?: unknown } }
      if (typeof p?.failure?.body === "string") body = p.failure.body
    } catch { /* not a JSON envelope: class the raw body as before */ }
    const body = typeof f.body === "string" ? f.body : JSON.stringify(f.body ?? "")
    const produce = String(sel?.a ?? "").startsWith("produce/") || h?.kind === "produce"
    const named = !produce && typeof f.class === "string" && f.class !== "" ? f.class : undefined
    const signature = produce || named !== undefined ? "" : signatureOf(body, known)
    const example = produce ? "" : body.slice(0, 500)
    const fields = { kind: f.kind, refused: f.refused, blames: blamesOf(f), waits_for: f.waits_for } as Record<string, unknown>
    const s = (k: string) => typeof fields[k] === "string" ? String(fields[k]) : undefined
    const key = new Bun.CryptoHasher("sha256").update(JSON.stringify(named !== undefined
      ? [tool, named, s("kind"), s("refused"), s("blames"), s("waits_for"), band(f.status)]
      : [tool, s("kind"), s("refused"), s("blames"), s("waits_for"), band(f.status), signature])).digest("hex").slice(0, 24)
    const root = typeof sel?.root === "string" && sel.root !== "" ? sel.root : `move:${String(sel?.a ?? tool)}`
    if (ownRoots.get(key)?.has(root) === true) continue
    const unserved = typeof f.unserved === "string" && f.unserved !== "" ? f.unserved : undefined, vessel = typeof sel?.vessel_id === "string" && sel.vessel_id !== "" ? sel.vessel_id : undefined
    const unserved200 = f.status === 200 && f.waits_for === undefined && unserved !== undefined
    const isTransientWireStatus = (st: unknown): boolean => st === undefined || st === 0 || st === 408 || st === 429 || st === 502 || st === 503 || st === 504
    const k = out.get(key) ?? { key, tool, ...(named !== undefined ? { class: named } : {}), ...(vessel !== undefined ? { vessel_id: vessel } : {}), ...(unserved !== undefined ? { unserved } : {}), kind: s("kind"), refused: s("refused"), blames: s("blames"), waits_for: s("waits_for"), status_band: band(f.status),
      signature, example, failures: [], roots: [], first_seq: f.seq, last_seq: f.seq, infra: blamesOf(f) === "callee" && !unserved200 && (f.waits_for !== undefined || isTransientWireStatus(f.status)) }
    if (k.vessel_id === undefined && vessel !== undefined) k.vessel_id = vessel
    if (k.unserved === undefined && unserved !== undefined) k.unserved = unserved
    k.failures.push(f.id); if (root !== "" && !k.roots.includes(root)) k.roots.push(root); k.last_seq = f.seq; k.example = example; out.set(key, k)
  }
  for (const s of pool.filter((r) => r.shape === "selection" && r.seq > unusedAfter && useOf(r) === 0).sort((a, b) => a.seq - b.seq)) {
    const tool = String(s.a ?? "unknown")
    if (tool === "run/ephemeral" || tool.startsWith("produce/")) continue
    const key = new Bun.CryptoHasher("sha256").update(JSON.stringify([UNUSED, tool])).digest("hex").slice(0, 24)
    const root = typeof s.root === "string" && s.root !== "" ? s.root : `move:${tool}`
    if (ownRoots.get(key)?.has(root) === true) continue
    const k = out.get(key) ?? { key, tool, kind: UNUSED, status_band: "none", signature: "", example: "",
      failures: [], roots: [], first_seq: s.seq, last_seq: s.seq, infra: false }
    k.failures.push(s.id)
    if (!k.roots.includes(root)) k.roots.push(root)
    k.last_seq = s.seq
    out.set(key, k)
  }
  return [...out.values()].sort((a, b) => b.failures.length - a.failures.length)
}
