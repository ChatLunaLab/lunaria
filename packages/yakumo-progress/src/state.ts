export type PackageStatus = 'pending' | 'running' | 'done' | 'cached' | 'failed'
export type StageMode = 'live' | 'passthrough'
export type StageStatus = 'pending' | 'running' | 'done' | 'failed'
export type ProgressUnit = 'modules' | 'files'

export interface PackageSeed {
  id: string
  name?: string
  entriesTotal?: number
}

export interface PackageState {
  id: string
  name: string
  status: PackageStatus
  phase?: string
  modules: number
  entriesTotal: number
  entriesDone: number
  activeEntries: number
  startedAt?: number
  endedAt?: number
  error?: string
}

export interface StageState {
  name: string
  raw: string
  index: number
  total: number
  mode: StageMode
  status: StageStatus
  unit: ProgressUnit
  packages: Map<string, PackageState>
  startedAt?: number
  endedAt?: number
  error?: string
  bufferedLogs: string[]
}

export interface PipelineState {
  name: string
  stages: StageState[]
  startedAt: number
  endedAt?: number
}

export interface StageStats {
  total: number
  completed: number
  rebuilt: number
  cached: number
  failed: number
  running: number
  modules: number
}

export interface StageCallbacks {
  onUpdate(stage: StageState): void
  onPackageDone?(stage: StageState, pkg: PackageState): void
  onEnd(stage: StageState): void
}

export function getStageStats(stage: StageState): StageStats {
  let rebuilt = 0
  let cached = 0
  let failed = 0
  let running = 0
  let modules = 0
  for (const pkg of stage.packages.values()) {
    modules += pkg.modules
    if (pkg.status === 'done') rebuilt++
    else if (pkg.status === 'cached') cached++
    else if (pkg.status === 'failed') failed++
    else if (pkg.status === 'running') running++
  }
  const total = stage.packages.size
  return {
    total,
    completed: rebuilt + cached + failed,
    rebuilt,
    cached,
    failed,
    running,
    modules
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export class StageHandle {
  readonly state: StageState
  private readonly callbacks: StageCallbacks
  private finalized = false

  constructor(state: StageState, callbacks: StageCallbacks) {
    this.state = state
    this.callbacks = callbacks
  }

  get isFinalized(): boolean {
    return this.finalized
  }

  setUnit(unit: ProgressUnit): void {
    this.state.unit = unit
  }

  setPackages(seeds: PackageSeed[]): void {
    for (const seed of seeds) {
      const existing = this.state.packages.get(seed.id)
      if (existing) {
        if (seed.name) existing.name = seed.name
        if (seed.entriesTotal !== undefined) existing.entriesTotal = seed.entriesTotal
      } else {
        this.state.packages.set(seed.id, {
          id: seed.id,
          name: seed.name ?? seed.id,
          status: 'pending',
          modules: 0,
          entriesTotal: seed.entriesTotal ?? 0,
          entriesDone: 0,
          activeEntries: 0
        })
      }
    }
    this.callbacks.onUpdate(this.state)
  }

  ensurePackage(id: string, name?: string): PackageState {
    let pkg = this.state.packages.get(id)
    if (!pkg) {
      pkg = {
        id,
        name: name ?? id,
        status: 'pending',
        modules: 0,
        entriesTotal: 0,
        entriesDone: 0,
        activeEntries: 0
      }
      this.state.packages.set(id, pkg)
    } else if (name && pkg.name === pkg.id) {
      pkg.name = name
    }
    return pkg
  }

  startEntry(id: string, name?: string, phase?: string): PackageState {
    const pkg = this.ensurePackage(id, name)
    pkg.activeEntries++
    if (pkg.status === 'pending' || pkg.status === 'done' || pkg.status === 'cached') {
      pkg.status = 'running'
    }
    pkg.startedAt ??= Date.now()
    if (phase) pkg.phase = phase
    this.callbacks.onUpdate(this.state)
    return pkg
  }

  updatePackage(
    id: string,
    patch: Partial<Pick<PackageState, 'name' | 'status' | 'phase' | 'modules' | 'error'>>
  ): PackageState {
    const pkg = this.ensurePackage(id, patch.name)
    if (patch.name !== undefined) pkg.name = patch.name
    if (patch.phase !== undefined) pkg.phase = patch.phase
    if (patch.modules !== undefined) pkg.modules = patch.modules
    if (patch.error !== undefined) pkg.error = patch.error
    if (patch.status !== undefined) {
      pkg.status = patch.status
      if (patch.status === 'running') {
        pkg.startedAt ??= Date.now()
      } else if (patch.status === 'done' || patch.status === 'cached' || patch.status === 'failed') {
        pkg.endedAt = Date.now()
      }
    }
    this.callbacks.onUpdate(this.state)
    return pkg
  }

  addModules(id: string, delta = 1, name?: string): PackageState {
    const pkg = this.ensurePackage(id, name)
    pkg.modules += delta
    this.callbacks.onUpdate(this.state)
    return pkg
  }

  completeEntry(id: string, ok: boolean, error?: string): PackageState {
    const pkg = this.ensurePackage(id)
    pkg.activeEntries = Math.max(0, pkg.activeEntries - 1)
    pkg.entriesDone++
    if (!ok) {
      pkg.status = 'failed'
      pkg.phase = 'failed'
      pkg.error = error ?? pkg.error
      pkg.endedAt = Date.now()
      this.callbacks.onPackageDone?.(this.state, pkg)
    } else if (pkg.status !== 'failed') {
      const finished = pkg.entriesTotal > 0 ? pkg.entriesDone >= pkg.entriesTotal : pkg.activeEntries === 0
      if (finished) {
        pkg.status = 'done'
        pkg.phase = undefined
        pkg.endedAt = Date.now()
        this.callbacks.onPackageDone?.(this.state, pkg)
      }
    }
    this.callbacks.onUpdate(this.state)
    return pkg
  }

  markPackage(
    id: string,
    status: PackageStatus,
    patch?: Partial<Pick<PackageState, 'name' | 'phase' | 'error'>>
  ): PackageState {
    const pkg = this.ensurePackage(id, patch?.name)
    const prev = pkg.status
    if (patch?.name !== undefined) pkg.name = patch.name
    if (patch?.phase !== undefined) pkg.phase = patch.phase
    if (patch?.error !== undefined) pkg.error = patch.error
    // Keep failed status sticky when subsequent lines arrive for the same package.
    if (prev !== 'failed' || status === 'failed') {
      pkg.status = status
    }
    if (pkg.status === 'running') {
      pkg.startedAt ??= Date.now()
    } else if (pkg.status === 'done' || pkg.status === 'cached' || pkg.status === 'failed') {
      pkg.endedAt = Date.now()
      if (prev !== pkg.status) {
        this.callbacks.onPackageDone?.(this.state, pkg)
      }
    }
    this.callbacks.onUpdate(this.state)
    return pkg
  }

  appendLog(line: string): void {
    this.state.bufferedLogs.push(line)
  }

  finalize(ok: boolean, error?: unknown): void {
    if (this.finalized) return
    this.finalized = true
    const now = Date.now()
    this.state.endedAt = now
    this.state.status = ok ? 'done' : 'failed'
    if (!ok && error !== undefined) {
      this.state.error = errorMessage(error)
    }
    for (const pkg of this.state.packages.values()) {
      if (pkg.status === 'running') {
        pkg.status = ok ? 'done' : 'failed'
        pkg.endedAt = now
      }
    }
    this.callbacks.onEnd(this.state)
  }
}
