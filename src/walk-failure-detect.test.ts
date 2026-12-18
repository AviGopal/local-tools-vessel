// walk_failure_detect files recurring classes of the walk's failures as gaps, by the owner's failure_rule row, counted
// against the store's head; writes only gaps, only as itself, only when what a gap says changes; closes a class only on
// evidence. records is a stub here that answers reads as the live one does (shape, ids, after_seq, head).
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { detect, WRITER } from "./walk-failure-detect";

type Row = Record<string, any>;
const KEY = "test-node-key";
const realFetch = globalThis.fetch;
const saved = { d: process.env.DISCOVERY_ENDPOINT, k: process.env.METABOB_API_KEY };
process.env.DISCOVERY_ENDPOINT = "http://discovery.test";
process.env.METABOB_API_KEY = KEY;
afterAll(() => {
  globalThis.fetch = realFetch;
  process.env.DISCOVERY_ENDPOINT = saved.d;
  process.env.METABOB_API_KEY = saved.k;
});

let rows: Row[] = [];
let head = 0;
const writes: Row[] = [];
// a shape records refuses to read (it answers an error, not a list)
let refused = "";
beforeEach(() => {
  refused = "";
  rows = [];
  head = 0;
  writes.length = 0;
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    if ((init?.headers as Record<string, string> | undefined)?.Authorization !== `ApiKey ${KEY}`) return new Response("no key", { status: 401 });
    const p = JSON.parse(String(init?.body)).pointer;
    if (p.type === "record_write") {
      writes.push(p);
      const row = { ...p.row, id: `gap-row-${writes.length}`, seq: ++head, writer: p.writer, role: p.role };
      rows.push(row);
      return Response.json(row);
    }
    if (p.head === true) return Response.json({ at_seq: head });
    if (p.shape !== undefined && p.shape === refused) return Response.json({ error: "record_read refused" }, { status: 400 });
    let out = rows;
    if (p.shape !== undefined) out = out.filter((r) => r.shape === p.shape);
    if (p.ids !== undefined) out = out.filter((r) => p.ids.includes(r.id));
    if (p.after_seq !== undefined) out = out.filter((r) => r.seq > p.after_seq);
    return Response.json(out);
  }) as typeof fetch;
});

const rule = (over: Row = {}) => rows.push({ id: `rule${head}`, seq: ++head, shape: "failure_rule", role: "owner", target: "walk_failure",
  min_count: 3, min_roots: 2, window_rows: 1000, quiet_rows: 500, write: true, ...over });
// One call of a tool by the walk for a root, failing with body and fields; the clone path is the call's own argument.
const fail = (root: string, tool: string, cwd: string, f: Row) => {
  const s = { id: `s${++head}`, seq: head, shape: "selection", role: "walk", root, a: `call/${tool}` };
  const h = { id: `h${++head}`, seq: head, shape: "hop", role: "walk", phase: "started", selection_ref: s.id, call_id: `c${head}`, pointer_type: tool, args: { cwd } };
  const x = { id: `f${++head}`, seq: head, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, input_refs: [root], ...f };
  rows.push(s, h, x);
};
const ok = (root: string, tool: string) => {
  const s = { id: `s${++head}`, seq: head, shape: "selection", role: "walk", root, a: `call/${tool}` };
  rows.push(s, { id: `h${++head}`, seq: head, shape: "hop", role: "walk", phase: "started", selection_ref: s.id, call_id: `c${head}`, pointer_type: tool, args: {} });
};
const missing = (root: string, cwd: string) => fail(root, "git_diff", cwd, { status: 422, blames: "request", body: `no such directory: ${cwd}` });
const outage = (root: string) => fail(root, "fs_read", "/x", { status: 502, blames: "callee", body: JSON.stringify({ error: "forward_failed" }) });
const filler = (n: number) => { for (let i = 0; i < n; i++) rows.push({ id: `o${++head}`, seq: head, shape: "outcome", role: "person" }); };
const report = async () => {
  const r = await detect();
  if ("error" in r) throw new Error(r.error);
  return r;
};
const gapRows = () => rows.filter((r) => r.shape === "gap");

describe("walk_failure_detect", () => {
  it("[MUST-FAIL] a class recurring over the rule's count and roots is ONE gap, written only as the detector; a rerun writes nothing", async () => {
    rule();
    for (const [root, cwd] of [["w1", "/trees/a"], ["w2", "/trees/b"], ["w2", "/trees/c"]]) missing(root, cwd);
    const r = await report();
    expect(r.written).toBe(1);
    expect(r.classes.map((c) => c.action)).toEqual(["opened"]);
    expect(writes.every((w) => w.writer === WRITER && w.role === "detector" && w.row.shape === "gap")).toBe(true);
    const [g] = gapRows();
    expect(g).toMatchObject({ status: "open", walkable: true, count: 3, root_count: 2, tool: "git_diff", signature: "no such directory: <cwd>" });
    expect(String(g.gap_id).startsWith("walk-failure:")).toBe(true);
    expect((await report()).written).toBe(0);
  });

  it("[MUST-FAIL] the owner's rule decides: a dry run (write false) reports and writes nothing; below count or roots, no gap", async () => {
    rule({ write: false });
    for (const root of ["w1", "w2", "w3"]) missing(root, `/trees/${root}`);
    const r = await report();
    expect([r.write, r.written, writes.length, r.classes[0].action]).toEqual([false, 0, 0, "opened"]);
    rule({ min_count: 4 });
    expect((await report()).classes[0].action).toBe("below");
    rule({ min_count: 1, min_roots: 4 });
    expect((await report()).classes[0].action).toBe("below");
    expect(writes.length).toBe(0);
  });

  it("[MUST-FAIL] the window counts rows written to the store (records' head), not the rows read", async () => {
    rule({ window_rows: 50 });
    for (const root of ["w1", "w2", "w3"]) missing(root, `/trees/${root}`);
    filler(60); // other work since: the failures are now older than the window
    expect((await report()).classes).toEqual([]);
    expect(writes.length).toBe(0);
  });

  it("[MUST-FAIL] a callee that never answered (an outage) is filed walkable false: shown, not the walk's work", async () => {
    rule();
    for (const root of ["w1", "w2", "w3"]) outage(root);
    const r = await report();
    expect(r.classes[0]).toMatchObject({ action: "opened", walkable: false });
    expect(gapRows()[0].walkable).toBe(false);
  });

  it("[MUST-FAIL] a class closes only quiet AND called again without it; quiet with no call stays open; a recurrence reopens it", async () => {
    rule();
    for (const root of ["w1", "w2", "w3"]) missing(root, `/trees/${root}`);
    await report();
    filler(1100); // quiet past window and quiet_rows, the tool not called
    expect((await report()).classes[0].action).toBe("quiet_unexercised");
    expect(gapRows().at(-1)?.status).toBe("open");
    ok("w4", "git_diff"); // called again, no failure
    expect((await report()).classes[0].action).toBe("closed");
    expect(gapRows().at(-1)).toMatchObject({ status: "closed" });
    for (const root of ["w5", "w6", "w7"]) missing(root, `/trees/${root}`);
    const r = await report();
    expect(r.classes[0].action).toBe("reopened");
    expect(gapRows().at(-1)).toMatchObject({ status: "open", reopened: 1 });
  });

  it("[MUST-FAIL] roots the walk said have no move are filed as one stall gap, not walkable, and it closes on quiet alone", async () => {
    rule();
    // the stall row as the walk writes it: no call, no selection; its root named
    const stall = (root: string) => rows.push({ id: `st${++head}`, seq: head, shape: "failure", role: "walk", kind: "stall", root, selections: 60, since_seq: head - 1, input_refs: [root] });
    for (const root of ["82ac", "5449", "010a"]) stall(root);
    const r = await report();
    expect(r.classes[0]).toMatchObject({ action: "opened", tool: "stall", walkable: false, roots: 3 });
    expect(gapRows()[0]).toMatchObject({ tool: "stall", status: "open", walkable: false });
    filler(1100); // no root said stalled since: quiet alone closes it (there is no tool to call)
    expect((await report()).classes[0].action).toBe("closed");
  });

  it("[MUST-FAIL] failures on a gap's own repair are not counted toward it", async () => {
    rule();
    for (const root of ["w1", "w2", "w3"]) missing(root, `/trees/${root}`);
    await report();
    const own = gapRows()[0].id;
    for (const cwd of ["/trees/r1", "/trees/r2"]) missing(own, cwd);
    expect((await report()).written).toBe(0); // count unchanged: the repair's own failures are not the class's
  });

  it("[MUST-FAIL] calls that threw (status 0) and a callee's own 5xx are filed walkable false (qa P1, P2)", async () => {
    rule();
    for (const root of ["w1", "w2", "w3"]) fail(root, "fs_read", "/x", { status: 0, blames: "callee", body: "TypeError: fetch failed" });
    for (const root of ["w1", "w2", "w3"]) fail(root, "answer", "/x", { status: 502, blames: "callee", body: JSON.stringify({ prompt_ceiling: true }) });
    const r = await report();
    expect(r.classes.map((c) => [c.tool, c.action, c.walkable]).sort()).toEqual([["answer", "opened", false], ["fs_read", "opened", false]]);
  });

  it("[MUST-FAIL] a class quiet for quiet_rows closes though still inside a longer window", async () => {
    rule({ window_rows: 5000, quiet_rows: 100 });
    for (const root of ["w1", "w2", "w3"]) missing(root, `/trees/${root}`);
    await report();
    filler(150);
    ok("w4", "git_diff");
    expect((await report()).classes.map((c) => c.action)).toEqual(["closed"]);
  });

  it("[MUST-FAIL] no owner failure_rule: nothing decided, nothing written", async () => {
    rows.push({ id: "fake", seq: ++head, shape: "failure_rule", role: "walk", target: "walk_failure", min_count: 1, min_roots: 1, window_rows: 9, quiet_rows: 9, write: true });
    for (const root of ["w1", "w2"]) missing(root, `/trees/${root}`);
    const r = await detect();
    expect("error" in r && r.error).toContain("no owner failure_rule");
    expect(writes.length).toBe(0);
  });
});

describe("walk_failure_detect and the owner's infra windows", () => {
  // the walk's stop at an install restart, as its stop() writes it: status 0, no kind
  const stop = (root: string) => fail(root, "fs_read", "/x", { status: 0, body: "the walk was stopped before the call ended" });
  const window = (from: number, to: number, over: Row = {}) => rows.push({ id: `iw${++head}`, seq: head, shape: "infra_window", role: "owner",
    window_id: "install-walk-1", from_seq: from, to_seq: to, statuses: [0], reason: "install of walk-vessel", ...over });
  const stops = () => { const from = head + 1; for (const root of ["w1", "w2", "w3"]) stop(root); return { from, to: head } };
  it("[MUST-FAIL] calls cut inside an owner's window are no failures to file: no class", async () => {
    rule({ min_count: 3, min_roots: 3 });
    const s = stops();
    window(s.from, s.to);
    expect((await report()).classes).toEqual([]);
  });
  it("without a window the same cuts are a class, as before (a guard)", async () => {
    rule({ min_count: 3, min_roots: 3 });
    stops();
    expect((await report()).classes.map((c) => c.action)).toEqual(["opened"]);
  });
  it("a window naming another status, not the owner's, retracted, or written before the cuts leaves them counted (guards)", async () => {
    for (const mark of [
      (s: { from: number; to: number }) => window(s.from, s.to, { statuses: [502] }),
      (s: { from: number; to: number }) => window(s.from, s.to, { role: "described" }),
      (s: { from: number; to: number }) => { window(s.from, s.to); window(s.from, s.to, { retracted: true }) },
    ]) {
      rows = []; head = 0; writes.length = 0
      rule({ min_count: 3, min_roots: 3, write: false });
      mark(stops());
      expect((await report()).classes.map((c) => c.action)).toEqual(["opened"]);
    }
    rows = []; head = 0; writes.length = 0
    rule({ min_count: 3, min_roots: 3, write: false });
    window(1, 1000); // written before the cuts: its span ends at its own seq
    stops();
    expect((await report()).classes.map((c) => c.action)).toEqual(["opened"]);
  });
  it("[MUST-FAIL] a call cut inside a window is no call made without failing: an open quiet class stays open", async () => {
    rule();
    for (const [root, cwd] of [["w1", "/trees/a"], ["w2", "/trees/b"], ["w2", "/trees/c"]]) missing(root, cwd);
    await report();
    filler(1100);
    const from = head + 1;
    fail("w4", "git_diff", "/trees/w4", { status: 0, body: "the walk was stopped before the call ended" });
    window(from, head);
    const r = await report();
    expect(r.classes.find((c) => c.tool === "git_diff")?.action).toBe("quiet_unexercised");
    expect(gapRows().filter((g) => g.status === "closed").length).toBe(0);
    ok("w5", "git_diff"); // a call that ended: closes it, as before
    expect((await report()).classes.find((c) => c.tool === "git_diff")?.action).toBe("closed");
  });
  it("[MUST-FAIL] the owner's windows cannot be read: nothing is decided, nothing written, an open class untouched", async () => {
    rule();
    for (const [root, cwd] of [["w1", "/trees/a"], ["w2", "/trees/b"], ["w2", "/trees/c"]]) missing(root, cwd);
    await report();
    const before = writes.length;
    filler(1100); // quiet past window and quiet_rows: a run that read would decide this class now
    ok("w4", "git_diff");
    refused = "infra_window";
    const r = await detect();
    expect("error" in r).toBe(true);
    expect(writes.length).toBe(before);
    expect(gapRows().at(-1)?.status).toBe("open");
  });
  it("[MUST-FAIL] a cut outside the window's span still counts, after its end or before its start", async () => {
    rule({ min_count: 3, min_roots: 3, write: false });
    const s = stops();
    window(s.from, s.to - 1); // the last cut falls outside
    expect((await report()).classes.map((c) => c.action)).toEqual(["below"]);
    rows = []; head = 0; writes.length = 0
    rule({ min_count: 3, min_roots: 3, write: false });
    const t = stops();
    window(t.from + 3, t.to); // the first cut (its selection, hop, failure: t.from .. t.from + 2) falls before it
    expect((await report()).classes.map((c) => c.action)).toEqual(["below"]);
  });
});

describe("walk_failure_detect and output nobody took", () => {
  // A selection of a move as records answers it: use {r, key} is records' stamp (its fold's use grade of that
  // selection), r 0 when no other move took its output within the owner's window, r 1 when one did, absent when unjudged.
  const sel = (root: string, a: string, r?: number) => {
    const s: Row = { id: `s${++head}`, seq: head, shape: "selection", role: "walk", root, a };
    if (r !== undefined) s.use = { r, key: `use|${root}|${a}` };
    rows.push(s);
    return s;
  };
  const EDIT = "call/fs_edit";
  it("[MUST-FAIL] an edit whose answer nobody took, on two roots, is ONE gap: kind unused, its move, its roots, walkable true", async () => {
    rule({ min_count: 2, min_roots: 2 });
    const a = sel("r1", EDIT, 0), b = sel("r2", EDIT, 0);
    const r = await report();
    expect(r.classes.map((c) => [c.tool, c.count, c.roots, c.walkable, c.action])).toEqual([[EDIT, 2, 2, true, "opened"]]);
    expect(gapRows()).toHaveLength(1);
    expect(gapRows()[0]).toMatchObject({ kind: "unused", tool: EDIT, walkable: true, roots: ["r1", "r2"], evidence: [a.id, b.id] });
  });
  it("edits the commit took within the window (use r 1), or not yet judged, are no class (a guard)", async () => {
    rule({ min_count: 2, min_roots: 2 });
    sel("r1", EDIT, 1); sel("r2", EDIT, 1); sel("r3", EDIT); sel("r4", EDIT);
    expect((await report()).classes).toEqual([]);
  });
  it("[MUST-FAIL] another move's unused output is its own class: two moves once each are two classes, neither due", async () => {
    rule({ min_count: 2, min_roots: 2 });
    sel("r1", EDIT, 0); sel("r2", "call/fs_write", 0);
    expect((await report()).classes.map((c) => [c.tool, c.action]).sort()).toEqual([[EDIT, "below"], ["call/fs_write", "below"]]);
  });
  it("[MUST-FAIL] one root's unused edits are one root: below a rule asking two", async () => {
    rule({ min_count: 2, min_roots: 2 });
    sel("r1", EDIT, 0); sel("r1", EDIT, 0);
    expect((await report()).classes.map((c) => [c.count, c.roots, c.action])).toEqual([[2, 1, "below"]]);
  });
  it("unused edits before the rule's window are not counted (a guard)", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 10, quiet_rows: 50 });
    sel("r1", EDIT, 0); sel("r2", EDIT, 0);
    filler(20);
    expect((await report()).classes).toEqual([]);
  });
  it("[MUST-FAIL] unused edits on the gap's own rows are its repair's, not counted toward it", async () => {
    rule({ min_count: 2, min_roots: 2 });
    sel("r1", EDIT, 0); sel("r2", EDIT, 0);
    await report();
    const own = gapRows()[0].id;
    sel(own, EDIT, 0); sel(own, EDIT, 0);
    expect((await report()).classes.map((c) => [c.count, c.action])).toEqual([[2, "unchanged"]]);
  });
  it("[MUST-FAIL] a filed unused class closes once quiet and its move was used since; quiet with its move not yet judged, or another move used, stays open", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 10, quiet_rows: 10 });
    sel("r1", EDIT, 0); sel("r2", EDIT, 0);
    await report();
    filler(12); sel("r3", EDIT); sel("r5", "call/fs_write", 1);
    expect((await report()).classes.map((c) => c.action)).toEqual(["quiet_unexercised"]);
    sel("r4", EDIT, 1);
    expect((await report()).classes.map((c) => c.action)).toEqual(["closed"]);
    expect(gapRows().at(-1)).toMatchObject({ status: "closed", kind: "unused" });
  });
  it("a use of the move before the class's last unused selection does not close it (a guard)", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 10, quiet_rows: 5 });
    sel("r0", EDIT, 1); sel("r1", EDIT, 0); sel("r2", EDIT, 0);
    await report();
    filler(6);
    expect((await report()).classes.map((c) => c.action)).toEqual(["quiet_unexercised"]);
  });
  it("an unused selection with no root is counted under its move (a guard)", async () => {
    rule({ min_count: 2, min_roots: 1 });
    for (let i = 0; i < 2; i++) rows.push({ id: `s${++head}`, seq: head, shape: "selection", role: "walk", a: EDIT, use: { r: 0, key: "use" } });
    await report();
    expect(gapRows()[0]).toMatchObject({ kind: "unused", roots: [`move:${EDIT}`] });
  });
  it("[MUST-FAIL] under A2 (use undefined on consumed selection), >=6 later selections closes quiet UNUSED class", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 10, quiet_rows: 10 });
    sel("r1", EDIT, 0); sel("r2", EDIT, 0);
    await report();
    filler(12);
    sel("r3", EDIT); // use === undefined (consumed under A2), followed by 6 selections:
    for (let i = 0; i < 6; i++) sel(`rx${i}`, "call/fs_write");
    expect((await report()).classes.map((c) => c.action)).toEqual(["closed"]);
    expect(gapRows().at(-1)).toMatchObject({ status: "closed", kind: "unused" });
  });
});

describe("a filed class's name", () => {
  it("[MUST-FAIL] a class its tool named is on its gap row, beside the signature it does not carry", async () => {
    rule();
    for (const root of ["w1", "w2", "w2"]) fail(root, "fs_edit", "/trees/a", { status: 200, blames: "request", class: "anchor_mismatch", body: `old_string not found in file (${root})` });
    expect((await report()).classes.map((c) => c.action)).toEqual(["opened"]);
    expect(gapRows()[0]).toMatchObject({ tool: "fs_edit", class: "anchor_mismatch", signature: "", count: 3 });
  });

  it("[MUST-FAIL] an open gap filed before its row carried the name is written once more with it, then left as it is", async () => {
    rule();
    for (const root of ["w1", "w2", "w2"]) fail(root, "fs_edit", "/trees/a", { status: 200, blames: "request", class: "anchor_mismatch", body: "old_string not found in file" });
    await report();
    delete gapRows()[0].class;
    expect((await report()).classes.map((c) => c.action)).toEqual(["updated"]);
    expect(gapRows().at(-1)).toMatchObject({ class: "anchor_mismatch", count: 3 });
    expect((await report()).classes.map((c) => c.action)).toEqual(["unchanged"]);
  });

  it("[GUARD] a class no tool named carries no class field: its signature says what it is", async () => {
    rule();
    for (const [root, cwd] of [["w1", "/trees/a"], ["w2", "/trees/b"], ["w2", "/trees/c"]]) missing(root, cwd);
    await report();
    const [g] = gapRows();
    expect("class" in g).toBe(false);
    expect(g.signature).toBe("no such directory: <cwd>");
  });
});

describe("Wave 9C — D2.1 walkable 200 unserved & D2.2 quiet_rows deferral during active wanted:true repair", () => {
  it("[MUST-FAIL] HTTP 200 unserved class is filed walkable: true while 502 outage stays walkable: false", async () => {
    rule({ min_count: 2, min_roots: 2 });
    fail("r1", "git_worktree", "/trees/a", { status: 200, blames: "callee", unserved: "git_worktree", body: "unserved git_worktree" });
    fail("r2", "git_worktree", "/trees/b", { status: 200, blames: "callee", unserved: "git_worktree", body: "unserved git_worktree" });
    fail("r3", "fs_read", "/trees/c", { status: 502, blames: "callee", body: "gateway timeout" });
    fail("r4", "fs_read", "/trees/d", { status: 502, blames: "callee", body: "gateway timeout" });
    const r = await report();
    const uns = gapRows().find((g) => g.tool === "git_worktree");
    const out = gapRows().find((g) => g.tool === "fs_read");
    expect(uns?.walkable).toBe(true);
    expect(out?.walkable).toBe(false);
    expect(r.classes.find((c) => c.tool === "git_worktree")?.walkable).toBe(true);
    expect(r.classes.find((c) => c.tool === "fs_read")?.walkable).toBe(false);
  });

  it("[MUST-FAIL] active wanted:true repair attempt defers quiet_rows close until stalled or quiet", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 100, quiet_rows: 20 });
    missing("r1", "/trees/a");
    missing("r2", "/trees/b");
    await report();
    const gOpen = gapRows()[0];
    // Mark wanted: true on the open gap episode and advance past quiet_rows with an active selection on the gap
    rows.push({ id: `cw-${++head}`, seq: head, shape: "change_wanted", role: "described", wanted: true, input_refs: [gOpen.id] });
    filler(10);
    const activeSel = { id: `sel-rep-${++head}`, seq: head, shape: "selection", role: "walk", root: gOpen.id, a: "call/fs_edit" };
    rows.push(activeSel);
    filler(15); // at - lastFail >= 25 >= quiet_rows(20), BUT at - activeSel < 20!
    ok("r3", "git_diff");
    const deferred = await report();
    expect(deferred.classes.find((c) => c.gap_id === gOpen.gap_id)?.action).not.toBe("closed");
    expect(gapRows().at(-1)?.status).toBe("open");

    // Once the repair attempt stalls on that episode, quiet_rows closes normally
    rows.push({ id: `st-${++head}`, seq: head, shape: "failure", role: "walk", kind: "stall", root: gOpen.id, input_refs: [gOpen.id] });
    filler(2);
    ok("r4", "git_diff");
    const closed = await report();
    expect(closed.classes.find((c) => c.gap_id === gOpen.gap_id)?.action).toBe("closed");
    expect(gapRows().at(-1)?.status).toBe("closed");
  });

  it("[MUST-FAIL] preserves callee vessel_id and unserved capability on opened walk_failure gap rows", async () => {
    rule({ min_count: 2, min_roots: 2 });
    for (const root of ["r1", "r2"]) {
      const selId = `sel-v-${++head}`, callId = `call-v-${head}`;
      rows.push({ id: selId, seq: head, shape: "selection", role: "walk", root, a: "call/sample_tool", vessel_id: "sample-vessel" });
      rows.push({ id: `hop-v-${++head}`, seq: head, shape: "hop", role: "walk", phase: "started", kind: "call", call_id: callId, selection_ref: selId, pointer_type: "sample_tool", args: {} });
      rows.push({ id: `fail-v-${++head}`, seq: head, shape: "failure", role: "walk", call_id: callId, selection_ref: selId, status: 200, blames: "callee", unserved: "sample_cap", body: "sample-vessel does not yet serve sample_cap" });
    }
    const r = await report();
    const g = gapRows().find((x) => x.tool === "sample_tool");
    expect(r.classes.find((c) => c.tool === "sample_tool")?.action).toBe("opened");
    expect(g?.walkable).toBe(true);
    expect(g?.blames).toBe("callee");
    expect(g?.vessel_id).toBe("sample-vessel");
    expect(g?.unserved).toBe("sample_cap");
  });
});

describe("Walkable unserved capability lifecycle", () => {
  it("[MUST-FAIL] holds walkable unserved gap open across quiet_rows, reopens if closed while dependent root is open, and closes on detector capabilityObservation", async () => {
    rule({ min_count: 2, min_roots: 1, window_rows: 1000, quiet_rows: 10 });
    const depGap = { id: "dep-root-1", seq: ++head, shape: "gap", role: "detector", writer: "horizon-vessel", gap_id: "horizon:unmodeled:s1", status: "open" };
    rows.push(depGap);
    fail("dep-root-1", "sample_tool", "/x", { status: 200, blames: "callee", unserved: "sample_cap", body: "unserved sample_cap" });
    fail("dep-root-1", "sample_tool", "/x", { status: 200, blames: "callee", unserved: "sample_cap", body: "unserved sample_cap" });
    const r1 = await report();
    const g1 = gapRows().find((g) => g.unserved === "sample_cap");
    expect(r1.classes.find((c) => c.tool === "sample_tool")?.action).toBe("opened");
    expect(g1?.status).toBe("open");

    // Quiet rows + unrelated sample_tool success must NOT close walkable unserved gap without capabilityObservation
    filler(15);
    ok("other-root", "sample_tool");
    const r2 = await report();
    expect(r2.classes.find((c) => c.gap_id === g1!.gap_id)?.action).toBe("quiet_unexercised");
    expect(gapRows().filter((g) => g.gap_id === g1!.gap_id).at(-1)?.status).toBe("open");

    // If prematurely closed while dep-root-1 is still open and capabilityObservation absent, detect() reopens it
    rows.push({ ...g1, id: "premature-close", seq: ++head, status: "closed", closed_reason: "premature" });
    const r3 = await report();
    expect(r3.classes.find((c) => c.gap_id === g1!.gap_id)?.action).toBe("reopened");
    const reopened = gapRows().filter((g) => g.gap_id === g1!.gap_id).at(-1);
    expect(reopened?.status).toBe("open");
    expect("closed_reason" in (reopened ?? {})).toBe(false);

    // Once detector emits capabilityObservation { served: "sample_cap" }, detect() closes it
    rows.push({ id: "cap-obs-1", seq: ++head, shape: "capabilityObservation", role: "detector", writer: "horizon-vessel", served: "sample_cap" });
    const r4 = await report();
    expect(r4.classes.find((c) => c.gap_id === g1!.gap_id)?.action).toBe("closed");
    expect(gapRows().filter((g) => g.gap_id === g1!.gap_id).at(-1)?.status).toBe("closed");
  });

  it("[MUST-FAIL] closes retired synthetic wh_/z_ walk-failure gaps immediately and closes abandoned unexercised gaps at >= 10x quiet_rows", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 100, quiet_rows: 10 });
    // Pre-existing open synthetic wh_ gap
    rows.push({
      id: "g-wh-1", seq: ++head, shape: "gap", role: "detector", writer: WRITER,
      gap_id: "walk-failure:wh_463405b5_step1|request|400|bad", status: "open", walkable: true,
      tool: "wh_463405b5_step1", kind: "call", count: 3, root_count: 2, last_seq: 1,
    });
    // Real tool failure that goes unexercised for >= 10x quiet_rows
    missing("r1", "/trees/a");
    missing("r2", "/trees/b");
    const r1 = await report();
    expect(r1.classes.find((c) => c.tool === "wh_463405b5_step1")?.action).toBe("closed");
    expect(gapRows().find((g) => g.tool === "wh_463405b5_step1" && g.status === "closed")?.closed_reason).toBe("tool_retired");
    const realGap = gapRows().find((g) => g.tool === "git_diff" && g.status === "open");
    expect(realGap).toBeDefined();

    filler(105);
    const r2 = await report();
    expect(r2.classes.find((c) => c.gap_id === realGap!.gap_id)?.action).toBe("closed");
    const closedReal = gapRows().filter((g) => g.gap_id === realGap!.gap_id).at(-1);
    expect(closedReal?.status).toBe("closed");
    expect(String(closedReal?.closed_reason)).toContain("10x quiet_rows");
  });

  it("[MUST-FAIL] post-infra_window recurrence on an open walk_failure class emits a reopened row with post_deploy_falsified: true", async () => {
    rule({ min_count: 2, min_roots: 2, window_rows: 100, quiet_rows: 50 });
    rows.push({ id: "repo-hz", seq: ++head, shape: "repository", role: "owner", repo: "horizon-vessel", branch: "dev" });
    const hzFail = (root: string) => {
      const s = { id: `s${++head}`, seq: head, shape: "selection", role: "walk", root, a: "call/hz_probe", vessel_id: "horizon-vessel" };
      const h = { id: `h${++head}`, seq: head, shape: "hop", role: "walk", phase: "started", selection_ref: s.id, call_id: `c${head}`, pointer_type: "hz_probe", args: {} };
      const x = { id: `f${++head}`, seq: head, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, input_refs: [root], status: 400, blames: "request", body: "bad input" };
      rows.push(s, h, x);
    };
    hzFail("r1");
    hzFail("r2");
    const r1 = await report();
    expect(r1.classes[0]?.action).toBe("opened");
    const g1 = gapRows().at(-1)!;
    expect(g1.repo).toBe("horizon-vessel");

    // Deploy horizon-vessel via owner infra_window, then the same tool failure recurs after infra_window
    rows.push({ id: "iw-hz-1", seq: ++head, shape: "infra_window", role: "owner", window_id: "iw-hz-1", from_seq: head - 1, to_seq: head, statuses: [0], installed: [{ repo: "horizon-vessel", commit: "4440a22935c8", vessel: "horizon-vessel" }] });
    hzFail("r3");
    const r2 = await report();
    expect(r2.classes[0]?.action).toBe("reopened");
    const g2 = gapRows().at(-1)!;
    expect(g2).toMatchObject({ status: "open", post_deploy_falsified: true, reopened: 1 });
  });
});
