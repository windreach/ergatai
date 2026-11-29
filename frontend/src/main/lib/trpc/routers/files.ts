// Modified from 1Code (Apache-2.0) by Ergatai — see MODIFICATIONS.md
import {
  z
} from "zod"
import { t } from "../../i18n"
import {
  router,
  publicProcedure
} from "../index"
import {
  readdir,
  stat,
  readFile,
  writeFile,
  appendFile,
  mkdir,
  rename as fsRename
} from "node:fs/promises"
import {
  join,
  relative,
  basename,
  extname,
  dirname,
  resolve,
  isAbsolute
} from "node:path"
import { createHash } from "node:crypto"
import {
  app,
  shell
} from "electron"
import {
  mkdirSync,
  watch,
  type FSWatcher
} from "node:fs"
import {
  observable
} from "@trpc/server/observable"
import {
  assertRegisteredWorktree
} from "../../git/security/path-validation"
import {
  pastedTextScopeSchema
} from "../../validation/ids"

/**
 * Resolve the same platform data directory used by the Rust backend
 * (`dirs::data_dir()`), so frontend-created pasted files live under the
 * unified backend attachments directory.
 */
function getBackendDataDir(): string {
  const home = app.getPath("home")
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support")
  }
  if (process.platform === "win32") {
    return process.env.APPDATA || join(home, "AppData", "Roaming")
  }
  return process.env.XDG_DATA_HOME || join(home, ".local", "share")
}

// Directories to ignore when scanning
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "release",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".turbo",
  ".vercel",
  ".netlify",
  "out",
  ".svelte-kit",
  ".astro",
])

// Files to ignore
const IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".gitkeep",
])

// File extensions to ignore
const IGNORED_EXTENSIONS = new Set([
  ".log",
  ".lock", // We'll handle package-lock.json separately
  ".pyc",
  ".pyo",
  ".class",
  ".o",
  ".obj",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
])

// Lock files to keep (not ignore)
const ALLOWED_LOCK_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
])

// Entry type for files and folders
interface FileEntry {
  path: string
  type: "file" | "folder"
  root?: string
}

// Cache for file and folder listings (bounded LRU)
const MAX_CACHE_ENTRIES = 20
const fileListCache = new Map<string, { entries: FileEntry[]; timestamp: number }>()
const CACHE_TTL = 60000 // 60 seconds

// Per-project watchers invalidate the scan cache as soon as files change on
// disk (agent tool edits, shell commands, external editors). The TTL above
// only acts as a safety net for missed events.
const PROJECT_WATCHER_DEBOUNCE_MS = 300
const projectWatchers = new Map<string, FSWatcher>()
const pendingCacheInvalidations = new Map<string, NodeJS.Timeout>()

function invalidateProjectCache(projectPath: string): void {
  const existing = pendingCacheInvalidations.get(projectPath)
  if (existing) clearTimeout(existing)
  pendingCacheInvalidations.set(
    projectPath,
    setTimeout(() => {
      pendingCacheInvalidations.delete(projectPath)
      fileListCache.delete(projectPath)
    }, PROJECT_WATCHER_DEBOUNCE_MS),
  )
}

function ensureProjectWatcher(projectPath: string): void {
  if (projectWatchers.has(projectPath)) return
  try {
    const watcher = watch(projectPath, { recursive: true }, (_eventType, filename) => {
      if (!filename || isScanRelevantPath(filename)) {
        invalidateProjectCache(projectPath)
      }
    })
    watcher.on("error", (err) => {
      console.warn(`[files] Watcher error for ${projectPath}:`, err)
      watcher.close()
      projectWatchers.delete(projectPath)
    })
    projectWatchers.set(projectPath, watcher)
  } catch (error) {
    console.warn(`[files] Failed to watch ${projectPath}:`, error)
  }
}

// Mirror scanDirectory's ignore rules so cache invalidation only fires for
// changes that are visible in the tree (skips .git internals, dependency
// dirs, hidden dirs, logs, etc.).
function isScanRelevantPath(filename: string): boolean {
  const segments = filename.split(/[\\/]/)
  const name = segments[segments.length - 1] ?? ""
  if (!name) return true
  if (IGNORED_FILES.has(name)) return false
  const ext = name.includes(".") ? "." + name.split(".").pop()?.toLowerCase() : ""
  if (IGNORED_EXTENSIONS.has(ext) && !ALLOWED_LOCK_FILES.has(name)) return false
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]
    if (IGNORED_DIRS.has(segment)) return false
    if (segment.startsWith(".") && !segment.startsWith(".github") && !segment.startsWith(".vscode")) return false
  }
  return true
}

/**
 * Validate that a path doesn't contain path traversal attacks.
 * Checks for null bytes and ensures the resolved path stays within the expected parent.
 */
function validatePathSafe(targetPath: string, allowedParent?: string): void {
  if (targetPath.includes("\0")) {
    throw new Error(t("Path contains invalid characters"))
  }
  if (!isAbsolute(targetPath)) {
    throw new Error(t("Path must be absolute"))
  }
  const resolved = resolve(targetPath)
  if (allowedParent) {
    const resolvedParent = resolve(allowedParent)
    if (!resolved.startsWith(resolvedParent + "/") && resolved !== resolvedParent) {
      throw new Error(t("Path escapes allowed directory"))
    }
  }
}

/**
 * SECURITY: Validate that an absolute file path is within a registered worktree or project.
 * Walks up the directory tree to find a registered ancestor.
 * This prevents the renderer from reading/writing arbitrary files on the system.
 */
async function assertPathInRegisteredScope(filePath: string): Promise<void> {
  let current = isAbsolute(filePath) ? filePath : resolve(filePath)

  // Walk up the directory tree looking for a registered worktree/project
  while (true) {
    try {
      await assertRegisteredWorktree(current)
      return // Found a registered ancestor
    } catch {
      // Not registered, try parent
    }

    const parent = dirname(current)
    if (parent === current) {
      // Reached filesystem root without finding a registered path
      throw new Error(t("Path is not within a registered project or worktree"))
    }
    current = parent
  }
}

function validateFileName(name: string): void {
  if (name.includes("/") || name.includes("\\")) {
    throw new Error(t("File name cannot contain path separators"))
  }
  if (name.includes("\0")) {
    throw new Error(t("File name contains invalid characters"))
  }
  if (name === "." || name === "..") {
    throw new Error(t("Invalid file name"))
  }
}

/**
 * Recursively scan a directory and return all file and folder paths
 */
async function scanDirectory(
  rootPath: string,
  currentPath: string = rootPath,
  depth: number = 0,
  maxDepth: number = 15
): Promise<FileEntry[]> {
  if (depth > maxDepth) return []

  const entries: FileEntry[] = []
  const subScans: Promise<FileEntry[]>[] = []

  try {
    const dirEntries = await readdir(currentPath, { withFileTypes: true })

    for (const entry of dirEntries) {
      const fullPath = join(currentPath, entry.name)
      const relativePath = relative(rootPath, fullPath)

      if (entry.isDirectory()) {
        // Skip ignored directories
        if (IGNORED_DIRS.has(entry.name)) continue
        // Skip hidden directories (except .github, .vscode, etc.)
        if (entry.name.startsWith(".") && !entry.name.startsWith(".github") && !entry.name.startsWith(".vscode")) continue

        // Add the folder itself to results
        entries.push({ path: relativePath, type: "folder" })

        // Recurse into subdirectory in parallel
        subScans.push(scanDirectory(rootPath, fullPath, depth + 1, maxDepth))
      } else if (entry.isFile()) {
        // Skip ignored files
        if (IGNORED_FILES.has(entry.name)) continue

        // Check extension
        const ext = entry.name.includes(".") ? "." + entry.name.split(".").pop()?.toLowerCase() : ""
        if (IGNORED_EXTENSIONS.has(ext)) {
          // Allow specific lock files
          if (!ALLOWED_LOCK_FILES.has(entry.name)) continue
        }

        entries.push({ path: relativePath, type: "file" })
      }
    }

    // Merge parallel subdirectory scans
    // Use Promise.allSettled to preserve results from successful scans even if some fail
    const subResults = await Promise.allSettled(subScans)
    for (const result of subResults) {
      if (result.status === "fulfilled") {
        entries.push(...result.value)
      } else {
        // Log failed scans but continue with successful results
        console.warn(`[files] Subdirectory scan failed:`, result.reason)
      }
    }
  } catch (error) {
    // Silently skip directories we can't read
    console.warn(`[files] Could not read directory: ${currentPath}`, error)
  }

  return entries
}

/**
 * Get cached entry list or scan directory
 */
async function getEntryList(projectPath: string): Promise<FileEntry[]> {
  const cached = fileListCache.get(projectPath)
  const now = Date.now()

  if (cached && now - cached.timestamp < CACHE_TTL) {
    // Refresh timestamp so the LRU eviction treats this as recently used.
    fileListCache.set(projectPath, { entries: cached.entries, timestamp: now })
    return cached.entries
  }

  const entries = await scanDirectory(projectPath)

  // Evict oldest entries if cache is full
  if (fileListCache.size >= MAX_CACHE_ENTRIES) {
    let oldest: string | null = null
    let oldestTime = Infinity
    for (const [key, val] of fileListCache) {
      if (val.timestamp < oldestTime) {
        oldestTime = val.timestamp
        oldest = key
      }
    }
    if (oldest) fileListCache.delete(oldest)
  }

  fileListCache.set(projectPath, { entries, timestamp: now })
  ensureProjectWatcher(projectPath)
  return entries
}

/**
 * Compute the parent directory of a relative path ("" for top-level entries).
 */
function getParentPath(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/")
  if (idx === -1) return ""
  return relativePath.slice(0, idx)
}

/**
 * Collapse directory chains for a browsable @-mention view.
 *
 * Rules:
 * - Direct files of a directory are always shown.
 * - A subdirectory with more than one direct file is shown as a folder
 *   (drill-down), hiding its contents.
 * - A subdirectory with a single direct file (and no subdirs) is collapsed
 *   to "dir/file".
 * - A subdirectory containing only subdirectories is traversed recursively.
 * - A subdirectory with one file plus subdirectories shows that file and
 *   keeps traversing the subdirectories.
 */
function collapseEntries(entries: FileEntry[], rootPrefix: string = ""): FileEntry[] {
  const prefix = rootPrefix ? `${rootPrefix}/` : ""

  // Scope to the requested root (if any) and strip the prefix so the
  // collapse algorithm can treat the root as "".
  const scoped = rootPrefix
    ? entries.filter(
        (e) => e.path !== rootPrefix && e.path.startsWith(prefix),
      )
    : entries
  const stripped = scoped.map((e) => ({
    ...e,
    path: rootPrefix ? e.path.slice(prefix.length) : e.path,
  }))

  const byParent = new Map<string, FileEntry[]>()
  for (const entry of stripped) {
    const parent = getParentPath(entry.path)
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent)!.push(entry)
  }

  const result: FileEntry[] = []

  function process(dirPrefix: string): void {
    const direct = byParent.get(dirPrefix) ?? []
    const directFiles = direct.filter((e) => e.type === "file")
    const directDirs = direct.filter((e) => e.type === "folder")

    // Direct files are always shown.
    for (const file of directFiles) {
      result.push(file)
    }

    for (const dir of directDirs) {
      const childDirect = byParent.get(dir.path) ?? []
      const childFiles = childDirect.filter((e) => e.type === "file")
      const childDirs = childDirect.filter((e) => e.type === "folder")

      if (childDirect.length === 0) {
        // Empty directory: keep it as a drill-down target.
        result.push(dir)
      } else if (childFiles.length > 1) {
        // Multiple files: show the directory itself, do not expand.
        result.push(dir)
      } else {
        // 0 or 1 direct file: expand / collapse recursively.
        process(dir.path)
      }
    }
  }

  process("")

  // Re-apply the root prefix to the collapsed results.
  return result.map((e) => ({
    ...e,
    path: rootPrefix ? `${rootPrefix}/${e.path}` : e.path,
  }))
}

/**
 * Filter and sort entries (files and folders) by query
 */
function filterEntries(
  entries: FileEntry[],
  query: string,
  limit: number,
  typeFilter?: "file" | "folder",
): Array<{ id: string; label: string; path: string; repository: string; type: "file" | "folder"; root?: string }> {
  const queryLower = query.toLowerCase()

  // Filter entries that match the query and optional type filter
  let filtered = entries
  if (typeFilter) {
    filtered = filtered.filter((entry) => entry.type === typeFilter)
  }
  if (query) {
    filtered = filtered.filter((entry) => {
      const name = basename(entry.path).toLowerCase()
      const pathLower = entry.path.toLowerCase()
      return name.includes(queryLower) || pathLower.includes(queryLower)
    })
  }

  // Sort by relevance (exact match > starts with > shorter match > contains > alphabetical)
  // Files and folders are treated equally
  filtered.sort((a, b) => {
    const aName = basename(a.path).toLowerCase()
    const bName = basename(b.path).toLowerCase()

    if (query) {
      // Priority 1: Exact name match
      const aExact = aName === queryLower
      const bExact = bName === queryLower
      if (aExact && !bExact) return -1
      if (!aExact && bExact) return 1

      // Priority 2: Name starts with query
      const aStarts = aName.startsWith(queryLower)
      const bStarts = bName.startsWith(queryLower)
      if (aStarts && !bStarts) return -1
      if (!aStarts && bStarts) return 1
      
      // Priority 3: If both start with query, shorter name = better match
      if (aStarts && bStarts) {
        if (aName.length !== bName.length) {
          return aName.length - bName.length
        }
      }

      // Priority 4: Name contains query (but doesn't start with it)
      const aContains = aName.includes(queryLower)
      const bContains = bName.includes(queryLower)
      if (aContains && !bContains) return -1
      if (!aContains && bContains) return 1
    }

    // Alphabetical by name
    return aName.localeCompare(bName)
  })

  // Limit results
  const limited = filtered.slice(0, Math.min(limit, 5000))

  // Map to expected format with type
  return limited.map((entry) => ({
    id: `${entry.type}:local:${entry.path}`,
    label: basename(entry.path),
    path: entry.path,
    repository: "local",
    type: entry.type,
    root: entry.root,
  }))
}

export const filesRouter = router({
  /**
   * Search files and folders in a local project directory
   */
  search: publicProcedure
    .input(
      z.object({
        projectPath: z.string().optional(),
        projectPaths: z.array(z.string()).optional(),
        query: z.string().default(""),
        limit: z.number().min(1).max(5000).default(50),
        typeFilter: z.enum(["file", "folder"]).optional(),
        collapseChains: z.boolean().default(false),
        collapseRoot: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const { query, limit, typeFilter, collapseChains, collapseRoot } = input

      const roots =
        input.projectPaths && input.projectPaths.length > 0
          ? input.projectPaths
          : input.projectPath
            ? [input.projectPath]
            : []

      if (roots.length === 0) {
        return []
      }

      try {
        // Collect entries from all roots, tagging each with its root.
        // Scan roots concurrently; results are flattened in input order.
        const rootResults = await Promise.all(
          roots.map(async (root) => {
            const tagged: Array<FileEntry & { root: string }> = []
            try {
              const pathStat = await stat(root)
              if (!pathStat.isDirectory()) {
                console.warn(`[files] Not a directory: ${root}`)
                return tagged
              }
              const rawEntries = await getEntryList(root)
              const entries =
                collapseChains && !query
                  ? collapseEntries(rawEntries, collapseRoot || "")
                  : collapseRoot
                    ? rawEntries.filter(
                        (e) =>
                          e.path !== collapseRoot &&
                          e.path.startsWith(`${collapseRoot}/`),
                      )
                    : rawEntries
              for (const e of entries) {
                tagged.push({ ...e, root })
              }
            } catch (error) {
              console.error(`[files] Error scanning ${root}:`, error)
            }
            return tagged
          }),
        )
        const taggedEntries = rootResults.flat()

        const rawEntries = taggedEntries

        // Filter and sort by query
        return filterEntries(rawEntries, query, limit, typeFilter)
      } catch (error) {
        console.error(`[files] Error searching files:`, error)
        return []
      }
    }),

  /**
   * Clear the file cache for a project (useful when files change)
   */
  clearCache: publicProcedure
    .input(z.object({ projectPath: z.string() }))
    .mutation(({ input }) => {
      fileListCache.delete(input.projectPath)
      return { success: true }
    }),

  // removed: readFile procedure (dead code after plan widget switched to backend read)
  /**
   * Read a text file with size/binary validation
   * Returns structured result with error reasons
   */
  readTextFile: publicProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ input }) => {
      const { filePath } = input
      validatePathSafe(filePath)
      await assertPathInRegisteredScope(filePath)
      const MAX_SIZE = 2 * 1024 * 1024 // 2 MB

      try {
        const fileStat = await stat(filePath)

        if (fileStat.size > MAX_SIZE) {
          return { ok: false as const, reason: "too-large" as const, byteLength: fileStat.size }
        }

        const buffer = await readFile(filePath)

        // Check if binary by looking for null bytes in first 8KB
        const sample = buffer.subarray(0, 8192)
        if (sample.includes(0)) {
          return { ok: false as const, reason: "binary" as const, byteLength: fileStat.size }
        }

        const content = buffer.toString("utf-8")
        return { ok: true as const, content, byteLength: fileStat.size }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error"
        if (msg.includes("ENOENT") || msg.includes("no such file")) {
          return { ok: false as const, reason: "not-found" as const, byteLength: 0 }
        }
        throw new Error(t('Failed to read file: {{msg}}'))
      }
    }),

  /**
   * Read a binary file as base64 (for images)
   */
  readBinaryFile: publicProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ input }) => {
      const { filePath } = input
      validatePathSafe(filePath)
      await assertPathInRegisteredScope(filePath)
      const MAX_SIZE = 20 * 1024 * 1024 // 20 MB

      try {
        const fileStat = await stat(filePath)

        if (fileStat.size > MAX_SIZE) {
          return { ok: false as const, reason: "too-large" as const, byteLength: fileStat.size }
        }

        const buffer = await readFile(filePath)
        const ext = extname(filePath).toLowerCase()

        // Determine MIME type
        const mimeMap: Record<string, string> = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".gif": "image/gif",
          ".svg": "image/svg+xml",
          ".webp": "image/webp",
          ".ico": "image/x-icon",
          ".bmp": "image/bmp",
        }
        const mimeType = mimeMap[ext] || "application/octet-stream"

        return {
          ok: true as const,
          data: buffer.toString("base64"),
          mimeType,
          byteLength: fileStat.size,
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error"
        if (msg.includes("ENOENT") || msg.includes("no such file")) {
          return { ok: false as const, reason: "not-found" as const, byteLength: 0 }
        }
        throw new Error(t('Failed to read binary file: {{msg}}'))
      }
    }),

  /**
   * Watch for file changes in a project directory
   * Emits events when files are modified
   */
  watchChanges: publicProcedure
    .input(z.object({ projectPath: z.string() }))
    .subscription(({ input }) => {
      return observable<{ filename: string; eventType: string }>((emit) => {
        // SECURITY: Validate path is within a registered scope before watching
        assertPathInRegisteredScope(input.projectPath).catch((err) => {
          emit.error(new Error(err instanceof Error ? err.message : "Path not in registered scope"))
        })
        const watcher = watch(input.projectPath, { recursive: true }, (eventType, filename) => {
          if (filename) {
            emit.next({ filename, eventType })
          }
        })

        return () => {
          watcher.close()
        }
      })
    }),

  /**
   * Write pasted text to a file in the session's pasted directory
   * Used for large text pastes that shouldn't be embedded inline
   */
  writePastedText: publicProcedure
    .input(
      z.object({
        conversationId: pastedTextScopeSchema,
        text: z.string(),
        filename: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { conversationId, text, filename } = input

      // Use the backend's unified attachments directory:
      // ~/.local/share/ergatai/attachments/<conversationId>/ on Linux
      const attachmentsDir = join(
        getBackendDataDir(),
        "ergatai",
        "attachments",
        conversationId,
      )
      await mkdir(attachmentsDir, { recursive: true })

      // Generate filename with timestamp
      const finalFilename = filename || `pasted_${Date.now()}.txt`

      // Validate filename doesn't contain path separators or null bytes
      validateFileName(finalFilename)

      const filePath = join(attachmentsDir, finalFilename)

      // Ensure the resolved path stays within the attachments directory
      validatePathSafe(filePath, attachmentsDir)

      // Write file
      await writeFile(filePath, text, "utf-8")

      console.log(`[files] Wrote pasted text to ${filePath} (${text.length} bytes)`)

      return {
        filePath,
        filename: finalFilename,
        size: text.length,
      }
    }),

  /**
   * Append a debug line to the frontend log file
   */
  appendFrontendLog: publicProcedure
    .input(z.object({ message: z.string() }))
    .mutation(async ({ input }) => {
      const logDir = join(app.getPath("userData"), "logs")
      const filePath = join(logDir, "frontend.log")
      mkdirSync(logDir, { recursive: true })
      await appendFile(filePath, input.message + "\n", "utf-8")
      return { ok: true }
    }),

  /**
   * Rename a file or folder
   */
  renameFile: publicProcedure
    .input(z.object({
      absolutePath: z.string(),
      newName: z.string().min(1),
    }))
    .mutation(async ({ input }) => {
      const { absolutePath, newName } = input

      validatePathSafe(absolutePath)
      await assertPathInRegisteredScope(absolutePath)
      validateFileName(newName)

      const dir = dirname(absolutePath)
      const newPath = join(dir, newName)

      // Ensure the new path stays in the same directory
      validatePathSafe(newPath, dir)

      await fsRename(absolutePath, newPath)
      fileListCache.clear()
      return { success: true, newPath }
    }),

  /**
   * Delete a file or folder (move to trash)
   */
  deleteFile: publicProcedure
    .input(z.object({
      absolutePath: z.string(),
    }))
    .mutation(async ({ input }) => {
      validatePathSafe(input.absolutePath)
      await assertPathInRegisteredScope(input.absolutePath)
      await shell.trashItem(input.absolutePath)
      fileListCache.clear()
      return { success: true }
    }),

  /**
   * Download a remote image and cache it under ~/.local/share/ergatai/agent-logos.
   * Returns the absolute local path (or null on failure).
   *
   * NOTE: This endpoint fetches arbitrary URLs. Currently only used for custom
   * agent avatars where core agent logos are bundled as local static assets
   * (see agent-logo-urls.ts). Consider adding URL validation (scheme + host
   * allowlist) if this endpoint is exposed to untrusted input.
   */
  cacheRemoteImage: publicProcedure
    .input(z.object({ url: z.string().url() }))
    .query(async ({ input }) => {
      try {
        const home = process.env.HOME || process.env.USERPROFILE || ""
        const cacheDir = join(home, ".local", "share", "ergatai", "agent-logos")
        await mkdir(cacheDir, { recursive: true })

        const hash = createHash("sha256").update(input.url).digest("hex")
        // Determine extension from URL pathname
        let ext = extname(new URL(input.url).pathname) || ""
        if (!ext || ext.length > 5) ext = ".img"

        const filePath = join(cacheDir, `${hash}${ext}`)

        try {
          await stat(filePath)
          return { path: filePath }
        } catch {
          // not cached yet
        }

        const res = await fetch(input.url)
        if (!res.ok) {
          return { path: null }
        }
        const buf = Buffer.from(await res.arrayBuffer())
        const tmpPath = `${filePath}.tmp`
        await writeFile(tmpPath, buf)
        await fsRename(tmpPath, filePath)
        return { path: filePath }
      } catch (error) {
        console.error("[files] cacheRemoteImage error:", error)
        return { path: null }
      }
    }),
})