import type { ChildProcess, ForkOptions } from 'node:child_process'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import type { PackageJson } from 'yakumo'
import stripAnsi from 'strip-ansi'
import type { StageHandle } from '../state.ts'

export interface WorkspaceEntry {
  id: string
  name: string
}

const TIMESTAMP_PREFIX = /^(?:\d{1,2}:\d{2}:\d{2}(?:\s+[AP]M)?\s+-\s+|\[[^\]]+\]\s+)/
const TS_ERROR_LINE = /^(.+?)(?:\(\d+,\d+\)|:\d+:\d+\s+-):\s+error\s+TS\d+:/

function normalizeSlash(input: string): string {
  return input.replace(/\\/g, '/')
}

export function resolveWorkspacePath(
  filePath: string,
  cwd: string,
  workspaces: Record<string, PackageJson> | undefined
): WorkspaceEntry | null {
  if (!workspaces) return null
  const abs = normalizeSlash(resolve(cwd, filePath))
  const rootAbs = normalizeSlash(resolve(cwd))
  if (abs === `${rootAbs}/tsconfig.temp.json`) return null

  const candidates = Object.keys(workspaces)
    .filter((key) => key !== '')
    .sort((a, b) => b.length - a.length)

  for (const key of candidates) {
    const wsAbs = normalizeSlash(resolve(cwd, '.' + key))
    if (abs === wsAbs || abs.startsWith(wsAbs + '/')) {
      return {
        id: key,
        name: workspaces[key]?.name ?? key.slice(1)
      }
    }
  }
  return null
}

export class TscOutputParser {
  private readonly stage: StageHandle
  private readonly getCwd: () => string
  private readonly getWorkspaces: () => Record<string, PackageJson> | undefined
  private inProjectList = false
  private currentBuildingId: string | null = null
  private partial = ''

  constructor(stage: StageHandle, getCwd: () => string, getWorkspaces: () => Record<string, PackageJson> | undefined) {
    this.stage = stage
    this.getCwd = getCwd
    this.getWorkspaces = getWorkspaces
    this.stage.setUnit('files')
  }

  feedChunk(chunk: string): void {
    const text = this.partial + chunk
    const lines = text.split(/\r?\n/)
    this.partial = lines.pop() ?? ''
    for (const line of lines) {
      this.feedLine(line)
    }
  }

  flush(): void {
    if (this.partial.length > 0) {
      const rest = this.partial
      this.partial = ''
      this.feedLine(rest)
    }
  }

  feedLine(rawLine: string): void {
    const clean = stripAnsi(rawLine).trimEnd()
    if (!clean.trim()) {
      this.inProjectList = false
      return
    }

    const body = clean.replace(TIMESTAMP_PREFIX, '').trim()

    if (this.inProjectList) {
      const item = /^\*\s+(.+)$/.exec(body)
      if (item) {
        const ws = this.resolve(item[1]!)
        if (ws) this.stage.setPackages([ws])
        return
      }
      this.inProjectList = false
    }

    if (body === 'Projects in this build:') {
      this.inProjectList = true
      return
    }

    const upToDate = /^Project '(.+?)' is up to date\b/.exec(body)
    if (upToDate) {
      const ws = this.resolve(upToDate[1]!)
      if (ws) this.stage.markPackage(ws.id, 'cached', { name: ws.name, phase: 'cached' })
      return
    }

    const updatingTimestamps = /^Updating unchanged output timestamps for project '(.+?)'/.exec(body)
    if (updatingTimestamps) {
      const ws = this.resolve(updatingTimestamps[1]!)
      if (ws) this.stage.markPackage(ws.id, 'cached', { name: ws.name, phase: 'cached' })
      return
    }

    const scheduled = /^Project '(.+?)' is (?:out of date|being forcibly rebuilt)\b/.exec(body)
    if (scheduled) {
      const ws = this.resolve(scheduled[1]!)
      if (ws) this.stage.setPackages([ws])
      return
    }

    const building = /^Building project '(.+?)'/.exec(body)
    if (building) {
      const ws = this.resolve(building[1]!)
      if (ws) {
        if (this.currentBuildingId && this.currentBuildingId !== ws.id) {
          const prev = this.stage.state.packages.get(this.currentBuildingId)
          if (prev?.status === 'running') {
            this.stage.markPackage(this.currentBuildingId, 'done', { phase: undefined })
          }
        }
        this.currentBuildingId = ws.id
        this.stage.markPackage(ws.id, 'running', { name: ws.name, phase: 'compiling' })
      }
      return
    }

    const emitted = /^TSFILE:\s+(.+)$/.exec(body)
    if (emitted) {
      const filePath = emitted[1]!.trim()
      const ws = this.resolve(filePath)
      if (ws) {
        const pkg = this.stage.addModules(ws.id, 1, ws.name)
        if (pkg.status === 'pending' || pkg.status === 'running') {
          this.stage.markPackage(ws.id, 'running', { name: ws.name, phase: 'emitting' })
        }
        if (filePath.endsWith('.tsbuildinfo')) {
          this.stage.markPackage(ws.id, 'done', { name: ws.name, phase: undefined })
          if (this.currentBuildingId === ws.id) {
            this.currentBuildingId = null
          }
        }
      }
      return
    }

    const diag = TS_ERROR_LINE.exec(body)
    if (diag) {
      const ws = this.resolve(diag[1]!)
      if (ws) {
        this.stage.markPackage(ws.id, 'failed', {
          name: ws.name,
          phase: 'failed',
          error: body.slice(0, 140)
        })
      }
    }

    this.stage.appendLog(rawLine)
  }

  finishProcess(code: number | null): void {
    this.flush()
    if (code && code !== 0) {
      this.stage.finalize(false, `tsc exited with code ${code}`)
      return
    }
    for (const pkg of this.stage.state.packages.values()) {
      if (pkg.status === 'running') {
        this.stage.markPackage(pkg.id, 'done', { phase: undefined })
      }
    }
    this.currentBuildingId = null
  }

  private resolve(filePath: string): WorkspaceEntry | null {
    return resolveWorkspacePath(filePath, this.getCwd(), this.getWorkspaces())
  }
}

function isTscBinPath(modulePath: string | URL): boolean {
  const value = normalizeSlash(typeof modulePath === 'string' ? modulePath : modulePath.pathname)
  return /\/typescript\/bin\/tsc(?:\.js)?$/i.test(value)
}

export function interceptTscFork(
  stage: StageHandle,
  getCwd: () => string,
  getWorkspaces: () => Record<string, PackageJson> | undefined
): () => void {
  const require = createRequire(import.meta.url)
  const cp = require('node:child_process') as typeof import('node:child_process')
  const origFork = cp.fork

  const patchedFork = function (
    modulePath: string | URL,
    argsOrOptions?: readonly string[] | ForkOptions,
    maybeOptions?: ForkOptions
  ): ChildProcess {
    let args: string[]
    let options: ForkOptions
    if (Array.isArray(argsOrOptions)) {
      args = [...argsOrOptions]
      options = maybeOptions ? { ...maybeOptions } : {}
    } else {
      args = []
      options = argsOrOptions ? { ...(argsOrOptions as ForkOptions) } : {}
    }

    if (!isTscBinPath(modulePath) || !args.some((arg) => arg === '-b' || arg === '--build')) {
      return origFork.call(cp, modulePath, args, options)
    }

    if (!args.includes('--verbose') && !args.includes('-v')) {
      args.push('--verbose')
    }

    // Fork requires an IPC channel; `silent: true` pipes stdout/stderr while keeping IPC + stdin.
    const nextOptions: ForkOptions = { ...options, silent: true }
    delete nextOptions.stdio

    const child = origFork.call(cp, modulePath, args, nextOptions)
    const stdoutParser = new TscOutputParser(stage, getCwd, getWorkspaces)
    const stderrParser = new TscOutputParser(stage, getCwd, getWorkspaces)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => stdoutParser.feedChunk(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => stderrParser.feedChunk(chunk))

    // Attached before tsconfig-utils registers its own close listener so diagnostics flush before process.exit().
    child.on('close', (code) => {
      stderrParser.flush()
      stdoutParser.finishProcess(code)
    })

    return child
  }

  cp.fork = patchedFork as typeof cp.fork
  syncBuiltinESMExports()

  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (cp.fork === patchedFork) {
      cp.fork = origFork
      syncBuiltinESMExports()
    }
  }
}
