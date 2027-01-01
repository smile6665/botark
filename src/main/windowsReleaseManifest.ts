import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Scalar, parse as parseYaml, stringify as stringifyYaml } from 'yaml'

export interface WindowsReleaseArtifactNames {
  setupExe: string
  portableExe: string
  setupBlockmap: string
  latestYml: string
}

export interface BlockMapInfo {
  blockCount: number
  totalBytes: number
}

export interface LatestYmlUpdate {
  latestYmlPath: string
  version: string
  installerFileName: string
  sha512: string
  size: number
  updatedEntries: number
  releaseDate: string
}

export interface FinalizeWindowsReleaseOptions {
  releaseDir: string
  signedDir: string
  version: string
  releaseDate?: string
}

export interface FinalizeWindowsReleaseResult {
  signedExecutables: string[]
  blockmap: BlockMapInfo & { path: string }
  latestYml: LatestYmlUpdate
}

interface BlockMapBuilder {
  buildBlockMap: (
    inFile: string,
    compressionFormat: 'deflate' | 'gzip',
    outFile?: string
  ) => Promise<{ size: number; sha512: string; blockMapSize?: number }>
}

const requireFromHere = createRequire(import.meta.url)

export function expectedWindowsArtifactNames(version: string): WindowsReleaseArtifactNames {
  const trimmed = version.trim()
  if (!trimmed || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) {
    throw new Error(`Invalid release version '${version}'`)
  }
  const setupExe = `BotArk-Setup-${trimmed}-x64.exe`
  return {
    setupExe,
    portableExe: `BotArk-Portable-${trimmed}-x64.exe`,
    setupBlockmap: `${setupExe}.blockmap`,
    latestYml: 'latest.yml'
  }
}

export function assertFilesPresent(dir: string, names: readonly string[]): void {
  const missing = names.filter((name) => !existsSync(join(dir, name)))
  if (missing.length > 0) {
    throw new Error(`Missing expected file(s) in ${dir}: ${missing.join(', ')}`)
  }
}

export function hashFileSha512Base64(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('base64')))
  })
}

/**
 * Replace the unsigned NSIS/portable executables in `releaseDir` with the
 * signed copies SignPath extracted into `signedDir`. Fails closed if SignPath
 * returned anything other than the exact set of expected executables.
 */
export function replaceWithSignedExecutables(
  signedDir: string,
  releaseDir: string,
  expectedExeNames: readonly string[]
): string[] {
  if (!existsSync(signedDir)) {
    throw new Error(`Signed artifact directory does not exist: ${signedDir}`)
  }
  const returnedExes = readdirSync(signedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.exe'))
    .map((entry) => entry.name)
    .sort()

  const expected = [...expectedExeNames].sort()
  const missing = expected.filter((name) => !returnedExes.includes(name))
  const unexpected = returnedExes.filter((name) => !expected.includes(name))
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `SignPath returned an unexpected executable set (missing: [${missing.join(', ')}], unexpected: [${unexpected.join(', ')}])`
    )
  }

  for (const name of expected) {
    const target = join(releaseDir, name)
    const temp = `${target}.signed.tmp`
    copyFileSync(join(signedDir, name), temp)
    renameSync(temp, target)
  }
  return expected
}

export function readAndVerifyBlockMap(exePath: string, blockMapPath: string): BlockMapInfo {
  const parsed = JSON.parse(gunzipSync(readFileSync(blockMapPath)).toString('utf8')) as {
    version?: unknown
    files?: Array<{ name?: unknown; offset?: unknown; checksums?: unknown; sizes?: unknown }>
  }
  if (parsed.version !== '2' || !Array.isArray(parsed.files) || parsed.files.length !== 1) {
    throw new Error(`Unexpected blockmap structure in ${blockMapPath}`)
  }
  const file = parsed.files[0]!
  if (file.name !== 'file' || file.offset !== 0 || !Array.isArray(file.checksums) || !Array.isArray(file.sizes)) {
    throw new Error(`Unexpected blockmap file entry in ${blockMapPath}`)
  }
  const checksums = file.checksums as unknown[]
  const sizes = file.sizes as unknown[]
  if (checksums.length === 0 || checksums.length !== sizes.length) {
    throw new Error(`Blockmap checksum/size mismatch in ${blockMapPath}`)
  }
  let totalBytes = 0
  for (const size of sizes) {
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
      throw new Error(`Invalid block size in ${blockMapPath}`)
    }
    totalBytes += size
  }
  const actualBytes = statSync(exePath).size
  if (totalBytes !== actualBytes) {
    throw new Error(`Blockmap covers ${totalBytes} bytes but ${basename(exePath)} is ${actualBytes} bytes`)
  }
  return { blockCount: checksums.length, totalBytes }
}

/**
 * Rebuild `<installer>.exe.blockmap` with electron-builder's own Rabin blockmap
 * builder (gzip-compressed v2 format that electron-updater expects).
 */
export async function rebuildBlockMap(exePath: string, blockMapPath: string): Promise<BlockMapInfo> {
  const builder = requireFromHere('app-builder-lib/out/targets/blockmap/blockmap') as BlockMapBuilder
  const temp = `${blockMapPath}.tmp`
  await builder.buildBlockMap(exePath, 'gzip', temp)
  const info = readAndVerifyBlockMap(exePath, temp)
  renameSync(temp, blockMapPath)
  return info
}

interface LatestYmlFileEntry {
  url?: unknown
  sha512?: unknown
  size?: unknown
}

interface LatestYmlDocument {
  version?: unknown
  files?: unknown
  path?: unknown
  sha512?: unknown
  releaseDate?: unknown
}

interface ValidatedLatestYml {
  doc: LatestYmlDocument & { version: string; files: LatestYmlFileEntry[] }
  matchingEntries: LatestYmlFileEntry[]
}

function readLatestYmlForUpdate(
  latestYmlPath: string,
  installerFileName: string,
  expectedVersion: string
): ValidatedLatestYml {
  let parsed: unknown
  try {
    parsed = parseYaml(readFileSync(latestYmlPath, 'utf8'))
  } catch (err) {
    throw new Error(`Invalid latest.yml YAML in ${latestYmlPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const doc = parsed as LatestYmlDocument | null
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.version !== 'string' || !Array.isArray(doc.files)) {
    throw new Error(`Unexpected latest.yml structure in ${latestYmlPath}`)
  }
  if (doc.version !== expectedVersion) {
    throw new Error(
      `latest.yml version '${doc.version}' does not match expected release version '${expectedVersion}'`
    )
  }
  const matchingEntries = (doc.files as LatestYmlFileEntry[]).filter(
    (entry) => Boolean(entry) && typeof entry === 'object' && entry.url === installerFileName
  )
  if (matchingEntries.length === 0) {
    throw new Error(`latest.yml has no files[] entry for ${installerFileName}`)
  }
  if (typeof doc.path === 'string' && doc.path !== installerFileName) {
    throw new Error(`latest.yml top-level path '${doc.path}' does not match ${installerFileName}`)
  }
  return {
    doc: doc as LatestYmlDocument & { version: string; files: LatestYmlFileEntry[] },
    matchingEntries
  }
}

/**
 * Parse `latest.yml` and verify it can be updated for `installerFileName` at
 * `expectedVersion` without writing anything, so callers can fail closed before
 * touching `release/`.
 */
export function validateLatestYml(
  latestYmlPath: string,
  installerFileName: string,
  expectedVersion: string
): void {
  readLatestYmlForUpdate(latestYmlPath, installerFileName, expectedVersion)
}

/**
 * Rewrite `latest.yml` so `files[].sha512`, `files[].size`, the legacy
 * top-level `sha512`, and `releaseDate` match the signed NSIS installer.
 * Fails closed if `latest.yml`'s `version` does not equal `expectedVersion`.
 * Serialized with `lineWidth: 0` so base64 SHA-512 digests are never folded.
 */
export function updateLatestYml(
  latestYmlPath: string,
  installerFileName: string,
  expectedVersion: string,
  sha512: string,
  size: number,
  releaseDate: string = new Date().toISOString()
): LatestYmlUpdate {
  if (typeof sha512 !== 'string' || sha512.length === 0 || !Number.isInteger(size) || size <= 0) {
    throw new Error(`Invalid sha512/size for ${installerFileName}`)
  }
  const { doc, matchingEntries } = readLatestYmlForUpdate(latestYmlPath, installerFileName, expectedVersion)

  for (const entry of matchingEntries) {
    entry.sha512 = sha512
    entry.size = size
  }
  const updatedEntries = matchingEntries.length
  if (doc.path === installerFileName) {
    doc.sha512 = sha512
  }
  // electron-builder single-quotes releaseDate; without quotes js-yaml (used by
  // electron-updater) parses an ISO timestamp into a Date instead of a string.
  const quotedReleaseDate = new Scalar(releaseDate)
  quotedReleaseDate.type = Scalar.QUOTE_SINGLE
  doc.releaseDate = quotedReleaseDate

  const serialized = stringifyYaml(doc, { lineWidth: 0, aliasDuplicateObjects: false })
  const temp = `${latestYmlPath}.tmp`
  writeFileSync(temp, serialized, 'utf8')
  renameSync(temp, latestYmlPath)

  return {
    latestYmlPath,
    version: doc.version,
    installerFileName,
    sha512,
    size,
    updatedEntries,
    releaseDate
  }
}

export async function finalizeSignedWindowsRelease(
  options: FinalizeWindowsReleaseOptions
): Promise<FinalizeWindowsReleaseResult> {
  const names = expectedWindowsArtifactNames(options.version)
  const version = options.version.trim()
  assertFilesPresent(options.releaseDir, [names.setupExe, names.portableExe, names.setupBlockmap, names.latestYml])

  const latestYmlPath = join(options.releaseDir, names.latestYml)
  // Validate latest.yml before replacing executables or rebuilding the blockmap
  // so a malformed or mismatched manifest never leaves releaseDir half-mutated.
  validateLatestYml(latestYmlPath, names.setupExe, version)

  const signedExecutables = replaceWithSignedExecutables(options.signedDir, options.releaseDir, [
    names.setupExe,
    names.portableExe
  ])

  const setupPath = join(options.releaseDir, names.setupExe)
  const blockMapPath = join(options.releaseDir, names.setupBlockmap)
  const blockmap = await rebuildBlockMap(setupPath, blockMapPath)
  const sha512 = await hashFileSha512Base64(setupPath)
  const latestYml = updateLatestYml(
    latestYmlPath,
    names.setupExe,
    version,
    sha512,
    statSync(setupPath).size,
    options.releaseDate
  )

  return {
    signedExecutables,
    blockmap: { ...blockmap, path: blockMapPath },
    latestYml
  }
}
