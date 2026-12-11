import nodePath from 'node:path'
import { realpath } from 'node:fs/promises'

/** Path rules to apply; the current platform's when omitted. */
export type Platform = 'posix' | 'win32'

export interface ResolveOptions {
  /** The directory a relative path resolves against. */
  cwd: string
  /** The directory `~` expands to. Without it, `~` is an ordinary name, as it is for Node's `fs`. */
  home?: string | undefined
  platform?: Platform | undefined
}

export interface PlatformOptions {
  platform?: Platform | undefined
}

function pathOf(platform: Platform | undefined): nodePath.PlatformPath {
  return platform === undefined ? nodePath : nodePath[platform]
}

/**
 * Resolves `input` to an absolute, normalized path: `~` and `~/…` against `home` when it is given, relative paths
 * against `cwd`. `..` segments are folded lexically, so pass the result, not the input, to the file system:
 * otherwise `link/..` may be resolved through a symlink to somewhere else.
 */
export function resolvePath(input: string, options: ResolveOptions): string {
  const path = pathOf(options.platform)
  const { home } = options
  const tilde = input === '~' || input.startsWith('~/') || (path.sep === '\\' && input.startsWith('~\\'))
  if (home !== undefined && tilde) return path.resolve(home, input.slice(2))
  return path.resolve(options.cwd, input)
}

/**
 * Whether `child` is `parent` or lies below it, compared as written: symlinks are not followed. Windows paths
 * compare case-insensitively and a path on another drive is never inside.
 */
export function isInside(parent: string, child: string, options: PlatformOptions = {}): boolean {
  const path = pathOf(options.platform)
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * The real location of an absolute path on this machine, with every symlink followed. A path that does not exist
 * yet resolves its nearest existing ancestor and keeps the missing tail, so a file about to be created is placed
 * where it would really land.
 */
export async function realPath(path: string): Promise<string> {
  const missing: string[] = []
  let current = nodePath.resolve(path)
  for (;;) {
    try {
      return nodePath.join(await realpath(current), ...missing)
    } catch (error) {
      if (!isMissing(error)) throw error
      const parent = nodePath.dirname(current)
      if (parent === current) return nodePath.resolve(path)
      missing.unshift(nodePath.basename(current))
      current = parent
    }
  }
}

/**
 * `isInside` on real locations: both paths have their symlinks followed first, so a link inside `parent` that
 * points outside is outside. It fails closed: a path whose real location cannot be read (a symlink loop, no
 * permission) is outside. The answer holds only until the file system changes.
 */
export async function isInsideReal(parent: string, child: string): Promise<boolean> {
  try {
    return isInside(await realPath(parent), await realPath(child))
  } catch {
    return false
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}
