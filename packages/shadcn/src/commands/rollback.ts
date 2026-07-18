import path from "path"
import { getConfig } from "@/src/utils/get-config"
import { handleError } from "@/src/utils/handle-error"
import { highlighter } from "@/src/utils/highlighter"
import { logger } from "@/src/utils/logger"
import { spinner } from "@/src/utils/spinner"
import {
  hashPristineFiles,
  listSnapshots,
  readBaseFile,
  readLock,
  readSnapshotMeta,
  restoreSnapshot,
  writeLock,
} from "@/src/versioning/lock"
import { Command } from "commander"
import { z } from "zod"

const rollbackOptionsSchema = z.object({
  component: z.string(),
  to: z.string().optional(),
  list: z.boolean(),
  cwd: z.string(),
  silent: z.boolean(),
})

export const rollback = new Command()
  .name("rollback")
  .description(
    "restore a component's files (and merge base) from a snapshot taken before an update"
  )
  .argument("<component>", "the component name")
  .option("--to <snapshot>", "the snapshot id to restore (see --list).")
  .option("-l, --list", "list available snapshots.", false)
  .option(
    "-c, --cwd <cwd>",
    "the working directory. defaults to the current directory.",
    process.cwd()
  )
  .option("-s, --silent", "mute output.", false)
  .action(async (component, opts) => {
    try {
      const options = rollbackOptionsSchema.parse({
        component,
        ...opts,
        cwd: path.resolve(opts.cwd),
      })

      const config = await getConfig(options.cwd)
      if (!config) {
        logger.warn(
          `Configuration is missing. Please run ${highlighter.success(
            "init"
          )} to create a components.json file.`
        )
        process.exit(1)
      }

      const cwd = config.resolvedPaths.cwd
      const lock = await readLock(cwd)
      const entry = lock.items[options.component]

      if (!entry) {
        logger.error(`${options.component} is not tracked.`)
        process.exit(1)
      }

      const snapshots = await listSnapshots(cwd, options.component)
      if (!snapshots.length) {
        logger.warn(
          `No snapshots for ${options.component}. Snapshots are taken automatically before every update.`
        )
        process.exit(1)
      }

      if (options.list) {
        logger.log(`Snapshots for ${highlighter.info(options.component)}:`)
        for (const id of [...snapshots].reverse()) {
          const meta = await readSnapshotMeta(cwd, options.component, id)
          logger.log(
            `  ${id}  ${meta ? `${meta.action}  ${meta.hash.slice(0, 10)}` : ""}`
          )
        }
        return
      }

      const id = options.to ?? snapshots[snapshots.length - 1]
      const restoreSpinner = spinner(
        `Restoring ${options.component} from snapshot ${id}.`,
        { silent: options.silent }
      )?.start()

      const restored = await restoreSnapshot(cwd, options.component, id)
      const meta = await readSnapshotMeta(cwd, options.component, id)

      // Recompute the lock entry from the restored bases so lock and store
      // stay consistent.
      const now = new Date().toISOString()
      const files = []
      for (const target of meta?.files ?? restored) {
        const base = await readBaseFile(cwd, options.component, target)
        if (base !== null) {
          files.push({ target, content: base })
        }
      }

      lock.items[options.component] = {
        ...entry,
        updatedAt: now,
        ref: meta?.ref,
        hash: meta?.hash ?? entry.hash,
        files: files.map((file) => ({
          target: file.target,
          hash: hashPristineFiles([file]),
        })),
        history: [
          ...entry.history,
          {
            at: now,
            action: "rollback",
            snapshot: id,
            ref: meta?.ref,
            hash: meta?.hash ?? entry.hash,
          },
        ],
      }
      await writeLock(cwd, lock)

      restoreSpinner?.succeed(
        `Restored ${restored.length} file${restored.length === 1 ? "" : "s"}:`
      )
      if (!options.silent) {
        for (const file of restored) {
          logger.log(`  - ${file}`)
        }
      }
    } catch (error) {
      logger.break()
      handleError(error)
    }
  })
