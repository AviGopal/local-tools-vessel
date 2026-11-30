// walk_trees_reclaim removes the clones nothing will use again, decided from the walk's rows (records is a stub here),
// and nothing it cannot read or does not own. Every clone is a real throwaway repository.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeWorktree } from "./git-worktree";
import { reclaimWalkTrees } from "./walk-trees-reclaim";
import { callsRead, recordRead, walkCall } from "./walk-call-rows.test-helper";

const T = mkdtempSync(join(tmpdir(), "walk-trees-reclaim-"));
chmodSync(T, 0o755);
const SRC = join(T, "src");
const TREES = join(T, "trees");
const env = { WALK_TREES_DIR: TREES };
const gitEnv = { PATH: process.env.PATH ?? "", HOME: T, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const g = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...gitEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const realFetch = globalThis.fetch;
const savedDiscovery = process.env.DISCOVERY_ENDPOINT;
const savedKey = process.env.METABOB_API_KEY;

// A clone as git_worktree makes one: from the copy, on its own walk/<name> branch.
const clone = (name: string): string => {
  const cwd = join(TREES, name);
  g(T, "clone", "-q", SRC, cwd);
  g(cwd, "checkout", "-q", "-b", `walk/${name}`);
  if (process.getuid?.() === 0) Bun.spawnSync(["chown", "-R", "65534:65534", cwd]);
  return cwd;
};

// records, as the stub answers it: rows by shape, and the open roots of the walk's episode.
let rows: Record<string, Array<Record<string, unknown>>> = {};
let openRoots: string[] = [];
let failing = false;
const reads: Array<Record<string, unknown>> = [];
// records answers 401 to a request that does not say who is asking, as the live one does.
const KEY = "test-node-key";
const answer = () => {
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    if ((init?.headers as Record<string, string> | undefined)?.Authorization !== `ApiKey ${KEY}`) return new Response("no key", { status: 401 });
    if (failing) return new Response("down", { status: 503 });
    const p = JSON.parse(String(init?.body)).pointer;
    reads.push(p);
    if (p.episode !== undefined && Array.isArray(p.calls)) return Response.json(callsRead(Object.values(rows).flat(), openRoots, p.calls));
    if (p.episode !== undefined) return Response.json({ shared: [], roots: openRoots.map((id) => ({ root: { id }, rows: [] })) });
    return Response.json(recordRead(rows[p.shape] ?? [], p));
  }) as typeof fetch;
};
let n = 0;
const made = (cwd: string, root: string) => {
  const sel = `sel-${++n}`;
  return [{ id: sel, shape: "selection", role: "walk", root }, ...walkCall(String(n), "git_worktree", sel, { cwd })];
};
const world = (parts: Array<Record<string, unknown>>, open: string[]) => {
  rows = { arm: [{ id: "arm-1", shape: "arm", vessel_id: "walk-1" }] };
  for (const r of parts) (rows[String(r.shape)] ??= []).push(r);
  openRoots = open;
};

beforeAll(() => {
  process.env.DISCOVERY_ENDPOINT = "http://discovery.test";
  process.env.METABOB_API_KEY = KEY;
  mkdirSync(SRC);
  g(SRC, "init", "-q", "-b", "dev");
  writeFileSync(join(SRC, "a.txt"), "one\n");
  g(SRC, "add", "-A");
  g(SRC, "commit", "-q", "-m", "base");
});
beforeEach(() => {
  rmSync(TREES, { recursive: true, force: true });
  mkdirSync(TREES);
  chmodSync(TREES, 0o755);
  failing = false;
  answer();
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (savedDiscovery === undefined) delete process.env.DISCOVERY_ENDPOINT; else process.env.DISCOVERY_ENDPOINT = savedDiscovery;
  if (savedKey === undefined) delete process.env.METABOB_API_KEY; else process.env.METABOB_API_KEY = savedKey;
  rmSync(T, { recursive: true, force: true });
});

describe("walk_trees_reclaim", () => {
  it("[MUST-FAIL] removes the unchanged clones of a closed request, and keeps one of an open request", async () => {
    const [c1, c2, c3, c4] = ["super-a1", "super-a2", "super-a3", "super-a4"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1"), ...made(c3, "R1"), ...made(c4, "R2")], ["R2"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed.sort()).toEqual([c1, c2, c3].sort());
    expect([c1, c2, c3].map(existsSync)).toEqual([false, false, false]);
    expect(existsSync(c4)).toBe(true);
  });

  it("[MUST-FAIL] reads the walk's calls, never every selection, hop or failure", async () => {
    const [c1, c2] = ["super-r1", "super-r2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R2")], ["R2"]);
    reads.length = 0;
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    const bulk = reads.filter((p) => ["selection", "hop", "failure"].includes(String(p.shape)) && p.ids === undefined);
    expect(bulk).toEqual([]);
    expect(reads.some((p) => Array.isArray(p.calls))).toBe(true);
    expect(existsSync(c2)).toBe(true); // an open request's clone is kept, as before
  });

  it("[MUST-FAIL] removes nothing when records answers the episode's rows instead of calls (a records without the calls read)", async () => {
    const [c1, c2] = ["super-e1", "super-e2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1")], ["R1"]);
    const answering = globalThis.fetch;
    globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
      const p = JSON.parse(String(init?.body)).pointer;
      return Array.isArray(p.calls) ? Response.json(Object.values(rows).flat()) : answering(u as string, init);
    }) as typeof fetch;
    expect("error" in (await reclaimWalkTrees(env))).toBe(true);
    globalThis.fetch = answering;
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
  });

  it("[MUST-FAIL] a call the walk was cut off in (abandoned) is not in flight: an unnamed unchanged clone goes", async () => {
    const [older, newer] = ["super-o1", "super-o2"].map(clone); // unchanged, no row names either: clones whose caller gave up
    world([
      // a git_worktree started under an older selection and never settled: the walk stopped mid-call and moved on
      { id: "sel-cut", shape: "selection", role: "walk", root: "R1", seq: 1 },
      { id: "h-cut", shape: "hop", role: "walk", phase: "started", pointer_type: "git_worktree", call_id: "c-cut", selection_ref: "sel-cut", seq: 2 },
      { id: "sel-now", shape: "selection", role: "walk", root: "R1", seq: 3 },
    ], ["R1"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect([older, newer].map(existsSync)).toEqual([false, false]); // nothing in flight holds them, and no open request names them
  });

  it("removes nothing when records cannot be read, or answers no list of calls (a guard)", async () => {
    const [c1, c2] = ["super-b1", "super-b2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1")], []);
    failing = true;
    expect("error" in (await reclaimWalkTrees(env))).toBe(true);
    failing = false;
    const answering = globalThis.fetch;
    globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
      const p = JSON.parse(String(init?.body)).pointer;
      return Array.isArray(p.calls) ? Response.json({ status: "starting" }) : answering(u as string, init);
    }) as typeof fetch;
    expect("error" in (await reclaimWalkTrees(env))).toBe(true); // a records answer that is not a list of calls
    globalThis.fetch = answering;
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
  });

  it("[MUST-FAIL] keeps and reports a changed clone of a closed request that did not land; removes one that landed", async () => {
    const [changed, landedCwd, open] = ["super-c1", "super-c2", "super-c3"].map(clone);
    writeFileSync(join(changed, "a.txt"), "two\n");
    writeFileSync(join(landedCwd, "a.txt"), "three\n");
    world([...made(changed, "R1"), ...made(landedCwd, "R1"), ...made(open, "R2"),
      ...walkCall("land", "git_land", "sel-x", { cwd: landedCwd })], ["R2"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect(existsSync(changed)).toBe(true);
    expect(r.reported.map((x) => x.cwd)).toContain(changed);
    expect(existsSync(landedCwd)).toBe(false);
  });

  it("[MUST-FAIL] keeps no unchanged clone for a later call: git_worktree makes a new clone for every call", async () => {
    const [older, newest] = ["super-d1", "super-d2"].map(clone);
    world([...made(older, "R1"), ...made(newest, "R1")], ["R9"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect([...r.removed].sort()).toEqual([newest, older].sort());
    expect([older, newest].map(existsSync)).toEqual([false, false]);
  });

  it("[MUST-FAIL] keeps the clones of a request with a call started and not yet ended", async () => {
    const [c1, c2] = ["super-e1", "super-e2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1"),
      { id: "sel-busy", shape: "selection", role: "walk", root: "R1" },
      { id: "h-busy", shape: "hop", role: "walk", phase: "started", pointer_type: "fs_edit", call_id: "c-busy", selection_ref: "sel-busy" }], ["R9"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed).toEqual([]);
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
  });

  it("[MUST-FAIL] an unchanged clone no row names goes, except while a git_worktree call is being made", async () => {
    const [stray, target] = ["super-f1", "super-f2"].map(clone);
    world([], ["R9"]);
    rows.selection = [{ id: "sel-mk", shape: "selection", role: "walk", root: "R9" }];
    const [startedMk, endedMk] = walkCall("mk", "git_worktree", "sel-mk", { cwd: target });
    rows.hop = [startedMk]; // the call is in flight: started, not yet ended
    expect((await reclaimWalkTrees(env) as { removed: string[] }).removed).toEqual([]);
    rows.hop.push(endedMk);
    expect((await reclaimWalkTrees(env) as { removed: string[] }).removed).toEqual([stray]);
  });

  it("[MUST-FAIL] a call started under a selection records does not list keeps every clone a row names", async () => {
    const [c1, c2] = ["super-h1", "super-h2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1"),
      { id: "h-orphan", shape: "hop", role: "walk", phase: "started", pointer_type: "fs_edit", call_id: "c-orphan", selection_ref: "sel-unlisted" }], ["R9"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed).toEqual([]);
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
  });

  it("[MUST-FAIL] git_worktree waits while a reclaim is deciding and removing, so it is never handed a clone being removed", async () => {
    // a copy for git_worktree to clone from, and the clones directory both share
    const copies = join(T, "copies");
    if (!existsSync(join(copies, "demo"))) { mkdirSync(copies, { recursive: true }); g(T, "clone", "-q", SRC, join(copies, "demo")); }
    Object.assign(process.env, { SUPER_REPO_DIR: SRC, MITOSIS_PUSH_CLONE_DIR: copies, WALK_TREES_DIR: TREES });
    const [old, kept] = ["demo-a1", "demo-a2"].map(clone); // the newer one is the reuse target, the older goes
    world([...made(old, "R1"), ...made(kept, "R1")], ["R9"]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let removing = false;
    const reclaim = reclaimWalkTrees(env, async (p) => { removing = true; await gate; rmSync(p, { recursive: true }); });
    for (let i = 0; i < 200 && !removing; i++) await Bun.sleep(10);
    expect(removing).toBe(true);
    let settled = false;
    const handed = makeWorktree("demo").then((w) => { settled = true; return w; });
    await Bun.sleep(300);
    expect(settled).toBe(false); // held until the reclaim is done
    release();
    const [r, w] = await Promise.all([reclaim, handed]);
    if ("error" in r || "error" in w) throw new Error(JSON.stringify([r, w]));
    expect(r.removed).not.toContain(w.cwd);
    expect(existsSync(w.cwd)).toBe(true);
  });

  it("every records read says who is asking: without the node key, records refuses and nothing is removed (a pin)", async () => {
    const [c1, c2] = ["super-k1", "super-k2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1")], ["R9"]);
    delete process.env.METABOB_API_KEY;
    const refused = await reclaimWalkTrees(env);
    process.env.METABOB_API_KEY = KEY;
    expect("error" in refused).toBe(true);
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
    const r = await reclaimWalkTrees(env); // with the key: both unchanged clones go
    if ("error" in r) throw new Error(r.error);
    expect([...r.removed].sort()).toEqual([c1, c2].sort());
  });

  it("[MUST-FAIL] answers what it did with every clone it looked at, and why", async () => {
    const [c1, c2, c3] = ["super-m1", "super-m2", "super-m3"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R2"), ...made(c3, "R1")], ["R2"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    const did = Object.fromEntries(r.decisions.map((d) => [d.cwd, d.did]));
    expect(did).toEqual({ [c3]: "removed", [c2]: "kept", [c1]: "removed" }); // c2's request is open; R1's go
    expect(r.decisions.every((d) => d.why.length > 0)).toBe(true);
    expect(r.more).toBe(false);
  });

  it("[MUST-FAIL] answers within its budget: past it, it stops looking and says more remain, removing nothing unseen", async () => {
    const [c1, c2] = ["super-n1", "super-n2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1")], ["R9"]);
    const r = await reclaimWalkTrees(env, undefined, -1);
    if ("error" in r) throw new Error(r.error);
    expect(r.more).toBe(true);
    expect(r.removed).toEqual([]);
    expect([c1, c2].map(existsSync)).toEqual([true, true]);
  });

  it("[MUST-FAIL] a reclaim already running answers a second call at once that it is busy", async () => {
    const [c1, c2] = ["super-p1", "super-p2"].map(clone);
    world([...made(c1, "R1"), ...made(c2, "R1")], ["R9"]);
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let removing = false;
    const first = reclaimWalkTrees(env, async (p) => { removing = true; await gate; rmSync(p, { recursive: true }); });
    for (let i = 0; i < 200 && !removing; i++) await Bun.sleep(10);
    const second = await Promise.race([reclaimWalkTrees(env), Bun.sleep(1000).then(() => null)]);
    release(); // whatever the second call did, let the first finish so nothing after this waits on it
    if (second === null) throw new Error("the second call waited behind the first instead of answering busy");
    if ("error" in second) throw new Error(second.error);
    expect(second.busy).toBe(true);
    expect(second.removed).toEqual([]);
    const r = await first;
    if ("error" in r) throw new Error(r.error);
    expect([...r.removed].sort()).toEqual([c1, c2].sort());
  });

  it("never touches what is not a whole clone directly under the clones directory (a guard)", async () => {
    const outside = join(T, "outside-clone");
    if (!existsSync(outside)) { g(T, "clone", "-q", SRC, outside); g(outside, "checkout", "-q", "-b", "walk/outside-clone"); }
    symlinkSync(outside, join(TREES, "super-g0-link"));
    mkdirSync(join(TREES, "super-g1-plain"));
    mkdirSync(join(TREES, "super-g2-gitfile"));
    writeFileSync(join(TREES, "super-g2-gitfile", ".git"), `gitdir: ${join(outside, ".git")}\n`);
    world([], ["R9"]);
    const r = await reclaimWalkTrees(env);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed).toEqual([]);
    expect([join(TREES, "super-g0-link"), join(TREES, "super-g1-plain"), join(TREES, "super-g2-gitfile"), outside].map(existsSync)).toEqual([true, true, true, true]);
  });

  it("[MUST-FAIL] pruneClosed: true removes changed unlanded clones of closed requests while keeping open request clones", async () => {
    const [closedDirty, openDirty] = ["super-p32-closed", "super-p32-open"].map(clone);
    writeFileSync(join(closedDirty, "a.txt"), "dirty-closed\n");
    writeFileSync(join(openDirty, "a.txt"), "dirty-open\n");
    world([...made(closedDirty, "R1"), ...made(openDirty, "R2")], ["R2"]);
    const r = await reclaimWalkTrees(env, undefined, 5_000, true);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed).toEqual([closedDirty]);
    expect(existsSync(closedDirty)).toBe(false);
    expect(existsSync(openDirty)).toBe(true);
  });

  it("[MUST-FAIL] pruneClosed: true removes empty leftover directories while leaving non-empty non-git dirs, gitfiles, and symlinks untouched", async () => {
    const outside = join(T, "outside-clone-p32d");
    if (!existsSync(outside)) { g(T, "clone", "-q", SRC, outside); g(outside, "checkout", "-q", "-b", "walk/outside-clone-p32d"); }
    const emptyDir = join(TREES, "records-vessel-p32d-empty");
    const nonEmptyDir = join(TREES, "records-vessel-p32d-nonempty");
    const gitfileDir = join(TREES, "records-vessel-p32d-gitfile");
    const linkDir = join(TREES, "records-vessel-p32d-link");
    mkdirSync(emptyDir);
    mkdirSync(nonEmptyDir);
    writeFileSync(join(nonEmptyDir, "note.txt"), "keep\n");
    mkdirSync(gitfileDir);
    writeFileSync(join(gitfileDir, ".git"), `gitdir: ${join(outside, ".git")}\n`);
    symlinkSync(outside, linkDir);
    world([], ["R9"]);
    const r = await reclaimWalkTrees(env, undefined, 5_000, true);
    if ("error" in r) throw new Error(r.error);
    expect(r.removed).toEqual([emptyDir]);
    expect(existsSync(emptyDir)).toBe(false);
    expect([nonEmptyDir, gitfileDir, linkDir, outside].map(existsSync)).toEqual([true, true, true, true]);
  });
});
