import { expect, test } from 'vitest'
import { runs } from '../components/charts'
import { assign } from './colors'
import { layered } from './layout'

const col = (p: ReturnType<typeof layered>) => Object.fromEntries(p.map((x) => [x.id, x.column]))

test('callers are left of callees, by the longest path', () => {
  expect(col(layered(['pay', 'gw', 'orders', 'stock'], [['gw', 'orders'], ['gw', 'stock'], ['orders', 'stock'], ['orders', 'pay']]))).toEqual({ gw: 0, orders: 1, stock: 2, pay: 2 })
})

test('cycles and self calls terminate, and every node is placed once', () => {
  const p = layered(['a', 'b', 'c', 'alone'], [['a', 'b'], ['b', 'c'], ['c', 'a'], ['b', 'b']])
  expect(p.map((x) => x.id).sort()).toEqual(['a', 'alone', 'b', 'c'])
  expect(new Set(p.map((x) => `${x.column}/${x.row}`)).size).toBe(4)
})

test('a service keeps its colour whatever the order, and the ninth is neutral', () => {
  const names = ['i', 'h', 'g', 'f', 'e', 'd', 'c', 'b', 'a']
  expect(assign(names).get('c')).toBe(assign([...names].reverse()).get('c'))
  expect(new Set(assign(names).values()).size).toBe(9)
  expect(assign(names).get('i')).toBe('var(--s-other)')
})

test('a line breaks where buckets are missing', () => {
  expect(runs([{ t: 0, v: 1 }, { t: 10, v: 1 }, { t: 40, v: 1 }], 10).map((r) => r.length)).toEqual([2, 1])
})
