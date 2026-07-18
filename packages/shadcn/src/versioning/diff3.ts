import { diffArrays } from "diff"

// A changed region between two sequences: base[aStart..aStart+aLength) was
// replaced by side[bStart..bStart+bLength).
type ChangedRegion = {
  aStart: number
  aLength: number
  bStart: number
  bLength: number
}

type Hunk = ChangedRegion & {
  side: "ours" | "theirs"
}

export type MergeRegion =
  | { type: "ok"; lines: string[] }
  | {
      type: "conflict"
      ours: string[]
      base: string[]
      theirs: string[]
    }

export type MergeResult = {
  regions: MergeRegion[]
  conflicts: number
  merged: string
}

export type MergeLabels = {
  ours?: string
  base?: string
  theirs?: string
}

// Compute the changed regions between two line arrays using the diff
// package's LCS implementation. Consecutive added/removed parts collapse
// into a single region so "replace" shows up as one hunk.
export function changedRegions(a: string[], b: string[]): ChangedRegion[] {
  const parts = diffArrays(a, b)
  const regions: ChangedRegion[] = []

  let aIndex = 0
  let bIndex = 0
  let pending: ChangedRegion | null = null

  for (const part of parts) {
    const length = part.value.length

    if (part.added || part.removed) {
      if (!pending) {
        pending = {
          aStart: aIndex,
          aLength: 0,
          bStart: bIndex,
          bLength: 0,
        }
      }

      if (part.removed) {
        pending.aLength += length
        aIndex += length
      } else {
        pending.bLength += length
        bIndex += length
      }
      continue
    }

    if (pending) {
      regions.push(pending)
      pending = null
    }
    aIndex += length
    bIndex += length
  }

  if (pending) {
    regions.push(pending)
  }

  return regions
}

// Project a base span [start, end) through one side's changed regions,
// returning the side's content for that span (unchanged base lines are
// carried through, changed regions substitute the side's lines).
function projectSpan(
  base: string[],
  side: string[],
  regions: ChangedRegion[],
  start: number,
  end: number
): string[] {
  const out: string[] = []
  let cursor = start

  for (const region of regions) {
    if (region.aStart < start || region.aStart + region.aLength > end) {
      continue
    }
    out.push(...base.slice(cursor, region.aStart))
    out.push(...side.slice(region.bStart, region.bStart + region.bLength))
    cursor = region.aStart + region.aLength
  }

  out.push(...base.slice(cursor, end))
  return out
}

function sameLines(a: string[], b: string[]) {
  return a.length === b.length && a.every((line, index) => line === b[index])
}

// Classic diff3: diff base→ours and base→theirs, group hunks that touch or
// overlap in the base (matching git's rule that adjacent changes conflict),
// then classify each group as a clean take or a conflict.
export function diff3(
  base: string[],
  ours: string[],
  theirs: string[]
): MergeRegion[] {
  const oursRegions = changedRegions(base, ours)
  const theirsRegions = changedRegions(base, theirs)

  const hunks: Hunk[] = [
    ...oursRegions.map((region) => ({ ...region, side: "ours" as const })),
    ...theirsRegions.map((region) => ({ ...region, side: "theirs" as const })),
  ].sort((a, b) => a.aStart - b.aStart || a.aLength - b.aLength)

  const regions: MergeRegion[] = []
  let baseCursor = 0
  let index = 0

  while (index < hunks.length) {
    // Group hunks whose base spans touch or overlap.
    let groupEnd = hunks[index].aStart + hunks[index].aLength
    const group: Hunk[] = [hunks[index]]
    let next = index + 1
    while (next < hunks.length && hunks[next].aStart <= groupEnd) {
      groupEnd = Math.max(groupEnd, hunks[next].aStart + hunks[next].aLength)
      group.push(hunks[next])
      next++
    }
    index = next

    const groupStart = group[0].aStart

    if (groupStart > baseCursor) {
      regions.push({ type: "ok", lines: base.slice(baseCursor, groupStart) })
    }

    const sides = new Set(group.map((hunk) => hunk.side))

    if (sides.size === 1) {
      // Only one side changed this span: take it as-is.
      const side = group[0].side
      const lines = projectSpan(
        base,
        side === "ours" ? ours : theirs,
        side === "ours" ? oursRegions : theirsRegions,
        groupStart,
        groupEnd
      )
      regions.push({ type: "ok", lines })
    } else {
      const oursLines = projectSpan(
        base,
        ours,
        oursRegions,
        groupStart,
        groupEnd
      )
      const theirsLines = projectSpan(
        base,
        theirs,
        theirsRegions,
        groupStart,
        groupEnd
      )

      if (sameLines(oursLines, theirsLines)) {
        // Both sides made the identical change.
        regions.push({ type: "ok", lines: oursLines })
      } else {
        regions.push({
          type: "conflict",
          ours: oursLines,
          base: base.slice(groupStart, groupEnd),
          theirs: theirsLines,
        })
      }
    }

    baseCursor = groupEnd
  }

  if (baseCursor < base.length) {
    regions.push({ type: "ok", lines: base.slice(baseCursor) })
  }

  return regions
}

export function mergeText(
  baseText: string,
  oursText: string,
  theirsText: string,
  labels: MergeLabels = {}
): MergeResult {
  const base = splitLines(baseText)
  const ours = splitLines(oursText)
  const theirs = splitLines(theirsText)

  const regions = diff3(base, ours, theirs)

  const oursLabel = labels.ours ?? "local"
  const baseLabel = labels.base ?? "base"
  const theirsLabel = labels.theirs ?? "upstream"

  const output: string[] = []
  let conflicts = 0

  for (const region of regions) {
    if (region.type === "ok") {
      output.push(...region.lines)
      continue
    }

    conflicts++
    output.push(`<<<<<<< ${oursLabel}`)
    output.push(...region.ours)
    output.push(`||||||| ${baseLabel}`)
    output.push(...region.base)
    output.push("=======")
    output.push(...region.theirs)
    output.push(`>>>>>>> ${theirsLabel}`)
  }

  return {
    regions,
    conflicts,
    merged: output.join("\n"),
  }
}

export function hasConflictMarkers(content: string) {
  return /^<<<<<<< /m.test(content) && /^>>>>>>> /m.test(content)
}

function splitLines(text: string) {
  return text.split("\n")
}
