// `yarn sync` refreshes src/data.json from github.com/koishijs/QFace.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const UPSTREAM =
  'https://raw.githubusercontent.com/koishijs/QFace/master/lib/data.json'

const target = join(fileURLToPath(new URL('.', import.meta.url)), '../src/data.json')

const response = await fetch(UPSTREAM)
if (!response.ok) {
  throw new Error(`fetch ${UPSTREAM}: ${response.status} ${response.statusText}`)
}
const data: unknown[] = await response.json()
if (!Array.isArray(data) || data.length === 0 || typeof data[0] !== 'object' || data[0] === null || !('QSid' in data[0])) {
  throw new Error(`fetch ${UPSTREAM}: unexpected payload`)
}

const text = JSON.stringify(data, null, 2)
writeFileSync(target, text + '\n')
console.log(`synced ${data.length} faces to src/data.json`)
