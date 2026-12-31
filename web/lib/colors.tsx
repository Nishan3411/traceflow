'use client'

import { createContext, useContext } from 'react'

const SLOTS = 8

/**
 * Colour follows the service, not its rank: slots are given in order of name
 * over all known services, so sorting or filtering never repaints anything.
 * From the ninth service on, marks are grey and the name carries identity.
 */
export function assign(services: string[]): Map<string, string> {
  return new Map([...new Set(services)].sort().map((s, i) => [s, i < SLOTS ? `var(--s-${i + 1})` : 'var(--s-other)']))
}

export const ServiceColors = createContext<Map<string, string>>(new Map())

export function useServiceColor(): (service: string) => string {
  const m = useContext(ServiceColors)
  return (s) => m.get(s) ?? 'var(--s-other)'
}
