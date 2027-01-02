import { createContext, useContext, type ReactNode } from 'react'

const WindowControlsEndContext = createContext(false)

/** Marks the column whose header sits under the Windows / Linux caption buttons. */
export function WindowControlsEndProvider({
  end,
  children
}: {
  end: boolean
  children: ReactNode
}) {
  return <WindowControlsEndContext.Provider value={end}>{children}</WindowControlsEndContext.Provider>
}

export function useWindowControlsEnd(): boolean {
  return useContext(WindowControlsEndContext)
}
