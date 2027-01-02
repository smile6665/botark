import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { focusPeerMessage, peerConversation, takePeerMessageFocus } from './peerFocus'

beforeEach(() => vi.stubGlobal('window', { dispatchEvent: vi.fn() }))
afterEach(() => vi.unstubAllGlobals())

it('keeps a jump for the conversation it belongs to and gives it once', () => {
  focusPeerMessage(peerConversation.dm('ada'), 'm1')
  expect(takePeerMessageFocus(peerConversation.room('ada'))).toBeUndefined()
  expect(takePeerMessageFocus(peerConversation.dm('ada'))).toBe('m1')
  expect(takePeerMessageFocus(peerConversation.dm('ada'))).toBeUndefined()
})
