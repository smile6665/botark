#!/usr/bin/env node
// Replace unsigned Windows executables with SignPath-signed copies, rebuild
// the NSIS `.blockmap`, and rewrite `latest.yml` hashes/sizes so
// electron-updater accepts the signed release.
//
// Usage:
//   node scripts/signpath-finalize-windows.mjs --release-dir release --signed-dir <dir> --version 0.30.0
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const major = Number(process.versions.node.split('.')[0])
const needsStripFlag = major < 23
  && !process.execArgv.includes('--experimental-strip-types')
  && !process.execArgv.includes('--experimental-transform-types')

if (needsStripFlag && process.env.BOTARK_SIGNPATH_STRIP !== '1') {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit', env: { ...process.env, BOTARK_SIGNPATH_STRIP: '1' } }
  )
  process.exit(result.status ?? 1)
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`Invalid argument near '${key ?? ''}'`)
    }
    args[key.slice(2)] = value
  }
  for (const required of ['release-dir', 'signed-dir', 'version']) {
    if (!args[required]) {
      throw new Error(`Missing required --${required}`)
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const { finalizeSignedWindowsRelease } = await import(
  pathToFileURL(join(here, '../src/main/windowsReleaseManifest.ts')).href
)

const result = await finalizeSignedWindowsRelease({
  releaseDir: resolve(args['release-dir']),
  signedDir: resolve(args['signed-dir']),
  version: args.version
})

console.log(`Signed executables installed: ${result.signedExecutables.join(', ')}`)
console.log(`Rebuilt ${result.blockmap.path} (${result.blockmap.blockCount} blocks, ${result.blockmap.totalBytes} bytes)`)
console.log(
  `Updated ${result.latestYml.latestYmlPath}: ${result.latestYml.installerFileName} size=${result.latestYml.size} sha512=${result.latestYml.sha512}`
)
