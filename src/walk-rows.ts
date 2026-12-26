// Walk change-clone and row queries read from records via discovery under METABOB_API_KEY.
export type Made = { cwd: string; repo: string; branch: string; base: string; super_base: string; origin_url: string };
export type Row = { id: string; shape?: string; role?: string; pointer_type?: string; phase?: string; output?: Record<string, unknown>; [k: string]: unknown };
export type Query = { shape?: string; where?: Record<string, unknown>; ids?: string[]; call_ids?: string[]; refs_to?: string; after_seq?: number; has?: string; limit?: number; stored?: boolean };
export type RecordsErr = { error: string; transient?: true };

export const writeRecord = async (row: Record<string, unknown>, writer: string, role: string): Promise<boolean> => {
  const discovery = process.env.DISCOVERY_ENDPOINT?.trim();
  if (!discovery) return false;
  const key = process.env.METABOB_API_KEY ?? "";
  try {
    const r = await fetch(new URL("/resolve", discovery).href, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `ApiKey ${key}` } : {}) },
      body: JSON.stringify({ pointer: { type: "record_write", row: { input_refs: [], ...row }, writer, role } }),
      signal: AbortSignal.timeout(15_000),
    });
    const out = (await r.json().catch(() => undefined)) as { role?: unknown } | undefined;
    return r.ok && out?.role === role;
  } catch { return false; }
};

export const resolveRecords = async (pointer: Record<string, unknown>): Promise<{ ok: true; body: unknown } | RecordsErr> => {
  const discovery = process.env.DISCOVERY_ENDPOINT?.trim();
  if (!discovery) return { error: "no discovery endpoint is configured: the walk's rows cannot be read" };
  const key = process.env.METABOB_API_KEY ?? "";
  try {
    const r = await fetch(new URL("/resolve", discovery).href, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `ApiKey ${key}` } : {}) },
      body: JSON.stringify({ pointer: { type: "record_read", ...pointer } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { error: `records answered ${r.status}`, ...(r.status >= 500 || r.status === 408 || r.status === 429 ? { transient: true as const } : {}) };
    return { ok: true, body: (await r.json()) as unknown };
  } catch (e) {
    return { error: `records could not be read: ${(e as Error).name}`, transient: true };
  }
};

export const readRows = async (q: Query): Promise<Row[] | RecordsErr> => {
  const r = await resolveRecords(q);
  if ("error" in r) return { error: `${r.error} (${q.shape ?? "the"} rows)`, ...(r.transient ? { transient: true as const } : {}) };
  const rows = Array.isArray(r.body) ? r.body : (r.body as { content?: unknown })?.content;
  return Array.isArray(rows) ? (rows as Row[]) : { error: `records answered no list for ${q.shape ?? "the"} rows` };
};

export async function endedCalls(pointerType: string): Promise<Row[] | RecordsErr> {
  const started = await readRows({ shape: "hop", where: { pointer_type: pointerType, phase: "started" } });
  if (!Array.isArray(started)) return started;
  const calls = new Set(started.filter((h) => h.role === "walk").map((h) => String(h.call_id)));
  const [byCalls, byType] = await Promise.all([
    calls.size > 0 ? readRows({ shape: "hop", where: { phase: "ended" }, call_ids: [...calls] }) : Promise.resolve([] as Row[]),
    readRows({ shape: "hop", where: { pointer_type: pointerType, phase: "ended" } }),
  ]);
  if (!Array.isArray(byCalls)) return byCalls;
  if (!Array.isArray(byType)) return byType;
  return [
    ...byCalls.filter((h) => h.role === "walk" && h.pointer_type === undefined && calls.has(String(h.call_id))),
    ...byType.filter((h) => h.role === "walk" && h.pointer_type === pointerType),
  ];
}

export async function madeClone(cwd: string): Promise<Made | RecordsErr> {
  const [made, moves] = await Promise.all([endedCalls("git_worktree"), readRows({ shape: "gitWorktree", where: { cwd } })]);
  if (!Array.isArray(made)) return made;
  if (!Array.isArray(moves)) return moves;
  const moved = moves.filter((r) => r.role === "walk" && r.cwd === cwd).map((r): Row => ({ ...r, output: r as Record<string, unknown> }));
  const mine = [...made.filter((r) => r.role === "walk" && r.output?.cwd === cwd), ...moved].sort((a, b) => Number(a.seq) - Number(b.seq));
  if (mine.length === 0) return { error: `no walk row records a clone made at ${cwd}: a commit or landing needs one` };
  const carrying = (k: string) => mine.filter((r) => typeof r.output?.[k] === "string" && r.output[k] !== "");
  const same = (k: string) => new Set(carrying(k).map((r) => String(r.output?.[k]))).size <= 1;
  if (!["repo", "branch", "origin_url", "base"].every(same)) {
    return { error: `${mine.length} walk rows record different clones made at ${cwd}: a commit or landing needs one` };
  }
  const landed = await endedCalls("git_land");
  if (!Array.isArray(landed)) return landed;
  if (landed.some((r) => r.role === "walk" && r.output?.cwd === cwd)) return { error: `the clone at ${cwd} has already landed` };
  const s = (k: string) => String(carrying(k).at(-1)?.output?.[k] ?? "");
  if (!s("base") || !s("super_base") || !s("repo") || !s("branch") || !s("origin_url")) {
    return { error: `the rows for ${cwd} lack its base, repo, branch or origin` };
  }
  return { cwd, repo: s("repo"), branch: s("branch"), base: s("base"), super_base: s("super_base"), origin_url: s("origin_url") };
}

/**
 * The walk's calls of the named shapes, and every call still in flight whatever its shape, each with the root it worked
 * for, whether that root is open, and how it stands (started, ended with its output, or failed), for each walk (by its
 * arm rows): records' calls read, which carries no selection, so its size grows with the calls, not with what the
 * selections saw. A reader that needs which clone went to which request, which landed and what is in flight reads this.
 */
// abandoned: started under a selection older than the walk's newest, neither ended nor failed: the walk stopped mid-call.
// (A call under a selection records does not hold reads as started: it cannot be placed, so it is kept as in flight.)
export type Call = { call_id: string; type: string; selection_ref: string; root: string; open: boolean; state: "started" | "ended" | "failed" | "abandoned"; seq: number; t: string; output?: Row };
export async function walkCalls(walks: string[], types: string[]): Promise<Call[] | { error: string }> {
  const out: Call[] = [];
  for (const episode of walks) {
    const r = await resolveRecords({ episode, calls: types });
    if ("error" in r) return { error: `${r.error} (the walk's calls)` };
    const calls = Array.isArray(r.body) ? r.body : (r.body as { content?: unknown })?.content;
    if (!Array.isArray(calls)) return { error: "records answered no list of the walk's calls" };
    // A records that does not serve the calls read answers the episode instead, a list of rows: taken as calls, nothing
    // would be named or in flight, and every clone would look free. Each item must be a call, or nothing is read.
    const call = (c: unknown): boolean => typeof (c as Call)?.call_id === "string" && ["started", "ended", "failed", "abandoned"].includes(String((c as Call)?.state));
    if (!calls.every(call)) return { error: "records answered rows, not the walk's calls: it does not serve the calls read" };
    out.push(...(calls as Call[]));
  }
  return out;
}
