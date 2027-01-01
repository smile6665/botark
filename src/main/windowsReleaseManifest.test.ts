import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  expectedWindowsArtifactNames,
  finalizeSignedWindowsRelease,
  hashFileSha512Base64,
  readAndVerifyBlockMap,
  rebuildBlockMap,
  replaceWithSignedExecutables,
  updateLatestYml
} from './windowsReleaseManifest'

const requireFromHere = createRequire(import.meta.url)
const jsYaml = requireFromHere('js-yaml') as { load: (input: string) => unknown }

const VERSION = '0.31.0'
const NAMES = expectedWindowsArtifactNames(VERSION)

// Real v0.30.0 latest.yml layout published by electron-builder.
function sampleLatestYml(version = VERSION): string {
  const setup = `BotArk-Setup-${version}-x64.exe`
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${setup}`,
    '    sha512: gyVCl6eEycxyg4ilB9NBU/4doo7VmyGSt5Kc+4iTngwl2SUuvBMy/afCHzaKHw0R4H6OxbPQXO329OVidBNyjw==',
    '    size: 130274815',
    `path: ${setup}`,
    'sha512: gyVCl6eEycxyg4ilB9NBU/4doo7VmyGSt5Kc+4iTngwl2SUuvBMy/afCHzaKHw0R4H6OxbPQXO329OVidBNyjw==',
    "releaseDate: '2026-12-28T14:45:24.743Z'",
    ''
  ].join('\n')
}

function writeFakeRelease(dir: string): { unsignedSetup: Buffer; unsignedPortable: Buffer } {
  mkdirSync(dir, { recursive: true })
  const unsignedSetup = Buffer.concat([Buffer.from('MZ-unsigned-setup'), randomBytes(96 * 1024)])
  const unsignedPortable = Buffer.concat([Buffer.from('MZ-unsigned-portable'), randomBytes(64 * 1024)])
  writeFileSync(join(dir, NAMES.setupExe), unsignedSetup)
  writeFileSync(join(dir, NAMES.portableExe), unsignedPortable)
  writeFileSync(join(dir, NAMES.latestYml), sampleLatestYml(), 'utf8')
  return { unsignedSetup, unsignedPortable }
}

function fakeSign(input: Buffer): Buffer {
  // Authenticode appends a WIN_CERTIFICATE overlay and tweaks the PE header.
  return Buffer.concat([input, Buffer.from('WIN_CERTIFICATE_SIGNPATH_FOUNDATION'), randomBytes(4096)])
}

function readDirSnapshot(dir: string): Record<string, Buffer> {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name))])
  )
}

function expectDirUnchanged(dir: string, before: Record<string, Buffer>): void {
  expect(readdirSync(dir).sort()).toEqual(Object.keys(before))
  for (const [name, bytes] of Object.entries(before)) {
    expect(readFileSync(join(dir, name))).toEqual(bytes)
  }
}

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botark-win-manifest-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('expectedWindowsArtifactNames', () => {
  it('matches electron-builder.config.cjs artifactName templates', () => {
    expect(NAMES).toEqual({
      setupExe: 'BotArk-Setup-0.31.0-x64.exe',
      portableExe: 'BotArk-Portable-0.31.0-x64.exe',
      setupBlockmap: 'BotArk-Setup-0.31.0-x64.exe.blockmap',
      latestYml: 'latest.yml'
    })
  })

  it('accepts prerelease versions and rejects malformed ones', () => {
    expect(expectedWindowsArtifactNames('1.2.3-beta.1').setupExe).toBe('BotArk-Setup-1.2.3-beta.1-x64.exe')
    expect(() => expectedWindowsArtifactNames('v1.2.3')).toThrow(/Invalid release version/)
    expect(() => expectedWindowsArtifactNames('')).toThrow(/Invalid release version/)
    expect(() => expectedWindowsArtifactNames('../evil')).toThrow(/Invalid release version/)
  })
})

describe('updateLatestYml', () => {
  it('rewrites sha512, size, and releaseDate without folding the digest', () => {
    const file = join(root, 'latest.yml')
    writeFileSync(file, sampleLatestYml(), 'utf8')
    const sha512 = createHash('sha512').update('signed-installer').digest('base64')

    const result = updateLatestYml(file, NAMES.setupExe, VERSION, sha512, 130280001, '2026-12-29T00:00:00.000Z')

    expect(result.updatedEntries).toBe(1)
    const raw = readFileSync(file, 'utf8')
    // Digest stays on one line (no YAML line folding).
    expect(raw).toContain(`sha512: ${sha512}`)
    // Round-trips through electron-updater's parser (js-yaml).
    const parsed = jsYaml.load(raw) as {
      version: string
      files: Array<{ url: string; sha512: string; size: number }>
      path: string
      sha512: string
      releaseDate: string
    }
    expect(parsed.version).toBe(VERSION)
    expect(parsed.path).toBe(NAMES.setupExe)
    expect(parsed.sha512).toBe(sha512)
    expect(parsed.files).toEqual([{ url: NAMES.setupExe, sha512, size: 130280001 }])
    expect(parsed.releaseDate).toBe('2026-12-29T00:00:00.000Z')
    // yaml package agrees with js-yaml.
    expect(parseYaml(raw)).toEqual(parsed)
  })

  it('is idempotent when applied twice with the same digest', () => {
    const file = join(root, 'latest.yml')
    writeFileSync(file, sampleLatestYml(), 'utf8')
    const sha512 = createHash('sha512').update('same').digest('base64')
    updateLatestYml(file, NAMES.setupExe, VERSION, sha512, 42, '2026-12-29T00:00:00.000Z')
    const first = readFileSync(file, 'utf8')
    updateLatestYml(file, NAMES.setupExe, VERSION, sha512, 42, '2026-12-29T00:00:00.000Z')
    expect(readFileSync(file, 'utf8')).toBe(first)
  })

  it('fails closed when latest.yml has no entry for the installer', () => {
    const file = join(root, 'latest.yml')
    const yml = sampleLatestYml('0.30.0').replace('version: 0.30.0', `version: ${VERSION}`)
    writeFileSync(file, yml, 'utf8')
    expect(() => updateLatestYml(file, NAMES.setupExe, VERSION, 'abc', 10)).toThrow(/no files\[\] entry/)
    // Original file untouched on failure.
    expect(readFileSync(file, 'utf8')).toBe(yml)
  })

  it('fails closed when latest.yml version does not match the target version', () => {
    const file = join(root, 'latest.yml')
    const yml = sampleLatestYml().replace(`version: ${VERSION}`, 'version: 0.30.0')
    writeFileSync(file, yml, 'utf8')
    expect(() => updateLatestYml(file, NAMES.setupExe, VERSION, 'abc', 10)).toThrow(
      /latest\.yml version '0\.30\.0' does not match expected release version '0\.31\.0'/
    )
    expect(readFileSync(file, 'utf8')).toBe(yml)
  })

  it('fails closed when the top-level path points at a different installer', () => {
    const file = join(root, 'latest.yml')
    writeFileSync(
      file,
      sampleLatestYml().replace(`path: ${NAMES.setupExe}`, 'path: Other-Setup.exe'),
      'utf8'
    )
    expect(() => updateLatestYml(file, NAMES.setupExe, VERSION, 'abc', 10)).toThrow(/top-level path/)
  })
})

describe('rebuildBlockMap', () => {
  it('writes a gzip v2 blockmap covering the exact file bytes', async () => {
    const exe = join(root, NAMES.setupExe)
    const blockmap = join(root, NAMES.setupBlockmap)
    writeFileSync(exe, randomBytes(150 * 1024))

    const info = await rebuildBlockMap(exe, blockmap)

    expect(info.totalBytes).toBe(150 * 1024)
    expect(info.blockCount).toBeGreaterThan(1)
    const decoded = JSON.parse(gunzipSync(readFileSync(blockmap)).toString('utf8')) as {
      version: string
      files: Array<{ name: string; checksums: string[]; sizes: number[] }>
    }
    expect(decoded.version).toBe('2')
    expect(decoded.files[0]?.name).toBe('file')
    expect(decoded.files[0]?.sizes.reduce((a, b) => a + b, 0)).toBe(150 * 1024)
  })

  it('changes checksums after signing and rejects a stale blockmap', async () => {
    const exe = join(root, NAMES.setupExe)
    const blockmap = join(root, NAMES.setupBlockmap)
    const unsigned = randomBytes(120 * 1024)
    writeFileSync(exe, unsigned)
    await rebuildBlockMap(exe, blockmap)
    const before = JSON.parse(gunzipSync(readFileSync(blockmap)).toString('utf8')) as {
      files: Array<{ checksums: string[] }>
    }

    writeFileSync(exe, fakeSign(unsigned))
    expect(() => readAndVerifyBlockMap(exe, blockmap)).toThrow(/Blockmap covers/)

    await rebuildBlockMap(exe, blockmap)
    const after = JSON.parse(gunzipSync(readFileSync(blockmap)).toString('utf8')) as {
      files: Array<{ checksums: string[] }>
    }
    expect(after.files[0]?.checksums).not.toEqual(before.files[0]?.checksums)
    expect(readAndVerifyBlockMap(exe, blockmap).totalBytes).toBe(statSync(exe).size)
  })
})

describe('replaceWithSignedExecutables', () => {
  it('copies the exact expected signed executables over the unsigned ones', () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    writeFakeRelease(releaseDir)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), 'signed-setup')
    writeFileSync(join(signedDir, NAMES.portableExe), 'signed-portable')

    const replaced = replaceWithSignedExecutables(signedDir, releaseDir, [NAMES.setupExe, NAMES.portableExe])

    expect(replaced).toEqual([NAMES.portableExe, NAMES.setupExe].sort())
    expect(readFileSync(join(releaseDir, NAMES.setupExe), 'utf8')).toBe('signed-setup')
    expect(readFileSync(join(releaseDir, NAMES.portableExe), 'utf8')).toBe('signed-portable')
  })

  it('fails closed when a signed executable is missing', () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    writeFakeRelease(releaseDir)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), 'signed-setup')

    expect(() => replaceWithSignedExecutables(signedDir, releaseDir, [NAMES.setupExe, NAMES.portableExe])).toThrow(
      /missing: \[BotArk-Portable-0\.31\.0-x64\.exe\]/
    )
  })

  it('fails closed when SignPath returns an unexpected extra executable', () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    writeFakeRelease(releaseDir)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), 'signed-setup')
    writeFileSync(join(signedDir, NAMES.portableExe), 'signed-portable')
    writeFileSync(join(signedDir, 'extra.exe'), 'nope')

    expect(() => replaceWithSignedExecutables(signedDir, releaseDir, [NAMES.setupExe, NAMES.portableExe])).toThrow(
      /unexpected: \[extra\.exe\]/
    )
  })
})

describe('finalizeSignedWindowsRelease', () => {
  it('installs signed executables and makes blockmap + latest.yml consistent with them', async () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    const { unsignedSetup, unsignedPortable } = writeFakeRelease(releaseDir)
    await rebuildBlockMap(join(releaseDir, NAMES.setupExe), join(releaseDir, NAMES.setupBlockmap))

    const signedSetup = fakeSign(unsignedSetup)
    const signedPortable = fakeSign(unsignedPortable)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), signedSetup)
    writeFileSync(join(signedDir, NAMES.portableExe), signedPortable)

    const result = await finalizeSignedWindowsRelease({
      releaseDir,
      signedDir,
      version: VERSION,
      releaseDate: '2026-12-29T12:00:00.000Z'
    })

    expect(readFileSync(join(releaseDir, NAMES.setupExe))).toEqual(signedSetup)
    expect(readFileSync(join(releaseDir, NAMES.portableExe))).toEqual(signedPortable)

    const expectedSha = createHash('sha512').update(signedSetup).digest('base64')
    expect(await hashFileSha512Base64(join(releaseDir, NAMES.setupExe))).toBe(expectedSha)
    expect(result.latestYml.sha512).toBe(expectedSha)
    expect(result.latestYml.size).toBe(signedSetup.length)

    const parsed = jsYaml.load(readFileSync(join(releaseDir, NAMES.latestYml), 'utf8')) as {
      sha512: string
      files: Array<{ sha512: string; size: number }>
    }
    expect(parsed.sha512).toBe(expectedSha)
    expect(parsed.files[0]).toMatchObject({ sha512: expectedSha, size: signedSetup.length })

    expect(readAndVerifyBlockMap(join(releaseDir, NAMES.setupExe), join(releaseDir, NAMES.setupBlockmap)).totalBytes).toBe(
      signedSetup.length
    )
  })

  it('fails closed when latest.yml is missing from the release directory', async () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    writeFakeRelease(releaseDir)
    rmSync(join(releaseDir, NAMES.latestYml))
    mkdirSync(signedDir)

    await expect(finalizeSignedWindowsRelease({ releaseDir, signedDir, version: VERSION })).rejects.toThrow(
      /Missing expected file\(s\).*latest\.yml/
    )
  })

  it.each([
    ['malformed YAML', 'version: [unterminated\nfiles:\n  - url: BotArk-Setup-0.31.0-x64.exe\n', /Invalid latest\.yml YAML/],
    [
      'missing files[] entry',
      sampleLatestYml('0.30.0').replace('version: 0.30.0', `version: ${VERSION}`),
      /no files\[\] entry/
    ],
    [
      'mismatched version',
      sampleLatestYml().replace(`version: ${VERSION}`, 'version: 0.30.0'),
      /latest\.yml version '0\.30\.0' does not match expected release version '0\.31\.0'/
    ],
    [
      'mismatched top-level path',
      sampleLatestYml().replace(`path: ${NAMES.setupExe}`, 'path: Other-Setup.exe'),
      /top-level path/
    ]
  ])('leaves release/ untouched when latest.yml is invalid (%s)', async (_label, invalidYml, expected) => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    const { unsignedSetup, unsignedPortable } = writeFakeRelease(releaseDir)
    await rebuildBlockMap(join(releaseDir, NAMES.setupExe), join(releaseDir, NAMES.setupBlockmap))
    writeFileSync(join(releaseDir, NAMES.latestYml), invalidYml, 'utf8')

    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), fakeSign(unsignedSetup))
    writeFileSync(join(signedDir, NAMES.portableExe), fakeSign(unsignedPortable))

    const before = readDirSnapshot(releaseDir)

    await expect(finalizeSignedWindowsRelease({ releaseDir, signedDir, version: VERSION })).rejects.toThrow(expected)

    expectDirUnchanged(releaseDir, before)
    expect(readFileSync(join(releaseDir, NAMES.setupExe))).toEqual(unsignedSetup)
    expect(readFileSync(join(releaseDir, NAMES.portableExe))).toEqual(unsignedPortable)
  })

  it('rejects a stale latest.yml version even when files[] and path match the target installer, then succeeds when version matches', async () => {
    const nextVersion = '0.32.0'
    const nextNames = expectedWindowsArtifactNames(nextVersion)
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    mkdirSync(releaseDir, { recursive: true })
    const unsignedSetup = Buffer.concat([Buffer.from('MZ-unsigned-setup'), randomBytes(96 * 1024)])
    const unsignedPortable = Buffer.concat([Buffer.from('MZ-unsigned-portable'), randomBytes(64 * 1024)])
    writeFileSync(join(releaseDir, nextNames.setupExe), unsignedSetup)
    writeFileSync(join(releaseDir, nextNames.portableExe), unsignedPortable)
    await rebuildBlockMap(join(releaseDir, nextNames.setupExe), join(releaseDir, nextNames.setupBlockmap))

    // Stale `version: 0.31.0` whose files[] and path already point at BotArk-Setup-0.32.0-x64.exe.
    writeFileSync(join(releaseDir, nextNames.latestYml), sampleLatestYml(nextVersion).replace(
      `version: ${nextVersion}`,
      `version: ${VERSION}`
    ), 'utf8')

    const signedSetup = fakeSign(unsignedSetup)
    const signedPortable = fakeSign(unsignedPortable)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, nextNames.setupExe), signedSetup)
    writeFileSync(join(signedDir, nextNames.portableExe), signedPortable)

    const before = readDirSnapshot(releaseDir)
    await expect(
      finalizeSignedWindowsRelease({ releaseDir, signedDir, version: nextVersion })
    ).rejects.toThrow(/latest\.yml version '0\.31\.0' does not match expected release version '0\.32\.0'/)
    expectDirUnchanged(releaseDir, before)

    // Matching version succeeds and keeps `version: 0.32.0`.
    writeFileSync(join(releaseDir, nextNames.latestYml), sampleLatestYml(nextVersion), 'utf8')
    const result = await finalizeSignedWindowsRelease({
      releaseDir,
      signedDir,
      version: nextVersion,
      releaseDate: '2026-12-30T00:00:00.000Z'
    })
    expect(result.latestYml.version).toBe(nextVersion)
    const parsed = jsYaml.load(readFileSync(join(releaseDir, nextNames.latestYml), 'utf8')) as {
      version: string
      path: string
      sha512: string
    }
    expect(parsed.version).toBe(nextVersion)
    expect(parsed.path).toBe(nextNames.setupExe)
    expect(parsed.sha512).toBe(createHash('sha512').update(signedSetup).digest('base64'))
  })
})

describe('scripts/signpath-finalize-windows.mjs CLI', () => {
  it('finalizes a release directory end to end', async () => {
    const releaseDir = join(root, 'release')
    const signedDir = join(root, 'signed')
    const { unsignedSetup, unsignedPortable } = writeFakeRelease(releaseDir)
    await rebuildBlockMap(join(releaseDir, NAMES.setupExe), join(releaseDir, NAMES.setupBlockmap))
    const signedSetup = fakeSign(unsignedSetup)
    mkdirSync(signedDir)
    writeFileSync(join(signedDir, NAMES.setupExe), signedSetup)
    writeFileSync(join(signedDir, NAMES.portableExe), fakeSign(unsignedPortable))

    const script = resolve(process.cwd(), 'scripts/signpath-finalize-windows.mjs')
    const run = spawnSync(
      process.execPath,
      [script, '--release-dir', releaseDir, '--signed-dir', signedDir, '--version', VERSION],
      { encoding: 'utf8' }
    )

    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain(`Updated ${join(releaseDir, NAMES.latestYml)}`)
    const parsed = jsYaml.load(readFileSync(join(releaseDir, NAMES.latestYml), 'utf8')) as { sha512: string }
    expect(parsed.sha512).toBe(createHash('sha512').update(signedSetup).digest('base64'))
  }, 20_000)
})
