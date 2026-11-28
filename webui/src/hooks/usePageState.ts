import { useState, useCallback, type SetStateAction } from 'react'

// pages unmount on every tab switch, so keep their view state for the session.
// the saved copy is written directly, since a page can finish an apply after it unmounted.
const saved = new Map<string, unknown>()

export function usePageState<T>(key: string, initial: T) {
  if (!saved.has(key)) saved.set(key, initial)
  const [value, setValue] = useState(() => saved.get(key) as T)
  const set = useCallback((next: SetStateAction<T>) => {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(saved.get(key) as T) : next
    saved.set(key, value)
    setValue(value)
  }, [key])
  return [value, set] as const
}
