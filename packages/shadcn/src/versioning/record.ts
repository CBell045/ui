import { Config, getWorkspaceConfig } from "@/src/utils/get-config"
import { logger } from "@/src/utils/logger"

import {
  hashPristineFiles,
  readLock,
  writeBaseFiles,
  writeLock,
  type LockItem,
} from "./lock"
import { getPristineItemFiles } from "./pristine"

// After a successful `add`, record each installed item's pristine content as
// the merge base for future updates. Failures here must never fail the add.
export async function recordInstalledItems(
  specs: string[],
  config: Config,
  options: {
    action?: "add" | "track" | "update"
    ref?: string
    silent?: boolean
  } = {}
) {
  const action = options.action ?? "add"
  const cwd = config.resolvedPaths.cwd

  // Workspace installs write files into multiple packages with different
  // configs; per-item path resolution below would be wrong. Skip for now.
  try {
    const workspaceConfig = await getWorkspaceConfig(config)
    if (workspaceConfig?.ui && workspaceConfig.ui.resolvedPaths.cwd !== cwd) {
      return []
    }
  } catch {
    // If workspace detection fails, proceed with the project config.
  }

  const recorded: string[] = []

  try {
    const lock = await readLock(cwd)

    for (const spec of specs) {
      try {
        const pristine = await getPristineItemFiles(spec, config, {
          ref: options.ref,
        })

        if (!pristine || !pristine.files.length) {
          continue
        }

        const key = pristine.item.name ?? spec
        const now = new Date().toISOString()
        const hash = hashPristineFiles(pristine.files)
        const existing = lock.items[key]

        const entry: LockItem = {
          address: spec,
          installedAt: existing?.installedAt ?? now,
          updatedAt: existing ? now : undefined,
          ref: options.ref,
          hash,
          files: pristine.files.map((file) => ({
            target: file.target,
            hash: hashPristineFiles([file]),
          })),
          history: [
            ...(existing?.history ?? []),
            { at: now, action, ref: options.ref, hash },
          ],
        }

        await writeBaseFiles(cwd, key, pristine.files)
        lock.items[key] = entry
        recorded.push(key)
      } catch (error) {
        if (!options.silent) {
          logger.warn(
            `Could not record version info for ${spec}: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        }
      }
    }

    if (recorded.length) {
      await writeLock(cwd, lock)
    }
  } catch (error) {
    if (!options.silent) {
      logger.warn(
        `Could not update components.lock.json: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  return recorded
}
