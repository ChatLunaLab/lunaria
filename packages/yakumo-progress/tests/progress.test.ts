import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { Context } from 'cordis'
import Cli, { Input } from '@cordisjs/cli'
import stripAnsi from 'strip-ansi'
import Yakumo, { type PackageJson } from 'yakumo'
import {
  apply as applyProgress,
  expandPipelineTasks,
  getStageStats,
  interceptTscFork,
  peekCommand,
  ProgressRenderer,
  StageHandle,
  TscOutputParser,
  type StageState
} from '../src/index.ts'

function createStage(overrides: Partial<StageState> = {}): StageState {
  return {
    name: 'rolldown',
    raw: 'rolldown',
    index: 0,
    total: 1,
    mode: 'live',
    status: 'running',
    unit: 'modules',
    packages: new Map(),
    startedAt: Date.now(),
    bufferedLogs: [],
    ...overrides
  }
}

function captureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough()
  const chunks: string[] = []
  stream.on('data', (chunk) => chunks.push(chunk.toString('utf8')))
  return {
    stream,
    read: () => stripAnsi(chunks.join(''))
  }
}

describe('StageHandle state machine', () => {
  it('aggregates multi-entry packages and completes only after all entries finish', () => {
    const stage = createStage()
    const handle = new StageHandle(stage, {
      onUpdate() {},
      onEnd() {}
    })

    handle.setPackages([
      { id: '/packages/a', name: '@scope/a', entriesTotal: 2 },
      { id: '/packages/b', name: '@scope/b', entriesTotal: 1 }
    ])

    handle.startEntry('/packages/a', '@scope/a', 'resolving')
    handle.startEntry('/packages/a', '@scope/a', 'transforming')
    handle.addModules('/packages/a', 5)
    handle.completeEntry('/packages/a', true)

    assert.equal(stage.packages.get('/packages/a')?.status, 'running')
    assert.equal(getStageStats(stage).completed, 0)

    handle.completeEntry('/packages/a', true)
    assert.equal(stage.packages.get('/packages/a')?.status, 'done')
    assert.equal(getStageStats(stage).completed, 1)

    handle.startEntry('/packages/b', '@scope/b', 'resolving')
    handle.completeEntry('/packages/b', true)
    assert.deepEqual(getStageStats(stage), {
      total: 2,
      completed: 2,
      rebuilt: 2,
      cached: 0,
      failed: 0,
      running: 0,
      modules: 5
    })
  })

  it('keeps package failure sticky even if a sibling entry succeeds', () => {
    const stage = createStage()
    const handle = new StageHandle(stage, {
      onUpdate() {},
      onEnd() {}
    })

    handle.setPackages([{ id: '/packages/a', name: '@scope/a', entriesTotal: 2 }])
    handle.startEntry('/packages/a')
    handle.startEntry('/packages/a')
    handle.completeEntry('/packages/a', false, 'Missing dependency: foo')
    handle.completeEntry('/packages/a', true)

    const pkg = stage.packages.get('/packages/a')
    assert.equal(pkg?.status, 'failed')
    assert.equal(pkg?.error, 'Missing dependency: foo')
    assert.equal(getStageStats(stage).failed, 1)
  })
})

describe('TscOutputParser', () => {
  const cwd = '/repo'
  const workspaces: Record<string, PackageJson> = {
    '': { name: 'root', version: '0.0.0' },
    '/packages/a': { name: '@scope/a', version: '1.0.0' },
    '/packages/b': { name: '@scope/b', version: '1.0.0' }
  }

  it('tracks rebuilt, cached, emitted files and ignores tsconfig.temp.json', () => {
    const stage = createStage({ name: 'tsc', raw: 'tsc', unit: 'files' })
    const handle = new StageHandle(stage, {
      onUpdate() {},
      onEnd() {}
    })
    const parser = new TscOutputParser(
      handle,
      () => cwd,
      () => workspaces
    )

    const sample = [
      '06:26:03 AM - Projects in this build:\r',
      '    * packages/a/tsconfig.json',
      '    * packages/b/tsconfig.json',
      '    * tsconfig.temp.json',
      '',
      "06:26:03 AM - Project 'packages/a/tsconfig.json' is up to date because newest input is older",
      "06:26:03 AM - Project 'packages/b/tsconfig.json' is being forcibly rebuilt",
      "06:26:03 AM - Building project 'packages/b/tsconfig.json'...",
      'TSFILE: /repo/packages/b/lib/index.d.ts',
      'TSFILE: /repo/packages/b/lib/index.js',
      'TSFILE: /repo/packages/b/tsconfig.tsbuildinfo',
      ''
    ].join('\n')

    // Feed in small irregular chunks to verify boundary buffering.
    for (let i = 0; i < sample.length; i += 19) {
      parser.feedChunk(sample.slice(i, i + 19))
    }
    parser.finishProcess(0)

    assert.equal(stage.packages.size, 2)
    assert.equal(stage.packages.get('/packages/a')?.status, 'cached')
    assert.equal(stage.packages.get('/packages/b')?.status, 'done')
    assert.equal(stage.packages.get('/packages/b')?.modules, 3)
    assert.equal(stage.bufferedLogs.length, 0)
  })

  it('preserves TypeScript diagnostics and marks failing packages', () => {
    const stage = createStage({ name: 'tsc', raw: 'tsc', unit: 'files' })
    let ended = false
    const handle = new StageHandle(stage, {
      onUpdate() {},
      onEnd() {
        ended = true
      }
    })
    const parser = new TscOutputParser(
      handle,
      () => cwd,
      () => workspaces
    )

    parser.feedChunk(
      [
        '06:26:03 AM - Projects in this build:',
        '    * packages/a/tsconfig.json',
        "06:26:03 AM - Building project 'packages/a/tsconfig.json'...",
        "packages/a/src/index.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        'Found 1 error.',
        ''
      ].join('\n')
    )
    parser.finishProcess(2)

    assert.equal(ended, true)
    assert.equal(stage.status, 'failed')
    assert.equal(stage.packages.get('/packages/a')?.status, 'failed')
    assert.equal(stage.bufferedLogs.length, 2)
    assert.match(stage.bufferedLogs[0]!, /TS2322/)
  })
})

describe('CLI peeking and pipeline expansion', () => {
  it('peeks tokens without consuming Input', () => {
    const input = new Input.String('rolldown --minify foo')
    const peek = peekCommand(input)
    assert.equal(peek.command, 'rolldown')
    assert.equal(peek.raw, 'rolldown --minify foo')
    assert.equal(peek.skip, false)

    const drained: string[] = []
    while (!input.isEmpty()) drained.push(input.next().content)
    assert.deepEqual(drained, ['rolldown', '--minify', 'foo'])
  })

  it('skips help and version invocations', () => {
    assert.equal(peekCommand(new Input.String('build --help')).skip, true)
    assert.equal(peekCommand(new Input.String('help rolldown')).skip, true)
    assert.equal(peekCommand(new Input.String('--version')).skip, true)
  })

  it('expands nested pipelines safely without infinite loops', () => {
    const tasks = expandPipelineTasks('all', {
      all: ['build', 'test'],
      build: ['tsc', 'rolldown --minify'],
      loop: ['loop']
    })
    assert.deepEqual(tasks, [
      { name: 'tsc', raw: 'tsc' },
      { name: 'rolldown', raw: 'rolldown --minify' },
      { name: 'test', raw: 'test' }
    ])
    assert.deepEqual(expandPipelineTasks('loop', { loop: ['loop'] }), [])
  })
})

describe('ProgressRenderer with ora', () => {
  it('renders plain summary lines cleanly in non-TTY mode', () => {
    const { stream, read } = captureStream()
    const renderer = new ProgressRenderer({ stream, isTTY: false, verbose: true })

    const stage = createStage({ name: 'tsc', raw: 'tsc', index: 0, total: 2, unit: 'files' })
    const handle = new StageHandle(stage, {
      onUpdate: (s) => renderer.onStageUpdate(s),
      onPackageDone: (s, pkg) => renderer.onPackageDone(s, pkg),
      onEnd: (s) => renderer.onStageEnd(s)
    })

    renderer.onStageStart(stage)
    handle.setPackages([
      { id: '/packages/a', name: '@scope/a' },
      { id: '/packages/b', name: '@scope/b' }
    ])
    handle.markPackage('/packages/a', 'cached')
    handle.markPackage('/packages/b', 'running', { phase: 'compiling' })
    handle.addModules('/packages/b', 4)
    handle.markPackage('/packages/b', 'done')
    handle.finalize(true)

    const output = read()
    assert.doesNotMatch(output, /·/)
    assert.match(output, /\[1\/2\] tsc/)
    assert.match(output, /- @scope\/a\s+cached/)
    assert.match(output, /@scope\/b.*4 files/)
    assert.match(output, /2 packages \(1 rebuilt, 1 cached, 4 files\) in /)
  })

  it('does not duplicate failed package lines in non-TTY mode', () => {
    const { stream, read } = captureStream()
    const renderer = new ProgressRenderer({ stream, isTTY: false, verbose: false })

    const stage = createStage({ name: 'tsc', raw: 'tsc', unit: 'files' })
    const handle = new StageHandle(stage, {
      onUpdate: (s) => renderer.onStageUpdate(s),
      onPackageDone: (s, pkg) => renderer.onPackageDone(s, pkg),
      onEnd: (s) => renderer.onStageEnd(s)
    })

    renderer.onStageStart(stage)
    handle.setPackages([{ id: '/packages/a', name: '@scope/a' }])
    handle.markPackage('/packages/a', 'failed', { error: 'error TS2322: bad type' })
    handle.finalize(false)

    const output = read()
    const matches = output.match(/@scope\/a: error TS2322: bad type/g) ?? []
    assert.equal(matches.length, 1)
  })

  it('falls back to non-animated output when PTY reports 0 columns', () => {
    const { stream, read } = captureStream()
    Object.assign(stream, { isTTY: true, columns: 0 })
    const renderer = new ProgressRenderer({ stream, isTTY: true })

    const stage = createStage({ name: 'rolldown', raw: 'rolldown', unit: 'modules' })
    renderer.onStageStart(stage)
    renderer.onStageUpdate(stage)
    stage.status = 'done'
    stage.endedAt = Date.now()
    renderer.onStageEnd(stage)

    const output = read()
    assert.match(output, /rolldown/)
  })
})

describe('Yakumo 6 pipeline & rolldown integration', () => {
  it('tracks multi-stage pipeline execution and injects rolldown progress plugin', async () => {
    const ctx = new Context()
    await ctx.use(Cli, { name: 'yakumo' })
    await ctx.use(Yakumo, {
      pipeline: {
        build: ['prep', 'rolldown']
      }
    })

    applyProgress(ctx, { verbose: false })

    const { stream, read } = captureStream()
    // Redirect renderer to our capture stream for deterministic assertions.
    ;(ctx.yakumoProgress.renderer as any).stream = stream
    ;(ctx.yakumoProgress.renderer as any).isTTY = false

    const seenStages: string[] = []
    ctx.std.cli.command('prep', 'Prepare step').action(async () => {
      const active = ctx.yakumoProgress.getActiveStage()
      assert.ok(active)
      seenStages.push(active.state.name)
    })

    ctx.std.cli.command('rolldown [...packages]', 'Mock rolldown').action(async () => {
      const active = ctx.yakumoProgress.getActiveStage()
      assert.ok(active)
      seenStages.push(active.state.name)

      await ctx.yakumo.cascade(
        'rolldown/start',
        [{ path: '/packages/demo', name: '@scope/demo', entries: 1 }],
        async () => {
          const opts: any = { plugins: [] }
          await ctx.yakumo.cascade('rolldown', '/packages/demo', opts, async () => {
            const injected = opts.plugins.find((p: any) => p?.name === 'yakumo-progress')
            assert.ok(injected, 'should inject yakumo-progress rolldown plugin')
            injected.buildStart?.()
            injected.moduleParsed?.()
            injected.moduleParsed?.()
            injected.renderStart?.()
            injected.writeBundle?.()
          })
        }
      )
    })

    await ctx.std.cli.execute(new Input.String('build'))

    assert.deepEqual(seenStages, ['prep', 'rolldown'])
    const output = read()
    assert.doesNotMatch(output, /·/)
    assert.match(output, /\[1\/2\] prep/)
    assert.match(output, /\[2\/2\] rolldown\s+1 package \(2 modules\) in /)
    assert.match(output, /Done in /)
  })

  it('intercepts real typescript/bin/tsc fork via tsconfig-utils', async () => {
    const { compile } = await import('tsconfig-utils')
    const cwd = resolveRepoRoot()
    const stage = createStage({ name: 'tsc', raw: 'tsc', unit: 'files' })
    const handle = new StageHandle(stage, {
      onUpdate() {},
      onEnd() {}
    })

    const workspaces: Record<string, PackageJson> = {
      '': { name: '@chatluna/lunaria', version: '0.0.0' },
      '/packages/yakumo-rolldown': { name: '@dingyi222666/yakumo-rolldown', version: '2.0.0' }
    }

    const restore = interceptTscFork(
      handle,
      () => cwd,
      () => workspaces
    )
    try {
      const code = await compile(['-b', 'packages/yakumo-rolldown', '--dry'], { cwd })
      assert.equal(code, 0)
    } finally {
      restore()
    }

    const pkg = stage.packages.get('/packages/yakumo-rolldown')
    assert.ok(pkg, 'should discover @dingyi222666/yakumo-rolldown from tsc -b output')
    assert.equal(pkg.name, '@dingyi222666/yakumo-rolldown')
    assert.ok(pkg.status === 'cached' || pkg.status === 'done')
  })
})

function resolveRepoRoot(): string {
  return new URL('../../..', import.meta.url).pathname.replace(/\/$/, '')
}
