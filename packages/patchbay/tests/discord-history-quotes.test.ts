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

test('@satorijs/adapter-discord: getMessageList decodes inline referenced_message and falls back to same-page quotes', { timeout: 30_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'patchbay-discord-quotes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'pkg')
  mkdirSync(target)
  const archive = execFileSync('npm', ['pack', '@satorijs/adapter-discord@4.6.3', '--pack-destination', dir, '--silent'], { encoding: 'utf8' }).trim()
  execFileSync('tar', ['-xzf', join(dir, archive), '-C', target, '--strip-components=1'])
  applyPatchText(target, readFileSync(patchPath({ name: '@satorijs/adapter-discord', version: '4.6.3' }), 'utf8'))

  writeShim(target, '@satorijs/core', `
    const chain = () => new Proxy(() => chain(), { get: () => () => chain() })
    const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const attrsStr = (attrs = {}) => Object.entries(attrs)
      .filter(([, v]) => v !== undefined && v !== false && v !== null)
      .map(([k, v]) => v === true ? k : k + '="' + escape(v) + '"')
      .join(' ')
    const makeEl = (type, attrs = {}, children = []) => ({
      type,
      attrs,
      children,
      toString() {
        if (type === 'text') return escape(attrs.content ?? '')
        const a = attrsStr(attrs)
        const open = a ? '<' + type + ' ' + a + '>' : '<' + type + '>'
        if (!children.length) return a ? '<' + type + ' ' + a + '/>' : '<' + type + '/>'
        return open + children.map((c) => c.toString()).join('') + '</' + type + '>'
      },
    })
    const h = Object.assign(
      (type, attrs, children) => makeEl(type, attrs ?? {}, children ?? []),
      {
        escape,
        text: (content) => makeEl('text', { content }),
        at: (id, attrs = {}) => makeEl('at', { id, ...attrs }),
        sharp: (id, attrs = {}) => makeEl('sharp', { id, ...attrs }),
        image: (src, attrs = {}) => makeEl('img', { src, ...attrs }),
        parse: (content) => content ? [makeEl('text', { content })] : [],
        normalize: (c) => Array.isArray(c) ? c : [makeEl('text', { content: String(c) })],
      }
    )
    class Bot {
      constructor(ctx, config) {
        this.ctx = ctx
        this.config = config
        this.platform = 'discord'
        this.logger = { warn() {}, debug() {} }
      }
    }
    class Adapter {}
    Adapter.WsClient = class WsClient {}
    Adapter.WsClient.Config = chain()
    class MessageEncoder {}
    module.exports = {
      Adapter,
      Bot,
      Context: class Context {},
      HTTP: { createConfig: () => chain() },
      Logger: class Logger {},
      MessageEncoder,
      Schema: chain(),
      Time: { second: 1000, minute: 60000 },
      Universal: {
        Channel: { Type: { TEXT: 0, DIRECT: 1, CATEGORY: 2, VOICE: 3 } },
        Status: { OFFLINE: 0, ONLINE: 1 },
      },
      h,
      hyphenate: (s) => s,
      makeArray: (x) => Array.isArray(x) ? x : x == null ? [] : [x],
      camelize: (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
    }
  `)
  writeShim(target, 'form-data', 'module.exports = class FormData {}')
  writeShim(target, 'ws', 'module.exports = class WebSocket {}')

  const runner = join(dir, 'run.cjs')
  writeFileSync(runner, `
    const assert = require('node:assert/strict')
    const { DiscordBot } = require(${JSON.stringify(join(target, 'lib/index.cjs'))})

    async function main() {
      let getMessageCalls = 0
      const pages = [
        // Discord returns newest first
        [
          {
            id: '104',
            type: 19,
            channel_id: 'c1',
            content: '跨页回复',
            timestamp: '2026-12-22T01:26:00.000Z',
            author: { id: '40503', username: '小王', discriminator: '0' },
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
            message_reference: { message_id: '99', channel_id: 'c1', guild_id: 'g1' },
          },
          {
            id: '103',
            type: 19,
            channel_id: 'c1',
            content: '就选这个时间。',
            timestamp: '2026-12-22T01:25:30.000Z',
            author: { id: '40502', username: '小林', discriminator: '0' },
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
            message_reference: { message_id: '101', channel_id: 'c1', guild_id: 'g1' },
            referenced_message: {
              id: '101',
              type: 0,
              channel_id: 'c1',
              content: '周五上午十点开会 <@40502>',
              timestamp: '2026-12-22T01:25:00.000Z',
              author: { id: '40501', username: '阿禾', discriminator: '0' },
              mentions: [{ id: '40502', username: '小林' }],
              mention_roles: [],
              attachments: [],
              embeds: [],
            },
          },
          {
            id: '102',
            type: 19,
            channel_id: 'c1',
            content: '同意第一条',
            timestamp: '2026-12-22T01:25:20.000Z',
            author: { id: '40502', username: '小林', discriminator: '0' },
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
            message_reference: { message_id: '101', channel_id: 'c1', guild_id: 'g1' },
          },
          {
            id: '101',
            type: 0,
            channel_id: 'c1',
            content: '周五上午十点开会',
            timestamp: '2026-12-22T01:25:00.000Z',
            author: { id: '40501', username: '阿禾', discriminator: '0' },
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
          },
        ],
      ]

      const bot = Object.create(DiscordBot.prototype)
      bot.platform = 'discord'
      bot.logger = { warn() {}, debug() {} }
      bot.internal = {
        async getChannelMessages() {
          return pages[0].slice()
        },
        async getChannelMessage() {
          getMessageCalls++
          throw new Error('should not issue per-reply getChannelMessage')
        },
      }

      const list = await bot.getMessageList('c1', undefined, 'before', 10, 'asc')
      assert.equal(getMessageCalls, 0)
      assert.equal(list.data.length, 4)

      // 102: same-page fallback when referenced_message is omitted
      assert.equal(list.data[1].id, '102')
      assert.equal(list.data[1].quote?.id, '101')
      assert.equal(list.data[1].quote?.content, '周五上午十点开会')
      assert.equal(list.data[1].quote?.user?.id, '40501')

      // 103: inline referenced_message decoded with rich mentions
      assert.equal(list.data[2].id, '103')
      assert.equal(list.data[2].quote?.id, '101')
      assert.equal(list.data[2].quote?.content, '周五上午十点开会 <at id="40502" name="小林"/>')
      assert.equal(list.data[2].quote?.user?.id, '40501')

      // 104: off-page reference without referenced_message keeps minimal quote id
      assert.equal(list.data[3].id, '104')
      assert.equal(list.data[3].quote?.id, '99')
      assert.equal(list.data[3].quote?.channel?.id, 'c1')
    }

    main().catch((err) => {
      console.error(err)
      process.exit(1)
    })
  `)

  execFileSync(process.execPath, [runner], { stdio: 'inherit' })
})
