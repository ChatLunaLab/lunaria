// data.json is authored upstream (github.com/koishijs/QFace) and synced by `yarn sync`;
// it is typed at this boundary rather than asserted field by field.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Face } from './index.ts'

export const data: Face[] = JSON.parse(
  readFileSync(fileURLToPath(new URL('./data.json', import.meta.url)), 'utf8')
)
