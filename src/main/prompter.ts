import { BaseWindow, WebContentsView, ipcMain, screen, session, type Cookie, type CookiesSetDetails, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle, type Session, type WebContents } from 'electron'
import { setupGoogleSignIn } from './google-sign-in'
import { join } from 'node:path'
import { prompterChannel, type PrompterCommands, type PrompterControl, type PrompterDrag, type PrompterQueries, type PrompterSource, type PrompterState } from '../shared/contract'
import { readPrompter, writePrompter, type PrompterPrefs } from './store'
import type { UiWindow } from './ui-window'

// The bar along the bottom while editing. Over a web page, the teleprompter's own page is cut to this.
export const PROMPTER_BAR = 40
// The Edit button in the top right corner, which shows while the pointer is over the teleprompter.
// Matches #edit in src/ui/prompter.css.
export const PROMPTER_EDIT = { width: 48, height: 24, inset: 8 } as const
// The resize grip in the bottom right corner: shows with the Edit button, and stays while editing.
// Matches #resize in src/ui/prompter.css.
export const PROMPTER_GRIP = 20
// The move handle at the middle of the bottom, which shows with them while presenting. Not at the
// top, where the pointer brings down the tab bar. Matches #move in src/ui/prompter.css.
export const PROMPTER_MOVE = { width: 40, height: 14, inset: 4 } as const
// How often it looks where the pointer is, while presenting.
const POINTER_MS = 50
// Its corners, matching --radius in src/ui/prompter.css.
const PROMPTER_RADIUS = 16
export const PROMPTER_MIN = { width: 440, height: 120 } as const
const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 200
// Top centre, under the camera. Clear of the 6 px that reveals the tab bar.
const DEFAULT_TOP = 16
// A web page can't fade out entirely, and while editing its bar has to stay readable.
const MIN_WEB_OPACITY = 0.2
const MIN_EDIT_OPACITY = 0.5
export const PROMPTER_TEXT = { min: 16, max: 96 } as const
const NOTES_MAX = 100_000
const URL_MAX = 2048
const SAVE_MS = 500
const DRAG_TICK_MS = 8
const DRAG_MAX_MS = 60_000
// The notes it starts with, a short tour of itself. Once the person clears or rewrites them,
// what they wrote is kept instead, empty included.
export const PROMPTER_WELCOME = [
  'Hi! This is your teleprompter.\nOnly you can see it: it’s left out of screen shares. Press → to go on.',
  '→ is the next note, ← the previous one.\nA note too long to fit scrolls before it moves on.',
  'In text fields the arrows stay with the page.\n⌥⌘↓ and ⌥⌘↑ work from anywhere.',
  '⇧⌘P hides and shows it.\nClicks go straight through to the page underneath.',
  'Point at it, then drag the handle at the bottom to move it, or the corner to resize it.\nEdit sets its opacity and text size.',
  'Edit is also where you write your own notes.\nA line of only --- starts the next one.',
  'Presenting slides? In Edit, choose Web Page and open your presenter view. → and ← then move the slides.',
].join('\n---\n')
export const PROMPTER_BAD_URL = 'Enter a web address, such as docs.google.com/presentation/…'

type Commands = { [K in keyof PrompterCommands]: (...args: PrompterCommands[K]) => void }
type Queries = { [K in keyof PrompterQueries]: (...args: PrompterQueries[K]['args']) => PrompterQueries[K]['result'] }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const within = (p: Electron.Point, r: Rectangle) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height
const isWeb = (url: string) => {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/** The address typed for the teleprompter's web page, as a URL it may load: http or https, with a host and no credentials. */
export function prompterUrl(input: string): string | null {
  const text = input.trim()
  if (!text || text.length > URL_MAX) return null
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text)
  } catch {
    return null
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || u.password) return null
  return u.href
}

/** `rect` moved and shrunk to fit a `width` × `height` content area, no smaller than PROMPTER_MIN where it fits. */
export function fitPrompter(rect: Rectangle, width: number, height: number): Rectangle {
  const w = Math.round(clamp(rect.width, PROMPTER_MIN.width, width))
  const h = Math.round(clamp(rect.height, PROMPTER_MIN.height, height))
  return { x: Math.round(clamp(rect.x, 0, width - w)), y: Math.round(clamp(rect.y, 0, height - h)), width: w, height: h }
}

// prompter.json is the person's own file, but a hand edit or a later version can leave anything in it.
function readPrefs(): PrompterPrefs {
  const s = readPrompter()
  const b = s.bounds
  return {
    source: s.source === 'web' ? 'web' : 'notes',
    notes: typeof s.notes === 'string' ? s.notes.slice(0, NOTES_MAX) : PROMPTER_WELCOME,
    url: typeof s.url === 'string' ? (prompterUrl(s.url) ?? '') : '',
    opacity: finite(s.opacity) ? clamp(s.opacity, 0, 1) : 0.7,
    textSize: finite(s.textSize) ? Math.round(clamp(s.textSize, PROMPTER_TEXT.min, PROMPTER_TEXT.max)) : 32,
    bounds: b && finite(b.x) && finite(b.y) && finite(b.width) && finite(b.height) ? { x: b.x, y: b.y, width: b.width, height: b.height } : null,
  }
}

// No pop-ups, and no navigation away from the page (the notes) or off the web (a web page).
function lockDown(wc: WebContents, web: boolean): void {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  const guard = (e: Electron.Event, url: string) => {
    if (!web || !isWeb(url)) e.preventDefault()
  }
  wc.on('will-navigate', guard)
  wc.on('will-redirect', guard)
}

const cookieUrl = (c: Cookie): string => `${c.secure ? 'https' : 'http'}://${(c.domain ?? '').replace(/^\./, '')}${c.path ?? '/'}`

// What it takes to set `c` again in another session: a host-only cookie names no domain.
function cookieDetails(c: Cookie): CookiesSetDetails {
  return {
    url: cookieUrl(c),
    name: c.name,
    value: c.value,
    ...(c.hostOnly ? {} : { domain: c.domain }),
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    ...(c.session ? {} : { expirationDate: c.expirationDate }),
  }
}

// The teleprompter: speaker notes or a web page in a second borderless child window over the page
// window. Like the tab bar, it's content protected, so a share leaves it out. While presenting it
// takes no clicks or focus, but for its Edit button; editing makes it a normal window with a bar
// along the bottom for a while.
export class Prompter {
  readonly win: BaseWindow
  // The teleprompter's own page: the notes and the Edit button, and the bar while editing.
  readonly notes: WebContentsView
  private web: WebContentsView | null = null
  private readonly parent: BaseWindow
  private readonly ui: UiWindow
  // The tabs' session, whose cookies the web page's own session follows.
  private readonly tabSession: Session
  private webSession: Session | null = null
  private stopMirror: (() => void) | null = null
  private mirrored: Promise<void> | null = null
  private clearing: Promise<void> = Promise.resolve()
  private readonly onChange: () => void
  private readonly prefs = readPrefs()
  private wanted = false
  private editing = false
  // Where the pointer was at the last look, while presenting.
  private pointerTimer: ReturnType<typeof setInterval> | undefined
  private hovering = false
  // The Edit button, the move handle or the resize grip under the pointer: the only spots that take
  // clicks while presenting.
  private control: PrompterControl | null = null
  private error: string | null = null
  private loaded = false
  private webLoaded = ''
  private dragTimer: ReturnType<typeof setInterval> | undefined
  private dragOption = false
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  constructor(parent: BaseWindow, ui: UiWindow, options: { session: Session; onChange: () => void }) {
    this.parent = parent
    this.ui = ui
    this.tabSession = options.session
    this.onChange = options.onChange
    this.win = new BaseWindow({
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
      focusable: false,
      // It can't take focus while presenting, so a click on the Edit button is always a first click.
      acceptFirstMouse: true,
    })
    this.win.excludedFromShownWindowsMenu = true
    this.win.setContentProtection(true)
    this.win.setIgnoreMouseEvents(true)

    this.notes = new WebContentsView({
      webPreferences: {
        session: session.fromPartition('stage-prompter'),
        preload: join(__dirname, '..', 'preload', 'prompter-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    })
    this.notes.setBackgroundColor('#00000000')
    this.win.contentView.addChildView(this.notes)
    const wc = this.notes.webContents
    // Turning content protection off and on again can leave macOS reporting this window as
    // covered, which pauses its animations and stops Next's smooth scroll partway.
    wc.setBackgroundThrottling(false)
    lockDown(wc, false)
    wc.on('did-finish-load', () => {
      // A new page starts with no Edit button showing.
      this.hovering = false
      this.control = null
      this.push()
    })
    wc.on('render-process-gone', () => {
      this.loaded = false
    })
    this.setupIpc()

    const sync = () => this.sync()
    parent
      .on('move', sync)
      .on('resize', sync)
      .on('show', sync)
      .on('hide', sync)
      .on('minimize', sync)
      .on('restore', sync)
      .on('enter-full-screen', sync)
      .on('leave-full-screen', sync)
      .once('closed', () => this.destroy())
  }

  get shown(): boolean {
    return this.wanted
  }

  get source(): PrompterSource {
    return this.prefs.source
  }

  /** The web page's contents, once the teleprompter has loaded one. */
  get page(): WebContents | null {
    const wc = this.web?.webContents
    return wc && !wc.isDestroyed() ? wc : null
  }


  private get live(): boolean {
    return !this.win.isDestroyed() && !this.parent.isDestroyed()
  }

  state(): PrompterState {
    const { source, notes, url, opacity, textSize } = this.prefs
    return { source, notes, url, opacity, textSize, editing: this.editing, error: this.error }
  }

  /** Where it sits in the page window's content area. */
  bounds(): Rectangle {
    const [width = 0, height = 0] = this.parent.isDestroyed() ? [] : this.parent.getContentSize()
    const saved = this.prefs.bounds
    if (saved) return fitPrompter(saved, width, height)
    const w = Math.min(DEFAULT_WIDTH, width - 32)
    return fitPrompter({ x: (width - Math.max(w, PROMPTER_MIN.width)) / 2, y: DEFAULT_TOP, width: w, height: DEFAULT_HEIGHT }, width, height)
  }

  toggle(): void {
    this.setShown(!this.wanted)
  }

  /** View › Show Stage UI in Screenshots: lifts the content protection that keeps it out of shares. */
  setVisibleToShares(visible: boolean): void {
    if (!this.win.isDestroyed()) this.win.setContentProtection(!visible)
  }

  setShown(shown: boolean): void {
    if (!this.live || shown === this.wanted) return
    if (!shown && this.editing) this.setEditing(false)
    this.wanted = shown
    this.sync()
    this.onChange()
  }

  edit(): void {
    if (!this.live) return
    if (!this.wanted) {
      this.wanted = true
      this.sync()
      this.onChange()
    }
    this.setEditing(true)
  }

  // Next or previous: the notes page decides between scrolling a long note and moving on. A web
  // page gets the arrow key, which slide apps take as next and previous slide.
  step(delta: 1 | -1): void {
    if (!this.wanted || !this.live) return
    if (this.prefs.source === 'notes') return void this.notes.webContents.send(prompterChannel('step'), delta)
    const wc = this.page
    if (!wc) return
    const keyCode = delta > 0 ? 'Right' : 'Left'
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
  }

  /**
   * Whether `input` is the shortcut that shows and hides the teleprompter, which it then does. Stage
   * takes it before the page can: Google Slides, for one, would turn on its laser pointer.
   */
  takesShortcut(input: Electron.Input): boolean {
    if (!input.meta || !input.shift || input.alt || input.control || input.key.toLowerCase() !== 'p') return false
    if (input.type === 'keyDown' && !input.isAutoRepeat) this.toggle()
    return true
  }

  /**
   * Whether a key pressed on the page is the teleprompter's: ← or → with no modifier, while it's
   * presenting and the page isn't taking the arrows (`typing`). Steps on the first key down; a
   * held key does nothing more, and its key up is swallowed too.
   */
  takesKey(input: Electron.Input, typing: boolean): boolean {
    if (!this.wanted || this.editing || typing || !this.live) return false
    if (input.key !== 'ArrowRight' && input.key !== 'ArrowLeft') return false
    if (input.shift || input.control || input.alt || input.meta) return false
    if (input.type === 'keyDown' && !input.isAutoRepeat) this.step(input.key === 'ArrowRight' ? 1 : -1)
    return true
  }

  setBounds(rect: Rectangle): void {
    const [width = 0, height = 0] = this.parent.getContentSize()
    this.prefs.bounds = fitPrompter(rect, width, height)
    this.sync()
    this.save()
  }

  setSource(source: PrompterSource): void {
    if (source !== 'notes' && source !== 'web') return
    if (source === this.prefs.source) return
    this.prefs.source = source
    this.error = null
    // Back on the notes, nothing of the web page keeps running.
    if (source === 'notes') this.closeWeb()
    this.sync()
    this.push()
    this.save()
    this.onChange()
  }

  setUrl(input: string): void {
    const url = typeof input === 'string' ? prompterUrl(input) : null
    this.error = url ? null : PROMPTER_BAD_URL
    if (url) {
      this.prefs.url = url
      this.save()
      this.sync()
    }
    this.push()
  }

  setOpacity(opacity: number): void {
    if (!finite(opacity)) return
    this.prefs.opacity = clamp(opacity, 0, 1)
    this.applyOpacity()
    this.save()
  }

  /** Writes any change still waiting, now. */
  flush(): void {
    if (!this.saveTimer) return
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    writePrompter(this.prefs)
  }

  private setEditing(on: boolean): void {
    if (!this.live) return
    this.endDrag()
    const { win } = this
    this.editing = on
    this.control = null
    win.setIgnoreMouseEvents(!on)
    if (on) {
      this.sync()
      win.setFocusable(true)
      win.focus()
      this.notes.webContents.focus()
      this.raiseUi()
    } else {
      const had = win.isFocused()
      win.setFocusable(false)
      if (had) this.parent.focus()
      this.sync()
      this.flush()
    }
    this.push()
    this.onChange()
  }

  private setupIpc(): void {
    const fromPage = (e: IpcMainEvent | IpcMainInvokeEvent) => e.sender === this.notes.webContents
    const queries: Queries = {
      getState: () => this.state(),
    }
    const commands: Commands = {
      setNotes: (text) => {
        if (typeof text !== 'string') return
        this.prefs.notes = text.slice(0, NOTES_MAX)
        this.save()
      },
      setSource: (source) => this.setSource(source),
      setUrl: (input) => this.setUrl(input),
      setOpacity: (opacity) => this.setOpacity(opacity),
      setTextSize: (size) => {
        if (!finite(size)) return
        this.prefs.textSize = Math.round(clamp(size, PROMPTER_TEXT.min, PROMPTER_TEXT.max))
        this.save()
      },
      startDrag: (kind) => this.startDrag(kind),
      dragOption: (held) => {
        this.dragOption = held === true
      },
      endDrag: () => this.endDrag(),
      edit: () => this.edit(),
      done: () => this.setEditing(false),
    }
    for (const name of Object.keys(queries) as (keyof Queries)[]) {
      const fn = queries[name] as (...args: unknown[]) => unknown
      ipcMain.handle(prompterChannel(name), (e, ...args: unknown[]) => (fromPage(e) ? fn(...args) : null))
    }
    for (const name of Object.keys(commands) as (keyof Commands)[]) {
      const fn = commands[name] as (...args: unknown[]) => void
      ipcMain.on(prompterChannel(name), (e, ...args: unknown[]) => {
        if (fromPage(e) && this.live) fn(...args)
      })
    }
  }

  // Moves or resizes it with the cursor while the handle, the bar or the grip holds the mouse down,
  // the way the tab bar drags the page window. Stops after DRAG_MAX_MS in case the mouse-up is lost.
  // With Option held, a resize grows or shrinks it on both sides, keeping its centre.
  private startDrag(kind: PrompterDrag): void {
    if (this.dragTimer || !this.live || (kind !== 'move' && kind !== 'resize')) return
    const r0 = this.bounds()
    const p0 = screen.getCursorScreenPoint()
    const started = Date.now()
    let last = ''
    this.dragTimer = setInterval(() => {
      if (Date.now() - started > DRAG_MAX_MS || !this.live) return this.endDrag()
      const p = screen.getCursorScreenPoint()
      const dx = p.x - p0.x
      const dy = p.y - p0.y
      const centred = kind === 'resize' && this.dragOption
      const key = `${dx},${dy},${centred}`
      if (key === last) return
      last = key
      if (kind === 'move') return this.setBounds({ ...r0, x: r0.x + dx, y: r0.y + dy })
      if (!centred) return this.setBounds({ ...r0, width: r0.width + dx, height: r0.height + dy })
      const width = Math.max(r0.width + 2 * dx, PROMPTER_MIN.width)
      const height = Math.max(r0.height + 2 * dy, PROMPTER_MIN.height)
      this.setBounds({ x: Math.round(r0.x + (r0.width - width) / 2), y: Math.round(r0.y + (r0.height - height) / 2), width, height })
    }, DRAG_TICK_MS)
  }

  private endDrag(): void {
    clearInterval(this.dragTimer)
    this.dragTimer = undefined
    this.dragOption = false
  }

  // While presenting it takes no clicks, so its page never sees the pointer: main looks where the
  // pointer is instead. Over the teleprompter, the page shows its Edit button, move handle and resize
  // grip; over any of them, the window takes clicks there, and only there.
  private watchPointer(): void {
    const on = this.live && this.win.isVisible() && !this.editing
    if (on) {
      this.pointerTimer ??= setInterval(() => this.lookAtPointer(), POINTER_MS)
      return
    }
    clearInterval(this.pointerTimer)
    this.pointerTimer = undefined
    this.setPointer(false, null)
  }

  private lookAtPointer(): void {
    if (!this.live || !this.win.isVisible() || this.editing) return this.watchPointer()
    // A drag keeps the clicks until its mouse-up, wherever the pointer gets ahead of the window.
    if (this.dragTimer) return
    const p = screen.getCursorScreenPoint()
    const b = this.win.getBounds()
    const { width, height, inset } = PROMPTER_EDIT
    const over = within(p, b)
    const button = { x: b.x + b.width - inset - width, y: b.y + inset, width, height }
    const grip = { x: b.x + b.width - PROMPTER_GRIP, y: b.y + b.height - PROMPTER_GRIP, width: PROMPTER_GRIP, height: PROMPTER_GRIP }
    const m = PROMPTER_MOVE
    const handle = { x: b.x + Math.round((b.width - m.width) / 2), y: b.y + b.height - m.inset - m.height, width: m.width, height: m.height }
    const controls: [PrompterControl, Rectangle][] = [['edit', button], ['resize', grip], ['move', handle]]
    this.setPointer(over, (over && controls.find(([, r]) => within(p, r))?.[0]) || null)
  }

  private setPointer(over: boolean, control: PrompterControl | null): void {
    if (over === this.hovering && control === this.control) return
    if (!control !== !this.control && this.live && !this.editing) this.win.setIgnoreMouseEvents(!control)
    this.hovering = over
    this.control = control
    const wc = this.notes.webContents
    if (!wc.isDestroyed() && !wc.isLoading()) wc.send(prompterChannel('hover'), { over, control })
  }

  private save(): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.flush(), SAVE_MS)
  }

  private push(): void {
    const wc = this.notes.webContents
    if (!wc.isDestroyed() && !wc.isLoading()) wc.send(prompterChannel('state'), this.state())
  }

  // The tab bar and omnibox stay above the teleprompter: macOS stacks child windows in the order
  // they were last shown.
  private raiseUi(): void {
    const { win } = this.ui
    if (!win.isDestroyed() && win.isVisible()) win.moveTop()
  }

  private applyOpacity(): void {
    if (!this.live) return
    // Notes: the page draws its backdrop at this opacity and keeps the text solid.
    const { source, opacity } = this.prefs
    this.win.setOpacity(source === 'web' && this.page ? Math.max(this.editing ? MIN_EDIT_OPACITY : MIN_WEB_OPACITY, opacity) : 1)
  }

  // The web page's own session: in memory, so nothing it keeps reaches the disk, and apart from
  // the tabs', so no extension or Stage preload runs in it. It gets no permissions, downloads or
  // pop-ups.
  private session(): Session {
    if (this.webSession) return this.webSession
    const ses = session.fromPartition('stage-prompter-web')
    ses.setUserAgent(this.tabSession.getUserAgent())
    setupGoogleSignIn(ses)
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    ses.on('will-download', (e) => e.preventDefault())
    this.webSession = ses
    return ses
  }

  // Copies the tabs' cookies into the web page's session and keeps them in step while it's open, so
  // the person signs in, and out, in a tab. One way only: what the page sets stays its own.
  private mirrorCookies(): Promise<void> {
    this.mirrored ??= this.startMirror()
    return this.mirrored
  }

  private async startMirror(): Promise<void> {
    const from = this.tabSession.cookies
    const to = this.session().cookies
    let live = true
    const onChanged = (_e: Electron.Event, cookie: Cookie, _cause: string, removed: boolean) => {
      const done = removed ? to.remove(cookieUrl(cookie), cookie.name) : to.set(cookieDetails(cookie))
      done.catch(() => {})
    }
    this.stopMirror = () => {
      live = false
      from.off('changed', onChanged)
    }
    // A page closed a moment ago may still be being forgotten.
    await this.clearing
    if (!live) return
    from.on('changed', onChanged)
    const all = await from.get({})
    if (live) await Promise.all(all.map((c) => to.set(cookieDetails(c)).catch(() => {})))
  }

  // Loaded only when it's first shown, so a Stage that never uses it starts nothing for it.
  private load(): void {
    if (!this.loaded) {
      this.loaded = true
      this.notes.webContents.loadFile(join(__dirname, '..', 'ui', 'prompter.html')).catch((e: Error) => console.error('[stage] teleprompter load failed', e.message))
    }
    const { source, url } = this.prefs
    if (source !== 'web' || !url) return
    if (!this.web) {
      const view = new WebContentsView({
        webPreferences: { session: this.session(), sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      lockDown(view.webContents, true)
      view.webContents.on('before-input-event', (e, input) => {
        if (this.takesShortcut(input)) e.preventDefault()
      })
      view.setBorderRadius(PROMPTER_RADIUS)
      // Under the teleprompter's own page, which shows the Edit button and the bar over it.
      this.win.contentView.addChildView(view, 0)
      this.web = view
    }
    if (this.webLoaded !== url) {
      this.webLoaded = url
      const wc = this.web.webContents
      // Signed in as the tabs are before the page asks.
      this.mirrorCookies()
        .then(() => (!wc.isDestroyed() && this.webLoaded === url ? wc.loadURL(url) : undefined))
        .catch(() => {}) // a failed load shows Chromium's error page
    }
  }

  private closeWeb(): void {
    const view = this.web
    if (!view) return
    this.web = null
    this.webLoaded = ''
    // Nothing from it outlives it.
    this.stopMirror?.()
    this.stopMirror = null
    this.mirrored = null
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close()
    if (this.webSession) this.clearing = this.webSession.clearStorageData().catch(() => {})
  }

  // Over a web page the teleprompter's own page is clear but for the Edit button. While editing it's
  // cut to the bar, so the web page above it takes clicks and keys.
  private layoutViews(width: number, height: number): void {
    const web = this.prefs.source === 'web' ? this.web : null
    web?.setBounds({ x: 0, y: 0, width, height })
    const own = web && this.editing ? Math.min(height, PROMPTER_BAR) : height
    this.notes.setBounds({ x: 0, y: height - own, width, height: own })
  }

  // Shown with its parent only, at its place in the parent's content area.
  private sync(): void {
    if (!this.live) return
    const { parent, win } = this
    if (!this.wanted || !parent.isVisible() || parent.isMinimized()) {
      if (win.isVisible()) win.hide()
      return this.watchPointer()
    }
    this.load()
    const r = this.bounds()
    const c = parent.getContentBounds()
    win.setBounds({ x: c.x + r.x, y: c.y + r.y, width: r.width, height: r.height })
    this.layoutViews(r.width, r.height)
    this.applyOpacity()
    if (!win.isVisible()) {
      win.showInactive()
      this.raiseUi()
    }
    this.watchPointer()
  }

  private destroy(): void {
    this.endDrag()
    clearInterval(this.pointerTimer)
    this.flush()
    this.closeWeb()
    if (!this.notes.webContents.isDestroyed()) this.notes.webContents.close()
    if (!this.win.isDestroyed()) this.win.destroy()
  }
}
