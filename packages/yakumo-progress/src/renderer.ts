import kleur from 'kleur'
import logSymbols from 'log-symbols'
import ora, { type Ora } from 'ora'
import { getStageStats, type PackageState, type PipelineState, type StageState } from './state.ts'

export interface RendererOptions {
  stream?: NodeJS.WritableStream
  isTTY?: boolean
  maxActive?: number
  barWidth?: number
  verbose?: boolean
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = ((ms % 60_000) / 1000).toFixed(1)
  return `${minutes}m ${seconds}s`
}

function renderBar(completed: number, total: number, width: number): string {
  if (total <= 0) return ''
  const ratio = Math.max(0, Math.min(1, completed / total))
  const filled = Math.round(ratio * width)
  return `[${kleur.cyan('█'.repeat(filled))}${kleur.dim('░'.repeat(width - filled))}]`
}

function stagePrefix(stage: StageState): string {
  return stage.total > 1 ? `[${stage.index + 1}/${stage.total}] ` : ''
}

export class ProgressRenderer {
  private readonly stream: NodeJS.WritableStream
  private readonly isTTY: boolean | undefined
  private readonly maxActive: number
  private readonly barWidth: number
  private readonly verbose: boolean

  private spinner: Ora | null = null
  private activeStage: StageState | null = null
  private readonly endedStages = new WeakSet<StageState>()
  private readonly printedFailures = new WeakSet<PackageState>()

  constructor(options: RendererOptions = {}) {
    this.stream = options.stream ?? process.stdout
    this.isTTY = options.isTTY
    this.maxActive = options.maxActive ?? 6
    this.barWidth = options.barWidth ?? 20
    this.verbose = options.verbose ?? false
  }

  onStageStart(stage: StageState): void {
    stage.startedAt ??= Date.now()
    const label = `${stagePrefix(stage)}${stage.raw}`
    if (stage.mode === 'passthrough') {
      this.writeLine(`${kleur.cyan('▸')} ${kleur.bold(label)}`)
      return
    }
    this.activeStage = stage
    // ora@8 computes `lineWidth / (stream.columns ?? 80)`, which loops forever when a PTY reports 0 columns.
    const ttyStream = this.stream as Partial<NodeJS.WriteStream>
    const hasWidth = ttyStream.columns === undefined || ttyStream.columns > 0
    const isEnabled =
      hasWidth && (this.isTTY ?? (Boolean(ttyStream.isTTY) && !process.env.CI && process.env.TERM !== 'dumb'))
    this.spinner = ora({
      stream: this.stream,
      isEnabled,
      discardStdin: false,
      text: isEnabled ? this.formatLiveText(stage) : kleur.bold(label)
    }).start()
  }

  onStageUpdate(stage: StageState): void {
    if (!this.spinner || this.activeStage !== stage) return
    this.spinner.text = this.formatLiveText(stage)
  }

  onPackageDone(stage: StageState, pkg: PackageState): void {
    if (this.spinner?.isSpinning) return
    if (pkg.status === 'failed') {
      const detail = pkg.error ? `: ${pkg.error}` : ''
      this.writeLine(`  ${logSymbols.error} ${pkg.name}${detail}`)
      this.printedFailures.add(pkg)
      return
    }
    if (!this.verbose) return
    if (pkg.status === 'cached') {
      this.writeLine(`  ${kleur.dim(`- ${pkg.name}  cached`)}`)
      return
    }
    const meta: string[] = []
    if (pkg.startedAt !== undefined && pkg.endedAt !== undefined) {
      meta.push(formatDuration(pkg.endedAt - pkg.startedAt))
    }
    if (pkg.modules > 0) {
      meta.push(`${pkg.modules} ${stage.unit}`)
    }
    const suffix = meta.length > 0 ? `  ${kleur.dim(meta.join(', '))}` : ''
    this.writeLine(`  ${logSymbols.success} ${pkg.name}${suffix}`)
  }

  onStageEnd(stage: StageState): void {
    if (this.endedStages.has(stage)) return
    this.endedStages.add(stage)

    const ok = stage.status === 'done'
    const summary = this.formatFinalText(stage, ok)

    if (this.spinner && this.activeStage === stage) {
      if (ok) this.spinner.succeed(summary)
      else this.spinner.fail(summary)
      this.spinner = null
      this.activeStage = null
    } else {
      this.writeLine(`${ok ? logSymbols.success : logSymbols.error} ${summary}`)
    }

    if (!ok) {
      for (const pkg of stage.packages.values()) {
        if (pkg.status === 'failed' && !this.printedFailures.has(pkg)) {
          const detail = pkg.error ? `: ${pkg.error}` : ''
          this.writeLine(`  ${logSymbols.error} ${pkg.name}${detail}`)
        }
      }
    }

    for (const line of stage.bufferedLogs) {
      this.writeLine(line)
    }
  }

  onPipelineEnd(pipeline: PipelineState, ok: boolean): void {
    this.dispose()
    if (pipeline.stages.length <= 1) return
    const elapsed = formatDuration((pipeline.endedAt ?? Date.now()) - pipeline.startedAt)
    if (ok) {
      this.writeLine(`${logSymbols.success} ${kleur.bold('Done')} ${kleur.dim('in')} ${kleur.green(elapsed)}`)
    } else {
      this.writeLine(`${logSymbols.error} ${kleur.red().bold('Failed')} ${kleur.dim(`in ${elapsed}`)}`)
    }
  }

  dispose(): void {
    if (this.spinner) {
      this.spinner.stop()
      this.spinner = null
    }
    this.activeStage = null
  }

  private formatLiveText(stage: StageState): string {
    const stats = getStageStats(stage)
    const elapsed = stage.startedAt !== undefined ? formatDuration(Date.now() - stage.startedAt) : '0ms'
    const label = `${stagePrefix(stage)}${stage.raw}`

    const header =
      stats.total > 0
        ? `${kleur.bold(label)} ${renderBar(stats.completed, stats.total, this.barWidth)} ${stats.completed}/${stats.total} ${stats.total === 1 ? 'package' : 'packages'} ${kleur.dim(`(${Math.round((stats.completed / stats.total) * 100)}%)  ${elapsed}`)}`
        : `${kleur.bold(label)}  ${kleur.dim(elapsed)}`

    const active = [...stage.packages.values()].filter((pkg) => pkg.status === 'running')
    if (active.length === 0) return header

    const visible = active.slice(0, this.maxActive)
    const hidden = active.length - visible.length
    const nameWidth = Math.min(32, Math.max(...visible.map((pkg) => pkg.name.length)))
    const lines = [header]

    for (const pkg of visible) {
      const paddedName = pkg.name.padEnd(nameWidth)
      const phaseText = pkg.phase ? kleur.cyan(pkg.phase) : kleur.dim('running')
      const extras: string[] = []
      if (pkg.modules > 0) extras.push(`${pkg.modules} ${stage.unit}`)
      if (pkg.entriesTotal > 1) extras.push(`(${pkg.entriesDone}/${pkg.entriesTotal})`)
      const extraText = extras.length > 0 ? `  ${kleur.dim(extras.join(' '))}` : ''
      lines.push(`    ${paddedName}  ${phaseText}${extraText}`)
    }

    if (hidden > 0) {
      lines.push(`    ${kleur.dim(`...and ${hidden} more`)}`)
    }

    return lines.join('\n')
  }

  private formatFinalText(stage: StageState, ok: boolean): string {
    const duration =
      stage.startedAt !== undefined && stage.endedAt !== undefined
        ? formatDuration(stage.endedAt - stage.startedAt)
        : ''
    const label = `${stagePrefix(stage)}${stage.raw}`
    const styledLabel = ok ? kleur.bold(label) : kleur.red().bold(label)

    const stats = getStageStats(stage)
    let summary = ''
    if (stats.total > 0) {
      const noun = stats.total === 1 ? 'package' : 'packages'
      if (stats.failed > 0) {
        const passed = stats.completed - stats.failed
        summary = `${kleur.dim(`${passed}/${stats.total} ${noun},`)} ${kleur.red(`${stats.failed} failed`)}`
      } else {
        const details: string[] = []
        if (stats.cached > 0) {
          details.push(`${stats.rebuilt} rebuilt`, `${stats.cached} cached`)
        }
        if (stats.modules > 0) {
          details.push(`${stats.modules} ${stage.unit}`)
        }
        const detailText = details.length > 0 ? ` (${details.join(', ')})` : ''
        summary = kleur.dim(`${stats.total} ${noun}${detailText}`)
      }
    }

    const timeText = duration ? (ok ? `${kleur.dim('in')} ${kleur.green(duration)}` : kleur.dim(`in ${duration}`)) : ''

    if (summary && timeText) return `${styledLabel}  ${summary} ${timeText}`
    if (summary) return `${styledLabel}  ${summary}`
    if (timeText) return `${styledLabel} ${timeText}`
    return styledLabel
  }

  private writeLine(line: string): void {
    this.stream.write(line + '\n')
  }
}
