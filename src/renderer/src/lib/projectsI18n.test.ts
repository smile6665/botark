import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { ZH } from './i18n.zh'
import { PROJECTS_STRINGS } from './projectsCopy'

describe('Projects copy', () => {
  it('has a translation in every non-English locale', () => {
    for (const dictionary of [ZH, JA, ES, KO, CA]) {
      for (const key of PROJECTS_STRINGS) {
        expect(dictionary[key], key).toEqual(expect.any(String))
        expect(dictionary[key]!.trim().length, key).toBeGreaterThan(0)
      }
    }
  })

  it('uses 프로젝트 for the Korean sidebar item', () => {
    expect(KO['Projects']).toBe('프로젝트')
  })
})
