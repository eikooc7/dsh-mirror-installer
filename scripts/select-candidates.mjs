#!/usr/bin/env node
/**
 * Filter scan-results.tsv to bundles the running DSH version can load, and
 * print a compact review list. Used once, by hand, to write catalog.txt.
 *
 * Usage: node scripts/select-candidates.mjs [--dsh VERSION] [--days N]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
/** The profile's semver, the installation's, or a local devDependency. */
function loadSemver() {
  const anchors = [process.env.DSH_PROFILE_DIR, process.env.DSH_INSTALL_DIR].filter(Boolean)
  try {
    return require('semver')
  } catch {
    for (const anchor of anchors) {
      try {
        return require(require.resolve('semver', { paths: [anchor] }))
      } catch { /* try the next anchor */ }
    }
  }
  throw new Error('semver is not resolvable; run this from a DSH profile or with semver installed')
}
const semver = loadSemver()

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const dshVersion = argument('--dsh', '0.2.2-rc.5')
const maxAgeDays = Number(argument('--days', '90'))
const cutoff = Date.now() - maxAgeDays * 86_400_000

const rows = readFileSync('scan-results.tsv', 'utf8').trim().split('\n').map(line => {
  const [name, version, engines, peers, date, description] = line.split('\t')
  return { name, version, engines, peers, date, description }
})

function admits(range) {
  try {
    return semver.satisfies(dshVersion, range)
  } catch {
    return undefined
  }
}

const kept = []
const dropped = { engines: 0, peers: 0, stale: 0, unknown: 0 }
for (const row of rows) {
  const published = Date.parse(row.date)
  if (Number.isFinite(published) && published < cutoff) {
    dropped.stale += 1
    continue
  }
  if (row.engines !== '') {
    if (admits(row.engines) !== true) {
      dropped.engines += 1
      continue
    }
  } else if (row.peers !== '') {
    // No engines.dsh: the install check falls back to the DSH peer ranges.
    const ranges = row.peers.split(' ').map(pair => pair.slice(pair.lastIndexOf('@') + 1))
    if (ranges.some(range => admits(range) === false)) {
      dropped.peers += 1
      continue
    }
    if (ranges.some(range => admits(range) === undefined)) {
      dropped.unknown += 1
      continue
    }
  }
  kept.push(row)
}

kept.sort((left, right) => left.name.localeCompare(right.name))
writeFileSync('candidates.tsv', `${kept.map(row => Object.values(row).join('\t')).join('\n')}\n`)
console.error(`kept ${kept.length} of ${rows.length}; dropped`, dropped)
for (const row of kept) {
  console.log(`${row.name}\t${row.version}\t${row.description.slice(0, 90)}`)
}
