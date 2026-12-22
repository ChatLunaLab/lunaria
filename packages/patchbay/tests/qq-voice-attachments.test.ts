import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { patchPath } from '../src/manifest.ts'
import { applyPatchText } from '../src/patch.ts'

function writeShim(dir: string, name: string, code: string): void {
  const pkgDir = join(dir, 'node_modules', name)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, main: 'index.cjs' }))
  writeFileSync(join(pkgDir, 'index.cjs'), code)
}

test('@satorijs/adapter-qq: decodes voice and audio/silk attachments with asr_refer_text and voice_wav_url across top-level, quote, and forward messages', { timeout: 30_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'patchbay-qq-voice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'pkg')
  mkdirSync(target)
  const archive = execFileSync('npm', ['pack', '@satorijs/adapter-qq@4.14.1', '--pack-destination', dir, '--silent'], { encoding: 'utf8' }).trim()
  execFileSync('tar', ['-xzf', join(dir, archive), '-C', target, '--strip-components=1'])
  applyPatchText(target, readFileSync(patchPath({ name: '@satorijs/adapter-qq', version: '4.14.1' }), 'utf8'))

  writeShim(target, '@satorijs/core', `
    const chain = () => new Proxy(() => chain(), { get: () => () => chain() })
    const makeEl = (type, attrs = {}, children = []) => ({
      type,
      attrs,
      children,
      toString() { return '<' + type + '/>' },
    })
    const h = Object.assign(
      (type, attrs, children) => makeEl(type, attrs ?? {}, children ?? []),
      {
        text: (content) => makeEl('text', { content }),
        at: (id) => makeEl('at', typeof id === 'object' ? id : { id }),
        audio: (src, attrs) => makeEl('audio', { src, ...(attrs ?? {}) }),
        image: (src, attrs) => makeEl('img', { src, ...(attrs ?? {}) }),
        video: (src, attrs) => makeEl('video', { src, ...(attrs ?? {}) }),
        file: (src, attrs) => makeEl('file', { src, ...(attrs ?? {}) }),
        transform: (elements) => elements,
      }
    )
    class Bot {}
    class Adapter {}
    Adapter.WsClient = class WsClient {}
    class MessageEncoder {}
    module.exports = {
      Adapter,
      Binary: { fromHex: (s) => Buffer.from(s, 'hex') },
      Bot,
      MessageEncoder,
      Schema: chain(),
      Universal: { Channel: { Type: { DIRECT: 1 } } },
      h,
      makeArray: (value) => Array.isArray(value) ? value : value == null ? [] : [value],
    }
  `)

  const runner = join(dir, 'run.cjs')
  writeFileSync(runner, `
    const assert = require('node:assert/strict')
    const { decodeGroupMessage } = require(${JSON.stringify(join(target, 'lib/index.cjs'))})

    const bot = { selfId: 'bot-1', config: { id: 'app-1' } }
    const base = {
      id: 'm-1',
      content: ' ',
      timestamp: '2026-12-22T00:00:00+08:00',
      group_openid: 'g-1',
      author: { id: 'u-1', username: '小红' },
    }

    // 1. Top-level voice attachment carries transcript, normalized voice_wav_url, and filename.
    const top = decodeGroupMessage(bot, {
      ...base,
      message_type: 0,
      attachments: [
        {
          content_type: 'voice',
          url: 'cdn.qq.example/top.silk',
          filename: 'top.silk',
          asr_refer_text: '你好世界',
          voice_wav_url: 'cdn.qq.example/top.wav',
        },
      ],
    })
    const topAudio = top.elements.find((el) => el.type === 'audio')
    assert.ok(topAudio)
    assert.equal(topAudio.attrs.src, 'https://cdn.qq.example/top.silk')
    assert.equal(topAudio.attrs.transcript, '你好世界')
    assert.equal(topAudio.attrs.voice_wav_url, 'https://cdn.qq.example/top.wav')
    assert.equal(topAudio.attrs.filename, 'top.silk')

    // 2. Quoted (message_type: 103) voice and audio/silk both decode, while audio/mpeg is ignored.
    const quoted = decodeGroupMessage(bot, {
      ...base,
      message_type: 103,
      content: ' 这条语音说的几点集合？',
      attachments: [],
      msg_elements: [
        {
          msg_idx: 'REFIDX_303',
          author: { username: '小王' },
          content: '',
          attachments: [
            {
              content_type: 'voice',
              url: 'https://media.example/meeting.silk',
              asr_refer_text: '明早九点在东门集合',
            },
            {
              content_type: 'audio/silk',
              url: 'media.example/meeting2.silk',
              asr_refer_text: '别迟到',
              voice_wav_url: 'media.example/meeting2.wav',
            },
            {
              content_type: 'audio/mpeg',
              url: 'media.example/song.mp3',
            },
          ],
        },
      ],
    })
    assert.equal(quoted.quote.id, 'REFIDX_303')
    assert.equal(quoted.quote.elements.length, 2)
    assert.equal(quoted.quote.elements[0].type, 'audio')
    assert.equal(quoted.quote.elements[0].attrs.transcript, '明早九点在东门集合')
    assert.equal(quoted.quote.elements[1].type, 'audio')
    assert.equal(quoted.quote.elements[1].attrs.src, 'https://media.example/meeting2.silk')
    assert.equal(quoted.quote.elements[1].attrs.transcript, '别迟到')
    assert.equal(quoted.quote.elements[1].attrs.voice_wav_url, 'https://media.example/meeting2.wav')

    // 3. Forward record (message_type: 102) also preserves voice transcript via decodeElementContent.
    const forward = decodeGroupMessage(bot, {
      ...base,
      message_type: 102,
      attachments: [],
      msg_elements: [
        {
          author: { username: '小张' },
          content: '',
          attachments: [
            {
              content_type: 'audio/silk',
              url: 'media.example/fwd.silk',
              asr_refer_text: '转发语音正文',
            },
          ],
        },
      ],
    })
    const recordEl = forward.elements.find((el) => el.type === 'message' && el.attrs.forward)
    assert.ok(recordEl)
    const entryAudio = recordEl.children[0].children.find((el) => el.type === 'audio')
    assert.ok(entryAudio)
    assert.equal(entryAudio.attrs.src, 'https://media.example/fwd.silk')
    assert.equal(entryAudio.attrs.transcript, '转发语音正文')
  `)

  execFileSync(process.execPath, [runner], { stdio: 'inherit' })
})
