import { ipcMain, type BrowserWindow } from 'electron'
import { DOUBAO_CHANNELS } from '@shared/ipc'
import type { DoubaoBridge, DoubaoChatRequest } from '@shared/doubao'
import { cancelAccountRuns, stopRun, streamChat, verifyAndListModels } from './doubaoClient'
import * as store from './doubaoStore'
import { handleDispatchAccountPurged } from '../mcp/dispatchIpc'

export function registerDoubaoIpc(getWindow: () => BrowserWindow | null) {
  const methods = {
    config: async (id: string) => {
      const account = await store.credentials(id)
      return account && store.publicConfig(account)
    },
    configure: (id: string, draft: Parameters<DoubaoBridge['configure']>[1]) => store.configure(id, draft, (config) => verifyAndListModels(id, config)),
    verifyAndListModels,
    listAccounts: store.listAccounts,
    clearAuth: async (id: string) => {
      cancelAccountRuns(id)
      const result = await store.clearAuth(id)
      await handleDispatchAccountPurged(id)
      return result
    },
    createSession: (id: string) => store.createSession(id),
    listSessions: store.listSessions,
    clearHistory: (id: string) => {
      cancelAccountRuns(id)
      store.clearHistory(id)
    },
    getHistory: store.getHistory,
    renameSession: store.renameSession,
    deleteSession: store.deleteSession,
    cancelChat: stopRun,
    streamChat: (req: DoubaoChatRequest) => {
      const contents = getWindow()!.webContents
      const cancel = () => stopRun(req.accountId, { requestId: req.requestId })
      contents.once('destroyed', cancel)
      contents.once('render-process-gone', cancel)
      return streamChat(req, (event) => {
        if (!contents.isDestroyed()) contents.send(DOUBAO_CHANNELS.event, event)
      }).finally(() => {
        contents.removeListener('destroyed', cancel)
        contents.removeListener('render-process-gone', cancel)
      })
    }
  } satisfies { [K in Exclude<keyof DoubaoBridge, 'onEvent'>]:
    (...args: Parameters<DoubaoBridge[K]>) => ReturnType<DoubaoBridge[K]> | Awaited<ReturnType<DoubaoBridge[K]>> }
  for (const key of Object.keys(methods) as (keyof typeof methods)[]) {
    ipcMain.handle(DOUBAO_CHANNELS[key], (event, ...args) => {
      const sender = getWindow()?.webContents
      if (!sender || event.sender !== sender || event.senderFrame !== sender.mainFrame) throw new Error('Desktop window required')
      return Reflect.apply(methods[key], undefined, args)
    })
  }
}

export function disposeDoubaoIpc() {
  cancelAccountRuns('*')
  for (const channel of Object.values(DOUBAO_CHANNELS)) ipcMain.removeHandler(channel)
  store.closeHistory()
}
