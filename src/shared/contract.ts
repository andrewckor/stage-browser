// The interface between the main process and the UI window. See docs/CONTRACT.md.

export type TabId = number

export interface TabSnapshot {
  id: TabId
  title: string
  url: string
  favicon: string | null
  loading: boolean
  audible: boolean
  muted: boolean
}

export type OmniboxMode = 'new' | 'edit'

export interface OmniboxOverlay {
  type: 'omnibox'
  mode: OmniboxMode
  initial: string
  nonce: number
}

export interface UpdateOverlay {
  type: 'update'
  nonce: number
}

export type Overlay = OmniboxOverlay | UpdateOverlay

export type UpdateStep = 'download' | 'verify' | 'prepare' | 'runtime'

// `ready` waits for a click: the popover was closed while it downloaded, and Stage never restarts
// unless the person is looking at that popover.
export type UpdateStatus = 'idle' | 'checking' | 'current' | 'working' | 'ready' | 'restarting' | 'error'

export interface UpdateState {
  current: string
  available: string | null
  status: UpdateStatus
  step: UpdateStep | null
  percent: number | null
  message: string | null
  // false: only the command updates this install.
  canInstall: boolean
  command: string
  /** What restarting now would lose, shown before the person confirms. */
  warnings: string[]
}

// Where the tab bar sits: a capsule across the top, or a vertical sidebar on one side.
export type TabLayout = 'top' | 'left' | 'right'

export const TAB_LAYOUTS: readonly TabLayout[] = ['top', 'left', 'right']

export interface BarState {
  visible: boolean
  pinned: boolean
}

export interface StageState {
  tabs: TabSnapshot[]
  activeTabId: TabId | null
  canGoBack: boolean
  canGoForward: boolean
  zoomFactor: number
  bar: BarState
  hideExtensionIcons: boolean
  extensionActions: number
  overlay: Overlay | null
  update: UpdateState
  barHeight: number
  tabLayout: TabLayout
  sidebarWidth: number
  fullscreen: boolean
}

interface SuggestionBase {
  title: string
  url: string
  favicon: string | null
}

export type Suggestion = (SuggestionBase & { kind: 'search' | 'url' | 'history' }) | (SuggestionBase & { kind: 'tab'; tabId: TabId })

export interface SubmitOptions {
  newTab: boolean
}

// The bar's traffic lights and a title-bar double-click.
export type WindowAction = 'close' | 'minimize' | 'zoom' | 'fullscreen' | 'double-click'

export interface UiCommands {
  activateTab: [id: TabId]
  closeTab: [id: TabId]
  moveTab: [id: TabId, toIndex: number]
  showTabMenu: [id: TabId]
  openOmnibox: [mode: OmniboxMode]
  closeOverlay: []
  submitOmnibox: [input: string, options: SubmitOptions]
  back: []
  forward: []
  reload: []
  setBarHover: [hovering: boolean]
  passClick: [x: number, y: number, button: number, clickCount: number]
  startWindowDrag: []
  endWindowDrag: []
  windowAction: [action: WindowAction]
  openUpdate: []
  // None takes an argument: the version, command and paths are the main process's own.
  installUpdate: []
  cancelUpdate: []
  copyUpdateCommand: []
}

export interface UiQueries {
  getState: { args: []; result: StageState }
  suggest: { args: [query: string]; result: Suggestion[] }
}

export type StageApi = { [K in keyof UiCommands]: (...args: UiCommands[K]) => void } & {
  [K in keyof UiQueries]: (...args: UiQueries[K]['args']) => Promise<UiQueries[K]['result']>
} & {
  onState(listener: (state: StageState) => void): () => void
}

export const channel = <K extends keyof UiCommands | keyof UiQueries | 'state'>(name: K) => `stage:${name}` as const

// --- The teleprompter (src/main/prompter.ts), a second protected child window. Its own page
// (src/ui/prompter.html) talks to main over these, through window.stagePrompter. ---

// What the teleprompter shows: the speaker notes, or a web page such as the person's own slide app.
export type PrompterSource = 'notes' | 'web'

export interface PrompterState {
  source: PrompterSource
  notes: string
  url: string
  // 0–1. Notes: the backdrop behind solid text. A web page: the whole window, never below 0.2.
  opacity: number
  textSize: number
  editing: boolean
  // Why the last address was refused, until the next one is tried.
  error: string | null
  // View › Show Stage UI in Screenshots is on: screen shares and screenshots include it.
  visibleToShares: boolean
}

export type PrompterDrag = 'move' | 'resize'
export type PrompterControl = 'edit' | PrompterDrag

// Where the pointer is while presenting: over the teleprompter, and over which of its controls. The
// page can't tell for itself, since a window without focus gets no mouse moves.
export interface PrompterHover {
  over: boolean
  control: PrompterControl | null
}

export interface PrompterCommands {
  setNotes: [text: string]
  setSource: [source: PrompterSource]
  setUrl: [input: string]
  setOpacity: [opacity: number]
  setTextSize: [size: number]
  startDrag: [kind: PrompterDrag]
  // Whether Option is held during a resize, which then keeps the centre where it is, as on any Mac window.
  dragOption: [held: boolean]
  endDrag: []
  // The Edit button. Done goes back to presenting.
  edit: []
  done: []
}

export interface PrompterQueries {
  getState: { args: []; result: PrompterState }
}

export type PrompterApi = { [K in keyof PrompterCommands]: (...args: PrompterCommands[K]) => void } & {
  [K in keyof PrompterQueries]: (...args: PrompterQueries[K]['args']) => Promise<PrompterQueries[K]['result']>
} & {
  onState(listener: (state: PrompterState) => void): () => void
  // Next or previous note, from the menu. The page scrolls a long note before moving on.
  onStep(listener: (delta: 1 | -1) => void): () => void
  // Where the pointer is, while presenting. Over the teleprompter, the page shows its controls.
  onHover(listener: (hover: PrompterHover) => void): () => void
}

// The teleprompter preload is sandboxed and can't import this file, so it spells the prefix out.
export const PROMPTER_PREFIX = 'stage-prompter:'
export const prompterChannel = <K extends keyof PrompterCommands | keyof PrompterQueries | 'state' | 'step' | 'hover'>(name: K) => `${PROMPTER_PREFIX}${name}` as const
