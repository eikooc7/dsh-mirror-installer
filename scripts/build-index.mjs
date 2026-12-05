#!/usr/bin/env node
/**
 * Build the format-1 plugin index the bundle publishes, from catalog.txt.
 *
 * Every entry is resolved against the registry mirror the intranet can reach,
 * never npmjs, so each version the index lists is one that machine can install.
 *
 * Usage: node scripts/build-index.mjs [--registry URL] [--dsh VERSION] [--out FILE]
 */
import { readFileSync, writeFileSync } from 'node:fs'

const MIRROR = 'https://mirrors.cloud.tencent.com/npm/'
const HEADERS = { 'user-agent': 'dsh-mirror-installer-catalog/0.1.0' }

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const registry = argument('--registry', MIRROR).replace(/\/*$/, '/')
const dshVersion = argument('--dsh', '0.2.2-rc.5')
const out = argument('--out', 'index.json')

const names = readFileSync('catalog.txt', 'utf8')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line !== '' && !line.startsWith('#'))

async function packument(name) {
  const response = await fetch(`${registry}${name.replace('/', '%2f')}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  return await response.json()
}

async function tarballIsServed(url) {
  const response = await fetch(url, { method: 'HEAD', headers: HEADERS, signal: AbortSignal.timeout(30_000) })
  await response.body?.cancel()
  return response.ok
}

const plugins = []
const failed = []
for (const name of names) {
  try {
    const document = await packument(name)
    const version = document['dist-tags']?.latest
    const manifest = document.versions?.[version]
    if (manifest === undefined) throw new Error(`no version ${String(version)}`)
    if (manifest.dsh?.bundle === undefined) throw new Error('declares no dsh.bundle')
    if (manifest.deprecated !== undefined) throw new Error(`deprecated: ${manifest.deprecated}`)
    const tarball = manifest.dist?.tarball
    if (typeof tarball !== 'string') throw new Error('has no dist.tarball')
    if (!await tarballIsServed(tarball)) throw new Error(`tarball is not served: ${tarball}`)
    const publishedAt = document.time?.[version]
    if (typeof publishedAt !== 'string') throw new Error(`no publish time for ${version}`)
    plugins.push({
      name,
      description: manifest.description ?? '',
      ...manifest.author?.name === undefined ? {} : { author: manifest.author.name },
      ...manifest.homepage === undefined ? {} : { homepage: manifest.homepage },
      versions: [{
        version,
        publishTimestamp: Math.floor(Date.parse(publishedAt) / 1000),
        source: { type: 'npm', registry },
        ...manifest.engines?.dsh === undefined ? {} : { engines: { dsh: manifest.engines.dsh } },
      }],
    })
    process.stderr.write(`ok   ${name}@${version}\n`)
  } catch (error) {
    failed.push(`${name}: ${error.message}`)
    process.stderr.write(`FAIL ${name}: ${error.message}\n`)
  }
}

const index = {
  format: 1,
  title: { en: 'Mirror plugin catalog', zh: '镜像插件目录' },
  description: {
    en: `DSH bundles served by the npm mirror this machine can reach, built for DSH ${dshVersion}.`,
    zh: `本机可访问的 npm 镜像提供的 DSH 插件，面向 DSH ${dshVersion} 构建。`,
  },
  plugins,
}
writeFileSync(out, `${JSON.stringify(index, null, 2)}\n`)
process.stderr.write(`\n${plugins.length} plugins -> ${out}\n${failed.length} failed\n`)
if (failed.length > 0) writeFileSync('build-failures.txt', `${failed.join('\n')}\n`)
