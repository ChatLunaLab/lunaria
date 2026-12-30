import type { Context } from 'cordis'
import type { InputOptions, OutputOptions, Plugin } from 'rolldown'
import type {} from 'yakumo'
import { errorMessage, type StageHandle } from '../state.ts'

export interface RolldownPlan {
  path: string
  name: string
  entries: number
}

interface BuildRequestLike extends InputOptions {
  output?: OutputOptions
}

declare module 'yakumo' {
  namespace Yakumo {
    interface Events {
      'rolldown/start'(plans: RolldownPlan[], next: () => Promise<void>): Promise<void>
      rolldown(path: string, options: BuildRequestLike, next: () => Promise<void>): Promise<void>
      esbuild(path: string, options: unknown, next: () => Promise<void>): Promise<void>
    }
  }
}

function createRolldownProgressPlugin(onPhase: (phase: string) => void, onModule: () => void): Plugin {
  return {
    name: 'yakumo-progress',
    buildStart() {
      onPhase('resolving')
    },
    moduleParsed() {
      onModule()
      onPhase('transforming')
    },
    renderStart() {
      onPhase('rendering')
    },
    writeBundle() {
      onPhase('writing')
    }
  }
}

function appendPlugin(plugins: InputOptions['plugins'], plugin: Plugin): InputOptions['plugins'] {
  if (Array.isArray(plugins)) return [...plugins, plugin]
  if (plugins) return [plugins, plugin]
  return [plugin]
}

export function registerBundlerAdapters(ctx: Context, getActiveStage: () => StageHandle | null): void {
  ctx.yakumo.on('rolldown/start', async (plans, next) => {
    const stage = getActiveStage()
    if (stage) {
      stage.setUnit('modules')
      stage.setPackages(
        plans.map((plan) => ({
          id: plan.path,
          name: plan.name,
          entriesTotal: plan.entries
        }))
      )
    }
    return next()
  })

  ctx.yakumo.on('rolldown', async (path, options, next) => {
    const stage = getActiveStage()
    if (!stage) return next()

    const name = ctx.yakumo.workspaces?.[path]?.name ?? path.replace(/^\//, '')
    stage.setUnit('modules')
    stage.startEntry(path, name, 'resolving')

    const plugin = createRolldownProgressPlugin(
      (phase) => stage.updatePackage(path, { phase }),
      () => stage.addModules(path, 1, name)
    )
    options.plugins = appendPlugin(options.plugins, plugin)

    try {
      await next()
      stage.completeEntry(path, true)
    } catch (error) {
      stage.completeEntry(path, false, errorMessage(error))
      throw error
    }
  })

  ctx.yakumo.on('esbuild', async (path, _options, next) => {
    const stage = getActiveStage()
    if (!stage) return next()

    const name = ctx.yakumo.workspaces?.[path]?.name ?? path.replace(/^\//, '')
    stage.setUnit('files')
    stage.startEntry(path, name, 'bundling')

    try {
      await next()
      stage.completeEntry(path, true)
    } catch (error) {
      stage.completeEntry(path, false, errorMessage(error))
      throw error
    }
  })
}
