import path from "path"
import { getRegistryBaseColor, getRegistryItems } from "@/src/registry/api"
import { registryItemSchema, type RegistryItem } from "@/src/schema"
import { isEnvFile } from "@/src/utils/env-helpers"
import { getSupportedFontMarkers } from "@/src/utils/font-markers"
import { Config } from "@/src/utils/get-config"
import { getProjectInfo } from "@/src/utils/get-project-info"
import { transform } from "@/src/utils/transformers"
import { transformAsChild } from "@/src/utils/transformers/transform-aschild"
import { transformCleanup } from "@/src/utils/transformers/transform-cleanup"
import { transformCssVars } from "@/src/utils/transformers/transform-css-vars"
import { transformFont } from "@/src/utils/transformers/transform-font"
import { transformIcons } from "@/src/utils/transformers/transform-icons"
import { transformImport } from "@/src/utils/transformers/transform-import"
import { transformMenu } from "@/src/utils/transformers/transform-menu"
import { transformRsc } from "@/src/utils/transformers/transform-rsc"
import { transformRtl } from "@/src/utils/transformers/transform-rtl"
import { transformTwPrefixes } from "@/src/utils/transformers/transform-tw-prefix"
import {
  findCommonRoot,
  getPlannedFilePaths,
  resolveFilePath,
  rewriteResolvedImportsInContent,
} from "@/src/utils/updaters/update-files"
import { Project } from "ts-morph"
import { loadConfig } from "tsconfig-paths"

import type { PristineFile } from "./lock"

const SHADCN_UPSTREAM_REPO = "shadcn-ui/ui"
const RAW_GITHUB_URL = "https://raw.githubusercontent.com"
const GITHUB_API_URL = "https://api.github.com"

// Paths (relative to the shadcn-ui/ui repo root) where the built registry
// JSON has lived over time. Tried in order for time-travel fetches.
const REGISTRY_JSON_PATHS = [
  "apps/v4/public/r/styles/{style}/{name}.json",
  "apps/www/public/r/styles/{style}/{name}.json",
]

export type PristineItem = {
  item: RegistryItem
  files: PristineFile[]
}

// A plain shadcn registry item name like "button" or "data-table".
// Namespaced (@acme/x), URL, and local-file specs can't time travel through
// the shadcn-ui/ui repo history.
export function isPlainShadcnItemName(spec: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(spec)
}

export async function resolveRefFromDate(date: string) {
  const until = new Date(date)
  if (isNaN(until.getTime())) {
    throw new Error(`Invalid date "${date}". Use e.g. 2024-06-01.`)
  }

  const url = `${GITHUB_API_URL}/repos/${SHADCN_UPSTREAM_REPO}/commits?until=${encodeURIComponent(
    until.toISOString()
  )}&per_page=1`
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "shadcn-cli",
    },
  })

  if (!response.ok) {
    throw new Error(
      `Failed to resolve a commit for ${date} (GitHub API ${response.status}).`
    )
  }

  const commits = (await response.json()) as { sha?: string }[]
  const sha = commits?.[0]?.sha
  if (!sha) {
    throw new Error(`No ${SHADCN_UPSTREAM_REPO} commit found before ${date}.`)
  }

  return sha
}

async function fetchShadcnItemAtRef(
  name: string,
  style: string,
  ref: string
): Promise<RegistryItem> {
  const attempted: string[] = []

  for (const template of REGISTRY_JSON_PATHS) {
    const repoPath = template.replace("{style}", style).replace("{name}", name)
    const url = `${RAW_GITHUB_URL}/${SHADCN_UPSTREAM_REPO}/${ref}/${repoPath}`
    attempted.push(url)

    const response = await fetch(url, {
      headers: { "User-Agent": "shadcn-cli" },
    })
    if (!response.ok) {
      continue
    }

    const json = await response.json()
    const parsed = registryItemSchema.safeParse(json)
    if (parsed.success) {
      return parsed.data
    }

    // Older registry JSON may predate the current schema. Accept a minimal
    // shape so time travel still works.
    const item = json as RegistryItem
    if (item?.name && Array.isArray(item?.files)) {
      return item
    }
  }

  throw new Error(
    `Could not fetch "${name}" (style: ${style}) at ref ${ref}.\nTried:\n${attempted
      .map((url) => `  - ${url}`)
      .join("\n")}`
  )
}

export async function getRegistryItemForVersioning(
  spec: string,
  config: Config,
  options: { ref?: string } = {}
): Promise<RegistryItem | null> {
  if (options.ref) {
    if (!isPlainShadcnItemName(spec)) {
      throw new Error(
        `--ref/--at only works with shadcn registry items (got "${spec}"). ` +
          `For GitHub-backed registries use the owner/repo/item#ref syntax instead.`
      )
    }
    const style = config.style === "default" ? "default" : "new-york"
    return fetchShadcnItemAtRef(spec, style, options.ref)
  }

  const [item] = await getRegistryItems([spec], { config })
  if (!item) {
    return null
  }
  const parsed = registryItemSchema.safeParse(item)
  return parsed.success ? parsed.data : (item as RegistryItem)
}

// Compute what the item's files would look like installed pristine into this
// project: same transform pipeline, path resolution, and import rewriting as
// `updateFiles`, but without touching disk.
export async function getPristineItemFiles(
  spec: string,
  config: Config,
  options: { ref?: string } = {}
): Promise<PristineItem | null> {
  const item = await getRegistryItemForVersioning(spec, config, options)
  if (!item || !item.files?.length) {
    return item ? { item, files: [] } : null
  }

  const [projectInfo, baseColor] = await Promise.all([
    getProjectInfo(config.resolvedPaths.cwd),
    config.tailwind.baseColor
      ? getRegistryBaseColor(config.tailwind.baseColor)
      : Promise.resolve(undefined),
  ])
  const tsConfig = loadConfig(config.resolvedPaths.cwd)
  const supportedFontMarkers = getSupportedFontMarkers([item])
  const plannedFilePaths = getPlannedFilePaths(item.files, config, {
    isSrcDir: projectInfo?.isSrcDir,
    framework: projectInfo?.framework.name,
  })
  const importRewriteProject = new Project({ compilerOptions: {} })

  const files: PristineFile[] = []

  for (let index = 0; index < item.files.length; index++) {
    const file = item.files[index]
    if (!file.content) {
      continue
    }

    let filePath = resolveFilePath(file, config, {
      isSrcDir: projectInfo?.isSrcDir,
      framework: projectInfo?.framework.name,
      commonRoot: findCommonRoot(
        item.files.map((f) => f.path),
        file.path
      ),
      fileIndex: index,
    })

    if (!filePath) {
      continue
    }

    if (!config.tsx) {
      filePath = filePath.replace(/\.tsx?$/, (match) =>
        match === ".tsx" ? ".jsx" : ".js"
      )
    }

    // Env files are merged, not owned, so they can't be versioned per-item.
    if (isEnvFile(filePath)) {
      continue
    }

    const isUniversalItemFile =
      file.type === "registry:file" || file.type === "registry:item"

    let content = isUniversalItemFile
      ? file.content
      : await transform(
          {
            filename: file.path,
            raw: file.content,
            config,
            baseColor,
            transformJsx: !config.tsx,
            supportedFontMarkers,
          },
          [
            transformImport,
            transformRsc,
            transformCssVars,
            transformTwPrefixes,
            transformIcons,
            transformMenu,
            transformAsChild,
            transformRtl,
            transformFont,
            transformCleanup,
          ]
        )

    content = await rewriteResolvedImportsInContent({
      config,
      content: content as string,
      filePaths: plannedFilePaths,
      project: importRewriteProject,
      projectInfo,
      resolvedPath: filePath,
      tsConfig,
    })

    files.push({
      target: path.relative(config.resolvedPaths.cwd, filePath),
      content: content as string,
    })
  }

  return { item, files }
}
