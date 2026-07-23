import { existsSync } from "fs"
import path, { basename } from "path"
import { getShadcnRegistryIndex } from "@/src/registry/api"
import { clearRegistryContext } from "@/src/registry/context"
import { getConfig } from "@/src/utils/get-config"
import { handleError } from "@/src/utils/handle-error"
import { highlighter } from "@/src/utils/highlighter"
import { logger } from "@/src/utils/logger"
import { spinner } from "@/src/utils/spinner"
import { readLock } from "@/src/versioning/lock"
import { recordInstalledItems } from "@/src/versioning/record"
import { Command } from "commander"
import { z } from "zod"

const trackOptionsSchema = z.object({
  components: z.array(z.string()).optional(),
  all: z.boolean(),
  ref: z.string().optional(),
  cwd: z.string(),
  silent: z.boolean(),
})

export const track = new Command()
  .name("track")
  .description(
    "start version-tracking components you've already installed, so `update` can merge upstream changes without losing your edits"
  )
  .argument("[components...]", "components to track")
  .option(
    "-a, --all",
    "scan the project and track every shadcn component found.",
    false
  )
  .option(
    "--ref <ref>",
    "record the merge base from a shadcn-ui/ui git ref instead of the latest registry. Use the ref closest to when you originally installed."
  )
  .option(
    "-c, --cwd <cwd>",
    "the working directory. defaults to the current directory.",
    process.cwd()
  )
  .option("-s, --silent", "mute output.", false)
  .action(async (components, opts) => {
    try {
      const options = trackOptionsSchema.parse({
        components,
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

      let targets = options.components ?? []

      if (options.all) {
        const scanSpinner = spinner("Scanning project for shadcn components.", {
          silent: options.silent,
        })?.start()
        targets = await findInstalledShadcnComponents(config)
        scanSpinner?.succeed(
          `Found ${targets.length} installed component${
            targets.length === 1 ? "" : "s"
          }.`
        )
      }

      if (!targets.length) {
        logger.warn(
          `Nothing to track. Pass component names or use ${highlighter.success(
            "--all"
          )} to scan the project.`
        )
        process.exit(1)
      }

      const lock = await readLock(options.cwd)
      const fresh = targets.filter((name) => !lock.items[name])
      const alreadyTracked = targets.length - fresh.length

      if (!fresh.length) {
        logger.info("All of those components are already tracked.")
        return
      }

      const trackSpinner = spinner(
        `Recording merge bases for ${fresh.length} component${
          fresh.length === 1 ? "" : "s"
        }.`,
        { silent: options.silent }
      )?.start()

      const recorded = await recordInstalledItems(fresh, config, {
        action: "track",
        ref: options.ref,
        silent: options.silent,
      })

      trackSpinner?.succeed(
        `Tracking ${recorded.length} component${
          recorded.length === 1 ? "" : "s"
        }${alreadyTracked ? ` (${alreadyTracked} already tracked)` : ""}.`
      )

      if (!options.silent && recorded.length) {
        for (const name of recorded) {
          logger.log(`  - ${name}`)
        }
        logger.break()
        logger.info(
          `The merge base was recorded from the ${
            options.ref ? `registry at ${options.ref}` : "current registry"
          }. Any local edits you've made are preserved and will be\nthree-way merged on ${highlighter.success(
            "shadcn update"
          )}. Commit ${highlighter.info(
            "components.lock.json"
          )} and ${highlighter.info(".shadcn/")} to git.`
        )
      }
    } catch (error) {
      logger.break()
      handleError(error)
    } finally {
      clearRegistryContext()
    }
  })

// Find shadcn registry:ui items whose files exist in the project's ui
// directory. Mirrors the detection the legacy `diff` command used.
async function findInstalledShadcnComponents(
  config: NonNullable<Awaited<ReturnType<typeof getConfig>>>
) {
  const registryIndex = await getShadcnRegistryIndex()
  if (!registryIndex) {
    throw new Error("Failed to fetch registry index.")
  }

  const found: string[] = []
  for (const item of registryIndex) {
    if (item.type !== "registry:ui") {
      continue
    }

    const installed = (item.files ?? []).some((file) => {
      const fileName = basename(typeof file === "string" ? file : file.path)
      return existsSync(path.resolve(config.resolvedPaths.ui, fileName))
    })

    if (installed) {
      found.push(item.name)
    }
  }

  return found.sort()
}
