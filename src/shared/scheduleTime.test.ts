import { describe, expect, it, vi } from 'vitest'
import {
  computeNextRunAt,
  isValidTimeZone,
  parseCronExpression,
  validateScheduleSpec
} from './scheduleTime'

describe('isValidTimeZone', () => {
  it('accepts real IANA zones and rejects invalid or hostile strings', () => {
    for (const zone of ['UTC', 'Etc/UTC', 'America/New_York', 'Asia/Shanghai', 'Europe/London', 'Australia/Lord_Howe']) {
      expect(isValidTimeZone(zone), zone).toBe(true)
    }
    for (const bad of ['', 'Mars/Olympus', 'UTC+99', 'Not/AZone', 'A'.repeat(200), 'UTC\n']) {
      expect(isValidTimeZone(bad), bad).toBe(false)
    }
    expect(isValidTimeZone(undefined)).toBe(false)
    expect(isValidTimeZone(123)).toBe(false)
  })
})

describe('parseCronExpression', () => {
  it('parses wildcards, steps, lists, ranges, range steps, and month/weekday names', () => {
    expect(parseCronExpression('* * * * *').ok).toBe(true)
    expect(parseCronExpression('*/15 * * * *').ok).toBe(true)
    expect(parseCronExpression('5,20,45 9-17/2 * * MON-FRI').ok).toBe(true)
    expect(parseCronExpression('0 0 1 JAN,JUL *').ok).toBe(true)
    expect(parseCronExpression('0 9 * * 0').ok).toBe(true)
    expect(parseCronExpression('0 9 * * 7').ok).toBe(true)
    expect(parseCronExpression('  0   9  *  *  sun  ').ok).toBe(true)
  })

  it('rejects out-of-range values, zero steps, bad arity, and oversized input', () => {
    for (const bad of [
      '',
      '* * * *',
      '* * * * * *',
      '60 * * * *',
      '-1 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 0 *',
      '* * * 13 *',
      '* * * * 8',
      '*/0 * * * *',
      '10-5 * * * *',
      '1-70 * * * *',
      'a * * * *',
      '* * * FOO *',
      `* * * * * ${'1,'.repeat(60)}2`
    ]) {
      expect(parseCronExpression(bad).ok, bad).toBe(false)
    }
  })
})

describe('validateScheduleSpec', () => {
  it('validates every schedule kind', () => {
    expect(validateScheduleSpec({ kind: 'once', at: '2030-01-01T09:00:00.000Z' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'interval', every: 15, unit: 'minutes' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'interval', every: 2, unit: 'hours' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'daily', time: '09:30' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'weekdays', time: '08:00' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'weekly', time: '10:00', dayOfWeek: 1 }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'cron', expression: '*/10 * * * *' }).ok).toBe(true)
  })

  it('rejects malformed schedule specs', () => {
    expect(validateScheduleSpec(null).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'once', at: 'not-a-date' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'interval', every: 0, unit: 'minutes' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'interval', every: 1.5, unit: 'hours' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'interval', every: 999999, unit: 'hours' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'daily', time: '24:00' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'daily', time: '9:00' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'weekly', time: '10:00', dayOfWeek: 7 }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'cron', expression: 'bad cron' }).ok).toBe(false)
    expect(validateScheduleSpec({ kind: 'cron', expression: '0 0 31 2 *' }).ok).toBe(false)
  })
})

describe('computeNextRunAt: once & interval', () => {
  const ref = Date.parse('2026-06-15T12:01:00.000Z')

  it('returns future once timestamps and null for past/current timestamps', () => {
    expect(computeNextRunAt({ kind: 'once', at: '2026-06-15T12:30:00.000Z' }, 'UTC', ref)).toBe('2026-06-15T12:30:00.000Z')
    expect(computeNextRunAt({ kind: 'once', at: '2026-06-15T12:01:00.000Z' }, 'UTC', ref)).toBeNull()
    expect(computeNextRunAt({ kind: 'once', at: '2026-06-15T11:00:00.000Z' }, 'UTC', ref)).toBeNull()
  })

  it('aligns intervals strictly in the future', () => {
    expect(computeNextRunAt({ kind: 'interval', every: 15, unit: 'minutes' }, 'UTC', ref)).toBe('2026-06-15T12:15:00.000Z')
    expect(
      computeNextRunAt({ kind: 'interval', every: 15, unit: 'minutes' }, 'UTC', Date.parse('2026-06-15T12:15:00.000Z'))
    ).toBe('2026-06-15T12:30:00.000Z')
    // Epoch-aligned 2-hour boundaries land on even UTC hours.
    expect(
      computeNextRunAt({ kind: 'interval', every: 2, unit: 'hours' }, 'Asia/Shanghai', Date.parse('2026-06-15T01:00:00.000Z'))
    ).toBe('2026-06-15T02:00:00.000Z')
  })
})

describe('computeNextRunAt: daily, weekdays, weekly & cron in IANA zones', () => {
  it('computes daily wall-clock times across non-UTC zones', () => {
    const ref = Date.parse('2026-06-15T00:30:00.000Z') // 08:30 in Asia/Shanghai
    expect(computeNextRunAt({ kind: 'daily', time: '09:00' }, 'Asia/Shanghai', ref)).toBe('2026-06-15T01:00:00.000Z')
    expect(computeNextRunAt({ kind: 'daily', time: '08:00' }, 'Asia/Shanghai', ref)).toBe('2026-06-16T00:00:00.000Z')
  })

  it('adjusts daily UTC instants across US daylight saving time', () => {
    const winter = Date.parse('2026-01-15T15:00:00.000Z') // 10:00 EST
    const summer = Date.parse('2026-06-15T14:30:00.000Z') // 10:30 EDT
    expect(computeNextRunAt({ kind: 'daily', time: '09:00' }, 'America/New_York', winter)).toBe('2026-01-16T14:00:00.000Z')
    expect(computeNextRunAt({ kind: 'daily', time: '09:00' }, 'America/New_York', summer)).toBe('2026-06-16T13:00:00.000Z')
  })

  it('skips weekends for weekdays preset', () => {
    // 2026-06-12 is Friday
    const fridayAfter = Date.parse('2026-06-12T10:00:00.000Z')
    const saturday = Date.parse('2026-06-13T08:00:00.000Z')
    const sunday = Date.parse('2026-06-14T08:00:00.000Z')
    expect(computeNextRunAt({ kind: 'weekdays', time: '09:00' }, 'UTC', fridayAfter)).toBe('2026-06-15T09:00:00.000Z')
    expect(computeNextRunAt({ kind: 'weekdays', time: '09:00' }, 'UTC', saturday)).toBe('2026-06-15T09:00:00.000Z')
    expect(computeNextRunAt({ kind: 'weekdays', time: '09:00' }, 'UTC', sunday)).toBe('2026-06-15T09:00:00.000Z')
  })

  it('computes weekly schedules with wraparound', () => {
    const mondayMorning = Date.parse('2026-06-15T08:00:00.000Z')
    expect(computeNextRunAt({ kind: 'weekly', time: '09:00', dayOfWeek: 1 }, 'UTC', mondayMorning)).toBe(
      '2026-06-15T09:00:00.000Z'
    )
    expect(computeNextRunAt({ kind: 'weekly', time: '09:00', dayOfWeek: 1 }, 'UTC', mondayMorning + 2 * 3_600_000)).toBe(
      '2026-06-22T09:00:00.000Z'
    )
  })

  it('computes 5-field cron schedules including DOM/DOW semantics and leap years', () => {
    const ref = Date.parse('2026-06-15T12:01:10.000Z') // Monday
    expect(computeNextRunAt({ kind: 'cron', expression: '*/15 * * * *' }, 'UTC', ref)).toBe('2026-06-15T12:15:00.000Z')
    expect(computeNextRunAt({ kind: 'cron', expression: '0 9 * * MON-FRI' }, 'UTC', Date.parse('2026-06-12T10:00:00Z'))).toBe(
      '2026-06-15T09:00:00.000Z'
    )
    expect(computeNextRunAt({ kind: 'cron', expression: '30 14 1 * *' }, 'UTC', ref)).toBe('2026-07-01T14:30:00.000Z')
    // Both DOM and DOW restricted: standard cron matches either.
    expect(computeNextRunAt({ kind: 'cron', expression: '0 0 20 * MON' }, 'UTC', ref)).toBe('2026-06-20T00:00:00.000Z')
    expect(computeNextRunAt({ kind: 'cron', expression: '0 0 29 2 *' }, 'UTC', Date.parse('2026-03-01T00:00:00Z'))).toBe(
      '2028-02-29T00:00:00.000Z'
    )
    expect(computeNextRunAt({ kind: 'cron', expression: '0 0 31 2 *' }, 'UTC', ref)).toBeNull()
  })

  it('finds Feb 29 across 8-year century non-leap gaps in O(months), not O(days)', () => {
    // `nextCronMs` constructs `new Date(dayCursor)` once per cursor step: month
    // fast-skips need ~96 steps per 8-year gap, a day-by-day scan needs ~2,922.
    const RealDate = globalThis.Date
    let cursorSteps = 0
    const CountingDate = new Proxy(RealDate, {
      construct(target, args: unknown[]) {
        if (args.length === 1 && typeof args[0] === 'number') cursorSteps += 1
        return Reflect.construct(target, args)
      }
    })
    vi.stubGlobal('Date', CountingDate)
    try {
      expect(computeNextRunAt({ kind: 'cron', expression: '0 0 29 2 *' }, 'UTC', Date.parse('2096-02-29T00:00:00Z'))).toBe(
        '2104-02-29T00:00:00.000Z'
      )
      expect(computeNextRunAt({ kind: 'cron', expression: '0 0 29 2 *' }, 'UTC', Date.parse('2097-01-01T00:00:00Z'))).toBe(
        '2104-02-29T00:00:00.000Z'
      )
    } finally {
      vi.unstubAllGlobals()
    }
    // Two 8-year searches: ~95 skipped months + 8 matching Februaries stepped by day
    // (~314 steps each), far below the ~5,844 steps a day-by-day scan of all months takes.
    expect(cursorSteps).toBeLessThan(1_000)
  })

  it('rejects sloppy ISO strings and rollover calendar dates for once schedules', () => {
    for (const bad of [
      '50',
      '2026-02-30T09:00:00Z',
      '2026-13-01T09:00:00Z',
      '2026-06-15T24:00:00Z',
      '2026-06-15T09:00',
      '2026-06-15',
      'June 15, 2026 9am'
    ]) {
      expect(validateScheduleSpec({ kind: 'once', at: bad }).ok, bad).toBe(false)
      expect(computeNextRunAt({ kind: 'once', at: bad }, 'UTC', Date.parse('2026-01-01T00:00:00Z'))).toBeNull()
    }
    expect(validateScheduleSpec({ kind: 'once', at: '2028-02-29T09:00:00Z' }).ok).toBe(true)
    expect(validateScheduleSpec({ kind: 'once', at: '2026-06-15T09:00:00+08:00' }).ok).toBe(true)
  })
})

describe('computeNextRunAt: DST spring-forward gaps and fall-back folds', () => {
  it('advances nonexistent spring-forward local times to the gap end without looping', () => {
    // America/New_York springs forward 2026-03-08 02:00 EST -> 03:00 EDT (07:00Z).
    const beforeGap = Date.parse('2026-03-08T05:00:00.000Z') // 00:00 EST
    const next = computeNextRunAt({ kind: 'daily', time: '02:30' }, 'America/New_York', beforeGap)
    expect(next).toBe('2026-03-08T07:00:00.000Z') // 03:00 EDT

    // Advancing after that fired slot moves to the next day's real 02:30 EDT.
    expect(computeNextRunAt({ kind: 'daily', time: '02:30' }, 'America/New_York', Date.parse(next!))).toBe(
      '2026-03-09T06:30:00.000Z'
    )

    // If now is already after the gap ended, today's 02:30 does not fire late.
    const afterGap = Date.parse('2026-03-08T08:00:00.000Z') // 04:00 EDT
    expect(computeNextRunAt({ kind: 'daily', time: '02:30' }, 'America/New_York', afterGap)).toBe('2026-03-09T06:30:00.000Z')
  })

  it('handles 30-minute DST gaps (Australia/Lord_Howe)', () => {
    // Lord Howe springs forward 2026-10-04 02:00 +10:30 -> 02:30 +11:00 (2026-10-03T15:30:00Z).
    const ref = Date.parse('2026-10-03T14:00:00.000Z')
    expect(computeNextRunAt({ kind: 'daily', time: '02:15' }, 'Australia/Lord_Howe', ref)).toBe('2026-10-03T15:30:00.000Z')
  })

  it('never fires twice for repeated fall-back local times', () => {
    // America/New_York falls back 2026-11-01: 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST).
    const startOfDay = Date.parse('2026-11-01T04:00:00.000Z') // 00:00 EDT
    const first = computeNextRunAt({ kind: 'daily', time: '01:30' }, 'America/New_York', startOfDay)
    expect(first).toBe('2026-11-01T05:30:00.000Z')

    // Recomputing right after firing, or in the middle of the repeated hour, skips the second 01:30.
    const duringFold = Date.parse('2026-11-01T05:45:00.000Z') // 01:45 EDT (before second 01:30 EST)
    expect(computeNextRunAt({ kind: 'daily', time: '01:30' }, 'America/New_York', Date.parse(first!))).toBe(
      '2026-11-02T06:30:00.000Z'
    )
    expect(computeNextRunAt({ kind: 'daily', time: '01:30' }, 'America/New_York', duringFold)).toBe('2026-11-02T06:30:00.000Z')
  })

  it('applies the same single-fire rule to cron across DST folds', () => {
    const startOfDay = Date.parse('2026-11-01T04:00:00.000Z')
    const first = computeNextRunAt({ kind: 'cron', expression: '30 1 * * *' }, 'America/New_York', startOfDay)
    expect(first).toBe('2026-11-01T05:30:00.000Z')
    expect(computeNextRunAt({ kind: 'cron', expression: '30 1 * * *' }, 'America/New_York', Date.parse(first!))).toBe(
      '2026-11-02T06:30:00.000Z'
    )
  })
})
