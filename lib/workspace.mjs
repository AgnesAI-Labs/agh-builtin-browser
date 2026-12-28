import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'

/** The directory file grants and screenshots are confined to. */
export function workspaceRoot() {
  const candidate = process.env.AGH_WORKSPACE || process.env.AGH_CWD || process.cwd()
  return resolve(candidate || tmpdir())
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.zip': 'application/zip', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export function mimeFor(path) {
  return MIME[extname(String(path)).toLowerCase()] || 'application/octet-stream'
}

/**
 * Resolve a path the model supplied and refuse anything that leaves the workspace.
 * Symlinks are resolved before the containment test so a link cannot escape it.
 */
export function containInWorkspace(input, { mustExist = true, label = 'path' } = {}) {
  const raw = String(input == null ? '' : input).trim()
  if (!raw) throw new Error(`${label}_missing: a ${label} is required`)
  if (!isAbsolute(raw)) throw new Error(`not_absolute: ${label} must be an absolute path inside the workspace`)
  const root = workspaceRoot()
  let real
  try {
    real = realpathSync(raw)
  } catch (err) {
    if (mustExist) throw new Error(`${label}_not_found: ${basename(raw)} does not exist`)
    // For a not-yet-written file, resolve the existing parent directory instead.
    real = join(realpathSync(dirname(resolve(raw))), basename(resolve(raw)))
  }
  const rootReal = (() => { try { return realpathSync(root) } catch { return root } })()
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new Error(`outside_workspace: ${label} must live under the task workspace (${basename(rootReal)})`)
  }
  return { path: real, root: rootReal, size: mustExist ? statSync(real).size : 0 }
}

/** A destination for a file the plugin writes: either an explicit contained path or a temp file. */
export function containedOutputPath(input, { label = 'path', extension = '.png' } = {}) {
  if (input == null || String(input).trim() === '') {
    return join(tmpdir(), `agh-browser-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${extension}`)
  }
  const raw = String(input).trim()
  const target = isAbsolute(raw) ? raw : join(workspaceRoot(), raw)
  const { path } = containInWorkspace(target, { mustExist: false, label })
  return path
}
