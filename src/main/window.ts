import { BaseWindow, WebContentsView, nativeTheme, screen, systemPreferences, type BaseWindowConstructorOptions, type Rectangle, type Session } from 'electron'
import type { TabLayout, WindowAction } from '../shared/contract'
import type { Size } from './cli-args'

export const BAR_HEIGHT = 52
// The sidebar layout's strip: full height, this wide (8px gutters included).
export const SIDEBAR_WIDTH = 248
// Transparent room under the floating bar so the capsule's shadow isn't clipped. The UI window lets
// the mouse through to the page there. Not used when pinned: the bar then stays up all the time, so
// it keeps to the strip.
export const SHADOW_ROOM = 20
const DRAG_TICK_MS = 8
const DRAG_MAX_MS = 60_000
const EMPTY: Rectangle = { x: 0, y: 0, width: 0, height: 0 }

export function bgColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff'
}

function initialBounds(saved: Rectangle | undefined): Partial<Rectangle> & Size {
  if (!saved?.width || !saved.height) return { width: 1280, height: 800 }
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) => {
    return saved.x < a.x + a.width - 40 && saved.x + saved.width > a.x + 40 && saved.y >= a.y - 10 && saved.y < a.y + a.height - 40
  })
  return onScreen ? saved : { width: saved.width, height: saved.height }
}

// The page window: only tab views live in it, so a single-window share shows nothing else.
export function createWindow(saved: Rectangle | undefined, size: Size | null): BaseWindow {
  const win = new BaseWindow({
    ...initialBounds(saved),
    useContentSize: size !== null,
    minWidth: 480,
    minHeight: 320,
    show: false,
    titleBarStyle: 'hidden',
    backgroundColor: bgColor(),
  })
  if (size) {
    win.setContentSize(size.width, size.height)
    win.center()
  }
  // The native traffic lights are part of this window, so a window share would show them. The UI
  // draws its own in the bar instead.
  win.setWindowButtonVisibility(false)
  return win
}

export function tabBounds(win: BaseWindow): Rectangle {
  if (win.isDestroyed()) return EMPTY
  const [w = 0, h = 0] = win.getContentSize()
  return { x: 0, y: 0, width: w, height: h }
}

// The UI window's bounds, relative to the page window's content area.
export function uiBounds(win: BaseWindow, layout: TabLayout, pinned: boolean, overlay: boolean): Rectangle {
  const [w = 0, h = 0] = win.getContentSize()
  if (overlay) return { x: 0, y: 0, width: w, height: h }
  if (layout === 'top') return { x: 0, y: 0, width: w, height: pinned ? BAR_HEIGHT : BAR_HEIGHT + SHADOW_ROOM }
  // The shadow room is on the page side of the sidebar.
  const width = Math.min(w, pinned ? SIDEBAR_WIDTH : SIDEBAR_WIDTH + SHADOW_ROOM)
  return { x: layout === 'left' ? 0 : w - width, y: 0, width, height: h }
}

function toggleZoom(win: BaseWindow): void {
  if (win.isMaximized()) win.unmaximize()
  else win.maximize()
}

// What a title bar double-click does, per System Settings → Desktop & Dock.
function titleBarDoubleClick(win: BaseWindow): void {
  const pref = systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string')
  if (pref === 'None') return
  if (pref === 'Minimize') win.minimize()
  else toggleZoom(win)
}

// The bar's drawn traffic lights and title-bar double-click, with macOS semantics: green toggles
// full screen, Option-green zooms.
export function windowAction(win: BaseWindow, action: WindowAction): void {
  if (win.isDestroyed()) return
  const full = win.isFullScreen()
  if (action === 'close') return win.close()
  if (action === 'fullscreen') return win.setFullScreen(!full)
  if (full) return // minimize and zoom don't apply to a full-screen window
  if (action === 'minimize') win.minimize()
  else if (action === 'zoom') toggleZoom(win)
  else if (action === 'double-click') titleBarDoubleClick(win)
}

// A frameless, transparent child window over the page window, for the tab bar and the teleprompter.
// A child window rather than a panel: it moves with the parent natively (no lag during a drag) and
// stays on the parent's Space, where a panel would float over every app and Space.
export function childWindow(parent: BaseWindow, options: BaseWindowConstructorOptions = {}): BaseWindow {
  const win = new BaseWindow({
    parent,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    roundedCorners: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Clicks on it shouldn't pull keyboard focus off the page. setFocusable(true) allows it when needed.
    focusable: false,
    ...options,
  })
  win.excludedFromShownWindowsMenu = true
  // This is what hides it from a share. A capture of the page window includes its child windows,
  // and so does a full-display capture, but both skip a window whose sharingType is none. Checked
  // with ScreenCaptureKit and screencapture on macOS 26.
  win.setContentProtection(true)
  return win
}

/** A transparent view in a child window, for one of Stage's own pages. */
export function childView(win: BaseWindow, prefs: { session: Session; preload: string; sandbox: boolean }): WebContentsView {
  const view = new WebContentsView({ webPreferences: { ...prefs, contextIsolation: true, nodeIntegration: false } })
  view.setBackgroundColor('#00000000')
  win.contentView.addChildView(view)
  // Turning content protection off and on again can leave macOS reporting the window as covered,
  // which pauses its animations, such as the teleprompter's smooth scroll partway through.
  view.webContents.setBackgroundThrottling(false)
  return view
}

/** Calls `sync` whenever the parent's place, size or visibility changes, and `destroy` once it closes. */
export function followParent(parent: BaseWindow, sync: () => void, destroy: () => void): void {
  parent
    .on('move', sync)
    .on('resize', sync)
    .on('show', sync)
    .on('hide', sync)
    .on('minimize', sync)
    .on('restore', sync)
    .on('enter-full-screen', sync)
    .on('leave-full-screen', sync)
    .once('closed', destroy)
}

// Follows the cursor while a mouse button is held on something that drags a window. A child window
// can't use -webkit-app-region, which would drag only the child, so main does it. A lost mouse-up
// can't leave it following for more than DRAG_MAX_MS.
export class CursorDrag {
  private timer: ReturnType<typeof setInterval> | undefined

  get active(): boolean {
    return this.timer !== undefined
  }

  /**
   * Calls `move` with how far the cursor has gone since now, each time that or `mode` (such as a
   * held modifier) changes, until end() or until `alive` says the window is gone.
   */
  start(move: (dx: number, dy: number) => void, alive: () => boolean, mode: () => unknown = () => null): void {
    if (this.timer) return
    const p0 = screen.getCursorScreenPoint()
    const started = Date.now()
    let last = `0,0,${String(mode())}`
    this.timer = setInterval(() => {
      if (Date.now() - started > DRAG_MAX_MS || !alive()) return this.end()
      const p = screen.getCursorScreenPoint()
      const key = `${p.x - p0.x},${p.y - p0.y},${String(mode())}`
      if (key === last) return
      last = key
      move(p.x - p0.x, p.y - p0.y)
    }, DRAG_TICK_MS)
  }

  end(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }
}

// Moves the page window while the bar holds the mouse down. macOS moves the bar's child window
// along with it, so the bar can't lag behind.
export class WindowDrag {
  private readonly win: BaseWindow
  private readonly drag = new CursorDrag()

  constructor(win: BaseWindow) {
    this.win = win
  }

  get active(): boolean {
    return this.drag.active
  }

  start(): void {
    const { win } = this
    if (this.drag.active || win.isDestroyed() || win.isFullScreen()) return
    const [x0 = 0, y0 = 0] = win.getPosition()
    this.drag.start((dx, dy) => win.setPosition(x0 + dx, y0 + dy), () => !win.isDestroyed())
  }

  end(): void {
    this.drag.end()
  }
}
