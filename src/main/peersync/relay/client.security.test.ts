import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncIdentity } from '../identity'
import { RelayClient } from './client'
import { encodeChallenge, newChallengeNonce } from './protocol'
import { RELAY_PATH } from './limits'

const servers: Server[] = []
const sockets: Duplex[] = []
const identities: PeerSyncIdentity[] = []

afterEach(async () => {
  for (const identity of identities.splice(0)) identity.destroy()
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

function identity(): PeerSyncIdentity {
  const created = PeerSyncIdentity.generate()
  identities.push(created)
  return created
}

async function listenMalicious(onSocket: (socket: Duplex) => void): Promise<string> {
  const server = createServer()
  servers.push(server)
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n'
    )
    sockets.push(socket)
    onSocket(socket)
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') reject(new Error('no port'))
      else resolve(address.port)
    })
  })
  return `ws://127.0.0.1:${port}${RELAY_PATH}`
}

function wsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length > 125) throw new Error('test frame too long')
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
}

describe('relay client registration failures', () => {
  it('rejects immediately when the relay closes after the challenge', async () => {
    const url = await listenMalicious((socket) => {
      socket.write(wsTextFrame(encodeChallenge(newChallengeNonce())))
      setTimeout(() => socket.end(), 20)
    })
    // A connect timeout far above the test timeout proves rejection comes from the
    // socket close (not the registration timeout), without a wall-clock stopwatch.
    const client = new RelayClient({ url, identity: identity(), connectTimeoutMs: 60_000 })
    await expect(client.start()).rejects.toThrow(/closed during registration/i)
    await client.stop()
  })

  it('does not crash the process on an RSV1 frame during registration', async () => {
    const crashes: unknown[] = []
    const onCrash = (error: unknown) => {
      crashes.push(error)
    }
    process.on('uncaughtException', onCrash)
    try {
      const url = await listenMalicious((socket) => {
        socket.write(wsTextFrame(encodeChallenge(newChallengeNonce())))
        socket.once('data', () => {
          socket.write(Buffer.from([0xc1, 0x00]))
        })
      })
      const client = new RelayClient({ url, identity: identity(), connectTimeoutMs: 2000 })
      await expect(client.start()).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(crashes).toEqual([])
      await client.stop()
    } finally {
      process.off('uncaughtException', onCrash)
    }
  })

  it('does not crash the process on an oversize frame during registration', async () => {
    const crashes: unknown[] = []
    const onCrash = (error: unknown) => {
      crashes.push(error)
    }
    process.on('uncaughtException', onCrash)
    try {
      const url = await listenMalicious((socket) => {
        socket.write(wsTextFrame(encodeChallenge(newChallengeNonce())))
        socket.once('data', () => {
          const header = Buffer.alloc(10)
          header[0] = 0x82
          header[1] = 127
          header.writeBigUInt64BE(70_000n, 2)
          socket.write(header)
        })
      })
      const client = new RelayClient({ url, identity: identity(), connectTimeoutMs: 2000 })
      await expect(client.start()).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(crashes).toEqual([])
      await client.stop()
    } finally {
      process.off('uncaughtException', onCrash)
    }
  })
})
