import { describe, expect, it } from "vitest"

import { hasConflictMarkers, mergeText } from "./diff3"

const base = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n")

describe("mergeText", () => {
  it("returns base when nothing changed", () => {
    const result = mergeText(base, base, base)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(base)
  })

  it("takes ours when only ours changed", () => {
    const ours = base.replace("c", "c-local")
    const result = mergeText(base, ours, base)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(ours)
  })

  it("takes theirs when only theirs changed", () => {
    const theirs = base.replace("f", "f-upstream")
    const result = mergeText(base, base, theirs)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(theirs)
  })

  it("merges non-overlapping changes from both sides", () => {
    const ours = base.replace("b", "b-local")
    const theirs = base.replace("g", "g-upstream")
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(
      base.replace("b", "b-local").replace("g", "g-upstream")
    )
  })

  it("merges an insertion on one side with an edit on the other", () => {
    const ours = ["a", "b", "b2", "c", "d", "e", "f", "g", "h"].join("\n")
    const theirs = base.replace("f", "f-upstream")
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(
      ["a", "b", "b2", "c", "d", "e", "f-upstream", "g", "h"].join("\n")
    )
  })

  it("does not conflict when both sides made the identical change", () => {
    const changed = base.replace("d", "d-same")
    const result = mergeText(base, changed, changed)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(changed)
  })

  it("conflicts when both sides change the same line differently", () => {
    const ours = base.replace("d", "d-local")
    const theirs = base.replace("d", "d-upstream")
    const result = mergeText(base, ours, theirs, {
      ours: "local",
      theirs: "upstream",
    })
    expect(result.conflicts).toBe(1)
    expect(result.merged).toContain("<<<<<<< local")
    expect(result.merged).toContain("d-local")
    expect(result.merged).toContain("|||||||")
    expect(result.merged).toContain("=======")
    expect(result.merged).toContain("d-upstream")
    expect(result.merged).toContain(">>>>>>> upstream")
    expect(hasConflictMarkers(result.merged)).toBe(true)
  })

  it("conflicts on adjacent-line changes like git does", () => {
    const ours = base.replace("d", "d-local")
    const theirs = base.replace("e", "e-upstream")
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(1)
  })

  it("handles deletions on one side cleanly", () => {
    const ours = ["a", "b", "c", "f", "g", "h"].join("\n")
    const result = mergeText(base, ours, base)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(ours)
  })

  it("conflicts when one side deletes what the other edits", () => {
    const ours = ["a", "b", "c", "f", "g", "h"].join("\n")
    const theirs = base.replace("d", "d-upstream")
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(1)
  })

  it("handles changes at the start and end of the file", () => {
    const ours = base.replace(/^a/, "a-local")
    const theirs = base.replace(/h$/, "h-upstream")
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe(
      base.replace(/^a/, "a-local").replace(/h$/, "h-upstream")
    )
  })

  it("handles both sides appending different content as a conflict", () => {
    const ours = base + "\nours-tail"
    const theirs = base + "\ntheirs-tail"
    const result = mergeText(base, ours, theirs)
    expect(result.conflicts).toBe(1)
  })

  it("handles empty base (two-way add)", () => {
    const result = mergeText("", "hello", "hello")
    expect(result.conflicts).toBe(0)
    expect(result.merged).toBe("hello")
  })
})
