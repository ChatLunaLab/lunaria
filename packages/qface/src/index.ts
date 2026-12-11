// The table lives in data.json and is synced from github.com/koishijs/QFace by `yarn sync`.
import { data } from './data.ts'
import { reactions } from './reactions.ts'

export interface Face {
  /** Face id, the `sid` in a QQ face element. */
  QSid: string
  /** Chinese display name with a leading `/`. */
  QDes: string
  IQLid: string
  AQLid: string
  EMCode: string
  /** `'1'` when the face is served as a png instead of a gif. */
  isStatic?: '1'
  isCMEmoji?: '1'
  AniStickerType?: 1
  AniStickerPackId?: '1'
  AniStickerId?: string
  QHide?: '1'
  /** Pinyin aliases accepted by `findFace`, full name first then abbreviations. */
  Input?: string[]
}

export { data }

export function getFace(id: string | number): Face | undefined {
  const sid = String(id)
  return data.find((el) => el.QSid === sid)
}

export function findFace(input: string): string | null {
  if (input[0] === '/') input = input.substring(1)
  const match =
    data.find((el) => el.QDes.substring(1) === input) ||
    data.find((el) => el.Input?.includes(input)) ||
    data.find((el) => el.Input?.some((i) => i.startsWith(input)))
  return match ? match.QSid : null
}

export function getFaceUrl(id: string | number, base = 'https://koishi.js.org/QFace'): string {
  const item = getFace(id)
  if (!item) return ''
  return `${base}${item.isStatic ? `/static/s${id}.png` : `/gif/s${id}.gif`}`
}

export interface Reaction {
  readonly id: string
  readonly kind: 'qq' | 'emoji'
  readonly name: string
  readonly aliases?: readonly string[]
  readonly pinyin?: readonly string[]
  readonly glyph?: string
  readonly assetPath?: string
}

const reactionById = new Map<string, Reaction>(reactions.map((entry) => [entry.id, entry]))

export { reactions }

export function getReaction(id: string | number): Reaction | undefined {
  return reactionById.get(String(id))
}

export function getReactionUrl(id: string | number, base = 'https://koishi.js.org/QFace'): string | undefined {
  const entry = reactionById.get(String(id))
  if (entry === undefined || entry.kind !== 'qq') return undefined
  const root = base.replace(/\/$/, '')
  return entry.assetPath ? `${root}/${entry.assetPath}` : getFaceUrl(entry.id, root)
}
