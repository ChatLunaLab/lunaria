import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { Context } from 'cordis'
import Fs from '@cordisjs/fs'
import NodeFs from '@cordisjs/fs-node'
import Include from '@cordisjs/include'
import { getImporter, setImporter } from '@cordisjs/spec'

const directory = new URL('.', import.meta.url)
const file = new URL('app.json', directory)
const write = (...ids) => writeFileSync(file, JSON.stringify(ids.map((id) => ({ id, name: 'test:fixture' }))))
const read = () => JSON.parse(readFileSync(file, 'utf8')).map((entry) => entry.id)
write('first', 'second', 'third', 'fourth')

const previous = getImporter()
setImporter((specifier, parentUrl, attributes) => {
  if (specifier === 'test:fixture') return Promise.resolve({ default: { apply() {} } })
  if (previous) return previous(specifier, parentUrl, attributes)
  return import(specifier)
})

const ctx = new Context()
await ctx.use(Fs, { baseUrl: directory.href })
await ctx.use(NodeFs)
const include = await ctx.use(Include, { path: file.href })
await include.settle()
const live = () => [...include.tree().keys()]

try {
  include.update('first', {}, null, 3)
  await include.flush(true)
  assert.deepEqual(read(), ['second', 'third', 'fourth', 'first'])

  write('second', 'added', 'third', 'fourth', 'first')
  include.update('first', {}, null, 1)
  await include.flush(true)
  const merged = ['second', 'added', 'first', 'third', 'fourth']
  assert.deepEqual(read(), merged)
  assert.deepEqual(live(), merged)

  write('first', 'added', 'second', 'third', 'fourth')
  include.update('first', {}, null, 4)
  await include.flush(true)
  const conflict = ['first', 'added', 'second', 'third', 'fourth']
  assert.deepEqual(read(), conflict)
  assert.deepEqual(live(), conflict)
} finally {
  setImporter(previous)
  await ctx.fiber.dispose()
}
