// Tells Stage when focus enters or leaves a text field or other control that uses ← and →, so the
// arrows keep working there while the teleprompter takes them everywhere else on the page. Runs in
// every frame of the tabs' session, in the preload's own world, and sends only true or false. The
// page's own scripts can't reach ipcRenderer.
//
// A script, not a module: sandboxed preloads have no `exports`.
{
  const { ipcRenderer }: typeof import('electron') = require('electron')

  // Inputs that are only clicked or toggled; every other type uses the arrows.
  const PRESSED = new Set(['button', 'submit', 'reset', 'checkbox', 'file', 'image', 'color', 'hidden'])
  const ARROW_ROLES = '[role=textbox],[role=combobox],[role=searchbox],[role=spinbutton],[role=slider],[role=listbox],[role=grid],[role=tree],[role=menu],[role=menubar],[role=radiogroup],[role=tablist]'

  const focused = (): Element | null => {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    return el
  }

  const usesArrows = (el: Element | null): boolean => {
    if (!el || el === document.body || el === document.documentElement) return false
    if (el instanceof HTMLInputElement) return !PRESSED.has(el.type)
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
    if (el instanceof HTMLElement && el.isContentEditable) return true
    return !!el.closest(ARROW_ROLES)
  }

  // Sent on every change, not only when the answer differs: another frame may have reported since.
  const report = () => ipcRenderer.send('stage:page-typing', usesArrows(focused()))
  addEventListener('focusin', report, true)
  // document.activeElement moves after focusout.
  addEventListener('focusout', () => setTimeout(report), true)
}
