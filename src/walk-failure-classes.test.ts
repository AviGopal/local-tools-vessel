// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { classesOf, signatureOf, type Row } from "./walk-failure-classes"

let n = 0
const call = (root: string, tool: string, args: Record<string, unknown>, fail: Record<string, unknown>): Row[] => {
  const s = { id: `s${++n}`, seq: n, shape: "selection", role: "walk", root, a: `call/${tool}` }
  const h = { id: `h${++n}`, seq: n, shape: "hop", role: "walk", phase: "started", selection_ref: s.id, call_id: `c${n}`, pointer_type: tool, args }
  const f = { id: `f${++n}`, seq: n, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, input_refs: [root], ...fail }
  return [s, h, f]
}

describe("walk failure classes", () => {
  test("[MUST-FAIL] the same failure across clones (paths are the call's own args) is one class", () => {
    const rows = [...call("w1", "git_diff", { cwd: "/trees/super-a" }, { status: 422, body: "no such directory: /trees/super-a" }),
      ...call("w2", "git_diff", { cwd: "/trees/super-b" }, { status: 422, body: "no such directory: /trees/super-b" })]
    const k = classesOf(rows)
    expect(k).toHaveLength(1)
    expect(k[0]).toMatchObject({ tool: "git_diff", roots: ["w1", "w2"], signature: "no such directory: <cwd>" })
  })

  test("[MUST-FAIL] a root the walk said has no move (kind stall: no call, no selection) is a non-walkable class of its own (infra: true)", () => {
    // the stall row in the form the walk writes it (walk loop.ts stalls): no call_id, no selection_ref, its root named
    const stall = (id: string, seq: number, root: string) => ({ id, seq, shape: "failure", role: "walk", kind: "stall", root, selections: 60, since_seq: seq - 1, input_refs: [root] })
    const rows = [stall("st1", 100, "82ac"), stall("st2", 200, "5449"), ...call("w1", "git_diff", {}, { status: 422, body: "x" })]
    const k = classesOf(rows)
    const st = k.find((c) => c.tool === "stall")
    expect([k.length, st?.roots, st?.failures, st?.infra, st?.signature]).toEqual([2, ["82ac", "5449"], ["st1", "st2"], true, ""])
    expect(k.find((c) => c.tool === "git_diff")?.roots).toEqual(["w1"]) // a call's failure classed as before
  })

  test("[MUST-FAIL] the literal unbound placeholder is one class across roots (157 on node1)", () => {
    const body = "no such directory: {{ sig.in[0].cwd }}"
    const rows = Array.from({ length: 5 }, (_, i) => call(`w${i}`, "git_diff", { cwd: "{{ sig.in[0].cwd }}" }, { status: 422, body })).flat()
    const k = classesOf(rows)
    expect(k).toHaveLength(1)
    expect(k[0].failures).toHaveLength(5)
  })

  test("[MUST-FAIL] the failure row's own ids do not split a class", () => {
    const rows = [...call("w1", "git_land", {}, { status: 422, body: "" }), ...call("w2", "git_land", {}, { status: 422, body: "" })]
    rows[2].body = `refused for call ${rows[2].call_id}`; rows[5].body = `refused for call ${rows[5].call_id}`
    expect(classesOf(rows)).toHaveLength(1)
  })

  test("[MUST-FAIL] different tools, kinds or status bands are different classes; a call that threw (status 0) is counted, infra", () => {
    const rows = [...call("w1", "git_diff", {}, { status: 422, body: "x" }), ...call("w1", "git_commit", {}, { status: 422, body: "x" }),
      ...call("w1", "git_diff", {}, { status: 502, body: "x" }), ...call("w1", "git_diff", {}, { status: 0, blames: "callee", body: "TypeError: fetch failed" })]
    const k = classesOf(rows)
    expect(k).toHaveLength(4)
    expect(k.find((x) => x.status_band === "0")?.infra).toBe(true)
  })

  test("[MUST-FAIL] infra is the blames field (callee), never the status alone", () => {
    const rows = [...call("w1", "answer", {}, { status: 502, body: JSON.stringify({ error: "forward_failed" }), blames: "callee" }), ...call("w1", "git_diff", {}, { status: 500, body: "own bug", blames: "request" })]
    const k = classesOf(rows)
    expect(k.find((x) => x.tool === "answer")?.infra).toBe(true)
    expect(k.find((x) => x.tool === "git_diff")?.infra).toBe(false)
  })

  test("[MUST-FAIL] a gap's own repair root never counts toward its own class", () => {
    const rows = [...call("w1", "git_diff", { cwd: "/t/a" }, { status: 422, body: "boom /t/a" }), ...call("gap-root", "git_diff", { cwd: "/t/b" }, { status: 422, body: "boom /t/b" })]
    const key = classesOf(rows)[0].key
    const k = classesOf(rows, new Map([[key, new Set(["gap-root"])]]))
    expect(k[0].roots).toEqual(["w1"])
  })

  test("[MUST-FAIL] a direct call's values come from the request row it was made from (its hop has no args)", () => {
    const direct = (root: string, cwd: string): Row[] => {
      const req = { id: `rq${++n}`, seq: n, shape: "request", role: "described", pointer: { type: "git_diff", cwd } }
      const s = { id: `s${++n}`, seq: n, shape: "selection", role: "walk", root, a: "call/git_diff", from: req.id }
      const h = { id: `h${++n}`, seq: n, shape: "hop", role: "walk", phase: "started", selection_ref: s.id, call_id: `c${n}`, pointer_type: "git_diff" }
      const f = { id: `f${++n}`, seq: n, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, status: 422, body: `no such directory: ${cwd}` }
      return [req, s, h, f]
    }
    expect(classesOf([...direct("w1", "/trees/a"), ...direct("w2", "/trees/b")])).toHaveLength(1)
  })

  test("[MUST-FAIL] blame is records' stamp only: an unstamped row is its own class, never inferred; a root-less failure counts under its move", () => {
    const rows = [...call("", "record_wait", {}, { body: "timed out" }), ...call("", "record_wait", {}, { body: "timed out", blames: "callee" })]
    rows[0].root = undefined as unknown as string
    rows[3].root = undefined as unknown as string
    const k = classesOf(rows)
    expect(k.map((c) => [c.blames, c.infra]).sort()).toEqual([["callee", true], ["unstamped", false]])
    expect(k[0].roots).toEqual(["move:call/record_wait"])
  })

  test("[MUST-FAIL] a produce's failure is classed by its fields, not the model's words it quotes", () => {
    const prod = (root: string, body: string): Row[] => {
      const s = { id: `s${++n}`, seq: n, shape: "selection", role: "walk", root, a: "produce/answer/ch1" }
      const h = { id: `h${++n}`, seq: n, shape: "hop", role: "walk", phase: "started", kind: "produce", selection_ref: s.id, call_id: `c${n}`, pointer_type: "answer" }
      return [s, h, { id: `f${++n}`, seq: n, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, status: 422, refused: "schema", body }]
    }
    const k = classesOf([...prod("w1", "/uses/1 \"aaa\" is not a row it was shown"), ...prod("w2", "/uses/0 \"bbb\" is not a row it was shown")])
    expect(k).toHaveLength(1)
    expect(k[0]).toMatchObject({ tool: "answer", refused: "schema", roots: ["w1", "w2"] })
    expect(k[0].example).toBe("") // the model's quoted words never reach a gap row
  })

  test("[MUST-FAIL] deterministic callee 500 is walkable (infra: false) while transient callee 502 stays infra: true; still two classes", () => {
    const rows = [...call("w1", "answer", {}, { status: 500, blames: "callee", body: JSON.stringify({ failure: { status: 500, body: "TypeError: x" } }) }),
      ...call("w2", "answer", {}, { status: 502, blames: "callee", body: JSON.stringify({ error: "forward_failed", detail: "timed out" }) })]
    const k = classesOf(rows)
    expect(k).toHaveLength(2)
    expect(k.map((c) => c.infra)).toEqual([false, true])
  })

  test("[MUST-FAIL] a failure wrapped in a {\"failure\":{\"body\":…}} envelope never splits its class: the same refusal, once wrapped with per-call spend telemetry and once raw, is one class", () => {
    const refusal = 'pointer.type "git_show" is not in reads shape_inputs; choose one of the callable types in shape_inputs'
    const rows = [...call("w1", "request", {}, { status: 422, blames: "request", refused: "schema", body: refusal }),
      ...call("w2", "request", {}, { status: 422, blames: "request", refused: "schema", body: JSON.stringify({ failure: { status: 422, body: refusal, spend: { stop_reason: "stop", model: "openai/gpt-4o-mini", fallback_from: "z-ai/glm-5.3", input_tokens: 9967, cost_usd: 0.00155385 } } }) })]
    const k = classesOf(rows)
    expect(k).toHaveLength(1)
    expect(k[0]).toMatchObject({ tool: "request", refused: "schema", roots: ["w1", "w2"] })
  })


  test("[MUST-FAIL] C2: produce classes keep their target: the same fields on answer and on request are two classes", () => {
    const prod = (target: string, body: string): Row[] => {
      const s = { id: `s${++n}`, seq: n, shape: "selection", role: "walk", root: "w1", a: `produce/${target}/ch1` }
      const h = { id: `h${++n}`, seq: n, shape: "hop", role: "walk", phase: "started", kind: "produce", selection_ref: s.id, call_id: `c${n}`, pointer_type: target }
      return [s, h, { id: `f${++n}`, seq: n, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, status: 422, refused: "schema", body }]
    }
    expect(classesOf([...prod("answer", "a"), ...prod("answer", "b")])).toHaveLength(1)
    expect(classesOf([...prod("answer", "a"), ...prod("request", "a")])).toHaveLength(2)
  })

  test("signatureOf replaces longest known values first, by plain string replacement", () => {
    expect(signatureOf("/t/a/b and /t/a", [["root", "/t/a"], ["file", "/t/a/b"]])).toBe("<file> and <root>")
  })

  test("[MUST-FAIL] no RegExp is used on bodies (the class is from fields and known values)", () => {
    const src = readFileSync(new URL("./walk-failure-classes.ts", import.meta.url), "utf8")
    expect(/new RegExp|\.match\(|\.replace\(\/|\.test\(/.test(src)).toBe(false)
  })

  test("[MUST-FAIL] a refusal saying waits_for person is a failure the detector sees, classed as any: no row is hidden as a wait", () => {
    const rows = [...call("w1", "git_land", {}, { status: 403, blames: "callee", waits_for: "person", body: "needs a person's verdict" }),
      ...call("w2", "git_land", {}, { status: 403, blames: "callee", waits_for: "person", body: "needs a person's verdict" }),
      ...call("w3", "fs_read", {}, { status: 0, blames: "callee", body: "TypeError: fetch failed" })]
    const k = classesOf(rows)
    expect(k.map((c) => c.tool).sort()).toEqual(["fs_read", "git_land"])
    expect(k.find((c) => c.tool === "git_land")?.failures).toHaveLength(2)
    // another waits_for value is a failure the detector sees too
    expect(classesOf(call("w4", "git_land", {}, { status: 403, blames: "callee", waits_for: "something-new", body: "x" })).map((c) => c.tool)).toEqual(["git_land"])
  })

  // an fs_edit miss as the walk writes it: the file's own lines in the body, the tool's class as a field
  const miss = (root: string, path: string, lines: string, klass: unknown) =>
    call(root, "fs_edit", { path, old_string: "anchor", new_string: "x" }, { status: 200, blames: "request", class: klass,
      body: JSON.stringify({ current: lines, error: `old_string not found in file. current is lines 3-9 of ${lines.length} of ${path}` }) })

  test("[MUST-FAIL] a tool that names its failure's class is classed by it: misses showing different lines of different files are one class", () => {
    const k = classesOf([...miss("w1", "/trees/a/src/index.ts", "const a = 1\nconst b = 2", "anchor_mismatch"),
      ...miss("w2", "/trees/b/src/x.ts", "export const f = () => g()", "anchor_mismatch")])
    expect(k).toHaveLength(1)
    expect(k[0]).toMatchObject({ tool: "fs_edit", class: "anchor_mismatch", signature: "", roots: ["w1", "w2"] })
    expect(k[0].example).toContain("old_string not found") // the tool's own words are still its example
  })

  test("[MUST-FAIL] two classes the tool names are two classes, though their bodies sign alike", () => {
    const k = classesOf([...miss("w1", "/trees/a/f.ts", "same", "anchor_mismatch"), ...miss("w2", "/trees/a/f.ts", "same", "no_resemblance")])
    expect(k.map((c) => c.class).sort()).toEqual(["anchor_mismatch", "no_resemblance"])
  })

  test("[GUARD] a failure naming no class (or an empty or non-string one) keeps the key it had: tool, fields, signature", () => {
    for (const klass of [undefined, "", 3]) {
      const [k] = classesOf(miss("w1", "/trees/a/f.ts", "x", klass))
      const signature = k.signature
      expect(signature).not.toBe("")
      const key = new Bun.CryptoHasher("sha256").update(JSON.stringify(["fs_edit", undefined, undefined, "request", undefined, "200", signature])).digest("hex").slice(0, 24)
      expect([k.key, k.class]).toEqual([key, undefined])
    }
  })

  test("[GUARD] a produce's class field is a model's word: produce failures are classed by their fields alone, as before", () => {
    const produce = (root: string, klass: string) => {
      const s = { id: `s${++n}`, seq: n, shape: "selection", role: "walk", root, a: "produce/answer/ch1" }
      const h = { id: `h${++n}`, seq: n, shape: "hop", role: "walk", phase: "started", kind: "produce", selection_ref: s.id, call_id: `c${n}`, pointer_type: "answer" }
      return [s, h, { id: `f${++n}`, seq: n, shape: "failure", role: "walk", selection_ref: s.id, call_id: h.call_id, status: 422, body: "x", class: klass }]
    }
    const k = classesOf([...produce("w1", "anchor_mismatch"), ...produce("w2", "whatever")])
    expect(k).toHaveLength(1)
    expect(k[0].class).toBeUndefined()
  })

  test("[MUST-FAIL] D2.1: unused selections and HTTP 200 unserved callee failures are walkable (infra: false), while 502/0/waits_for:person stay infra: true", () => {
    const sUnused = { id: "su1", seq: ++n, shape: "selection", role: "walk", root: "r1", a: "call/fs_edit", use: { r: 0, key: "u1" } }
    const rows: Row[] = [
      sUnused,
      ...call("w1", "git_worktree", { repo: "foo" }, { status: 200, blames: "callee", unserved: "git_worktree", body: "unserved" }),
      ...call("w2", "git_worktree", { repo: "foo" }, { status: 502, blames: "callee", body: "bad gateway" }),
      ...call("w3", "git_worktree", { repo: "foo" }, { status: 0, blames: "callee", body: "fetch failed" }),
      ...call("w4", "git_land", {}, { status: 200, blames: "callee", waits_for: "person", unserved: "git_land", body: "waiting" }),
    ]
    const ks = classesOf(rows)
    expect(ks.find((k) => k.kind === "unused")?.infra).toBe(false)
    expect(ks.find((k) => k.status_band === "200" && k.waits_for === undefined)?.infra).toBe(false)
    expect(ks.find((k) => k.status_band === "5xx")?.infra).toBe(true)
    expect(ks.find((k) => k.status_band === "0")?.infra).toBe(true)
    expect(ks.find((k) => k.waits_for === "person")?.infra).toBe(true)
  })

  test("[MUST-FAIL] unused classes skip generic run/ephemeral and produce/* meta-runners while keeping call/* and run/<tplId>", () => {
    const rows: Row[] = [
      { id: "su-eph", seq: ++n, shape: "selection", role: "walk", root: "r1", a: "run/ephemeral", use: { r: 0, key: "u1" } },
      { id: "su-prod", seq: ++n, shape: "selection", role: "walk", root: "r1", a: "produce/request/ch1", use: { r: 0, key: "u2" } },
      { id: "su-call", seq: ++n, shape: "selection", role: "walk", root: "r1", a: "call/fs_edit", use: { r: 0, key: "u3" } },
      { id: "su-tpl", seq: ++n, shape: "selection", role: "walk", root: "r1", a: "run/tpl-abc", use: { r: 0, key: "u4" } },
    ]
    const unusedTools = classesOf(rows).filter((k) => k.kind === "unused").map((k) => k.tool).sort()
    expect(unusedTools).toEqual(["call/fs_edit", "run/tpl-abc"])
  })
})
