import { existsSync, promises as fs } from "fs"
import path from "path"
import { getConfig } from "@/src/utils/get-config"
import { handleError } from "@/src/utils/handle-error"
import { highlighter } from "@/src/utils/highlighter"
import { logger } from "@/src/utils/logger"
import { readBaseFile, readLock } from "@/src/versioning/lock"
import { Command } from "commander"
import { z } from "zod"

const logOptionsSchema = z.object({
  component: z.string().optional(),
  cwd: z.string(),
})

export const log = new Command()
  .name("log")
  .description("show the version history of tracked components")
  .argument("[component]", "the component name")
  .option(
    "-c, --cwd <cwd>",
    "the working directory. defaults to the current directory.",
    process.cwd()
  )
  .action(async (component, opts) => {
    try {
      const options = logOptionsSchema.parse({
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

      const lock = await readLock(options.cwd)
      const names = options.component
        ? [options.component]
        : Object.keys(lock.items).sort()

      if (options.component && !lock.items[options.component]) {
        logger.error(
          `${options.component} is not tracked. Run ${highlighter.success(
            `shadcn track ${options.component}`
          )} first.`
        )
        process.exit(1)
      }

      if (!names.length) {
        logger.info(
          `No tracked components. Run ${highlighter.success(
            "shadcn track --all"
          )} to get started.`
        )
        return
      }

      for (const name of names) {
        const entry = lock.items[name]
        if (!entry) {
          continue
        }

        // Detect local edits against the recorded base.
        let edited = false
        for (const file of entry.files) {
          const localPath = path.join(config.resolvedPaths.cwd, file.target)
          const base = await readBaseFile(
            config.resolvedPaths.cwd,
            name,
            file.target
          )
          if (!existsSync(localPath) || base === null) {
            continue
          }
          if ((await fs.readFile(localPath, "utf-8")) !== base) {
            edited = true
            break
          }
        }

        logger.log(
          `${highlighter.info(name)}${
            edited ? ` ${highlighter.warn("(locally edited)")}` : ""
          }${entry.ref ? ` ${highlighter.warn(`@${entry.ref}`)}` : ""}`
        )

        for (const event of [...entry.history].reverse()) {
          const parts = [
            `  ${event.at.replace("T", " ").slice(0, 19)}`,
            event.action.padEnd(8),
            event.hash.slice(0, 10),
          ]
          if (event.ref) {
            parts.push(`ref: ${event.ref}`)
          }
          if (event.snapshot) {
            parts.push(highlighter.success(`↺ ${event.snapshot}`))
          }
          logger.log(parts.join("  "))
        }
        logger.break()
      }
    } catch (error) {
      logger.break()
      handleError(error)
    }
  })
