/**
 * Real Mihomo loopback regression suite covering all P0 defects from review:
 * - No cross-account fallback when a bound node disappears
 * - No bypass / DIRECT leak when all nodes are filtered out
 * - basePort change rejected while accounts are bound
 * - Switching subscription URL fetches new source (no stale cache reuse)
 * - No plaintext subscription URL or controller secret left on disk
 * - Full rollback when applyAccountProxy fails or target port is occupied
 */
import { randomInt } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, get, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { afterAll, describe, expect, it, vi } from 'vitest'

const MIHOMO_EXE = 'D:\\soft\\v2rayN\\bin\\mihomo\\mihomo.exe'
const HAS_MIHOMO = existsSync(MIHOMO_EXE)

const userDataDir = mkdtempSync(join(tmpdir(), 'botark-mihomo-reg-'))
const partitions = new Map<string, { setProxy: ReturnType<typeof vi.fn>; closeAllConnections: ReturnType<typeof vi.fn> }>()

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(s, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString('utf8'), shouldReEncrypt: false })
  },
  session: {
    fromPartition: (id: string) => {
      if (!partitions.has(id)) {
        partitions.set(id, {
          setProxy: vi.fn(async () => undefined),
          closeAllConnections: vi.fn(async () => undefined)
        })
      }
      return partitions.get(id)!
    }
  }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('node:os', async (imp) => ({ ...(await imp<typeof import('node:os')>()), networkInterfaces: () => ({}) }))

const mm = await import('./mihomoManager')
const ap = await import('./accountProxy')

function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') return reject(new Error('no port'))
      resolve(addr.port)
    })
  })
}

function listAllFiles(root: string): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const name of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, name.name)
    if (name.isDirectory()) out.push(...listAllFiles(full))
    else out.push(full)
  }
  return out
}

afterAll(() => {
  try {
    rmSync(userDataDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup race.
  }
})

describe.skipIf(!HAS_MIHOMO)('mihomoManager real-core isolation regressions', () => {
  it('enforces strict per-account isolation, fail-closed blocking, rollback, and secret cleanup', async () => {
    const base = randomInt(32000, 44000)
    const dst = createServer((_req, res) => res.end('LOCAL_DEST'))
    const dstPort = await listenLoopback(dst)
    let sinkTag = 'FAKE'
    const sinks = [0, 1].map((i) =>
      createServer((_req, res) => res.end(`${sinkTag}${i}`)).on('connect', (_req, socket) => {
        socket.on('error', () => undefined)
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        socket.once('data', () => {
          const payload = `${sinkTag}${i}`
          socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${payload.length}\r\n\r\n${payload}`)
        })
      })
    )

    let list: string[] = []
    let newHits = 0
    const provider = createServer((_req, res) => res.end(`proxies:\n${list.join('\n')}\n`))
    const alternate = createServer((_req, res) => {
      newHits += 1
      res.end(`proxies:\n${list.map((x) => x.replace(/FAKE/g, 'NEW')).join('\n')}\n`)
    })
    const occupied = createServer()

    async function requestThroughAccount(id: string): Promise<[number | undefined, string] | 'blocked'> {
      const cfg = await ap.loadProxyConfig(id)
      const port = cfg.port!
      return new Promise((resolve) => {
        const req = get(
          {
            agent: new SocksProxyAgent(`socks5h://127.0.0.1:${port}`),
            host: '127.0.0.1',
            port: dstPort,
            path: '/test'
          },
          (res) => {
            let body = ''
            res.on('data', (c) => { body += c })
            res.on('end', () => resolve([res.statusCode, body]))
          }
        )
        req.on('error', () => resolve('blocked'))
        req.setTimeout(2500, () => {
          req.destroy()
          resolve('blocked')
        })
      })
    }

    const save = async (id: string, cfg: Parameters<typeof ap.saveProxyConfig>[1]) => {
      await ap.saveProxyConfig(id, cfg)
      await ap.closeAccountPartitionConnections(id)
    }

    try {
      const sinkPorts = await Promise.all(sinks.map((s) => listenLoopback(s)))
      list = sinkPorts.map((p, i) => `  - { name: FAKE${i}, type: http, server: 127.0.0.1, port: ${p} }`)
      const sub1 = `http://127.0.0.1:${await listenLoopback(provider)}/sub1?token=SECRET_SUB_1`
      const sub2 = `http://127.0.0.1:${await listenLoopback(alternate)}/sub2?token=SECRET_SUB_2`

      const initial = await mm.saveMihomoConfig({
        enabled: true,
        corePath: MIHOMO_EXE,
        basePort: base,
        subscriptionUrl: sub1
      })
      expect(initial.running).toBe(true)
      expect(initial.nodeCount).toBe(2)

      // No plaintext config.yaml or subscription URL left on disk after start.
      const mihomoFilesAfterStart = listAllFiles(join(userDataDir, 'mihomo'))
      expect(mihomoFilesAfterStart.filter((f) => /config.*\.ya?ml$/i.test(f))).toEqual([])
      for (const f of mihomoFilesAfterStart) {
        if (f.endsWith('.pid')) continue
        expect(readFileSync(f, 'utf8')).not.toContain('SECRET_SUB_1')
      }

      // Bind A -> FAKE0, B -> FAKE1.
      await mm.selectMihomoNodeForAccount('A', 'FAKE0', save)
      await mm.selectMihomoNodeForAccount('B', 'FAKE1', save)
      expect(await requestThroughAccount('A')).toEqual([200, 'FAKE0'])
      expect(await requestThroughAccount('B')).toEqual([200, 'FAKE1'])

      // P0 #2: Reject basePort change while accounts are bound; routing stays intact.
      await expect(mm.saveMihomoConfig({ basePort: base + 1 })).rejects.toThrow(/基准端口/)
      expect(await requestThroughAccount('A')).toEqual([200, 'FAKE0'])
      expect(await requestThroughAccount('B')).toEqual([200, 'FAKE1'])

      // P0 #4a: Failed applyAccountProxy rolls back disk binding AND live controller route.
      await expect(
        mm.selectMihomoNodeForAccount('B', 'FAKE0', async () => {
          throw new Error('intentional apply failure')
        })
      ).rejects.toThrow('intentional')
      const afterRb = await mm.getMihomoStatus()
      expect(afterRb.bindings.find((b) => b.accountId === 'B')?.nodeName).toBe('FAKE1')
      expect(await requestThroughAccount('B')).toEqual([200, 'FAKE1'])

      // P0 #1a: When FAKE1 disappears, A still uses FAKE0 and B is BLOCKED (never FAKE0 or LOCAL_DEST).
      list = list.slice(0, 1)
      const afterDrop = await mm.refreshMihomoSubscription()
      expect(afterDrop.status.missingAccounts).toEqual(['B'])
      expect(afterDrop.status.bindings.find((b) => b.accountId === 'B')?.status).toBe('missing')
      expect(await requestThroughAccount('A')).toEqual([200, 'FAKE0'])
      expect(await requestThroughAccount('B')).toBe('blocked')

      // P0 #1b: When ALL nodes are filtered out, BOTH A and B are BLOCKED (never LOCAL_DEST).
      list = [`  - { name: 剩余流量, type: http, server: 127.0.0.1, port: ${sinkPorts[0]} }`]
      const empty = await mm.refreshMihomoSubscription()
      expect(empty.nodes).toEqual([])
      expect(empty.status.missingAccounts.sort()).toEqual(['A', 'B'])
      expect(await requestThroughAccount('A')).toBe('blocked')
      expect(await requestThroughAccount('B')).toBe('blocked')

      // P0 #3a: Switching subscription URL fetches new source immediately (no stale cache).
      sinkTag = 'NEW'
      list = sinkPorts.map((p, i) => `  - { name: FAKE${i}, type: http, server: 127.0.0.1, port: ${p} }`)
      await mm.saveMihomoConfig({ subscriptionUrl: sub2 })
      expect(newHits).toBe(1)
      const swappedNodes = await mm.listMihomoNodes()
      expect(swappedNodes.map((n) => n.name)).toEqual(['NEW0', 'NEW1'])

      // Same-port node swap closes partition keep-alive sockets.
      const prevCloseCount = partitions.get('B')!.closeAllConnections.mock.calls.length
      await mm.selectMihomoNodeForAccount('B', 'NEW1', save)
      expect(partitions.get('B')!.closeAllConnections.mock.calls.length).toBeGreaterThan(prevCloseCount)
      expect(await requestThroughAccount('B')).toEqual([200, 'NEW1'])

      // P0 #1 (re-review): Manual save of A's own managed port MUST keep A's binding and reject conflicts on B (including full URL in host).
      await mm.selectMihomoNodeForAccount('A', 'NEW0', save)
      expect(mm.inspectManualProxyAgainstMihomo('A', { mode: 'socks5', host: '127.0.0.1', port: base })).toBe('own')
      expect(mm.inspectManualProxyAgainstMihomo('B', { mode: 'socks5', host: '127.0.0.1', port: base })).toBe('conflict')
      expect(mm.inspectManualProxyAgainstMihomo('B', { mode: 'http', host: `socks5://127.0.0.1:${base}` })).toBe('conflict')
      expect(mm.inspectManualProxyAgainstMihomo('A', { mode: 'socks5', host: '127.0.0.1', port: 7890 })).toBe('external')
      expect(mm.inspectManualProxyAgainstMihomo('A', { mode: 'direct' })).toBe('external')

      // P0 #1 (re-review 2): Proxy pool assignment must skip items colliding with managed Mihomo ports.
      await ap.clearProxyPool()
      await ap.importProxyPool(`socks5://127.0.0.1:${base}\nsocks5://127.0.0.1:49999`)
      await ap.assignProxyPoolToAccounts(
        ['C'],
        undefined,
        undefined,
        undefined,
        undefined,
        (accId, cfg) => {
          if (mm.inspectManualProxyAgainstMihomo(accId, cfg) === 'conflict') {
            throw new Error('conflict')
          }
        }
      )
      expect((await ap.loadProxyConfig('C')).port).toBe(49999)
      await ap.clearProxyConfig('C')
      await ap.clearProxyPool()

      // P0 #2 (re-review): When Electron setProxy throws AFTER writeStore, accountProxy rolls back disk file.
      // Test with a different port change (simulating a direct setProxy failure after file write).
      const portBeforeFail = (await ap.loadProxyConfig('B')).port!
      const partB = partitions.get('B')!
      partB.setProxy.mockRejectedValueOnce(new Error('chromium setProxy boom'))
      await expect(
        ap.saveProxyConfig('B', { mode: 'socks5', host: '127.0.0.1', port: portBeforeFail + 99 })
      ).rejects.toThrow('chromium setProxy boom')
      expect((await ap.loadProxyConfig('B')).port).toBe(portBeforeFail)

      // Controller rollback when selectMihomoNodeForAccount callback throws after in-memory reload.
      await expect(
        mm.selectMihomoNodeForAccount('B', 'NEW0', async () => {
          throw new Error('post-reload apply boom')
        })
      ).rejects.toThrow('post-reload apply boom')
      expect((await mm.getMihomoStatus()).bindings.find((b) => b.accountId === 'B')?.nodeName).toBe('NEW1')
      expect(await requestThroughAccount('B')).toEqual([200, 'NEW1'])

      // Release bindings and clear account proxies, then test P0 #1 (re-review 2): moving basePort onto a port owned by manual account proxy M must reject.
      await mm.releaseMihomoBinding('A')
      await mm.releaseMihomoBinding('B')
      await ap.clearProxyConfig('A')
      await ap.clearProxyConfig('B')
      const busyPort = await listenLoopback(occupied)
      await ap.saveProxyConfig('M', { mode: 'socks5', host: '127.0.0.1', port: busyPort + 1 })
      await expect(mm.saveMihomoConfig({ basePort: busyPort + 1 })).rejects.toThrow(/已被账号/)
      await ap.clearProxyConfig('M')

      // Test P0 #4b: occupied basePort rejects WITHOUT stopping running instance or persisting port.
      await expect(mm.saveMihomoConfig({ basePort: busyPort })).rejects.toThrow(/已被占用/)
      const afterBusy = await mm.getMihomoStatus()
      expect(afterBusy.running).toBe(true)
      expect(afterBusy.basePort).toBe(base)

      // P1 (re-review 2): Leftover config.check.<hex>.yaml must be deleted on cleanup/status/stop.
      const { writeFileSync } = await import('node:fs')
      const staleCheckFile = join(userDataDir, 'mihomo', 'config.check.123456abcdef.yaml')
      writeFileSync(staleCheckFile, 'secret: leftover', 'utf8')
      expect(existsSync(staleCheckFile)).toBe(true)
      await mm.getMihomoStatus()
      expect(existsSync(staleCheckFile)).toBe(false)

      // P1 (re-review 2): Legacy plaintext providerProxy echoed back as redacted `***` must migrate to encrypted, NOT become DIRECT.
      const settingsFile = join(userDataDir, 'mihomo-settings.json')
      const curSettings = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
      delete curSettings['providerProxyEnc']
      curSettings['providerProxy'] = 'http://legacyuser:legacypass@127.0.0.1:7890'
      writeFileSync(settingsFile, JSON.stringify(curSettings), 'utf8')
      await mm.saveMihomoConfig({ enabled: false, providerProxy: 'http://***@127.0.0.1:7890' })
      const migratedRaw = readFileSync(settingsFile, 'utf8')
      const migratedObj = JSON.parse(migratedRaw) as Record<string, unknown>
      expect(migratedObj['providerProxy']).toBeUndefined()
      expect(typeof migratedObj['providerProxyEnc']).toBe('string')
      expect(migratedRaw).not.toContain('legacypass')
      expect((await mm.getMihomoStatus()).providerProxy).toBe('http://***@127.0.0.1:7890')

      // Reset pull proxy back to DIRECT before the stopped-subscription-swap check.
      await mm.saveMihomoConfig({ enabled: false, providerProxy: 'DIRECT' })

      // P0 #3 (re-review): Changing subscription while stopped MUST invalidate cache and fetch new source on restart.
      let stopSwapHits = 0
      const stopSwapServer = createServer((_req, res) => {
        stopSwapHits += 1
        res.end(`proxies:\n  - { name: STOPPED_NEW0, type: http, server: 127.0.0.1, port: ${sinkPorts[0]} }\n`)
      })
      const sub3 = `http://127.0.0.1:${await listenLoopback(stopSwapServer)}/sub3?token=SECRET_SUB_3`
      try {
        await mm.saveMihomoConfig({
          enabled: false,
          subscriptionUrl: sub3,
          providerProxy: 'http://proxyuser:proxypass@127.0.0.1:7890'
        })
        // P1: providerProxy credentials must NEVER appear in plaintext in mihomo-settings.json or status view.
        const settingsRaw = readFileSync(join(userDataDir, 'mihomo-settings.json'), 'utf8')
        expect(settingsRaw).not.toContain('proxypass')
        expect(settingsRaw).not.toContain('proxyuser')
        expect((await mm.getMihomoStatus()).providerProxy).toBe('http://***@127.0.0.1:7890')

        // Reset pull proxy to DIRECT before restarting so we can reach the local sub3 mock directly.
        await mm.saveMihomoConfig({ enabled: true, providerProxy: 'DIRECT' })
        expect(stopSwapHits).toBe(1)
        expect((await mm.listMihomoNodes()).map((n) => n.name)).toEqual(['STOPPED_NEW0'])
      } finally {
        stopSwapServer.closeAllConnections()
        stopSwapServer.close()
      }

      // P0 #3b: Clearing subscription removes nodes store and leaves zero plaintext URL/secret on disk.
      const cleared = await mm.saveMihomoConfig({ enabled: false, clearSubscription: true })
      expect(cleared.hasSubscription).toBe(false)
      expect(cleared.running).toBe(false)
      expect(existsSync(join(userDataDir, 'mihomo-nodes.json'))).toBe(false)
      for (const f of listAllFiles(userDataDir)) {
        const text = readFileSync(f, 'utf8')
        expect(text).not.toContain('SECRET_SUB_1')
        expect(text).not.toContain('SECRET_SUB_2')
        expect(text).not.toContain('SECRET_SUB_3')
      }
      expect(listAllFiles(join(userDataDir, 'mihomo')).filter((f) => /config.*\.ya?ml$/i.test(f))).toEqual([])
    } finally {
      await mm.stopMihomo()
      for (const s of [dst, provider, alternate, occupied, ...sinks]) {
        s.closeAllConnections()
        s.close()
      }
    }
  }, 60_000)
})
