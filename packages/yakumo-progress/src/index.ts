import type { Context } from 'cordis'
import { Service } from 'cordis'
import type { Input } from '@cordisjs/cli'
import z from 'schemastery'
import type {} from 'yakumo'
import { registerBundlerAdapters } from './adapters/rolldown.ts'
import { interceptTscFork } from './adapters/tsc.ts'
import { ProgressRenderer, type RendererOptions } from './renderer.ts'
import { StageHandle, type PipelineState, type StageMode, type StageState } from './state.ts'

export * from './state.ts'
export * from './renderer.ts'
export { TscOutputParser, interceptTscFork, resolveWorkspacePath } from './adapters/tsc.ts'
export { type RolldownPlan } from './adapters/rolldown.ts'

declare module 'cordis' {
  interface Context {
    yakumoProgress: YakumoProgress
  }
}

export const inject = ['yakumo', 'std:cli']

export interface Config {
  enabled: boolean
  verbose: boolean
  maxActive: number
  barWidth: number
  liveCommands: string[]
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  verbose: z.boolean().default(false),
  maxActive: z.natural().default(6),
  barWidth: z.natural().default(20),
  liveCommands: z.array(z.string()).default(['tsc', 'rolldown', 'esbuild'])
})

interface PeekResult {
  command: string
  raw: string
  tokens: string[]
  skip: boolean
}

export function peekCommand(input: Input): PeekResult {
  const tokens: Array<{ content: string; quotes?: [string, string] }> = []
  while (!input.isEmpty()) {
    tokens.push(input.next())
  }
  for (let i = tokens.length - 1; i >= 0; i--) {
    input.unshift(tokens[i]!)
  }

  const contents = tokens.map((token) => token.content)
  if (tokens.length === 0) {
    return { command: '', raw: '', tokens: contents, skip: true }
  }

  const hasHelp = tokens.some((token) => !token.quotes && (token.content === '-h' || token.content === '--help'))
  const first = tokens[0]!.content
  const isVersion = !tokens[0]!.quotes && (first === '-v' || first === '--version')
  const skip = hasHelp || isVersion || first === 'help' || first.startsWith('-')

  return {
    command: first,
    raw: contents.join(' '),
    tokens: contents,
    skip
  }
}

export interface PlannedTask {
  name: string
  raw: string
}

export function expandPipelineTasks(
  pipelineName: string,
  pipelines: Record<string, string[]>,
  visited = new Set<string>()
): PlannedTask[] {
  if (visited.has(pipelineName)) return []
  visited.add(pipelineName)
  const tasks = pipelines[pipelineName] ?? []
  const result: PlannedTask[] = []
  for (const raw of tasks) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const name = trimmed.split(/\s+/, 1)[0]!
    if (pipelines[name]) {
      if (!visited.has(name)) {
        result.push(...expandPipelineTasks(name, pipelines, new Set(visited)))
      }
    } else {
      result.push({ name, raw: trimmed })
    }
  }
  return result
}

function createStageState(name: string, raw: string, index: number, total: number, mode: StageMode): StageState {
  return {
    name,
    raw,
    index,
    total,
    mode,
    status: 'pending',
    unit: name === 'tsc' ? 'files' : 'modules',
    packages: new Map(),
    bufferedLogs: []
  }
}

export class YakumoProgress extends Service {
  readonly renderer: ProgressRenderer
  private activePipeline: PipelineState | null = null
  private stageCursor = 0
  private activeStage: StageHandle | null = null

  constructor(ctx: Context, rendererOptions?: RendererOptions) {
    super(ctx, 'yakumoProgress')
    this.renderer = new ProgressRenderer(rendererOptions)
  }

  getActivePipeline(): PipelineState | null {
    return this.activePipeline
  }

  getActiveStage(): StageHandle | null {
    return this.activeStage
  }

  beginPipeline(name: string, stages: StageState[]): PipelineState {
    const pipeline: PipelineState = {
      name,
      stages,
      startedAt: Date.now()
    }
    this.activePipeline = pipeline
    this.stageCursor = 0
    return pipeline
  }

  nextStage(command: string, raw: string, mode: StageMode): StageState {
    if (this.activePipeline && this.stageCursor < this.activePipeline.stages.length) {
      const planned = this.activePipeline.stages[this.stageCursor++]!
      return planned
    }
    const index = this.activePipeline ? this.activePipeline.stages.length : 0
    const stage = createStageState(command, raw, index, index + 1, mode)
    this.activePipeline?.stages.push(stage)
    return stage
  }

  async runStage<T>(stage: StageState, fn: (handle: StageHandle) => Promise<T>): Promise<T> {
    stage.status = 'running'
    stage.startedAt = Date.now()
    const handle = new StageHandle(stage, {
      onUpdate: (s) => this.renderer.onStageUpdate(s),
      onPackageDone: (s, pkg) => this.renderer.onPackageDone(s, pkg),
      onEnd: (s) => this.renderer.onStageEnd(s)
    })

    const prevStage = this.activeStage
    this.activeStage = handle
    this.renderer.onStageStart(stage)

    try {
      const result = await fn(handle)
      handle.finalize(true)
      return result
    } catch (error) {
      handle.finalize(false, error)
      throw error
    } finally {
      this.activeStage = prevStage
    }
  }

  endPipeline(ok: boolean): void {
    const pipeline = this.activePipeline
    if (!pipeline) return
    pipeline.endedAt = Date.now()
    this.activePipeline = null
    this.stageCursor = 0
    this.renderer.onPipelineEnd(pipeline, ok)
  }

  dispose(): void {
    this.renderer.dispose()
    this.activePipeline = null
    this.activeStage = null
    this.stageCursor = 0
  }
}

export function apply(ctx: Context, rawConfig: Partial<Config> = {}): void {
  const config = Config(rawConfig as Config)
  const progress = new YakumoProgress(ctx, {
    verbose: config.verbose,
    maxActive: config.maxActive,
    barWidth: config.barWidth
  })

  if (!config.enabled) return

  const liveSet = new Set(config.liveCommands)
  registerBundlerAdapters(ctx, () => progress.getActiveStage())

  const cli = ctx.std.cli
  const origExecute = cli.execute.bind(cli)

  const runLeafStage = async (stage: StageState, input: Input, args?: any[], options?: Record<string, any>) => {
    const isTscClean = stage.name === 'tsc' && (stage.raw.includes('--clean') || Boolean(options?.clean))
    if (isTscClean) {
      stage.mode = 'passthrough'
    }

    return progress.runStage(stage, async (handle) => {
      const restoreTsc =
        stage.name === 'tsc' && !isTscClean
          ? interceptTscFork(
              handle,
              () => ctx.yakumo.cwd,
              () => ctx.yakumo.workspaces
            )
          : null
      try {
        return await origExecute(input, args, options)
      } finally {
        restoreTsc?.()
      }
    })
  }

  ctx.effect(() => {
    cli.execute = async (input, args, options) => {
      const peek = peekCommand(input)
      if (peek.skip || !peek.command) {
        return origExecute(input, args, options)
      }

      const pipelines = ctx.yakumo.config.pipeline ?? {}

      if (progress.getActivePipeline()) {
        if (pipelines[peek.command]) {
          return origExecute(input, args, options)
        }
        const mode: StageMode = liveSet.has(peek.command) ? 'live' : 'passthrough'
        const stage = progress.nextStage(peek.command, peek.raw, mode)
        return runLeafStage(stage, input, args, options)
      }

      if (pipelines[peek.command]) {
        const planned = expandPipelineTasks(peek.command, pipelines)
        const stages = planned.map((task, index) =>
          createStageState(task.name, task.raw, index, planned.length, liveSet.has(task.name) ? 'live' : 'passthrough')
        )
        progress.beginPipeline(peek.command, stages)
        let ok = false
        try {
          const output = await origExecute(input, args, options)
          ok = true
          return output
        } finally {
          progress.endPipeline(ok)
        }
      }

      if (liveSet.has(peek.command)) {
        const isTscClean = peek.command === 'tsc' && (peek.tokens.includes('--clean') || Boolean(options?.clean))
        const stage = createStageState(peek.command, peek.raw, 0, 1, isTscClean ? 'passthrough' : 'live')
        progress.beginPipeline(peek.command, [stage])
        let ok = false
        try {
          const output = await runLeafStage(stage, input, args, options)
          ok = true
          return output
        } finally {
          progress.endPipeline(ok)
        }
      }

      return origExecute(input, args, options)
    }

    return () => {
      cli.execute = origExecute
      progress.dispose()
    }
  })
}
