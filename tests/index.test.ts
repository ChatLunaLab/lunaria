import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { data, findFace, getFace, getFaceUrl } from '../src/index.ts'

const require = createRequire(import.meta.url)
const raw: { QSid: string; isStatic?: string }[] = require('../src/data.json')

test('data is a non-empty table of faces', () => {
  assert.ok(data.length > 200)
  assert.equal(data.length, raw.length)
  for (const face of data) {
    assert.match(face.QSid, /^\d+$/)
    assert.ok(face.QDes.startsWith('/'))
  }
})

test('getFace resolves a face by id', () => {
  assert.equal(getFace(14)?.QDes, '/微笑')
  assert.equal(getFace('178')?.QDes, '/斜眼笑')
  assert.equal(getFace(99999), undefined)
})

test('findFace accepts Chinese names and pinyin inputs', () => {
  assert.equal(findFace('微笑'), '14')
  assert.equal(findFace('/微笑'), '14')
  assert.equal(findFace('jk'), '26')
  assert.equal(findFace('jingkong'), '26')
  assert.equal(findFace('j'), '0', 'a prefix falls back to the first face whose input starts with it')
  assert.equal(findFace('xy'), '178', 'xyx is the only input starting with xy')
  assert.equal(findFace('nonsense'), null)
})

test('getFaceUrl points at a gif, or a png for static faces', () => {
  assert.equal(getFaceUrl(178), 'https://koishi.js.org/QFace/gif/s178.gif')
  const still = data.find((face) => face.isStatic)
  assert.ok(still)
  assert.equal(getFaceUrl(still.QSid, 'https://example.com/face'), `https://example.com/face/static/s${still.QSid}.png`)
  assert.equal(getFaceUrl(99999), '')
})

test('every url suffix used by getFaceUrl matches the served layout', () => {
  for (const face of data) {
    const url = getFaceUrl(face.QSid)
    assert.ok(url.endsWith(face.isStatic ? `/static/s${face.QSid}.png` : `/gif/s${face.QSid}.gif`))
  }
})
