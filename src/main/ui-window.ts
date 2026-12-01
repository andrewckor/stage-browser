import { session, type BaseWindow, type Rectangle, type WebContentsView } from 'electron'
import { join } from 'node:path'
import { childView, childWindow, followParent } from './window'

// The tab bar, omnibox and traffic lights live in this borderless child window over the page
// window. Content protection is per window, so keeping them out of the page window is what lets
// the page stay capturable while they don't.
export class UiWindow {
  readonly win: BaseWindow
  readonly view: WebContentsView
  private readonly parent: BaseWindow
  private wanted = false
  private interactive = false
  // Relative to the parent's content area.
  private rect: Rectangle = { x: 0, y: 0, width: 0, height: 0 }

  constructor(parent: BaseWindow) {
    this.parent = parent
    this.win = childWindow(parent)
    this.win.setIgnoreMouseEvents(true, { forward: true })
    // Non-persistent: it only serves the local UI. Extension icons load over crx://.
    this.view = childView(this.win, { session: session.fromPartition('stage-ui'), preload: join(__dirname, '..', 'preload', 'ui-preload.js'), sandbox: false })
    followParent(parent, () => this.sync(), () => this.destroy())
  }

  // Where this window's origin sits in the page window's content area.
  get origin(): { x: number; y: number } {
    return { x: this.rect.x, y: this.rect.y }
  }

  get shown(): boolean {
    return this.wanted
  }

  private get live(): boolean {
    return !this.win.isDestroyed() && !this.parent.isDestroyed()
  }

  setShown(shown: boolean): void {
    this.wanted = shown
    this.sync()
  }

  setBounds(rect: Rectangle): void {
    this.rect = rect
    this.sync()
  }

  // Off for the transparent shadow room under the floating bar, so the page gets those clicks.
  setInteractive(on: boolean): void {
    if (on === this.interactive || !this.live) return
    this.interactive = on
    // forward: mouse moves still reach the UI, so hover styles and mouseleave stay right.
    this.win.setIgnoreMouseEvents(!on, { forward: true })
  }

  // Keyboard focus for the omnibox.
  focus(): void {
    if (!this.live) return
    this.win.setFocusable(true)
    this.win.focus()
    this.view.webContents.focus()
  }

  // Hands keyboard focus back to the page window.
  release(): void {
    if (!this.live) return
    const had = this.win.isFocused()
    this.win.setFocusable(false)
    if (had) this.parent.focus()
  }

  /** View › Show Stage UI in Screenshots: lifts the content protection that keeps it out of shares. */
  setVisibleToShares(visible: boolean): void {
    if (!this.win.isDestroyed()) this.win.setContentProtection(!visible)
  }

  // Shown only with its parent, at the parent's content origin. Child windows follow the parent on
  // their own when it moves; this keeps size and visibility in step.
  private sync(): void {
    if (!this.live) return
    const { parent, win, rect } = this
    const show = this.wanted && parent.isVisible() && !parent.isMinimized() && rect.width > 0 && rect.height > 0
    if (!show) {
      if (win.isVisible()) win.hide()
      return
    }
    const c = parent.getContentBounds()
    win.setBounds({ x: c.x + rect.x, y: c.y + rect.y, width: rect.width, height: rect.height })
    this.view.setBounds({ x: 0, y: 0, width: rect.width, height: rect.height })
    if (!win.isVisible()) win.showInactive()
  }

  private destroy(): void {
    if (!this.view.webContents.isDestroyed()) this.view.webContents.close()
    if (!this.win.isDestroyed()) this.win.destroy()
  }
}
