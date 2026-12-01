import { app } from 'electron'

/** Runs `look` once after `firstMs`, then every `everyMs` and whenever Stage comes forward. Returns what stops it. */
export function schedule(look: () => void, firstMs: number, everyMs: number): () => void {
  const first = setTimeout(look, firstMs)
  const every = setInterval(look, everyMs)
  app.on('did-become-active', look)
  return () => {
    clearTimeout(first)
    clearInterval(every)
    app.off('did-become-active', look)
  }
}
