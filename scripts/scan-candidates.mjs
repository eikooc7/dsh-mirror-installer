#!/usr/bin/env node
/**
 * Find npm packages that are DSH bundles, by scanning a registry mirror's search API.
 *
 * The registry is asked through the same mirror the plugin ships without network
 * access to npmjs, so a hit here is a package the intranet machine can install.
 *
 * Usage: node scripts/scan-candidates.mjs [--registry URL] [--out FILE]
 * Output: TSV with name, version, engines.dsh, peers, description.
 */
import { writeFileSync } from 'node:fs'

const QUERIES = [
  'keywords:dsh-plugin',
  'keywords:dsh',
  'dsh',
  'dsh plugin',
  'deepseek harness plugin',
]

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const registry = argument('--registry', 'https://mirrors.cloud.tencent.com/npm/')
const out = argument('--out', 'scan-results.tsv')
// The Tencent mirror answers an empty result set to a search without a user
// agent, so every request names this tool.
const HEADERS = { 'user-agent': 'dsh-mirror-installer-catalog/0.1.0' }

async function search(query) {
  const url = `${registry}-/v1/search?text=${encodeURIComponent(query)}&size=250`
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${query}: HTTP ${response.status}`)
  const body = await response.json()
  return body.objects.map(entry => entry.package.name)
}

async function packument(name) {
  const url = `${registry}${name.replace('/', '%2f')}`
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) return undefined
  return await response.json()
}

const names = new Set()
for (const query of QUERIES) {
  try {
    const found = await search(query)
    for (const name of found) names.add(name)
    process.stderr.write(`search ${query}: ${found.length}\n`)
  } catch (error) {
    process.stderr.write(`search ${query} failed: ${error.message}\n`)
  }
}

const queue = [...names]
const bundles = []
async function worker() {
  while (queue.length > 0) {
    const name = queue.shift()
    try {
      const document = await packument(name)
      if (document === undefined) continue
      const version = document['dist-tags']?.latest
      const manifest = document.versions?.[version]
      if (manifest === undefined || manifest.dsh?.bundle === undefined) continue
      const peers = Object.entries(manifest.peerDependencies ?? {})
        .filter(([dependency]) => dependency.startsWith('@deepseek-ai/'))
        .map(([dependency, range]) => `${dependency}@${range}`)
        .join(' ')
      bundles.push({
        name,
        version,
        engines: manifest.engines?.dsh ?? '',
        peers,
        description: (manifest.description ?? '').replace(/\s+/g, ' ').slice(0, 160),
        modified: document.time?.[version] ?? '',
      })
      process.stderr.write(`bundle ${name}@${version}\n`)
    } catch (error) {
      process.stderr.write(`skip ${name}: ${error.message}\n`)
    }
  }
}

await Promise.all(Array.from({ length: 10 }, worker))
bundles.sort((left, right) => left.name.localeCompare(right.name))
const rows = bundles.map(bundle =>
  [bundle.name, bundle.version, bundle.engines, bundle.peers, bundle.modified, bundle.description].join('\t'))
writeFileSync(out, `${rows.join('\n')}\n`)
process.stderr.write(`\n${bundles.length} bundles -> ${out}\n`)
