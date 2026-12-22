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

test('koishi-plugin-adapter-onebot: resets forward entry author state after flushing each node', { timeout: 30_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'patchbay-onebot-forward-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'pkg')
  mkdirSync(target)
  const archive = execFileSync('npm', ['pack', 'koishi-plugin-adapter-onebot@6.9.5', '--pack-destination', dir, '--silent'], { encoding: 'utf8' }).trim()
  execFileSync('tar', ['-xzf', join(dir, archive), '-C', target, '--strip-components=1'])
  applyPatchText(target, readFileSync(patchPath({ name: 'koishi-plugin-adapter-onebot', version: '6.9.5' }), 'utf8'))

  writeShim(target, '@satorijs/core', `
    const chain = () => new Proxy(() => chain(), { get: () => () => chain() })
    const makeEl = (type, attrs = {}, children = []) => ({ type, attrs, children })
    const h = Object.assign(
      (type, attrs, children) => makeEl(type, attrs ?? {}, children ?? []),
      {
        text: (content) => makeEl('text', { content }),
      }
    )
    class Bot {}
    class Adapter {}
    Adapter.WsClient = class WsClient {}
    Adapter.WsClient.Config = chain()
    class MessageEncoder {
      constructor(bot, channelId, guildId, options) {
        this.bot = bot
        this.channelId = channelId
        this.guildId = guildId
        this.options = options
        this.results = []
        this.session = {
          channelId,
          guildId,
          isDirect: false,
          event: { channel: { id: channelId, type: 0 } },
        }
      }
      prepare() {}
      async render(elements) {
        for (const el of elements) {
          await this.visit(el)
        }
      }
    }
    const pick = (obj, keys) => {
      const out = {}
      for (const k of keys) {
        if (k in obj) out[k] = obj[k]
      }
      return out
    }
    module.exports = {
      Adapter,
      Bot,
      HTTP: { createConfig: () => chain() },
      Logger: class Logger {},
      MessageEncoder,
      Schema: chain(),
      Time: { second: 1000, minute: 60000 },
      Universal: { Channel: { Type: { TEXT: 0, DIRECT: 1 } } },
      h,
      camelize: (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
      hyphenate: (s) => s,
      pick,
      segment: h,
    }
  `)
  writeShim(target, 'qface', 'module.exports = {}')

  const runner = join(dir, 'run.cjs')
  writeFileSync(runner, `
    const assert = require('node:assert/strict')
    const { OneBotMessageEncoder } = require(${JSON.stringify(join(target, 'lib/index.js'))})

    async function main() {
      const sent = []
      const bot = {
        selfId: '10001',
        userId: '10001',
        user: { name: 'Bot' },
        platform: 'onebot',
        session() {
          return {
            event: { message: { id: 'fwd-1' } },
            app: { emit() {} },
          }
        },
        internal: {
          async sendGroupForwardMsg(groupId, messages) {
            sent.push({ groupId, messages })
            return 'fwd-1'
          },
        },
      }

      // 1. Referenced message id="101" followed by a bot summary node.
      const enc1 = new OneBotMessageEncoder(bot, 'g-1', 'g-1')
      await enc1.prepare()
      await enc1.visit({
        type: 'message',
        attrs: { forward: true },
        children: [
          { type: 'message', attrs: { id: '101' }, children: [] },
          { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: '周五 15:00，A102。' }, children: [] }] },
        ],
      })
      assert.equal(sent.length, 1)
      assert.equal(sent[0].messages.length, 2)
      assert.deepEqual(sent[0].messages[0], { type: 'node', data: { id: '101' } })
      assert.equal(sent[0].messages[1].type, 'node')
      assert.equal(sent[0].messages[1].data.name, 'Bot')
      assert.equal(sent[0].messages[1].data.uin, '10001')
      assert.deepEqual(sent[0].messages[1].data.content, [{ type: 'text', data: { text: '周五 15:00，A102。' } }])

      // 2. Author attribution on one node must not leak to the following node.
      sent.length = 0
      const enc2 = new OneBotMessageEncoder(bot, 'g-1', 'g-1')
      await enc2.prepare()
      await enc2.visit({
        type: 'message',
        attrs: { forward: true },
        children: [
          {
            type: 'message',
            attrs: {},
            children: [
              { type: 'author', attrs: { id: '11111', name: '小明' }, children: [] },
              { type: 'text', attrs: { content: '原话' }, children: [] },
            ],
          },
          { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'Bot 总结' }, children: [] }] },
        ],
      })
      assert.equal(sent.length, 1)
      assert.equal(sent[0].messages.length, 2)
      assert.equal(sent[0].messages[0].data.name, '小明')
      assert.equal(sent[0].messages[0].data.uin, '11111')
      assert.equal(sent[0].messages[1].data.name, 'Bot')
      assert.equal(sent[0].messages[1].data.uin, '10001')
    }

    main().catch((err) => {
      console.error(err)
      process.exit(1)
    })
  `)

  execFileSync(process.execPath, [runner], { stdio: 'inherit' })
})
