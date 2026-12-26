import { useEffect, useRef, useCallback } from 'react'
import { savedIcon } from '../lib/iconCache'

export function useIconObserver() {
  const containerRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const observedRef = useRef<WeakSet<HTMLElement>>(new WeakSet())

  const loadIcon = useCallback((img: HTMLImageElement) => {
    if (img.dataset.iconState) return
    img.dataset.iconState = 'loading'

    img.onload = () => {
      img.dataset.iconState = 'loaded'
      img.classList.add('loaded')
      img.style.opacity = '1'
      const loader = img.parentElement?.querySelector<HTMLElement>('.icon-loader')
      if (loader) loader.style.display = 'none'
    }
    const showFallback = () => {
      img.dataset.iconState = 'failed'
      img.style.display = 'none'
      const fallback = img.parentElement?.querySelector<HTMLElement>('.icon-fallback')
      if (fallback) fallback.style.display = 'flex'
      const loader = img.parentElement?.querySelector<HTMLElement>('.icon-loader')
      if (loader) loader.style.display = 'none'
    }
    img.onerror = () => {
      img.onerror = showFallback
      savedIcon(img.dataset.package ?? '').then(icon => {
        if (icon) img.src = icon
        else showFallback()
      })
    }
    img.src = `ksu://icon/${img.dataset.package}`
  }, [])

  const observeElements = useCallback(() => {
    const container = containerRef.current
    const observer = observerRef.current
    if (!container || !observer) return

    container.querySelectorAll<HTMLElement>('.icon-container').forEach(el => {
      if (observedRef.current.has(el)) return
      const img = el.querySelector<HTMLImageElement>('.app-icon')
      if (img && !img.dataset.iconState) {
        observedRef.current.add(el)
        observer.observe(el)
      }
    })
  }, [])

  useEffect(() => {
    if (!containerRef.current) return

    observedRef.current = new WeakSet()
    observerRef.current = new IntersectionObserver(
      (entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            const el = entry.target as HTMLElement
            const img = el.querySelector<HTMLImageElement>('.app-icon')
            if (img) {
              loadIcon(img)
              observerRef.current?.unobserve(el)
            }
          }
        })
      },
      { rootMargin: '100px', threshold: 0.1 }
    )

    observeElements()

    return () => {
      observerRef.current?.disconnect()
      observerRef.current = null
      observedRef.current = new WeakSet()
    }
  }, [loadIcon, observeElements])

  // Rows are recreated after a search or refresh, so look for new ones on every render.
  useEffect(() => {
    observeElements()
  })

  return containerRef
}
