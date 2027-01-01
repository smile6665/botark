import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { rendererAlias } from '../../vite.shared.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = resolve(root, 'out/avatar-bench')
const hiddenSampleMs = Number(process.env.BOTARK_AVATAR_BENCH_HIDDEN_MS || 3000)

await build({
  configFile: false,
  root,
  logLevel: 'silent',
  resolve: { alias: rendererAlias },
  plugins: [react()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir,
    emptyOutDir: true,
    minify: true,
    target: 'chrome130',
    lib: {
      entry: resolve(root, 'scripts/bench/avatar-bench.entry.tsx'),
      formats: ['iife'],
      name: 'BotArkAvatarBench',
      fileName: () => 'bench.js'
    }
  }
})
writeFileSync(
  resolve(outDir, 'index.html'),
  '<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head><body><div id="root"></div><div id="leak"></div><script src="./bench.js"></script></body></html>'
)

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const profile = resolve(outDir, `profile-${process.pid}`)
mkdirSync(profile, { recursive: true })
const { ELECTRON_RUN_AS_NODE: _runAsNode, ...cleanEnv } = process.env
const child = spawn(
  electronBin,
  [resolve(root, 'scripts/bench/avatar-main.cjs'), `--user-data-dir=${profile}`, '--no-sandbox'],
  {
    cwd: root,
    env: {
      ...cleanEnv,
      BOTARK_BENCH_HTML: pathToFileURL(resolve(outDir, 'index.html')).href,
      BOTARK_BENCH_SWIFTSHADER: process.env.BOTARK_BENCH_SWIFTSHADER || '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  }
)

let stdout = ''
let stderr = ''
child.stdout.on('data', (chunk) => { stdout += String(chunk) })
child.stderr.on('data', (chunk) => { stderr += String(chunk) })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}: ${stderr.slice(-1200)}`)
}

let ws
try {
  const controlPort = await waitFor(() => stdout.match(/CONTROL_PORT=(\d+)/)?.[1], 25_000, 'control port')
  const control = (path) => fetch(`http://127.0.0.1:${controlPort}${path}`).then((r) => r.json())

  const portFile = resolve(profile, 'DevToolsActivePort')
  await waitFor(() => {
    try {
      return readFileSync(portFile, 'utf8').trim().split('\n')[0]
    } catch {
      return undefined
    }
  }, 25_000, 'DevToolsActivePort')
  const port = readFileSync(portFile, 'utf8').trim().split('\n')[0]
  const target = await waitFor(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
    return list.find((t) => t.type === 'page' && t.url.startsWith('file://'))
  }, 25_000, 'benchmark page')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail) })
  let nextId = 1
  const pending = new Map()
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg.method === 'Runtime.exceptionThrown') {
      process.stderr.write(`[page exception] ${JSON.stringify(msg.params.exceptionDetails).slice(0, 1200)}\n`)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      process.stderr.write(`[page error] ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}\n`)
    }
    if (!msg.id || !pending.has(msg.id)) return
    const { resolveSend, rejectSend } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) rejectSend(new Error(msg.error.message))
    else resolveSend(msg.result)
  })
  const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
    const id = nextId++
    pending.set(id, { resolveSend, rejectSend })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    return res.result.value
  }

  await send('Runtime.enable')
  await waitFor(async () => (await evaluate('document.title')) === 'botark-avatar-bench-ready', 25_000, 'benchmark bundle')

  // 1. Mount 15 avatars (6-member room + 6 Live Runs + 3 Decision Inbox cards) with 5 focal WebGL requests.
  await evaluate('window.__avatarBench.mountAll(true)')
  const visibleStats = await evaluate('window.__avatarBench.stats()')

  if (process.env.BOTARK_AVATAR_BENCH_SCREENSHOT === '1') {
    await send('Page.enable')
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.dataset.theme = '${theme}'; document.body.style.background = '${theme === 'dark' ? '#1c1b19' : '#f7f5f2'}'; window.__avatarBench.sleep(900)`)
      const shot = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(resolve(outDir, `avatars-${theme}.png`), Buffer.from(shot.data, 'base64'))
    }
    await evaluate(`document.documentElement.dataset.theme = 'light'; document.body.style.background = ''; window.__avatarBench.sleep(300)`)
  }

  // 2. Visible CPU sample (2s) for comparison.
  const visStart = await control('/metrics')
  await sleep(2000)
  const visEnd = await control('/metrics')
  const visibleCpuPct = ((visEnd.cumulativeCPUSeconds - visStart.cumulativeCPUSeconds) / 2) * 100

  // 3. Hide the window and measure idle CPU with all 16 avatars mounted.
  await control('/hide')
  await waitFor(async () => (await evaluate('document.hidden')) === true, 5_000, 'document.hidden after hide')
  await sleep(1000)
  const hiddenStats = await evaluate('window.__avatarBench.stats()')
  const hidStart = await control('/metrics')
  const samples = []
  const steps = Math.max(1, Math.round(hiddenSampleMs / 1000))
  for (let i = 0; i < steps; i++) {
    await sleep(1000)
    samples.push((await control('/metrics')).percentCPUUsage)
  }
  const hidEnd = await control('/metrics')
  const hiddenCpuPct = ((hidEnd.cumulativeCPUSeconds - hidStart.cumulativeCPUSeconds) / (steps * 1)) * 100
  const hiddenAvgSamplePct = samples.reduce((a, b) => a + b, 0) / samples.length

  // 4. Show again and run the 30x mount/unmount leak probe.
  await control('/show')
  await sleep(500)
  const leak = await evaluate('window.__avatarBench.leakProbe(30)')

  const summary = {
    visible: visibleStats,
    hidden: hiddenStats,
    cpu: {
      visiblePct: Number(visibleCpuPct.toFixed(2)),
      hiddenPct: Number(hiddenCpuPct.toFixed(2)),
      hiddenAvgSamplePct: Number(hiddenAvgSamplePct.toFixed(2)),
      hiddenSamplesPct: samples.map((s) => Number(s.toFixed(2)))
    },
    leakProbe30: {
      before: leak.before,
      after: leak.after,
      leakedWebglContexts: leak.after.activeWebglContexts - leak.before.activeWebglContexts,
      leakedRaf: leak.after.outstandingRaf - leak.before.outstandingRaf,
      leakedVisibilityListeners: leak.after.visibilityListeners - leak.before.visibilityListeners,
      leakedWebglSlots: leak.after.budgetWebglSlots - leak.before.budgetWebglSlots,
      leakedEngineSlots: leak.after.budgetEngineSlots - leak.before.budgetEngineSlots
    }
  }
  console.log(JSON.stringify(summary, null, 2))
  writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
} finally {
  ws?.close()
  child.kill('SIGTERM')
  await sleep(300)
  rmSync(profile, { recursive: true, force: true })
}
