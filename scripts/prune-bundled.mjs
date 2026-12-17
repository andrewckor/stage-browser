import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const UNUSED_AT_RUNTIME = /\.map$|\.d\.[mc]?ts$|\.md$/i
const KEEP = /^licen[cs]e/i

/** @type {{ packages: Record<string, { dev?: boolean, link?: boolean }> }} */
const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
const packages = Object.entries(lock.packages)
  .filter(([path, entry]) => path.startsWith('node_modules/') && !entry.dev && !entry.link)
  .map(([path]) => join(ROOT, path))

/** @param {string} dir */
function prune(dir) {
  let bytes = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') bytes += prune(path)
    } else if (entry.isFile() && UNUSED_AT_RUNTIME.test(entry.name) && !KEEP.test(entry.name)) {
      bytes += statSync(path).size
      rmSync(path)
    }
  }
  return bytes
}

const removed = packages.reduce((sum, dir) => sum + prune(dir), 0)
console.log(`prune-bundled: removed ${Math.round(removed / 1024)} KiB of maps, type declarations and docs from ${packages.length} packages`)
