import { existsSync, promises as fs } from "fs"
import path from "path"
import { clearRegistryContext } from "@/src/registry/context"
import { getConfig } from "@/src/utils/get-config"
import { handleError } from "@/src/utils/handle-error"
import { highlighter } from "@/src/utils/highlighter"
import { logger } from "@/src/utils/logger"
import { spinner } from "@/src/utils/spinner"
import { mergeText } from "@/src/versioning/diff3"
import {
  hashPristineFiles,
  readBaseFile,
  readLock,
  snapshotItem,
  writeBaseFiles,
  writeLock,
  type LockFile,
  type LockItem,
} from "@/src/versioning/lock"
import {
  getPristineItemFiles,
  resolveRefFromDate,
} from "@/src/versioning/pristine"
import { Command } from "commander"
import { diffLines } from "diff"
import prompts from "prompts"
import { z } from "zod"

const updateOptionsSchema = z.object({
  components: z.array(z.string()).optional(),
  all: z.boolean(),
  check: z.boolean(),
  diff: z.boolean(),
  ref: z.string().optional(),
  at: z.string().optional(),
  strategy: z.enum(["merge", "ours", "theirs"]),
  yes: z.boolean(),
  cwd: z.string(),
  silent: z.boolean(),
})

type UpdateOptions = z.infer<typeof updateOptionsSchema>

type FileOutcome = {
  target: string
  status:
    | "unchanged"
    | "updated"
    | "merged"
    | "conflict"
    | "created"
    | "kept-local"
    | "removed-upstream"
}

type ItemOutcome = {
  name: string
  status: "up-to-date" | "updated" | "conflicts" | "error"
  hasLocalEdits: boolean
  files: FileOutcome[]
  error?: string
}

export const update = new Command()
  .name("update")
  .description(
    "update installed components, three-way merging upstream changes with your local edits"
  )
  .argument("[components...]", "components to update (defaults to --all)")
  .option("-a, --all", "update all tracked components.", false)
  .option("--check", "report available updates without writing files.", false)
  .option(
    "--diff",
    "show the incoming upstream diff for each component.",
    false
  )
  .option(
    "--ref <ref>",
    "update to the registry as of a shadcn-ui/ui git ref (branch, tag, or sha)."
  )
  .option(
    "--at <date>",
    "update to the registry as of a date (resolves a shadcn-ui/ui commit)."
  )
  .option(
    "--strategy <strategy>",
    "merge | ours | theirs. merge does a three-way merge, ours keeps local files and just reconciles the base, theirs overwrites local edits.",
    "merge"
  )
  .option("-y, --yes", "skip confirmation prompt.", false)
  .option(
    "-c, --cwd <cwd>",
    "the working directory. defaults to the current directory.",
    process.cwd()
  )
  .option("-s, --silent", "mute output.", false)
  .action(async (components, opts) => {
    try {
      const options = updateOptionsSchema.parse({
        components,
        ...opts,
        cwd: path.resolve(opts.cwd),
      })

      if (!existsSync(options.cwd)) {
        logger.error(
          `The path ${options.cwd} does not exist. Please try again.`
        )
        process.exit(1)
      }

      const config = await getConfig(options.cwd)
      if (!config) {
        logger.warn(
          `Configuration is missing. Please run ${highlighter.success(
            "init"
          )} to create a components.json file.`
        )
        process.exit(1)
      }

      const lock = await readLock(options.cwd)
      const tracked = Object.keys(lock.items)

      if (!tracked.length) {
        logger.warn(
          `No tracked components found in components.lock.json.\nRun ${highlighter.success(
            "shadcn track --all"
          )} to start tracking components you've already installed.`
        )
        process.exit(1)
      }

      let targets = options.components?.length ? options.components : tracked

      const unknown = targets.filter((name) => !lock.items[name])
      if (unknown.length) {
        logger.warn(
          `Not tracked: ${unknown.join(", ")}.\nRun ${highlighter.success(
            `shadcn track ${unknown.join(" ")}`
          )} first so updates can preserve your local edits.`
        )
        targets = targets.filter((name) => lock.items[name])
        if (!targets.length) {
          process.exit(1)
        }
      }

      let ref = options.ref
      if (options.at && !ref) {
        const refSpinner = spinner(
          `Resolving registry commit for ${options.at}.`,
          { silent: options.silent }
        )?.start()
        ref = await resolveRefFromDate(options.at)
        refSpinner?.succeed(
          `Using registry as of ${options.at} (${ref.slice(0, 7)}).`
        )
      }

      const results: ItemOutcome[] = []
      for (const name of targets) {
        results.push(
          await updateItem(name, lock.items[name], config, lock, {
            ...options,
            ref,
          })
        )
      }

      reportResults(results, options)
    } catch (error) {
      logger.break()
      handleError(error)
    } finally {
      clearRegistryContext()
    }
  })

async function updateItem(
  name: string,
  entry: LockItem,
  config: Awaited<ReturnType<typeof getConfig>> & object,
  lock: LockFile,
  options: UpdateOptions & { ref?: string }
): Promise<ItemOutcome> {
  const cwd = config.resolvedPaths.cwd
  const itemSpinner = spinner(`Checking ${name}.`, {
    silent: options.silent,
  })?.start()

  let pristine
  try {
    pristine = await getPristineItemFiles(entry.address, config, {
      ref: options.ref,
    })
  } catch (error) {
    itemSpinner?.fail(`Failed to fetch ${name}.`)
    return {
      name,
      status: "error",
      hasLocalEdits: false,
      files: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }

  if (!pristine || !pristine.files.length) {
    itemSpinner?.fail(`No upstream files found for ${name}.`)
    return {
      name,
      status: "error",
      hasLocalEdits: false,
      files: [],
      error:
        "Item not found in registry (it may have been renamed or removed).",
    }
  }

  const newHash = hashPristineFiles(pristine.files)
  const upstreamChanged = newHash !== entry.hash

  // Detect local edits: any installed file that differs from its base.
  let hasLocalEdits = false
  for (const file of entry.files) {
    const localPath = path.join(cwd, file.target)
    const base = await readBaseFile(cwd, name, file.target)
    if (!existsSync(localPath) || base === null) {
      continue
    }
    const local = await fs.readFile(localPath, "utf-8")
    if (local !== base) {
      hasLocalEdits = true
      break
    }
  }

  if (!upstreamChanged) {
    itemSpinner?.succeed(
      `${name} is up to date${hasLocalEdits ? " (local edits preserved)" : ""}.`
    )
    return { name, status: "up-to-date", hasLocalEdits, files: [] }
  }

  if (options.diff) {
    itemSpinner?.stop()
    await printIncomingDiff(name, entry, pristine.files, cwd)
  }

  if (options.check) {
    itemSpinner?.info(
      `${name} has upstream changes${
        hasLocalEdits ? ` ${highlighter.warn("(you have local edits)")}` : ""
      }.`
    )
    return { name, status: "updated", hasLocalEdits, files: [] }
  }

  if (
    hasLocalEdits &&
    options.strategy === "theirs" &&
    !options.yes &&
    process.stdout.isTTY
  ) {
    itemSpinner?.stop()
    const { confirm } = await prompts({
      type: "confirm",
      name: "confirm",
      message: highlighter.warn(
        `--strategy theirs will overwrite your local edits to ${name}. Continue?`
      ),
    })
    if (!confirm) {
      return { name, status: "up-to-date", hasLocalEdits, files: [] }
    }
  }

  // Snapshot local + base state so this update can be rolled back.
  const snapshotId = await snapshotItem(cwd, name, entry, "update")

  const fileOutcomes: FileOutcome[] = []
  let conflictCount = 0

  for (const pristineFile of pristine.files) {
    const localPath = path.join(cwd, pristineFile.target)
    const base = await readBaseFile(cwd, name, pristineFile.target)
    const localExists = existsSync(localPath)
    const local = localExists ? await fs.readFile(localPath, "utf-8") : null

    let outcome: FileOutcome["status"]
    let output: string | null = pristineFile.content

    if (local === null) {
      // New file upstream (or user deleted it): install pristine.
      outcome = "created"
    } else if (local === pristineFile.content) {
      outcome = "unchanged"
      output = null
    } else if (base !== null && local === base) {
      // No local edits: fast-forward to upstream.
      outcome = "updated"
    } else if (options.strategy === "ours") {
      outcome = "kept-local"
      output = null
    } else if (options.strategy === "theirs") {
      outcome = "updated"
    } else {
      // Three-way merge. A missing base degrades to conflict-on-difference,
      // which is the honest answer when we don't know the common ancestor.
      const mergeBase = base ?? local
      const result = mergeText(mergeBase, local, pristineFile.content, {
        ours: `local (${pristineFile.target})`,
        base: "base (last installed version)",
        theirs: `upstream (${name}${options.ref ? `@${options.ref}` : ""})`,
      })

      if (result.conflicts > 0) {
        outcome = "conflict"
        conflictCount += result.conflicts
      } else {
        outcome = result.merged === local ? "unchanged" : "merged"
      }
      output = result.merged === local ? null : result.merged
    }

    if (output !== null) {
      await fs.mkdir(path.dirname(localPath), { recursive: true })
      await fs.writeFile(localPath, output, "utf-8")
    }

    fileOutcomes.push({ target: pristineFile.target, status: outcome })
  }

  // Report files that upstream removed. We never delete user files.
  const pristineTargets = new Set(pristine.files.map((file) => file.target))
  for (const file of entry.files) {
    if (!pristineTargets.has(file.target)) {
      fileOutcomes.push({ target: file.target, status: "removed-upstream" })
    }
  }

  // Advance the base to the new upstream and update the lock entry.
  await writeBaseFiles(cwd, name, pristine.files)
  const now = new Date().toISOString()
  lock.items[name] = {
    ...entry,
    updatedAt: now,
    ref: options.ref,
    hash: newHash,
    files: pristine.files.map((file) => ({
      target: file.target,
      hash: hashPristineFiles([file]),
    })),
    history: [
      ...entry.history,
      {
        at: now,
        action: "update",
        snapshot: snapshotId,
        ref: options.ref,
        hash: newHash,
      },
    ],
  }
  await writeLock(cwd, lock)

  if (conflictCount > 0) {
    itemSpinner?.fail(
      `${name}: merged with ${highlighter.error(
        `${conflictCount} conflict${conflictCount === 1 ? "" : "s"}`
      )}.`
    )
    return { name, status: "conflicts", hasLocalEdits, files: fileOutcomes }
  }

  itemSpinner?.succeed(
    `${name} updated${hasLocalEdits ? " (local edits merged)" : ""}.`
  )
  return { name, status: "updated", hasLocalEdits, files: fileOutcomes }
}

async function printIncomingDiff(
  name: string,
  entry: LockItem,
  pristineFiles: { target: string; content: string }[],
  cwd: string
) {
  logger.break()
  logger.info(`Incoming upstream changes for ${highlighter.info(name)}:`)

  for (const file of pristineFiles) {
    const base = await readBaseFile(cwd, name, file.target)
    if (base === null || base === file.content) {
      continue
    }

    logger.log(`  ${file.target}`)
    const parts = diffLines(base, file.content)
    for (const part of parts) {
      if (part.added) {
        process.stdout.write(highlighter.success(prefixLines(part.value, "+ ")))
      } else if (part.removed) {
        process.stdout.write(highlighter.error(prefixLines(part.value, "- ")))
      }
    }
    logger.break()
  }
}

function prefixLines(value: string, prefix: string) {
  const hasTrailingNewline = value.endsWith("\n")
  const lines = (hasTrailingNewline ? value.slice(0, -1) : value).split("\n")
  return lines.map((line) => prefix + line).join("\n") + "\n"
}

function reportResults(results: ItemOutcome[], options: UpdateOptions) {
  if (options.silent) {
    return
  }

  const conflicted = results.filter((result) => result.status === "conflicts")
  const errored = results.filter((result) => result.status === "error")
  const updated = results.filter((result) => result.status === "updated")

  if (options.check) {
    const behind = results.filter((result) => result.status === "updated")
    logger.break()
    if (!behind.length && !errored.length) {
      logger.log("All tracked components are up to date.")
    } else if (behind.length) {
      logger.log(
        `${behind.length} component${
          behind.length === 1 ? " has" : "s have"
        } upstream changes. Run ${highlighter.success(
          "shadcn update"
        )} to merge them.`
      )
    }
    for (const result of errored) {
      logger.error(`  ${result.name}: ${result.error}`)
    }
    return
  }

  logger.break()

  for (const result of [...updated, ...conflicted]) {
    const interesting = result.files.filter(
      (file) => file.status !== "unchanged"
    )
    if (!interesting.length) {
      continue
    }
    logger.log(highlighter.info(result.name))
    for (const file of interesting) {
      const marker =
        file.status === "conflict"
          ? highlighter.error("C")
          : file.status === "merged"
            ? highlighter.warn("M")
            : file.status === "removed-upstream"
              ? highlighter.warn("D")
              : highlighter.success("U")
      logger.log(`  ${marker} ${file.target}  (${file.status})`)
    }
  }

  if (conflicted.length) {
    logger.break()
    logger.warn(
      `Resolve the conflict markers (<<<<<<<), then commit.\nTo undo an update: ${highlighter.success(
        `shadcn rollback <component>`
      )}.`
    )
  }

  for (const result of errored) {
    logger.error(`${result.name}: ${result.error}`)
  }
}
