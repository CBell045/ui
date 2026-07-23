import { createHash } from "crypto"
import { existsSync, promises as fs } from "fs"
import path from "path"
import { z } from "zod"

export const LOCK_FILE_NAME = "components.lock.json"
export const SHADCN_DIR = ".shadcn"
export const BASES_DIR = "bases"
export const HISTORY_DIR = "history"

export const lockFileEntrySchema = z.object({
  // Project-relative path of the installed file.
  target: z.string(),
  // sha256 of the pristine (post-transform) content at install/update time.
  hash: z.string(),
})

export const lockHistoryEventSchema = z.object({
  at: z.string(),
  action: z.enum(["add", "track", "update", "rollback"]),
  // Snapshot id under .shadcn/history/<item>/, when one was taken.
  snapshot: z.string().optional(),
  // Git ref of the upstream registry, when pinned via --ref/--at.
  ref: z.string().optional(),
  hash: z.string(),
})

export const lockItemSchema = z.object({
  // The item spec as the user typed it (e.g. "button", "@acme/card", a URL).
  address: z.string(),
  installedAt: z.string(),
  updatedAt: z.string().optional(),
  ref: z.string().optional(),
  // Combined hash over all pristine files. Two lockfiles with the same hash
  // have the exact same upstream content.
  hash: z.string(),
  files: z.array(lockFileEntrySchema),
  history: z.array(lockHistoryEventSchema).default([]),
})

export const lockSchema = z.object({
  version: z.literal(1),
  items: z.record(z.string(), lockItemSchema),
})

export type LockFile = z.infer<typeof lockSchema>
export type LockItem = z.infer<typeof lockItemSchema>

export type PristineFile = {
  target: string
  content: string
}

export function emptyLock(): LockFile {
  return { version: 1, items: {} }
}

export function lockFilePath(cwd: string) {
  return path.join(cwd, LOCK_FILE_NAME)
}

export async function readLock(cwd: string): Promise<LockFile> {
  const filePath = lockFilePath(cwd)
  if (!existsSync(filePath)) {
    return emptyLock()
  }

  const raw = await fs.readFile(filePath, "utf-8")
  const parsed = lockSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) {
    throw new Error(
      `Invalid ${LOCK_FILE_NAME}. Fix or delete the file and re-run \`track\`.`
    )
  }

  return parsed.data
}

export async function writeLock(cwd: string, lock: LockFile) {
  // Sort items for stable diffs in git.
  const sorted: LockFile = {
    version: 1,
    items: Object.fromEntries(
      Object.entries(lock.items).sort(([a], [b]) => a.localeCompare(b))
    ),
  }
  await fs.writeFile(
    lockFilePath(cwd),
    JSON.stringify(sorted, null, 2) + "\n",
    "utf-8"
  )
}

export function sha256(content: string) {
  return createHash("sha256").update(content).digest("hex")
}

export function hashPristineFiles(files: PristineFile[]) {
  const hash = createHash("sha256")
  for (const file of [...files].sort((a, b) =>
    a.target.localeCompare(b.target)
  )) {
    hash.update(file.target)
    hash.update("\0")
    hash.update(file.content)
    hash.update("\0")
  }
  return hash.digest("hex")
}

// Item names can contain "@" and "/" (e.g. "@acme/button"). Flatten to a
// filesystem-safe directory name.
export function itemDirName(name: string) {
  return name
    .replace(/^@/, "")
    .replace(/[/\\:#?]+/g, "__")
    .replace(/[^a-zA-Z0-9-_.]/g, "_")
}

export function baseFilePath(cwd: string, item: string, target: string) {
  return path.join(cwd, SHADCN_DIR, BASES_DIR, itemDirName(item), target)
}

export async function writeBaseFiles(
  cwd: string,
  item: string,
  files: PristineFile[]
) {
  // Replace the item's base directory wholesale so files removed upstream
  // don't linger as stale bases.
  const dir = path.join(cwd, SHADCN_DIR, BASES_DIR, itemDirName(item))
  await fs.rm(dir, { recursive: true, force: true })

  for (const file of files) {
    const filePath = baseFilePath(cwd, item, file.target)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, file.content, "utf-8")
  }
}

export async function readBaseFile(cwd: string, item: string, target: string) {
  const filePath = baseFilePath(cwd, item, target)
  if (!existsSync(filePath)) {
    return null
  }
  return fs.readFile(filePath, "utf-8")
}

function historyDir(cwd: string, item: string) {
  return path.join(cwd, SHADCN_DIR, HISTORY_DIR, itemDirName(item))
}

export type SnapshotMeta = {
  at: string
  action: string
  hash: string
  ref?: string
  files: string[]
}

// Snapshot the current local + base state of an item so an update can be
// rolled back. Returns the snapshot id.
export async function snapshotItem(
  cwd: string,
  item: string,
  entry: LockItem,
  action: string
) {
  const id = new Date().toISOString().replace(/[:.]/g, "-")
  const dir = path.join(historyDir(cwd, item), id)

  const capturedFiles: string[] = []

  for (const file of entry.files) {
    const localPath = path.join(cwd, file.target)
    if (existsSync(localPath)) {
      const dest = path.join(dir, "local", file.target)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(localPath, dest)
      capturedFiles.push(file.target)
    }

    const basePath = baseFilePath(cwd, item, file.target)
    if (existsSync(basePath)) {
      const dest = path.join(dir, "base", file.target)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(basePath, dest)
    }
  }

  const meta: SnapshotMeta = {
    at: new Date().toISOString(),
    action,
    hash: entry.hash,
    ref: entry.ref,
    files: capturedFiles,
  }
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify(meta, null, 2),
    "utf-8"
  )

  return id
}

export async function listSnapshots(cwd: string, item: string) {
  const dir = historyDir(cwd, item)
  if (!existsSync(dir)) {
    return []
  }
  const entries = await fs.readdir(dir)
  return entries.sort()
}

export async function readSnapshotMeta(
  cwd: string,
  item: string,
  id: string
): Promise<SnapshotMeta | null> {
  const metaPath = path.join(historyDir(cwd, item), id, "meta.json")
  if (!existsSync(metaPath)) {
    return null
  }
  return JSON.parse(await fs.readFile(metaPath, "utf-8"))
}

// Restore local files and bases from a snapshot. Returns the restored
// project-relative file paths.
export async function restoreSnapshot(cwd: string, item: string, id: string) {
  const dir = path.join(historyDir(cwd, item), id)
  if (!existsSync(dir)) {
    throw new Error(`Snapshot ${id} for ${item} does not exist.`)
  }

  const restored: string[] = []

  for (const kind of ["local", "base"] as const) {
    const kindDir = path.join(dir, kind)
    if (!existsSync(kindDir)) {
      continue
    }

    const files = await collectFiles(kindDir)
    for (const relative of files) {
      const source = path.join(kindDir, relative)
      const dest =
        kind === "local"
          ? path.join(cwd, relative)
          : baseFilePath(cwd, item, relative)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(source, dest)
      if (kind === "local") {
        restored.push(relative)
      }
    }
  }

  return restored
}

async function collectFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, prefix), {
    withFileTypes: true,
  })
  const files: string[] = []
  for (const entry of entries) {
    const relative = prefix ? path.join(prefix, entry.name) : entry.name
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(root, relative)))
    } else {
      files.push(relative)
    }
  }
  return files
}
