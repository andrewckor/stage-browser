// What a site may do with the camera, the microphone, the user's location and the like.
// Without a handler Electron grants all of it without asking, so any page could switch on the
// camera. Stage asks once per site, as Chrome does, and remembers the answer in
// site-permissions.json. View › Reset Permissions for This Site forgets it.
//
// Electron's permission check has no "ask" answer: a site that hasn't been asked yet reads its
// permission state as "denied" until the user allows it. Saying "granted" instead would hand every
// page the names of the user's cameras and microphones before anyone asked.
import { BrowserWindow, dialog, type BaseWindow, type Session, type WebContents } from 'electron'
import type { Ctx } from './context'
import { readSitePermissions, writeSitePermissions, type SiteAnswer } from './store'

// Granted without asking, as Chrome does. External links already open in the app that handles
// them from a page's own links (see tabs.ts); a frame's links do the same.
const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock', 'mediaKeySystem', 'storage-access', 'top-level-storage-access', 'openExternal'])

const NOT_ENFORCED_BY_ELECTRON = new Set(['local-network-access', 'local-network', 'loopback-network'])

// Asked once per site, then remembered. The phrase finishes "Allow example.com to …".
const ASK: Readonly<Record<string, string>> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'see text and images you copy',
  midi: 'use your MIDI devices',
  midiSysex: 'control and reprogram your MIDI devices',
  'idle-detection': 'know when you’re using this Mac',
  'window-management': 'manage windows on all your displays',
  fileSystem: 'save changes to files you open on it',
}

// What an extension's manifest asks for at install, which Chrome then grants without a prompt.
const EXTENSION_GRANTS: Readonly<Record<string, string>> = {
  notifications: 'notifications',
  'clipboard-read': 'clipboardRead',
  geolocation: 'geolocation',
}

let answers: Map<string, Map<string, SiteAnswer>> | null = null
const saved = () => (answers ??= readSitePermissions())
const save = () => writeSitePermissions(saved())

/** The origin answers are kept under: web and extension origins only. */
export function siteOf(url: string | undefined): string | null {
  const u = url ? URL.parse(url) : null
  return u && (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'chrome-extension:') ? u.origin : null
}

// Like Chrome, a frame's request is the top page's to answer, so the key is the page the user
// sees. A service worker has no page, so its own origin stands in.
const siteFor = (wc: WebContents | null, fallback: string | undefined) => siteOf(wc?.getURL()) ?? siteOf(fallback)

const label = (site: string) => {
  const u = new URL(site)
  return u.protocol === 'https:' ? u.host : site
}

/** The ASK names a request covers; camera and microphone are answered separately. */
function requested(permission: string, mediaTypes: readonly string[] | undefined): string[] {
  if (permission !== 'media') return [permission]
  return (mediaTypes ?? []).map((t) => (t === 'video' ? 'camera' : t === 'audio' ? 'microphone' : t))
}

function extensionOf(session: Session, site: string) {
  const u = new URL(site)
  return u.protocol === 'chrome-extension:' ? (session.extensions.getExtension(u.host) ?? null) : null
}

function decided(session: Session, site: string, permission: string): SiteAnswer | undefined {
  const ext = extensionOf(session, site)
  if (ext) {
    const declared = (ext.manifest as { permissions?: unknown } | undefined)?.permissions
    const name = EXTENSION_GRANTS[permission]
    if (name && Array.isArray(declared) && declared.includes(name)) return 'allow'
  } else if (site.startsWith('chrome-extension:')) {
    return 'deny' // not an installed extension
  }
  return saved().get(site)?.get(permission)
}

/** Whether `site` may use `permission` now, without asking. */
export function isAllowed(session: Session, site: string | null, permission: string): boolean {
  if (ALWAYS.has(permission) || NOT_ENFORCED_BY_ELECTRON.has(permission)) return true
  if (!site || !Object.hasOwn(ASK, permission)) return false
  return decided(session, site, permission) === 'allow'
}

function remember(site: string, permissions: readonly string[], answer: SiteAnswer): void {
  const entry = saved().get(site) ?? new Map<string, SiteAnswer>()
  for (const p of permissions) entry.set(p, answer)
  saved().set(site, entry)
  save()
}

/** The site's saved answers, for the reset prompt and the selftest. */
export function answersFor(site: string): ReadonlyMap<string, SiteAnswer> {
  return saved().get(site) ?? new Map()
}

export function forget(site: string): void {
  if (saved().delete(site)) save()
}

// Only a media request asks for two things at once: the camera and the microphone.
const phrase = (permissions: readonly string[]) =>
  permissions.length === 2 && permissions.includes('camera') && permissions.includes('microphone')
    ? 'use your camera and microphone'
    : permissions.map((p) => ASK[p] ?? p).join(' and ')

export function setupSitePermissions(ctx: Ctx): void {
  const { session } = ctx
  // One prompt at a time, and requests waiting on the same question share its answer.
  let queue: Promise<unknown> = Promise.resolve()
  const pending = new Map<string, Promise<boolean>>()

  const ask = (parent: BaseWindow, site: string, permissions: string[]): Promise<boolean> => {
    const key = `${site} ${permissions.join(',')}`
    const existing = pending.get(key)
    if (existing) return existing
    const answer = queue.then(async () => {
      // An earlier prompt may have settled it.
      const open = permissions.filter((p) => decided(session, site, p) === undefined)
      if (permissions.some((p) => decided(session, site, p) === 'deny')) return false
      if (!open.length) return true
      const ext = extensionOf(session, site)
      const who = ext ? `“${ext.name}”` : label(site)
      const { response } = await dialog.showMessageBox(parent, {
        type: 'question',
        message: `Allow ${who} to ${phrase(open)}?`,
        detail: 'Stage remembers your choice for this site. To change it, choose View › Reset Permissions for This Site.',
        buttons: ['Allow', 'Don’t Allow'],
        defaultId: 1,
        cancelId: 1,
      })
      const allow = response === 0
      remember(site, open, allow ? 'allow' : 'deny')
      return allow
    })
    const settled = answer.catch(() => false).finally(() => pending.delete(key))
    queue = settled
    pending.set(key, settled)
    return settled
  }

  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (ALWAYS.has(permission)) return callback(true)
    const site = siteFor(wc, details.requestingUrl)
    const wanted = requested(permission, 'mediaTypes' in details ? details.mediaTypes : undefined)
    if (!site || !wanted.length || !wanted.every((p) => Object.hasOwn(ASK, p))) return callback(false)
    const known = wanted.map((p) => decided(session, site, p))
    if (known.includes('deny')) return callback(false)
    if (known.every((a) => a === 'allow')) return callback(true)
    if (wc.isDestroyed()) return callback(false)
    const parent = BrowserWindow.fromWebContents(wc) ?? ctx.win
    void ask(parent, site, wanted).then(callback)
  })

  session.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const site = siteFor(wc, requestingOrigin)
    if (permission === 'media') {
      const name = details.mediaType === 'video' ? 'camera' : details.mediaType === 'audio' ? 'microphone' : ''
      return isAllowed(session, site, name)
    }
    // Choosing a speaker goes with the microphone, as in Chrome.
    if ((permission as string) === 'speaker-selection') return isAllowed(session, site, 'microphone')
    return isAllowed(session, site, permission)
  })
}

/** View › Reset Permissions for This Site: forget the active tab's answers, after asking. */
export async function resetSitePermissions(ctx: Ctx): Promise<void> {
  const site = siteOf(ctx.tabs.active?.url)
  const current = site ? answersFor(site) : new Map<string, SiteAnswer>()
  if (!site || !current.size) {
    await dialog.showMessageBox(ctx.win, { type: 'info', message: site ? `${label(site)} has no saved permissions.` : 'This page has no site permissions.', buttons: ['OK'] })
    return
  }
  const phrases = (answer: SiteAnswer) => [...current].filter(([, a]) => a === answer).map(([p]) => `• ${ASK[p] ?? p}`)
  const allowed = phrases('allow')
  const denied = phrases('deny')
  const { response } = await dialog.showMessageBox(ctx.win, {
    type: 'question',
    message: `Reset permissions for ${label(site)}?`,
    detail: [allowed.length ? `Allowed to:\n${allowed.join('\n')}` : '', denied.length ? `Not allowed to:\n${denied.join('\n')}` : '', 'Stage will ask again the next time the site needs one.']
      .filter(Boolean)
      .join('\n\n'),
    buttons: ['Reset', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 0) forget(site)
}
