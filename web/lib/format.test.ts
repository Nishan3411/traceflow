import { expect, test } from 'vitest'
import { ago, axis, bytes, dur, num, pct, signed, ticks, timeTicks, unit, words } from './format'

test('durations keep a readable precision', () => {
  expect([0, 0.035, 3.21, 184.2, 7724, 90_000].map(dur)).toEqual(['0 ms', '35 µs', '3.2 ms', '184 ms', '7.72 s', '1.5 min'])
  expect([signed(5530), signed(-3.2), signed(0), signed(0.0001), pct(-0.0001), pct(-0.02)]).toEqual(['+5.53 s', '−3.2 ms', '0 ms', '0 µs', '0%', '−2.0%'])
})

test('numbers, shares and sizes', () => {
  expect([0, 3.456, 1284, 12_900, 4.2e6].map(num)).toEqual(['0', '3.46', '1,284', '12.9K', '4.2M'])
  expect([0, 0.0004, 0.262, 1].map((x) => pct(x))).toEqual(['0%', '<0.1%', '26.2%', '100%'])
  expect([bytes(512), bytes(1536), unit(0.5, '1'), unit(2048, 'By'), unit(3, '{goroutine}')]).toEqual(['512 B', '1.5 KB', '50.0%', '2.0 KB', '3'])
  expect(ago(0, 125_000)).toBe('2 min ago')
})

test('ticks are round, start at zero and cover the maximum', () => {
  for (const max of [0.003, 0.9, 7, 184, 7724, 1e6]) {
    const t = ticks(max)
    expect(t[0]).toBe(0)
    expect(t[t.length - 1]).toBeGreaterThanOrEqual(max)
    expect(t.length).toBeLessThanOrEqual(6)
  }
  expect(ticks(184)).toEqual([0, 50, 100, 150, 200])
  expect(ticks(0)).toEqual([0, 1])
  expect(ticks(90 * 2 ** 20, 4, true).map(bytes)).toEqual(['0 B', '32.0 MB', '64.0 MB', '96.0 MB'])
  expect(['5.00 s', '2.50 s', '100 ms', '0.30/s', '32.0 MB', '10.0%', '1,000'].map(axis)).toEqual(['5 s', '2.5 s', '100 ms', '0.3/s', '32 MB', '10%', '1,000'])
})

test('time ticks stay inside the range', () => {
  const from = Date.UTC(2026, 0, 1, 10, 3), to = from + 900_000
  const t = timeTicks(from, to, 6)
  expect(t.length).toBeGreaterThan(1)
  expect(t.every((x) => x.t >= from && x.t <= to)).toBe(true)
})

test('server durations read as words', () => {
  expect(['168h0m0s', '1h0m0s', '1m30s', '5s', 'off', '500ms'].map(words)).toEqual(['7 days', '1 hour', '90 seconds', '5 seconds', 'off', '500ms'])
})
