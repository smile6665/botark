import { afterEach, expect, it, vi } from 'vitest'
import type { ProjectsRequest, ProjectsState } from '@shared/projects'
import { useProjects } from './projectsClient'

afterEach(() => {
  vi.unstubAllGlobals()
  useProjects.setState(useProjects.getInitialState())
})

it('clears the project cache and ignores late refresh and mutation replies after cleanup', async () => {
  const old: ProjectsState = { projects: [], attachments: { 'room:old': '' } }
  let finish!: (state: ProjectsState) => void
  const pending = new Promise<ProjectsState>(resolve => { finish = resolve })
  const request = vi.fn((req: ProjectsRequest) => req.op === 'purge' ? Promise.resolve() : pending)
  vi.stubGlobal('window', { electron: { projects: { request } } })
  useProjects.setState({ state: old, loaded: true, error: 'old' })
  const { refresh, mutate, wipeAll } = useProjects.getState()
  const replies = [refresh(), mutate({ op: 'create', name: 'Old' })]
  await wipeAll()
  expect(request).toHaveBeenCalledWith({ op: 'purge' })
  finish(old)
  await Promise.all(replies)
  expect(useProjects.getState()).toMatchObject({
    state: { projects: [], attachments: {} }, loaded: false, error: undefined
  })
})

it('blocks writes during cleanup and reports a failed purge', async () => {
  let fail!: (reason: Error) => void
  const request = vi.fn(() => new Promise<void>((_, reject) => { fail = reject }))
  vi.stubGlobal('window', { electron: { projects: { request } } })
  const { wipeAll, mutate } = useProjects.getState()
  const cleanup = wipeAll()
  await expect(mutate({ op: 'create', name: 'Blocked' })).rejects.toThrow('cleanup')
  expect(request).toHaveBeenCalledTimes(1)
  fail(new Error('Permission denied'))
  await expect(cleanup).rejects.toThrow('Permission denied')
})
