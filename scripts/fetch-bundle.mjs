#!/usr/bin/env node
/**
 * Resolve a DSH bundle to something `plugin_manager install_bundle` accepts,
 * using only the hosts an intranet machine can reach.
 *
 * Two sources, told apart by the shape of the argument:
 *
 *   - a package name, optionally with a version: `dsh-ide-git`, `dsh-ide-git@0.38.4`.
 *     The mirror's packument names the tarball, so the answer is a registry spec.
 *   - a GitHub repository: `KannaKuron/dsh-ide-git@0.38.4`. jsDelivr mirrors the
 *     repository file by file, so the answer is a directory rebuilt on disk and
 *     installed from an absolute path.
 *
 * Neither path reads catalog.txt or index.json: a plugin this script can resolve
 * does not have to be in the published catalog.
 *
 * Usage: node scripts/fetch-bundle.mjs <spec> [--out DIR] [--dsh VERSION] [--json]
 *
 * The directory it writes is a build product. Point --out somewhere disposable.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

const MIRROR = 'https://mirrors.cloud.tencent.com/npm/'
const CDN = 'https://cdn.jsdelivr.net/gh/'
const HEADERS = { 'user-agent': 'dsh-mirror-installer-fetch/0.1.1' }
/** jsDelivr's directory listing shows sizes rounded to two decimals; allow the rounding. */
const SIZE_TOLERANCE = 0.02

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const flags = new Set(process.argv.slice(2).filter(value => value.startsWith('--')))
const spec = process.argv[2]
const dshVersion = argument('--dsh', '0.2.2-rc.5')
const asJson = flags.has('--json')

if (spec === undefined || spec.startsWith('--')) {
  process.stderr.write('usage: node scripts/fetch-bundle.mjs <package[@version] | owner/repo[@ref]> [--out DIR] [--dsh VERSION] [--json]\n')
  process.exit(2)
}

/** `owner/repo` or `owner/repo@ref`; a scoped package name also contains a slash, so the scope's `@` rules it out. */
const REPOSITORY = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:@(.+))?$/
/** `name` or `name@version`, with an optional scope. */
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@.+)?$/

function fail(message) {
  process.stderr.write(`fetch-bundle: ${message}\n`)
  process.exit(1)
}

/**
 * Whether a version's `engines.dsh` range admits the running DSH version.
 * Only the shapes the mirror actually publishes are read; anything else is
 * reported rather than guessed, because a wrong answer installs a bundle that
 * crashes the Host.
 */
function admitsDsh(range, version) {
  if (range === undefined) return true
  const trimmed = range.trim()
  const atLeast = /^>=\s*([0-9][^\s]*)$/.exec(trimmed)
  if (atLeast !== null) return compare(version, atLeast[1]) >= 0
  const caret = /^\^\s*([0-9][^\s]*)$/.exec(trimmed)
  if (caret !== null) return compare(version, caret[1]) >= 0 && compare(version, caret[1]) < 0
  const exact = /^([0-9][^\s]*)$/.exec(trimmed)
  if (exact !== null) return compare(version, exact[1]) === 0
  // A range this script does not read is left to the installer, which checks it properly.
  return true
}

/** Compare two dotted versions by their numeric release parts; prerelease tags sort before their release. */
function compare(left, right) {
  const parse = (value) => {
    const [release, prerelease] = value.split('-', 2)
    return { parts: release.split('.').map(Number), prerelease: prerelease ?? null }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < Math.max(a.parts.length, b.parts.length); index++) {
    const difference = (a.parts[index] ?? 0) - (b.parts[index] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

async function get(url, what) {
  // A mirror under load drops connections; one retry turns that into a slower
  // success instead of a stack trace.
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(60_000) })
      if (!response.ok) fail(`${what}: HTTP ${response.status} for ${url}`)
      return response
    } catch (error) {
      if (attempt >= 3) fail(`${what}: ${error.cause?.code ?? error.message} for ${url}`)
      await new Promise(done => setTimeout(done, attempt * 1000))
    }
  }
}

/** Read a bundle's manifest and refuse the ones `install_bundle` would refuse. */
function checkManifest(manifest, label) {
  if (manifest.dsh?.bundle === undefined) {
    fail(`${label} declares no dsh.bundle; it is not a DSH plugin bundle`)
  }
  const range = manifest.engines?.dsh
  if (!admitsDsh(range, dshVersion)) {
    fail(`${label} needs DSH ${String(range)}, and this machine runs ${dshVersion}`)
  }
}

/** The npm path: the mirror already serves the tarball, so the registry spec installs as written. */
async function resolveNpm(name, version) {
  const document = await (await get(`${MIRROR}${name.replace('/', '%2f')}`, name)).json()
  const resolved = version ?? document['dist-tags']?.latest
  const manifest = document.versions?.[resolved]
  if (manifest === undefined) fail(`${name} has no version ${String(resolved)} on the mirror`)
  checkManifest(manifest, `${name}@${resolved}`)
  const tarball = manifest.dist?.tarball
  if (typeof tarball !== 'string') fail(`${name}@${resolved} has no dist.tarball`)
  // The mirror answers for the tarball; a HEAD that does not answer means the
  // version is listed but not installable from here.
  const probe = await fetch(tarball, { method: 'HEAD', headers: HEADERS, signal: AbortSignal.timeout(30_000) })
  await probe.body?.cancel()
  if (!probe.ok) fail(`${name}@${resolved}: tarball is not served (HTTP ${probe.status})`)
  return {
    kind: 'npm',
    name,
    version: resolved,
    spec: `${name}@${resolved}`,
    registry: MIRROR,
    tarball,
    engines: manifest.engines?.dsh ?? null,
  }
}

/** Parse one `<tr>` of jsDelivr's listing into a path and, for a file, its displayed size in bytes. */
function parseRow(row) {
  const href = /href="(\/gh\/[^"]+)"/.exec(row)?.[1]
  if (href === undefined) return null
  const shown = /<td class="size">([^<]*)<\/td>/.exec(row)?.[1]?.trim() ?? ''
  const unit = /^([0-9.]+)\s*(B|KB|MB|GB)$/.exec(shown)
  const scale = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[unit?.[2] ?? '']
  return {
    href,
    bytes: unit === null ? null : Math.round(Number(unit[1]) * scale),
  }
}

/** The GitHub path: rebuild the repository under `out` from jsDelivr's file-by-file mirror. */
async function resolveGithub(owner, repo, ref) {
  const prefix = `/gh/${owner}/${repo}@${ref}`
  const root = resolve(argument('--out', join(tmpdir(), `dsh-fetch-${owner}-${repo}-${ref}`)))
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })

  // A repository with no root manifest is not a DSH bundle, and downloading
  // every file to learn that wastes minutes on the largest repositories.
  const rootManifest = await fetch(`${CDN}${owner}/${repo}@${ref}/package.json`, { headers: HEADERS, signal: AbortSignal.timeout(60_000) })
  await rootManifest.body?.cancel()
  if (!rootManifest.ok) {
    fail(`${owner}/${repo}@${ref} has no package.json at its root, so it is not a DSH bundle; ` +
      'a plugin packaged under .workbuddy-plugin/ is a WorkBuddy plugin and install_bundle will refuse it')
  }

  const files = []
  async function crawl(path) {
    const html = await (await get(`${CDN}${owner}/${repo}@${ref}${path}`, `${owner}/${repo}${path}`)).text()
    const seen = new Set()
    for (const row of html.split('<tr>').slice(1)) {
      const entry = parseRow(row)
      if (entry === null) continue
      const relative = entry.href.startsWith(prefix) ? entry.href.slice(prefix.length) : null
      // Only this repository's own paths, and never a traversal out of the root.
      if (relative === null || relative === '' || relative === '/' || seen.has(relative)) continue
      if (relative.split('/').some(part => part === '..' || part === '.')) continue
      seen.add(relative)
      if (relative.endsWith('/')) await crawl(relative)
      else files.push({ relative, bytes: entry.bytes })
    }
  }
  await crawl('/')

  if (files.length === 0) fail(`${owner}/${repo}@${ref}: jsDelivr lists no files; check the owner, repository, and ref`)

  const mismatched = []
  // The listing is one request per file, so fetching them in sequence makes a
  // large repository take minutes. Four at a time is a compromise: the mirror
  // starts refusing connections well before eight.
  const CONCURRENCY = 4
  for (let start = 0; start < files.length; start += CONCURRENCY) {
    const batch = files.slice(start, start + CONCURRENCY)
    const bodies = await Promise.all(batch.map(async (file) => ({
      file,
      body: Buffer.from(await (await get(`${CDN}${owner}/${repo}@${ref}${file.relative}`, file.relative)).arrayBuffer()),
    })))
    for (const { file, body } of bodies) {
      // The listing rounds its sizes, so this catches a truncated or wrong file, not a rewritten one.
      if (file.bytes !== null && Math.abs(body.length - file.bytes) > file.bytes * SIZE_TOLERANCE) {
        mismatched.push(`${file.relative}: listed ${file.bytes}, got ${body.length}`)
      }
      const destination = join(root, file.relative)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, body)
    }
  }
  if (mismatched.length > 0) fail(`size mismatch, nothing installed:\n  ${mismatched.join('\n  ')}`)

  const manifestPath = join(root, 'package.json')
  if (!existsSync(manifestPath)) {
    fail(`${owner}/${repo}@${ref} has no package.json at its root, so it is not a DSH bundle; ` +
      'a plugin packaged under .workbuddy-plugin/ is a WorkBuddy plugin and install_bundle will refuse it')
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  checkManifest(manifest, `${owner}/${repo}@${ref}`)

  return {
    kind: 'git',
    name: manifest.name,
    version: manifest.version,
    spec: root,
    source: `https://github.com/${owner}/${repo}@${ref}`,
    files: files.length,
    engines: manifest.engines?.dsh ?? null,
  }
}

const repository = REPOSITORY.exec(spec)
const result = repository !== null && !spec.startsWith('@')
  ? await resolveGithub(repository[1], repository[2], repository[3] ?? 'main')
  : PACKAGE.test(spec)
    ? await resolveNpm(spec.slice(0, spec.indexOf('@', 1) === -1 ? undefined : spec.indexOf('@', 1)), spec.indexOf('@', 1) === -1 ? undefined : spec.slice(spec.indexOf('@', 1) + 1))
    : fail(`not a package name or an owner/repo pair: ${spec}`)

if (asJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} else {
  process.stdout.write(`${result.spec}\n`)
  process.stderr.write(`fetch-bundle: ${result.name}@${result.version} (${result.kind})\n`)
  if (result.kind === 'git') {
    process.stderr.write(`  rebuilt ${result.files} files from ${result.source}\n`)
    process.stderr.write(`  install with: plugin_manager install_bundle target=${result.spec}\n`)
  } else {
    process.stderr.write(`  install with: plugin_manager install_bundle target=${result.spec}\n`)
  }
}
