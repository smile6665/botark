import { createRequire } from 'node:module'
import { expect, it } from 'vitest'

it('shares the pointer lock between dropdown menus and dialogs', () => {
  // A menu can still be animating out when its item opens a dialog. Separate
  // layer instances would save and restore different body pointer-events values.
  const fromHere = createRequire(import.meta.url)
  const fromDropdown = createRequire(fromHere.resolve('@radix-ui/react-dropdown-menu'))
  const fromMenu = createRequire(fromDropdown.resolve('@radix-ui/react-menu'))
  const fromDialog = createRequire(fromHere.resolve('@radix-ui/react-dialog'))

  expect(fromMenu.resolve('@radix-ui/react-dismissable-layer')).toBe(
    fromDialog.resolve('@radix-ui/react-dismissable-layer')
  )
})
