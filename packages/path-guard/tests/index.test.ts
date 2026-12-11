import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isInside, isInsideReal, realPath, resolvePath } from '../src/index.ts'

test('resolvePath expands ~ only with a home and resolves relative paths against cwd', () => {
  const options = { cwd: '/work', home: '/home/me', platform: 'posix' as const }
  assert.equal(resolvePath('~', options), '/home/me')
  assert.equal(resolvePath('~/Downloads', options), '/home/me/Downloads')
  assert.equal(resolvePath('~other/x', options), '/work/~other/x')
  assert.equal(resolvePath('~/x', { cwd: '/work', platform: 'posix' }), '/work/~/x')
  assert.equal(resolvePath('a/../../etc', options), '/etc')
  assert.equal(resolvePath('/etc/./passwd', options), '/etc/passwd')
  assert.equal(resolvePath('~\\Desktop', { cwd: 'C:\\work', home: 'C:\\Users\\me', platform: 'win32' }), 'C:\\Users\\me\\Desktop')
})

test('isInside compares lexically, with Windows case and drives', () => {
  const posix = { platform: 'posix' as const }
  assert.ok(isInside('/work', '/work', posix))
  assert.ok(isInside('/work', '/work/a/b', posix))
  assert.ok(isInside('/work', '/work/a/../b', posix))
  assert.ok(isInside('/work', '/work/..data', posix), 'a name starting with .. is still inside')
  assert.ok(!isInside('/work', '/work/../etc', posix))
  assert.ok(!isInside('/work', '/workshop', posix))
  assert.ok(!isInside('/work', '/', posix))
  const win32 = { platform: 'win32' as const }
  assert.ok(isInside('C:\\Work', 'c:\\work\\a', win32))
  assert.ok(!isInside('C:\\work', 'D:\\work\\a', win32))
  assert.ok(!isInside('C:\\work', 'C:\\work2', win32))
})

test('isInsideReal follows symlinks, keeps missing tails and fails closed', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'path-guard-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const work = join(base, 'work')
  const secret = join(base, 'secret')
  mkdirSync(join(work, 'sub'), { recursive: true })
  mkdirSync(secret)
  writeFileSync(join(secret, 'key'), 'k')
  symlinkSync(secret, join(work, 'escape'))
  symlinkSync(join(work, 'sub'), join(base, 'alias'))
  symlinkSync(join(work, 'loop'), join(work, 'loop'))

  assert.ok(await isInsideReal(work, join(work, 'sub', 'new', 'file.txt')), 'a file to be created inside')
  assert.ok(!(await isInsideReal(work, join(work, 'escape', 'key'))), 'a link out of the root')
  assert.ok(!(await isInsideReal(work, join(work, 'escape', 'new.txt'))), 'a new file behind a link out of the root')
  assert.ok(isInside(work, join(work, 'escape', 'key')), 'the lexical check alone misses it')
  assert.ok(await isInsideReal(work, join(base, 'alias', 'x')), 'a link from outside into the root')
  assert.ok(await isInsideReal(join(base, 'alias'), join(work, 'sub', 'x')), 'a root that is itself a link')
  assert.ok(!(await isInsideReal(work, join(work, 'loop', 'x'))), 'a symlink loop fails closed')
  assert.equal(await realPath(join(work, 'escape', 'a', 'b')), join(secret, 'a', 'b'))
})
