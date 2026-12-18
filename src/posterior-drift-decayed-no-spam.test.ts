// SPDX-License-Identifier: MIT
import { describe, expect, test } from "bun:test"
import { posteriorDriftCheck } from "./posterior-drift"

describe("posterior_drift_check decayed template handling", () => {
  test("[MUST-FAIL] decayed activity_templates do not emit duplicate retired WAL rows or topology gaps", async () => {
    const writes: Array<{ row: Record<string, unknown>; writer: string; role: string }> = []
    const write = async (row: Record<string, unknown>, writer: string, role: string): Promise<boolean> => {
      writes.push({ row, writer, role })
      return true
    }

    const rows = [
      {
        id: "tpl-decayed-1",
        seq: 10,
        t: "2026-12-18T21:00:00.000Z",
        shape: "activity_template",
        role: "walk",
        sig: { in: ["world_changed"], out: ["targetDescriptor"] },
        calls: [{ shape: "target_inspect", pointer: { target: "https://example.com" } }],
        own_stats: { n: 19, alpha: 1, beta: 20, from: "cell" },
      },
      {
        id: "tpl-decayed-2",
        seq: 11,
        t: "2026-12-18T21:00:01.000Z",
        shape: "activity_template",
        role: "walk",
        sig: { in: ["world_changed"], out: ["targetDescriptor"] },
        calls: [{ shape: "target_probe", pointer: { target: "https://example.org" } }],
        own_stats: { n: 24, alpha: 1, beta: 25, from: "cell" },
      },
    ]

    const r1 = await posteriorDriftCheck({ rows }, { write })
    const r2 = await posteriorDriftCheck({ rows }, { write })

    expect(r1.written).toBe(0)
    expect(r2.written).toBe(0)
    expect(r1.topology_count).toBe(0)
    expect(writes.filter((w) => w.row.shape === "activity_template")).toHaveLength(0)
  })
})
