import type { Context } from 'cordis'
import type { PackageJson } from 'yakumo'
import { load, TsConfig } from 'tsconfig-utils'
import { rolldown } from 'rolldown'
import type { InputOptions, OutputOptions, Plugin } from 'rolldown'
import type {} from '@cordisjs/cli'
import z from 'schemastery'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { isBuiltin } from 'node:module'
import * as fs from 'node:fs/promises'
import * as yaml from 'js-yaml'
import { globby } from 'globby'

/** Rolldown build request: input options plus the output block split out at build time. */
export interface BuildRequest extends InputOptions {
  output: OutputOptions
}

export interface RolldownPlan {
  path: string
  name: string
  entries: number
}

declare module 'yakumo' {
  namespace Yakumo {
    interface Events {
      'rolldown/start'(plans: RolldownPlan[], next: () => Promise<void>): Promise<void>
      rolldown(path: string, options: BuildRequest, next: () => Promise<void>): Promise<void>
    }
  }
}

export const inject = ['yakumo', 'std:cli']

export interface Config {
  minify: boolean
}

export const Config: z<Config> = z.object({
  minify: z.boolean()
})

const RUNTIME_DEP_TYPES = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const

function yamlPlugin(): Plugin {
  return {
    name: 'yaml',
    load: {
      filter: { id: /\.ya?ml$/ },
      handler: async (id) => {
        const source = await fs.readFile(id, 'utf8')
        return {
          code: `export default ${JSON.stringify(yaml.load(source))}`,
          moduleType: 'js'
        }
      }
    }
  }
}

function hashbangPlugin(binaries: ReadonlySet<string>): Plugin {
  return {
    name: 'hashbang',
    load: {
      filter: { id: /\.tsx?$/ },
      handler: async (id) => {
        if (!binaries.has(id)) return null
        let contents = await fs.readFile(id, 'utf8')
        if (!contents.startsWith('#!')) {
          contents = '#!/usr/bin/env node\n' + contents
        }
        return { code: contents }
      }
    }
  }
}

interface ExternalPluginOptions {
  manifestName: string
  externalDeps: ReadonlySet<string>
  devDeps: ReadonlySet<string>
  exports: Record<string, Record<string, string>>
  currentEntry: string
  format: string
}

function externalPlugin({
  manifestName,
  externalDeps,
  devDeps,
  exports,
  currentEntry,
  format
}: ExternalPluginOptions): Plugin {
  const hasSiblingExports = Object.keys(exports).some((path) => path !== currentEntry)
  return {
    name: 'external library',
    resolveId: {
      filter: { id: hasSiblingExports ? [/^[@\w].+$/, /^\./] : /^[@\w].+$/ },
      handler: async function (id, importer, extraOptions) {
        if (/^[@\w]/.test(id)) {
          // bare specifier
          if (isAbsolute(id)) return null
          // Side-effect free, or the node platform's unused require shim leaves a bare `import "node:module"`.
          if (isBuiltin(id)) return { id, external: true, moduleSideEffects: false }
          const name = id.startsWith('@') ? id.split('/', 2).join('/') : id.split('/', 1)[0]
          if (name === manifestName || externalDeps.has(name)) return { id, external: true }
          if (devDeps.has(name)) return { id, external: false }
          throw new Error(`Missing dependency: ${name} from ${importer}`)
        }
        // relative import
        const resolved = await this.resolve(id, importer, { skipSelf: true, ...extraOptions })
        const path = resolved?.id
        const ext = extname(id)
        if (!path && ext.endsWith('js')) {
          const base = join(dirname(importer || ''), id.slice(0, -ext.length))
          const entry = exports[base + '.d' + ext.replace(/js$/, 'ts')]
          if (entry) return { id: entry.types, external: true }
        }
        if (currentEntry === path || !path || !exports[path]) return null
        if (format === 'cjs') return { id: path, external: true }
        const outFile = exports[path].node || exports[path].default
        if (!outFile) return null
        const outDir = dirname(exports[currentEntry].node || exports[currentEntry].default)
        let relpath = relative(outDir, outFile).replace(/\\/g, '/')
        if (!relpath.startsWith('.')) relpath = './' + relpath
        return { id: relpath, external: true }
      }
    },
    load: {
      filter: { id: /\.d\.ts$/ },
      handler: async (id) => {
        const contents = await fs.readFile(id)
        return { code: contents.toString(), moduleType: 'asset' }
      }
    }
  }
}

async function planPackage(
  cwd: string,
  manifest: PackageJson,
  tsconfig: TsConfig,
  config: { minify?: boolean }
): Promise<BuildRequest[] | null> {
  const { rootDir = '', outFile, noEmit, emitDeclarationOnly, sourceMap } = tsconfig.compilerOptions
  if (!noEmit && !emitDeclarationOnly) return null
  const outDir = tsconfig.compilerOptions.outDir ?? dirname(outFile)
  const outdir = resolve(cwd, outDir)
  const outbase = resolve(cwd, rootDir)
  const pendingEntries: Array<{
    entry: string
    srcFile: string
    outExt: string
    format: OutputOptions['format']
    platform: InputOptions['platform']
  }> = []
  const exports: Record<string, Record<string, string>> = Object.create(null)
  const outFiles = new Set<string>()
  const binaries = new Set<string>()
  const resolveCache: Record<string, any> = Object.create(null)
  const externalDeps = new Set<string>()
  for (const type of RUNTIME_DEP_TYPES) {
    const record = manifest[type]
    if (!record) continue
    for (const dep of Object.keys(record)) externalDeps.add(dep)
  }
  const devDeps = new Set<string>(Object.keys(manifest.devDependencies ?? {}))

  async function resolvePattern(pattern: string) {
    if (!pattern.startsWith(outDir + '/')) {
      pattern = pattern.replace('*', '**')
      const targets = await globby(pattern, { cwd })
      for (const target of targets) {
        if (!relative(rootDir, target).startsWith('../')) continue
        const filename = join(cwd, target)
        exports[filename] = { default: filename }
      }
      return
    }
    const outExt = extname(pattern)
    pattern = pattern.slice(outDir.length + 1, -outExt.length).replace('*', '**') + '.{ts,tsx}'
    return [outExt, await globby(pattern, { cwd: outbase })] as const
  }

  async function addExport(pattern: string | undefined, preset: any, prefix = '', isBinary = false) {
    if (!pattern) return
    if (pattern.startsWith('./')) pattern = pattern.slice(2)
    const result = await (resolveCache[pattern] ??= resolvePattern(pattern))
    if (!result) return
    const [outExt, targets] = result
    preset = { ...preset }
    if (outExt === '.cjs') preset.format = 'cjs'
    else if (outExt === '.mjs') preset.format = 'esm'
    for (const target of targets) {
      const srcFile = join(cwd, rootDir, target)
      if (isBinary) binaries.add(srcFile)
      const srcExt = extname(target)
      const entry = target.slice(0, -srcExt.length)
      const outFile = join(outdir, entry + outExt)
      if (outFiles.has(outFile)) continue
      outFiles.add(outFile)
      if (!preset.platform) {
        ;(exports[srcFile] ||= {}).types = `${manifest.name}/${prefix}`
      } else {
        ;(exports[srcFile] ||= {})[preset.platform] = outFile
      }
      pendingEntries.push({
        entry,
        srcFile,
        outExt,
        format: preset.format,
        platform: preset.platform ?? 'node'
      })
    }
  }

  async function addConditionalExport(pattern: any, preset: any, prefix = ''): Promise<void> {
    if (typeof pattern === 'string') {
      return addExport(pattern, preset, prefix)
    }
    // Every entry must be registered before the matrix is built, or subpath exports are silently skipped.
    await Promise.all(
      Object.keys(pattern ?? {}).map((key) => {
        if (key === 'require') return addConditionalExport(pattern[key], { ...preset, format: 'cjs' }, prefix)
        if (key === 'import') return addConditionalExport(pattern[key], { ...preset, format: 'esm' }, prefix)
        if (['browser', 'node'].includes(key))
          return addConditionalExport(pattern[key], { ...preset, platform: key }, prefix)
        if (['types', 'typings'].includes(key))
          return addConditionalExport(pattern[key], { ...preset, platform: undefined }, prefix)
        return addConditionalExport(pattern[key], preset, key.startsWith('.') ? join(prefix, key) : prefix)
      })
    )
  }

  const preset = {
    platform: 'node',
    format: manifest.type === 'module' ? 'esm' : 'cjs'
  }
  const tasks: Promise<void>[] = []
  tasks.push(addExport(manifest.main, preset))
  tasks.push(addExport(manifest.module, { ...preset, format: 'esm' }))
  tasks.push(addConditionalExport(manifest.exports, preset))
  if (!manifest.exports) {
    tasks.push(addExport('package.json', preset, ''))
  }
  if (typeof manifest.bin === 'string') {
    tasks.push(addExport(manifest.bin, preset, '', true))
  } else if (manifest.bin) {
    for (const key in manifest.bin) {
      tasks.push(addExport(manifest.bin[key], preset, '', true))
    }
  }
  await Promise.all(tasks)
  const tsconfigPath = join(cwd, 'tsconfig.json')
  const hasBinaries = binaries.size > 0
  return pendingEntries.map(({ entry, srcFile, outExt, format, platform }) => {
    const plugins: Plugin[] = [
      yamlPlugin(),
      externalPlugin({
        manifestName: manifest.name,
        externalDeps,
        devDeps,
        exports,
        currentEntry: srcFile,
        format: String(format ?? 'esm')
      })
    ]
    if (hasBinaries) plugins.push(hashbangPlugin(binaries))
    return {
      input: { [entry]: srcFile },
      // Without it rolldown defaults to `browser` and inlines `process.env.NODE_ENV`.
      platform,
      plugins,
      output: {
        dir: outdir,
        format,
        entryFileNames: entry + outExt,
        minify: config.minify,
        sourcemap: sourceMap
      },
      tsconfig: tsconfigPath,
      resolve: { extensions: ['.tsx', '.ts', '.jsx', '.js', '.css', '.json'] }
    }
  })
}

async function executePlan(
  manifest: PackageJson,
  matrix: BuildRequest[],
  buildCallback?: (options: BuildRequest, callback: (opts: BuildRequest) => Promise<void>) => Promise<void>
) {
  const build =
    buildCallback ?? ((options: BuildRequest, callback: (opts: BuildRequest) => Promise<void>) => callback(options))
  const results = await Promise.allSettled(
    matrix.map((options) =>
      build(options, async (opts) => {
        const { plugins, output, ...rest } = opts
        const bundle = await rolldown({ ...rest, plugins } as InputOptions)
        await bundle.write(output as OutputOptions)
        await bundle.close()
      })
    )
  )
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  if (errors.length) {
    for (const error of errors) console.error(error)
    throw new Error(`${manifest.name}: ${errors.length} rolldown build(s) failed`)
  }
}

export function apply(ctx: Context, config: Config) {
  ctx.std.cli
    .command('rolldown [...packages]', 'Build packages with rolldown')
    .option('--minify', 'Minify output')
    .action(async ({ args, options }) => {
      await ctx.yakumo.initialize()
      const paths = ctx.yakumo.locate(args)
      const plans = (
        await Promise.all(
          paths.map(async (path) => {
            const cwd = ctx.yakumo.cwd + path
            const tsconfig = await load(cwd).catch(() => null)
            if (!tsconfig) return null
            const manifest = ctx.yakumo.workspaces[path]
            const matrix = await planPackage(cwd, manifest, tsconfig, {
              minify: options.minify ?? config.minify
            })
            if (!matrix || matrix.length === 0) return null
            return { path, manifest, matrix }
          })
        )
      ).filter((plan): plan is NonNullable<typeof plan> => plan !== null)

      await ctx.yakumo.cascade(
        'rolldown/start',
        plans.map(({ path, manifest, matrix }) => ({
          path,
          name: manifest.name,
          entries: matrix.length
        })),
        async () => {
          await Promise.all(
            plans.map(({ path, manifest, matrix }) =>
              executePlan(manifest, matrix, async (options, callback) => {
                await ctx.yakumo.cascade('rolldown', path, options, async () => {
                  await callback(options)
                })
              })
            )
          )
        }
      )
    })
}
