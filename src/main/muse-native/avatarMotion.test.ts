import { expect, it, vi } from 'vitest'
import { clipParams, fetchAvatarMotion } from './avatarMotion'
import { MUSE_METHODS } from './methods'

const path = '/api/gadget/identity/avatar?media=video&appearance=light&variant='
const identity = { result: { avatar: { video_variants: {
  idle: { light: path + 'idle' },
  working: { light: path + 'working' }
} } } }
const body = Buffer.from('0000ftypisom0000')

it('requests the supplied idle and working clips via Gadget', async () => {
  const requestBinary = vi.fn().mockResolvedValue({ body, truncated: false })
  const clips = await fetchAvatarMotion({ requestBinary } as never, identity)
  expect(MUSE_METHODS['gadget.identity.video']?.service).toBe('gadget')
  expect(requestBinary.mock.calls.map(call => call[1].variant)).toEqual(['idle', 'working'])
  expect(clips?.idle).toMatch(/^data:video\/mp4;base64,/)
  expect(clips?.working).toBeTruthy()
})

it('ignores external references, invalid media and incomplete clips', async () => {
  expect(clipParams('https://example.org' + path + 'idle', 'light')).toBeUndefined()
  expect(clipParams(path.replace('video', 'image') + 'idle', 'light')).toBeUndefined()
  const requestBinary = vi.fn().mockResolvedValueOnce({ body, truncated: true })
    .mockResolvedValueOnce({ body: Buffer.alloc(24) })
  expect(await fetchAvatarMotion({ requestBinary } as never, identity)).toBeUndefined()
})

it('keeps idle playback if the working request fails', async () => {
  const requestBinary = vi.fn().mockResolvedValueOnce({ body }).mockRejectedValueOnce(new Error())
  const clips = await fetchAvatarMotion({ requestBinary } as never, identity)
  expect(clips?.idle).toBeTruthy()
  expect(clips?.working).toBeUndefined()
})
