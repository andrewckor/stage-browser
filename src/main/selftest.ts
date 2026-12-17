// Scripted self-test: `npm run selftest`. No human input. Writes results.json and PNGs, exits 0 or 1.
import { app, BaseWindow, BrowserWindow, Menu, dialog, screen, shell, type MessageBoxOptions, type NativeImage, type Rectangle, type Size } from 'electron'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { crc32 } from 'node:zlib'
import { parseArgs, readHandoff } from './cli-args'
import type { Ctx } from './context'
import { idFromPublicKey, unzip, verifyCrx } from './crx'
import { installed, type ActionPopup } from './extensions'
import { firefoxUA, isGoogleSignIn } from './google-sign-in'
import { fitPrompter, PROMPTER_BAD_URL, PROMPTER_BAR, PROMPTER_EDIT, PROMPTER_GRIP, PROMPTER_MIN, PROMPTER_MOVE, PROMPTER_WELCOME, prompterUrl } from './prompter'
import type { TabLayout } from '../shared/contract'
import { answersFor, forget, isAllowed, resetSitePermissions } from './site-permissions'
import { readPrefs, readPrompter } from './store'
import { suggest } from './suggest'
import { NEWTAB_FILE, type Tab } from './tabs'
import { resolveInput } from './url'
import { lockUpdates } from '../update/apply'
import { NAME, launcherOf, readCapped, updatesDir } from '../update/common'
import { detectInstall, type InstallKind } from '../update/install'
import { unpack } from '../update/package'
import { parseLatest } from '../update/registry'
import { CONFIRM_AFTER_MS, afterSighting, availableVersion, isDue, type CheckState } from '../update/state'
import { verifyProvenance } from '../update/verify'
import { isNewer, isStable } from '../update/version'
import { SHADOW_ROOM, SIDEBAR_WIDTH } from './window'
import { extensionsDir, install, installCrx, remove, webStoreId } from './web-store'

interface Outcome {
  pass: boolean
  detail?: string
}

interface Result {
  name: string
  pass: boolean
  detail: string
}

interface Diagnostics {
  pageConsole: string[]
  swConsole: string[]
  swRunning: string[] | null
  popupDom: unknown
  newTabsAfterClick?: string[]
  newTabText?: string
}

const OUT = resolve(process.env.STAGE_SELFTEST_OUT || './selftest-out')
const OKTA_ID = 'glnpjglilkicbckjpbgcfkogebgllemb'

type Truthy<T> = Exclude<T, false | 0 | '' | null | undefined>

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function waitFor<T>(fn: () => T | Promise<T>, timeout = 25_000, step = 100): Promise<Truthy<T>> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v as Truthy<T>
    if (Date.now() - t0 > timeout) throw new Error('timeout waiting for condition')
    await sleep(step)
  }
}

// Draws PNG layers over each other in a hidden window's canvas; returns base64 PNG.
// `offsets` places a layer at x,y in DIPs of a page `dipWidth` wide (the sidebar on the right edge).
async function composite(layers: readonly NativeImage[], offsets: readonly { x: number; y: number }[] = [], dipWidth = 1): Promise<string> {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  try {
    await win.loadURL('about:blank')
    const urls = layers.map((img) => img.toDataURL())
    const dataUrl: string = await win.webContents.executeJavaScript(`(async () => {
      const urls = ${JSON.stringify(urls)};
      const offsets = ${JSON.stringify(offsets)};
      const imgs = await Promise.all(urls.map(u => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u })));
      const c = document.createElement('canvas'); c.width = imgs[0].width; c.height = imgs[0].height;
      const g = c.getContext('2d');
      const k = imgs[0].width / ${dipWidth};
      imgs.forEach((i, n) => g.drawImage(i, (offsets[n]?.x ?? 0) * k, (offsets[n]?.y ?? 0) * k));
      return c.toDataURL('image/png');
    })()`)
    return dataUrl.replace(/^data:image\/png;base64,/, '')
  } finally {
    win.destroy()
  }
}

function writeExtension(prefix: string, manifest: object, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

// --- Synthetic extension packages, for the installer checks. ---

interface ZipEntry {
  name: string
  data: string | Buffer
  /** Unix mode in the external attributes, e.g. 0o120777 for a symlink. */
  mode?: number
}

function makeZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const data = Buffer.from(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(0x031e, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt32LE(crc32(data), 16)
    dir.writeUInt32LE(data.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(name.length, 28)
    dir.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38)
    dir.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    central.push(dir, name)
    offset += local.length + name.length + data.length
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

const varint = (value: number): Buffer => {
  const out: number[] = []
  for (let n = value; ; n = Math.floor(n / 128)) {
    out.push(n >= 128 ? (n % 128) | 0x80 : n)
    if (n < 128) break
  }
  return Buffer.from(out)
}

// A length-delimited protobuf field.
const field = (num: number, bytes: Buffer): Buffer => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes])

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  return { privateKey, spki, id: idFromPublicKey(spki) }
}

/** A CRX3 whose signed ID is `idKey`'s and whose proofs are made by `signers` (default: `idKey` alone). */
function makeCrx(zip: Buffer, idKey: ReturnType<typeof newKey>, signers = [idKey]): Buffer {
  const crxId = createHash('sha256').update(idKey.spki).digest().subarray(0, 16)
  const signedData = field(1, crxId)
  const length = Buffer.alloc(4)
  length.writeUInt32LE(signedData.length)
  const message = Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), length, signedData, zip])
  const proofs = signers.map((k) => field(2, Buffer.concat([field(1, k.spki), field(2, sign('sha256', message, k.privateKey))])))
  const header = Buffer.concat([...proofs, field(10000, signedData)])
  const head = Buffer.alloc(12)
  head.write('Cr24', 0, 'latin1')
  head.writeUInt32LE(3, 4)
  head.writeUInt32LE(header.length, 8)
  return Buffer.concat([head, header, zip])
}

const MANIFEST = JSON.stringify({ manifest_version: 3, name: 'Stage test ext', version: '1.0' })
const throws = (fn: () => unknown): boolean => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

const loaded = (t: Tab) => !t.loading && !!t.url && !!t.title

const sameRect = (a: Rectangle, b: Rectangle) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

// Resolves on the window event, or after `ms` if it never comes.
const once = (win: BaseWindow, event: 'enter-full-screen' | 'leave-full-screen' | 'minimize' | 'restore', ms = 3000) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms)
    win.once(event as 'minimize', () => {
      clearTimeout(t)
      r()
    })
  })

// The pages the selftest browses, served from this process so a slow or changed website can't fail
// a run or change a screenshot. Two hosts reach the same server, for checks that need a second site.
// The icon is a data URL because the UI's content policy doesn't load images over plain http.
const TEST_ICON = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#e83e8c"/></svg>')

const testPage = (title: string, color: string, heading: string) =>
  '<!doctype html><meta charset="utf-8">' +
  `<title>${title}</title><link rel="icon" href="${TEST_ICON}">` +
  '<style>html,body{margin:0;height:100%}' +
  'header{background:#e83e8c;color:#fff;font:600 14px system-ui;letter-spacing:.12em;text-align:center;padding:10px}' +
  `main{background:${color};height:calc(100% - 37px);display:grid;place-items:center;font:700 40px Georgia,serif}</style>` +
  `<header>PAGE TOP ▲ y=0</header><main>${heading}</main>`

const TEST_PAGES: Record<string, string> = {
  '/': testPage('Stage Test Page', '#5bc463', 'STAGE TEST PAGE'),
  '/wiki/Web_browser': testPage('Web browser - Stage Test Wiki', '#3a63f5', 'WEB BROWSER'),
  '/wiki/Google_Chrome': testPage('Google Chrome - Stage Test Wiki', '#f5c93a', 'GOOGLE CHROME'),
  // Stands in for a slide app in the teleprompter: it keeps the keys it hears.
  '/slides':
    '<!doctype html><meta charset="utf-8"><title>Slides</title>' +
    '<style>html,body{margin:0;height:100%;background:#1e2a44;color:#fff;font:600 28px system-ui;display:grid;place-items:center}</style>' +
    '<body>SLIDE 1<script>window.keys=[];addEventListener("keydown",e=>{keys.push(e.key);document.body.textContent="SLIDE "+(1+keys.filter(k=>k==="ArrowRight").length-keys.filter(k=>k==="ArrowLeft").length)})</script>',
  // A page with a text field, for the arrows the teleprompter takes: it keeps the keys it hears.
  '/form':
    '<!doctype html><meta charset="utf-8"><title>Form</title>' +
    '<body><input id="field" value="abcdef" autocomplete="off"><script>window.keys=[];addEventListener("keydown",e=>keys.push(e.key))</script>',
}

async function serveTestPages(): Promise<{ origin: string; other: string }> {
  const server = createServer((req, res) => {
    const html = TEST_PAGES[new URL(req.url ?? '/', 'http://x').pathname] ?? TEST_PAGES['/']
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  const { port } = server.address() as AddressInfo
  return { origin: `http://127.0.0.1:${port}`, other: `http://localhost:${port}` }
}

export async function run(ctx: Ctx): Promise<void> {
  mkdirSync(OUT, { recursive: true })
  const pages = await serveTestPages()
  const results: Result[] = []
  const uncaught: string[] = []
  ctx.holdQuit = true // keep the app alive after the close-window check so results get written
  process.on('uncaughtException', (e) => {
    uncaught.push(String(e.stack ?? e))
    console.error('[selftest] uncaughtException', e)
  })

  const check = async (name: string, fn: () => Promise<Outcome>) => {
    let outcome: Outcome
    try {
      outcome = await fn()
    } catch (e) {
      outcome = { pass: false, detail: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
    }
    const result = { name, pass: outcome.pass, detail: outcome.detail ?? '' }
    results.push(result)
    console.log(`[selftest] ${result.pass ? 'PASS' : 'FAIL'} ${name} ${result.detail}`)
  }
  const save = (name: string, data: string | Buffer) => writeFileSync(join(OUT, name), data)
  const { tabs, reveal, win } = ctx
  // STAGE_SELFTEST_DISPLAY=internal runs the test window on a Mac's built-in screen, when another
  // display is the main one.
  const internal = process.env.STAGE_SELFTEST_DISPLAY === 'internal' ? screen.getAllDisplays().find((d) => d.internal) : undefined
  if (internal) {
    const { workArea: a } = internal
    const b = win.getBounds()
    win.setBounds({ x: a.x + Math.round((a.width - b.width) / 2), y: a.y + Math.max(0, Math.round((a.height - b.height) / 2)), width: Math.min(b.width, a.width), height: Math.min(b.height, a.height) })
    await sleep(300)
  }
  const uiWin = ctx.ui.win
  const ui = ctx.ui.view.webContents
  // The UI window should sit exactly over the page window's content area, `height` tall.
  const overContent = (height: number) => {
    const c = win.getContentBounds()
    return uiWin.isVisible() && sameRect(uiWin.getBounds(), { ...c, height })
  }
  const activeTab = (): Tab => {
    const t = tabs.active
    if (!t) throw new Error('no active tab')
    return t
  }
  const only = (keep: readonly Tab[]) => {
    for (const t of tabs.list.filter((x) => !keep.includes(x))) tabs.close(t.id)
  }

  await check('page window and UI child window exist; new tab page present when empty', async () => {
    tabs.create()
    const child = win.getChildWindows().some((w) => w.id === uiWin.id) && uiWin.getParentWindow()?.id === win.id
    const protectedUi = uiWin.isContentProtected() && !uiWin.isFocusable()
    return {
      pass: tabs.list.length === 1 && !!tabs.list[0]?.newTab && child && protectedUi,
      detail: `newtab.html exists=${existsSync(NEWTAB_FILE)} child=${child} protected+unfocusable=${protectedUi}`,
    }
  })
  only([])

  let t1!: Tab
  let t2!: Tab
  const openWorkingSet = () => {
    t1 = tabs.create({ url: `${pages.origin}/`, activate: true })
    t2 = tabs.create({ url: `${pages.origin}/wiki/Web_browser`, activate: false })
  }

  await check('launch with two URLs: both load with title', async () => {
    openWorkingSet()
    await waitFor(() => loaded(t1) && loaded(t2))
    return { pass: /Stage Test Page/.test(t1.title) && /Web browser/i.test(t2.title), detail: `${t1.title} | ${t2.title}` }
  })
  only([t1, t2]) // drop the fresh tab that replaced the one closed above

  await check('favicon and state pushed', async () => {
    await waitFor(() => t2.favicon, 15_000).catch(() => {})
    const w = ctx.getState().tabs.find((t) => t.id === t2.id)
    return { pass: !!(w?.favicon && w.title && w.url), detail: `favicon=${w?.favicon}` }
  })

  await check('user agent has no Electron/Stage token', async () => {
    const ua: string = await t1.wc.executeJavaScript('navigator.userAgent')
    const bad = /Electron|stage-browser|Stage\//i
    return { pass: !bad.test(ua) && !bad.test(ctx.session.getUserAgent()), detail: ua }
  })

  await check('google sign-in: firefox version and host rules', async () => {
    const at = (y: number, m: number, d: number) => /rv:(\d+)/.exec(firefoxUA(Date.UTC(y, m, d)))?.[1]
    const versions = [at(2025, 0, 1), at(2025, 6, 23), at(2026, 10, 21)]
    const hosts: [string, boolean][] = [
      ['https://accounts.google.com/v3/signin/identifier', true],
      ['http://accounts.google.com/', false],
      ['https://accounts.google.com.example.com/', false],
      ['https://myaccount.google.com/', false],
      ['https://mail.google.com/', false],
      ['not a url', false],
    ]
    const wrong = hosts.filter(([url, want]) => isGoogleSignIn(url) !== want).map(([url]) => url)
    const pass = versions.join() === '140,140,157' && !wrong.length
    return { pass, detail: `versions=${versions.join()} wrong=${wrong.join(' ') || 'none'}` }
  })

  // Each case ends somewhere else than it starts. Redirects across the sign-in host used to
  // abort Electron, so reaching the end of the list is itself part of the check. The one check that
  // goes online: what it tests is how Google's own redirects behave.
  await check('google sign-in sees Firefox, other sites see Chrome, across redirects', async () => {
    let sent: Record<string, string> = {}
    ctx.session.webRequest.onSendHeaders({ urls: ['https://accounts.google.com/*'] }, (d) => {
      if (d.resourceType === 'mainFrame') sent = d.requestHeaders
    })
    const visit = async (url: string, endsOnSignIn: boolean) => {
      sent = {}
      let navigated = false
      t1.wc.once('did-navigate', () => (navigated = true))
      t1.wc.loadURL(url).catch(() => {})
      await waitFor(() => navigated && isGoogleSignIn(t1.wc.getURL()) === endsOnSignIn && !t1.wc.isLoading()).catch(() => {
        throw new Error(`${url} stuck at ${t1.wc.getURL()} navigated=${navigated} loading=${t1.wc.isLoading()}`)
      })
      const page: string = await t1.wc.executeJavaScript('navigator.userAgent + "|" + navigator.appVersion')
      return { url: t1.wc.getURL(), page, header: sent['User-Agent'] ?? '', hints: Object.keys(sent).some((k) => /^sec-ch-ua/i.test(k)) }
    }
    try {
      const cases = [
        { name: 'direct', ...(await visit('https://accounts.google.com/ServiceLogin?hl=en', true)) },
        { name: 'redirect in', ...(await visit('https://www.google.com/accounts/ServiceLogin?hl=en', true)) },
        { name: 'redirect out', ...(await visit('https://accounts.google.com/Logout?continue=https://www.google.com/&hl=en', false)) },
        { name: 'elsewhere', ...(await visit(`${pages.origin}/`, false)) },
      ]
      const wrong = cases.filter((c) => {
        const firefox = isGoogleSignIn(c.url)
        if (firefox) return !/Firefox\/.*\|5\.0 \(Macintosh/.test(c.page) || !/Firefox\//.test(c.header) || c.hints
        return /Firefox/.test(c.page) || !/Chrome\//.test(c.page)
      })
      return { pass: !wrong.length, detail: cases.map((c) => `${c.name}: ${new URL(c.url).hostname} ${/Firefox/.test(c.page) ? 'firefox' : 'chrome'}`).join(' | ') }
    } finally {
      ctx.session.webRequest.onSendHeaders(null)
    }
  })

  await check('url resolution cases', async () => {
    const cases: [input: string, want: string][] = [
      ['https://a.com/x', 'https://a.com/x'],
      ['example.com', 'https://example.com'],
      ['example.com/path?q=1', 'https://example.com/path?q=1'],
      ['localhost:3000', 'http://localhost:3000'],
      ['127.0.0.1:8080/a', 'http://127.0.0.1:8080/a'],
      ['localhost', 'http://localhost'],
      ['about:blank', 'about:blank'],
      ['hello world', 'https://www.google.com/search?q=hello%20world'],
      ['stage', 'https://www.google.com/search?q=stage'],
      ['what is 3.5', 'https://www.google.com/search?q=what%20is%203.5'],
      ['zoommtg://x', 'zoommtg://x'],
    ]
    const bad = cases.filter(([i, o]) => resolveInput(i) !== o).map(([i, o]) => `${i} -> ${resolveInput(i)} (want ${o})`)
    return { pass: bad.length === 0, detail: bad.join('; ') }
  })

  await check('cli-args parsing', async () => {
    const a = parseArgs(['electron', '.', '--inspect=1', '--size', '1280x720', 'a.com', '--pin', '--fresh', 'hello world'])
    return { pass: a.pin && a.fresh && a.size?.width === 1280 && a.size.height === 720 && a.urls.join('|') === 'a.com|hello world', detail: JSON.stringify(a) }
  })

  await check('second launch: urls only, never the install path, and quit only when sent', async () => {
    const root = '/opt/lib/node_modules/stage-browser'
    const old = readHandoff(['/x/Electron', '--pin', '--allow-file-access', root, 'a.com', 'hello world'], undefined)
    const sized = readHandoff(['/x/Electron', '--size', '--allow-file-access', root, 'a.com', '800x600'], undefined)
    const dot = readHandoff(['/x/Electron', '.', 'a.com'], null)
    const sent = readHandoff(['/x/Electron', '--quit-running', '.', 'ignored'], { args: { urls: ['b.com', 7, 'x'.repeat(40_000)], size: { width: '1;2', height: 5 }, pin: 'yes', fresh: true }, quit: false })
    const spoofed = readHandoff(['/x/Electron', '.', '--quit-running'], undefined)
    const quit = readHandoff([], { args: { urls: [] }, quit: true })
    const ok = old.args.urls.join('|') === 'a.com|hello world' && old.args.pin && dot.args.urls.join('|') === 'a.com'
    const strict = sent.args.urls.join('|') === 'b.com' && !sent.args.size && !sent.args.pin && sent.args.fresh && !sent.quit && !spoofed.quit && quit.quit
    const moved = sized.args.urls.join('|') === 'a.com' && sized.args.size?.width === 800
    return { pass: ok && strict && moved, detail: JSON.stringify({ old, dot, sized, sent, spoofed }) }
  })

  await check('update versions: releases only, never a downgrade', async () => {
    const valid = ['0.0.1', '10.20.30'].every(isStable)
    const invalid = ['1.2', 'v1.2.3', '01.2.3', '1.2.3-rc.1', '../../x', '1.2.3\n', '1.2.3/..', 1, null].every((v) => !isStable(v))
    const order = isNewer('0.10.0', '0.9.9') && isNewer('1.0.0', '1.0.0-rc.1') && !isNewer('1.0.0', '1.0.0') && !isNewer('0.3.2', '0.4.0') && !isNewer('junk', '0.4.0')
    let refused = 0
    for (const body of ['{"latest":"latest"}', '{"latest":"../1.0.0"}', '[]', 'null', '<html>']) {
      try {
        parseLatest(Buffer.from(body))
      } catch {
        refused++
      }
    }
    const capped = await readCapped(new Response('x'.repeat(5000)), 4096).then(() => false, () => true)
    return { pass: valid && invalid && order && refused === 5 && capped, detail: `valid=${valid} invalid=${invalid} order=${order} refused=${refused}/5 capped=${capped}` }
  })

  await check('update news: second sighting an hour later, withdrawn releases disappear', async () => {
    const t = 1_800_000_000_000
    const h = CONFIRM_AFTER_MS
    const none: CheckState = { latest: null, latestAt: 0, announced: null, attemptedAt: 0, attemptFailed: false, updateFailed: false }
    const first = afterSighting(none, '0.5.0', '0.4.0', t, false)
    const early = afterSighting(first, '0.5.0', '0.4.0', t + h - 1, false)
    const second = afterSighting(first, '0.5.0', '0.4.0', t + h, false)
    const byHand = afterSighting(none, '0.5.0', '0.4.0', t, true)
    const newer = afterSighting(second, '0.6.0', '0.4.0', t + 2 * h, false)
    const pulled = afterSighting(second, '0.4.0', '0.4.0', t + 2 * h, false)
    const shown = [first, early, second, byHand, newer, pulled].map((x) => availableVersion(x, '0.4.0') ?? '-').join(' ')
    const due = !isDue(first, '0.4.0', t + h - 1) && isDue(first, '0.4.0', t + h) && !isDue(second, '0.4.0', t + h + h) && isDue(second, '0.4.0', t + h + 24 * h)
    return { pass: shown === '- - 0.5.0 0.5.0 0.5.0 -' && due, detail: `shown=${shown} due=${due}` }
  })

  await check('update install kinds: only npx, staged and own global copies install themselves; locked ones get sudo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'stage-kinds-'))
    const userData = join(base, 'profile')
    const copy = (...at: string[]) => {
      const root = join(base, ...at)
      mkdirSync(join(root, 'dist', 'bin'), { recursive: true })
      writeFileSync(launcherOf(root), '')
      return root
    }
    const global = copy('prefix', 'lib', 'node_modules', NAME)
    mkdirSync(join(base, 'prefix', 'bin'))
    symlinkSync(launcherOf(global), join(base, 'prefix', 'bin', 'stage'))
    const system = copy('locked', 'lib', 'node_modules', NAME)
    mkdirSync(join(base, 'locked', 'bin'))
    symlinkSync(launcherOf(system), join(base, 'locked', 'bin', 'stage'))
    const locked = [dirname(system), system]
    for (const dir of locked) chmodSync(dir, 0o555)
    const cases: [root: string, want: InstallKind][] = [
      [copy('checkout'), 'dev'],
      [copy('.npm', '_npx', 'bad26ad5956fda27', 'node_modules', NAME), 'npx'],
      [global, 'global'],
      [system, 'system'],
      [copy('other', 'lib', 'node_modules', NAME), 'manual'],
      [copy('project', 'node_modules', NAME), 'manual'],
      [copy('.volta', 'tools', 'lib', 'node_modules', NAME), 'manual'],
      [copy('profile', 'Updates', '0.5.0'), 'staged'],
    ]
    mkdirSync(updatesDir(userData), { recursive: true })
    const got = cases.map(([root]) => detectInstall(root, userData))
    for (const dir of locked) chmodSync(dir, 0o755)
    rmSync(base, { recursive: true, force: true })
    const bad = cases.flatMap(([root, want], i) => (got[i]?.kind === want ? [] : [`${root} -> ${got[i]?.kind} (want ${want})`]))
    const leak = got.some((i) => i.command.includes(base))
    const sudo = got[cases.findIndex(([root]) => root === system)]?.command.startsWith('sudo npm i -g ')
    return { pass: !bad.length && !leak && !!sudo, detail: `${bad.join('; ')} pathInCommand=${leak} sudo=${sudo}` }
  })

  await check('update lock: a live holder refuses, a pid reused since the lock is taken over', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'stage-lock-'))
    const file = join(updatesDir(userData), '.lock')
    const locks = (): boolean => {
      try {
        lockUpdates(userData)
        return true
      } catch {
        return false
      }
    }
    // A process started now, holding a lock written an hour ago: the pid that wrote it is gone.
    const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    mkdirSync(updatesDir(userData), { recursive: true })
    writeFileSync(file, String(other.pid))
    const hourAgo = new Date(Date.now() - 3600_000)
    utimesSync(file, hourAgo, hourAgo)
    const reused = locks()
    const owner = readFileSync(file, 'utf8')
    // Now this process holds it, and has since before the lock was written.
    const held = locks()
    other.kill()
    rmSync(userData, { recursive: true, force: true })
    return { pass: reused && owner === String(process.pid) && !held, detail: `reusedTaken=${reused} owner=${owner === String(process.pid) ? 'self' : owner} liveRefused=${!held}` }
  })

  await check('update packages: unsigned, linked, misnamed and incomplete ones are refused', async () => {
    const base = mkdtempSync(join(tmpdir(), 'stage-unpack-'))
    const accepts = (name: string, pkg: object, link?: string): boolean => {
      const src = join(base, name, 'package')
      const dest = join(base, name, 'dest')
      mkdirSync(join(src, 'dist', 'bin'), { recursive: true })
      mkdirSync(dest)
      writeFileSync(launcherOf(src), '')
      writeFileSync(join(src, 'package.json'), JSON.stringify(pkg))
      if (link) symlinkSync(link, join(src, 'escape'))
      const made = join(base, name, 'made.tgz')
      execFileSync('/usr/bin/tar', ['-czf', made, '-C', join(base, name), 'package'])
      try {
        unpack(readFileSync(made), join(base, name, 'received.tgz'), dest, '9.9.9')
        return true
      } catch {
        return false
      }
    }
    const good = accepts('good', { name: NAME, version: '9.9.9' })
    const bad = [accepts('link', { name: NAME, version: '9.9.9' }, '/etc/hosts'), accepts('name', { name: 'other', version: '9.9.9' }), accepts('version', { name: NAME, version: '9.9.8' }), accepts('dependency', { name: NAME, version: '9.9.9', dependencies: { missing: '1.0.0' } })]
    rmSync(base, { recursive: true, force: true })
    let unsigned = 0
    for (const attestations of [null, {}, { attestations: [] }, { attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: {} }] }]) {
      try {
        verifyProvenance(attestations, Buffer.alloc(1), '9.9.9', {} as Parameters<typeof verifyProvenance>[3])
      } catch {
        unsigned++
      }
    }
    return { pass: good && !bad.includes(true) && unsigned === 4, detail: `good=${good} bad=${bad} unsigned=${unsigned}/4` }
  })

  await check('update popover: protected, focused, out of reach of pages', async () => {
    const page: string = await t1.wc.executeJavaScript('typeof window.stage')
    await ui.executeJavaScript('window.stage.openUpdate()')
    await waitFor(() => ctx.overlay?.type === 'update', 3000)
    const open: { shown: boolean; focus: string } = await waitFor(
      () => ui.executeJavaScript("document.querySelector('#update').hidden ? null : { shown: document.querySelector('#update-panel').getClientRects().length > 0, focus: document.activeElement.id }"),
      3000,
    )
    const protectedUi = uiWin.isContentProtected()
    await ui.executeJavaScript('window.stage.installUpdate()') // a source checkout never installs
    await sleep(200)
    const { status, canInstall } = ctx.getState().update
    await ui.executeJavaScript('window.stage.closeOverlay()')
    await waitFor(() => ctx.overlay === null, 3000)
    const pass = page === 'undefined' && open.shown && open.focus === 'update-panel' && protectedUi && status === 'idle' && !canInstall
    return { pass, detail: JSON.stringify({ page, ...open, protectedUi, status, canInstall }) }
  })

  await check('update check: asks npm by hand and reports', async () => {
    await ctx.updates.checkByHand()
    const { status, available, message } = ctx.getState().update
    ctx.reveal.closeOverlay()
    return { pass: status === 'current' || (status === 'idle' && !!available), detail: JSON.stringify({ status, available, message }) }
  })

  await check('activate / close / reopen closed tab', async () => {
    tabs.activate(t1.id)
    const ok1 = ctx.getState().activeTabId === t1.id && t1.view.getVisible() && !t2.view.getVisible()
    const url2 = t2.url
    tabs.close(t2.id)
    const ok2 = tabs.list.length === 1
    tabs.reopenClosed()
    await sleep(200)
    const reopened = tabs.list.find((x) => x.id !== t1.id)
    if (!reopened) return { pass: false, detail: 'nothing reopened' }
    t2 = reopened
    const ok3 = tabs.list.length === 2 && tabs.activeId === t2.id
    await waitFor(() => loaded(t2))
    return { pass: ok1 && ok2 && ok3 && t2.url === url2, detail: `visibleOnlyActive=${ok1} closed=${ok2} reopened=${ok3} url=${t2.url}` }
  })

  await check('a tab the page opened stays open when the tab that opened it closes', async () => {
    const opener = tabs.create({ url: `${pages.origin}/wiki/Google_Chrome`, activate: true })
    await waitFor(() => loaded(opener))
    const known = new Set(tabs.list)
    await opener.wc.executeJavaScript(`window.open(${JSON.stringify(`${pages.origin}/wiki/Web_browser`)}), 1`, true)
    const child = await waitFor(() => tabs.list.find((t) => !known.has(t)))
    await waitFor(() => loaded(child))
    tabs.close(opener.id)
    await sleep(500)
    const kept = tabs.list.includes(child) && !child.wc.isDestroyed()
    if (kept) tabs.close(child.id)
    tabs.activate(t1.id)
    return { pass: kept, detail: `childKept=${kept}` }
  })

  await check('closing the last tab leaves a new-tab page', async () => {
    const t = tabs.create({ url: 'about:blank' })
    only([t])
    await sleep(100)
    const single = tabs.list.length === 1
    tabs.close(t.id)
    await sleep(300)
    const newTab = tabs.list.length === 1 && !!tabs.list[0]?.newTab
    const placeholder = tabs.list[0]
    openWorkingSet()
    if (placeholder) tabs.close(placeholder.id)
    await waitFor(() => loaded(t1) && loaded(t2))
    tabs.activate(t1.id)
    return { pass: single && newTab, detail: `single=${single} newtab=${newTab}` }
  })

  await check("suggest('wiki') returns open tab + history", async () => {
    const t3 = tabs.create({ url: `${pages.origin}/wiki/Google_Chrome`, activate: false })
    await waitFor(() => loaded(t3))
    tabs.close(t3.id)
    const s = suggest(tabs.list, 'wiki')
    const okTab = s.some((x) => x.kind === 'tab' && x.tabId === t2.id)
    const okHist = s.some((x) => x.kind === 'history' && /Google_Chrome/.test(x.url))
    return { pass: s[0]?.kind === 'search' && okTab && okHist && s.length <= 8, detail: JSON.stringify(s.map((x) => [x.kind, x.url])) }
  })

  await check('suggest: url and search first items', async () => {
    const a = suggest(tabs.list, 'example.org')[0]
    const b = suggest(tabs.list, 'two words')[0]
    return { pass: a?.kind === 'url' && a.url === 'https://example.org' && b?.kind === 'search', detail: `${a?.kind} ${b?.kind}` }
  })

  const shot = async (name: string): Promise<{ page: Size; ui: Size }> => {
    const page = await activeTab().wc.capturePage()
    const bar = await ui.capturePage()
    save(`${name.replace('composite', 'page')}.png`, page.toPNG())
    save(`${name.replace('composite', 'ui')}.png`, bar.toPNG())
    save(`${name}.png`, Buffer.from(await composite([page, bar]), 'base64'))
    return { page: page.getSize(), ui: bar.getSize() }
  }

  await check('reveal bar: state pushed visible, UI window shown over the strip, composite captured', async () => {
    reveal.setHover(true) // the real cursor is elsewhere; keep the poller from hiding the bar
    try {
      reveal.show()
      await sleep(1200)
      const sizes = await shot('bar-composite')
      const over = overContent(72)
      return { pass: ctx.bar.visible && over && sizes.ui.height > 0, detail: JSON.stringify({ sizes, ui: uiWin.getBounds(), content: win.getContentBounds() }) }
    } finally {
      reveal.setHover(false) // a failed capture must not leave the bar pinned for later checks
    }
  })

  await check('UI window follows the page window when it moves', async () => {
    reveal.setHover(true)
    reveal.show()
    const [x = 0, y = 0] = win.getPosition()
    win.setPosition(x + 40, y + 30)
    await sleep(100)
    const moved = overContent(72)
    win.setPosition(x, y)
    await sleep(100)
    const back = overContent(72)
    reveal.setHover(false)
    return { pass: moved && back, detail: JSON.stringify({ moved, back, ui: uiWin.getBounds(), content: win.getContentBounds() }) }
  })

  await check('omnibox overlay: UI window covers the content area and takes focus, composite captured', async () => {
    reveal.openOverlay('new', '')
    await sleep(800)
    await ui
      .executeJavaScript(`(() => { const i = document.querySelector('input'); if (i) { i.focus(); i.value = 'wiki'; i.dispatchEvent(new Event('input', { bubbles: true })) } return !!i })()`)
      .catch(() => {})
    await sleep(900)
    const [, h = 0] = win.getContentSize()
    const full = overContent(h)
    const focusable = uiWin.isFocusable()
    const sizes = await shot('omnibox-composite')
    reveal.closeOverlay()
    const released = !uiWin.isFocusable()
    return { pass: full && focusable && released && !ctx.overlay, detail: JSON.stringify({ full, focusable, released, sizes }) }
  })

  await check('pin: tab view still fills the content area, UI window is the 52px strip over it', async () => {
    reveal.setPinned(true)
    await sleep(100)
    const [cw = 0, ch = 0] = win.getContentSize()
    const fills = sameRect(activeTab().view.getBounds(), { x: 0, y: 0, width: cw, height: ch })
    const strip = overContent(52)
    reveal.setPinned(false)
    const unpinned = sameRect(activeTab().view.getBounds(), { x: 0, y: 0, width: cw, height: ch })
    return { pass: fills && strip && unpinned, detail: JSON.stringify({ fills, strip, unpinned, view: activeTab().view.getBounds() }) }
  })

  await check('hide: state false, UI window hidden after timeout', async () => {
    reveal.hide()
    const stateFalse = !ctx.bar.visible
    await sleep(500)
    return { pass: stateFalse && !uiWin.isVisible(), detail: `uiVisible=${uiWin.isVisible()}` }
  })

  await check('minimize hides the UI window; restore brings it back', async () => {
    reveal.setPinned(true)
    await sleep(100)
    const before = overContent(52)
    const minimized = once(win, 'minimize')
    win.minimize()
    await minimized
    await sleep(200)
    const hiddenWhileMin = win.isMinimized() && !uiWin.isVisible()
    const restored = once(win, 'restore')
    win.restore()
    await restored
    await sleep(300)
    const after = overContent(52)
    reveal.setPinned(false)
    reveal.hide()
    return { pass: before && hiddenWhileMin && after, detail: JSON.stringify({ before, hiddenWhileMin, after }) }
  })

  await check('full screen: the UI window covers the strip of the full-screen window; leaving restores it', async () => {
    reveal.setPinned(true)
    await sleep(100)
    const entered = once(win, 'enter-full-screen', 5000)
    win.setFullScreen(true)
    await entered
    await sleep(500)
    const inFull = win.isFullScreen() && overContent(52) && ctx.getState().fullscreen
    const left = once(win, 'leave-full-screen', 5000)
    win.setFullScreen(false)
    await left
    await sleep(500)
    const out = !win.isFullScreen() && overContent(52)
    reveal.setPinned(false)
    reveal.hide()
    return { pass: inFull && out, detail: JSON.stringify({ inFull, out, ui: uiWin.getBounds(), content: win.getContentBounds() }) }
  })

  await check('floating bar has room for its shadow; clicks under the strip reach the page', async () => {
    const page =
      'data:text/html,' +
      encodeURIComponent('<body style="margin:0"><button style="position:absolute;left:300px;top:55px;width:240px;height:14px" onclick="window.clicked=(window.clicked||0)+1">x</button></body>')
    reveal.closeOverlay()
    reveal.setPinned(false)
    const tab = tabs.create({ url: page, activate: true })
    await waitFor(() => !tab.loading && tab.url.startsWith('data:'))
    reveal.show()
    await sleep(400)
    const floatH = uiWin.getBounds().height
    for (const type of ['mouseDown', 'mouseUp'] as const) ui.sendInputEvent({ type, x: 420, y: 62, button: 'left', clickCount: 1 })
    const clicked = await waitFor((): Promise<number> => tab.wc.executeJavaScript('window.clicked || 0'), 3000).catch(() => 0)
    const hidden = !ctx.bar.visible && !uiWin.isVisible()
    reveal.setPinned(true)
    await sleep(100)
    const pinnedH = uiWin.getBounds().height
    reveal.setPinned(false)
    reveal.hide()
    tabs.close(tab.id)
    return { pass: floatH === 72 && clicked === 1 && hidden && pinnedH === 52, detail: JSON.stringify({ floatH, clicked, hidden, pinnedH }) }
  })

  // The teleprompter and the sidebars read the real cursor, so their checks stand in a fake one.
  const realCursor = screen.getCursorScreenPoint.bind(screen)
  const cursorAt = (p: { x: number; y: number } | null) => {
    screen.getCursorScreenPoint = p ? () => p : realCursor
  }

  await check('dragging the bar moves the page window with the cursor, and the mouse-up stops it', async () => {
    const page = ctx.win
    const [x0 = 0, y0 = 0] = page.getPosition()
    const c = page.getContentBounds()
    const from = { x: c.x + 200, y: c.y + 300 }
    const at = (dx: number, dy: number) => {
      const [x, y] = page.getPosition()
      return x === x0 + dx && y === y0 + dy
    }
    try {
      cursorAt(from)
      ctx.drag.start()
      const active = ctx.drag.active
      cursorAt({ x: from.x + 40, y: from.y + 20 })
      const moved = await waitFor(() => at(40, 20), 2000).catch(() => false)
      ctx.drag.end()
      cursorAt({ x: from.x + 120, y: from.y + 60 })
      await sleep(100)
      const stopped = at(40, 20) && !ctx.drag.active
      return { pass: active && moved && stopped, detail: JSON.stringify({ x0, y0, active, moved, stopped, after: page.getPosition() }) }
    } finally {
      ctx.drag.end()
      cursorAt(null)
      page.setPosition(x0, y0)
    }
  })

  // --- Teleprompter. ---
  const prompter = ctx.prompter
  const pWin = prompter.win
  const pPage = prompter.notes.webContents
  const menuItem = (label: string) =>
    (Menu.getApplicationMenu()?.items ?? []).flatMap((m) => m.submenu?.items ?? []).find((i) => i.label === label)
  const inPrompter = <T>(js: string): Promise<T> => pPage.executeJavaScript(js)
  // On-screen windows of this process, front to back, from the window server.
  const windowList = (): { bounds: Rectangle; sharing: number }[] => {
    const js = "ObjC.import('CoreGraphics'); JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))))"
    const all = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js], { encoding: 'utf8' })) as Record<string, unknown>[]
    return all
      .filter((w) => w.kCGWindowOwnerPID === process.pid && w.kCGWindowLayer === 0)
      .map((w) => {
        const b = w.kCGWindowBounds as Record<string, number>
        return { bounds: { x: b.X ?? 0, y: b.Y ?? 0, width: b.Width ?? 0, height: b.Height ?? 0 }, sharing: Number(w.kCGWindowSharingState) }
      })
  }
  const listed = (list: ReturnType<typeof windowList>, w: BaseWindow) => list.findIndex((x) => sameRect(x.bounds, w.getBounds()))

  await check('teleprompter: protected child window, hidden at launch, takes no clicks or focus', async () => {
    const child = win.getChildWindows().some((w) => w.id === pWin.id) && pWin.getParentWindow()?.id === win.id
    const item = menuItem('Show Teleprompter')
    const ok = child && pWin.isContentProtected() && !pWin.isFocusable() && !pWin.isVisible() && !prompter.shown && item?.accelerator === 'CmdOrCtrl+Shift+P' && item.checked === false
    const next = menuItem('Next Note')
    return { pass: ok && next?.enabled === false, detail: JSON.stringify({ child, protected: pWin.isContentProtected(), focusable: pWin.isFocusable(), visible: pWin.isVisible(), accelerator: item?.accelerator, nextEnabled: next?.enabled }) }
  })

  await check('teleprompter: the shortcut shows it top centre in the content area, under the tab bar, left out of shares', async () => {
    reveal.setHover(true)
    try {
      tabs.activate(t1.id)
      reveal.show()
      await waitFor(() => uiWin.isVisible())
      menuItem('Show Teleprompter')?.click()
      await waitFor(() => pWin.isVisible() && !pPage.isLoading())
      await sleep(400)
      const c = win.getContentBounds()
      const b = pWin.getBounds()
      const centred = Math.abs(b.x + b.width / 2 - (c.x + c.width / 2)) <= 1 && b.y === c.y + 16
      const inside = b.x >= c.x && b.y >= c.y && b.x + b.width <= c.x + c.width && b.y + b.height <= c.y + c.height
      const list = windowList()
      const [iUi, iP, iPage] = [listed(list, uiWin), listed(list, pWin), listed(list, win)]
      const stacked = iUi >= 0 && iP > iUi && (iPage < 0 || iPage > iP)
      const hiddenFromShares = list[iP]?.sharing === 0
      const focus = BaseWindow.getFocusedWindow()?.id !== pWin.id
      const menu = menuItem('Show Teleprompter')?.checked === true && menuItem('Next Note')?.enabled === true
      return {
        pass: prompter.shown && centred && inside && stacked && hiddenFromShares && focus && menu,
        detail: JSON.stringify({ b, c, order: { ui: iUi, prompter: iP, page: iPage }, sharing: list[iP]?.sharing, focus, menu }),
      }
    } finally {
      reveal.setHover(false)
    }
  })

  const NOTES = ['Open with the customer story', `The numbers\n${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')}`, 'Close and take questions']
  const noteShown = () => inPrompter<{ note: string; counter: string; scroll: number }>("({ note: document.getElementById('note').textContent, counter: document.getElementById('counter').textContent, scroll: document.getElementById('note').scrollTop })")

  await check('teleprompter notes: a new profile starts with notes on how to use it, on a backdrop with round corners', async () => {
    const tour = PROMPTER_WELCOME.split('\n---\n')
    let alpha = { corner: -1, middle: -1 }
    const first = await waitFor(async () => {
      const n = await noteShown()
      return n.counter === `1 / ${tour.length}` && n
    }, 3000).catch(() => null)
    if (first) {
      const c = win.getContentBounds()
      const b = pWin.getBounds()
      const page = await activeTab().wc.capturePage()
      const own = await pPage.capturePage()
      // A square backdrop shows here as an opaque corner pixel.
      const size = own.getSize()
      const bmp = own.toBitmap()
      const scale = Math.sqrt(bmp.length / 4 / (size.width * size.height))
      const at = (x: number, y: number) => bmp[(Math.round(y * scale) * Math.round(size.width * scale) + Math.round(x * scale)) * 4 + 3] ?? -1
      alpha = { corner: at(1, 1), middle: at(size.width / 2, size.height - 4) }
      save('prompter-welcome.png', Buffer.from(await composite([page, own], [{ x: 0, y: 0 }, { x: b.x - c.x, y: b.y - c.y }], c.width), 'base64'))
    }
    const ok = prompter.state().notes === PROMPTER_WELCOME && tour.length >= 5 && first?.note === tour[0] && alpha.corner === 0 && alpha.middle > 0
    return { pass: ok, detail: JSON.stringify({ notes: tour.length, alpha, first }) }
  })

  await check('show in screenshots: View menu toggle, no shortcut, lets shares see the bar and the teleprompter; off again hides them', async () => {
    const item = () => menuItem('Show Stage UI in Screenshots')
    const before = { checked: item()?.checked, accelerator: item()?.accelerator ?? null, ui: uiWin.isContentProtected(), prompter: pWin.isContentProtected() }
    item()?.click()
    await sleep(300)
    const list = windowList()
    const on = { checked: item()?.checked, ui: uiWin.isContentProtected(), prompter: pWin.isContentProtected(), sharing: list[listed(list, pWin)]?.sharing }
    item()?.click()
    await sleep(300)
    const list2 = windowList()
    const off = { checked: item()?.checked, ui: uiWin.isContentProtected(), prompter: pWin.isContentProtected(), sharing: list2[listed(list2, pWin)]?.sharing }
    const ok =
      before.checked === false && before.accelerator === null && before.ui && before.prompter &&
      on.checked === true && !on.ui && !on.prompter && on.sharing !== 0 && on.sharing !== undefined &&
      off.checked === false && off.ui && off.prompter && off.sharing === 0
    return { pass: ok, detail: JSON.stringify({ before, on, off }) }
  })

  // The Edit button's centre, in the teleprompter's own coordinates.
  const editButton = () => ({ x: pWin.getBounds().width - PROMPTER_EDIT.inset - PROMPTER_EDIT.width / 2, y: PROMPTER_EDIT.inset + PROMPTER_EDIT.height / 2 })
  const hovered = () => inPrompter<boolean>("document.body.classList.contains('hover')")
  // A capture of the page with the teleprompter's own page over it, `dy` down from its top.
  const capturePrompter = async (name: string, under: NativeImage[] = [], dy = 0) => {
    const c = win.getContentBounds()
    const b = pWin.getBounds()
    const page = await activeTab().wc.capturePage()
    const at = { x: b.x - c.x, y: b.y - c.y }
    const layers = [page, ...under, await pPage.capturePage()]
    const offsets = [{ x: 0, y: 0 }, ...under.map(() => at), { x: at.x, y: at.y + dy }]
    save(name, Buffer.from(await composite(layers, offsets, c.width), 'base64'))
  }

  await check('teleprompter: pointing at it shows the Edit button, and only the button takes clicks', async () => {
    const ignored: boolean[] = []
    const real = pWin.setIgnoreMouseEvents.bind(pWin)
    pWin.setIgnoreMouseEvents = (ignore, options) => {
      ignored.push(ignore)
      real(ignore, options)
    }
    try {
      const b = pWin.getBounds()
      const away = { x: b.x + b.width + 20, y: b.y + b.height + 20 }
      cursorAt(away)
      const clear = await waitFor(async () => !(await hovered()), 2000).catch(() => false)
      cursorAt({ x: b.x + 60, y: b.y + b.height - 30 })
      const shown = await waitFor(hovered, 2000).catch(() => false)
      await sleep(150)
      const overNote = ignored.length === 0
      await sleep(250) // the fade
      await capturePrompter('prompter-hover.png')
      const btn = editButton()
      cursorAt({ x: b.x + btn.x, y: b.y + btn.y })
      const takes = await waitFor(() => ignored.at(-1) === false, 2000).catch(() => false)
      cursorAt(away)
      const gone = await waitFor(async () => ignored.at(-1) === true && !(await hovered()), 2000).catch(() => false)
      const ok = clear && shown && overNote && takes && gone && !pWin.isFocusable() && !prompter.state().editing
      return { pass: ok, detail: JSON.stringify({ clear, shown, overNote, takes, gone, ignored }) }
    } finally {
      pWin.setIgnoreMouseEvents = real
      cursorAt(null)
    }
  })

  // Drags a control of the teleprompter's while presenting, from `from` (in its own coordinates) by 60 × 30.
  const dragWhilePresenting = async (from: { x: number; y: number }, expect: (b: Rectangle) => Rectangle, modifiers: 'alt'[] = []) => {
    const ignored: boolean[] = []
    const real = pWin.setIgnoreMouseEvents.bind(pWin)
    pWin.setIgnoreMouseEvents = (ignore, options) => {
      ignored.push(ignore)
      real(ignore, options)
    }
    const r0 = prompter.bounds()
    try {
      const b = pWin.getBounds()
      const want = expect(b)
      const same = (r: Rectangle) => sameRect(r, want)
      cursorAt({ x: b.x + from.x, y: b.y + from.y })
      const takes = await waitFor(async () => ignored.at(-1) === false && (await hovered()), 2000).catch(() => false)
      const at = { x: Math.round(from.x), y: Math.round(from.y), button: 'left' as const, clickCount: 1, modifiers }
      pPage.sendInputEvent({ type: 'mouseDown', ...at })
      await sleep(150) // main takes the drag's starting point when the page's message arrives
      // The pointer runs ahead of the window; the window keeps the mouse until the mouse-up.
      cursorAt({ x: b.x + from.x + 60, y: b.y + from.y + 30 })
      const done = await waitFor(() => same(pWin.getBounds()), 2000).catch(() => false)
      const held = ignored.at(-1) === false
      pPage.sendInputEvent({ type: 'mouseUp', ...at })
      await sleep(100)
      cursorAt({ x: b.x + from.x + 200, y: b.y + from.y + 30 })
      await sleep(100)
      const stopped = same(pWin.getBounds())
      cursorAt({ x: b.x + b.width + 300, y: b.y + b.height + 300 })
      const released = await waitFor(() => ignored.at(-1) === true, 2000).catch(() => false)
      const ok = takes && done && held && stopped && released && !pWin.isFocusable() && !prompter.state().editing
      return { pass: ok, detail: JSON.stringify({ takes, done, held, stopped, released, ignored, b, want, after: pWin.getBounds() }) }
    } finally {
      pWin.setIgnoreMouseEvents = real
      cursorAt(null)
      prompter.setBounds(r0)
    }
  }

  await check('teleprompter: dragging the corner grip resizes it while presenting, without focusing it', () => {
    const { width, height } = pWin.getBounds()
    return dragWhilePresenting({ x: width - PROMPTER_GRIP / 2, y: height - PROMPTER_GRIP / 2 }, (b) => ({ ...b, width: b.width + 60, height: b.height + 30 }))
  })

  await check('teleprompter: Option while dragging the corner grip resizes it about its centre while presenting', async () => {
    // It stays inside the window, so leave it room to grow upwards.
    const r = prompter.bounds()
    prompter.setBounds({ ...r, y: r.y + 60 })
    try {
      const { width, height } = pWin.getBounds()
      const grip = { x: width - PROMPTER_GRIP / 2, y: height - PROMPTER_GRIP / 2 }
      return await dragWhilePresenting(grip, (b) => ({ x: b.x - 60, y: b.y - 30, width: b.width + 120, height: b.height + 60 }), ['alt'])
    } finally {
      prompter.setBounds(r)
    }
  })

  await check('teleprompter: dragging the handle at the middle of the bottom moves it while presenting, without focusing it', () => {
    const { width, height } = pWin.getBounds()
    return dragWhilePresenting({ x: width / 2, y: height - PROMPTER_MOVE.inset - PROMPTER_MOVE.height / 2 }, (b) => ({ ...b, x: b.x + 60, y: b.y + 30 }))
  })

  await check('teleprompter: while presenting, the page is told which control the pointer is over', async () => {
    try {
      const b = pWin.getBounds()
      const control = () => inPrompter<string | null>('document.body.dataset.control ?? null')
      const btn = editButton()
      const spots: [string | null, { x: number; y: number }][] = [
        ['edit', btn],
        ['resize', { x: b.width - PROMPTER_GRIP / 2, y: b.height - PROMPTER_GRIP / 2 }],
        ['move', { x: b.width / 2, y: b.height - PROMPTER_MOVE.inset - PROMPTER_MOVE.height / 2 }],
        [null, { x: 60, y: b.height / 2 }],
      ]
      const seen: Record<string, string | null> = {}
      for (const [want, p] of spots) {
        cursorAt({ x: b.x + p.x, y: b.y + p.y })
        await waitFor(async () => (await control()) === want && (await hovered()), 2000).catch(() => false)
        seen[want ?? 'note'] = await control()
      }
      cursorAt({ x: b.x + b.width + 300, y: b.y + b.height + 300 })
      const cleared = await waitFor(async () => (await control()) === null && !(await hovered()), 2000).catch(() => false)
      const ok = seen.edit === 'edit' && seen.resize === 'resize' && seen.move === 'move' && seen.note === null && cleared && !prompter.state().editing
      return { pass: ok, detail: JSON.stringify({ seen, cleared }) }
    } finally {
      cursorAt(null)
    }
  })

  await check('teleprompter notes: the Edit button opens a normal window with a bar along the bottom; Done hands focus back, notes split at ---', async () => {
    const b = pWin.getBounds()
    const btn = editButton()
    cursorAt({ x: b.x + btn.x, y: b.y + btn.y })
    try {
      await waitFor(hovered, 2000)
      const click = { x: Math.round(btn.x), y: Math.round(btn.y), button: 'left' as const, clickCount: 1 }
      pPage.sendInputEvent({ type: 'mouseDown', ...click })
      pPage.sendInputEvent({ type: 'mouseUp', ...click })
      await waitFor(() => pWin.isFocusable() && prompter.state().editing, 3000)
    } finally {
      cursorAt(null)
    }
    const layout = await waitFor(
      () =>
        inPrompter<{ editor: number; bar: number; bottom: number } | false>(
          "(() => { const e = document.getElementById('editor'), b = document.getElementById('bar'); return !e.hidden && !b.hidden && document.activeElement === e && { editor: e.getBoundingClientRect().height, bar: b.getBoundingClientRect().height, bottom: innerHeight - b.getBoundingClientRect().bottom } })()",
        ),
      3000,
    ).catch(() => false)
    const atBottom = typeof layout === 'object' && layout.bar === PROMPTER_BAR && layout.bottom === 0 && layout.editor > 0
    const text = `${NOTES[0]}\n---\n${NOTES[1]}\n  ---  \n\n---\n${NOTES[2]}\n`
    await inPrompter(`(() => { const e = document.getElementById('editor'); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input')); e.setSelectionRange(0, 0); e.scrollTop = 0 })()`)
    await sleep(200)
    await capturePrompter('prompter-edit.png')
    await inPrompter("document.getElementById('done').click()")
    await waitFor(() => !prompter.state().editing && prompter.state().notes === text, 3000)
    await sleep(200)
    const first = await noteShown()
    const back = !pWin.isFocusable()
    return { pass: atBottom && back && first.note === NOTES[0] && first.counter === '1 / 3', detail: JSON.stringify({ layout, back, first }) }
  })

  await check('teleprompter notes: Next scrolls a long note before moving on, Previous goes back', async () => {
    const seen: string[] = []
    menuItem('Next Note')?.click()
    await sleep(100)
    const second = await noteShown()
    seen.push(second.counter)
    prompter.step(1)
    await sleep(700) // the scroll is animated
    const scrolled = await noteShown()
    seen.push(scrolled.counter)
    for (let i = 0; i < 12 && (await noteShown()).counter !== '3 / 3'; i++) {
      prompter.step(1)
      await sleep(700)
    }
    const third = await noteShown()
    prompter.step(1) // past the last note: stays
    await sleep(100)
    const still = await noteShown()
    menuItem('Previous Note')?.click()
    await sleep(100)
    const prev = await noteShown()
    const ok = second.note.startsWith('The numbers') && second.counter === '2 / 3' && scrolled.counter === '2 / 3' && scrolled.scroll > 0 && third.note === NOTES[2] && still.counter === '3 / 3' && prev.counter === '2 / 3'
    return { pass: ok, detail: JSON.stringify({ seen, scroll: scrolled.scroll, third: third.counter, still: still.counter, prev: prev.counter }) }
  })

  await check('teleprompter: ← and → on the page move it, except in a text field or with a modifier', async () => {
    const back = activeTab()
    const t = tabs.create({ url: `${pages.origin}/form`, activate: true })
    try {
      await waitFor(() => !t.wc.isLoading() && t.wc.getURL().endsWith('/form'), 5000)
      win.focus()
      t.wc.focus()
      const press = async (keyCode: string, modifiers: Electron.KeyboardInputEvent['modifiers'] = []) => {
        t.wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
        t.wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
        await sleep(150)
      }
      const pageKeys = () => t.wc.executeJavaScript('window.keys.join()') as Promise<string>
      const field = (js: string) => t.wc.executeJavaScript(`(() => { const f = document.getElementById('field'); ${js} })()`)
      await press('Left')
      const left = (await noteShown()).counter
      await press('Right')
      const right = (await noteShown()).counter
      const taken = await pageKeys()
      await press('Right', ['shift'])
      const shifted = await pageKeys()
      await field('f.focus(); f.setSelectionRange(3, 3)')
      const typing = await waitFor(() => tabs.typing(t), 3000).catch(() => false)
      await press('Left')
      const caret = await field('return f.selectionStart')
      const inField = (await noteShown()).counter
      await field('f.blur()')
      const done = await waitFor(() => !tabs.typing(t), 3000).catch(() => false)
      await press('Left')
      const afterBlur = (await noteShown()).counter
      await press('Right')
      const ok = left === '1 / 3' && right === '2 / 3' && taken === '' && shifted === 'ArrowRight' && typing && caret === 2 && inField === '2 / 3' && done && afterBlur === '1 / 3'
      // A field's focus events fire only while Stage is the active app; `active` says whether it was.
      return { pass: ok, detail: JSON.stringify({ left, right, taken, shifted, typing, caret, inField, done, afterBlur, keys: await pageKeys(), active: win.isFocused() }) }
    } finally {
      tabs.close(t.id)
      tabs.activate(back.id)
    }
  })

  await check('teleprompter: notes page composite captured', async () => {
    await inPrompter("document.getElementById('note').scrollTop = 0")
    reveal.setHover(true)
    try {
      reveal.show()
      await sleep(500)
      const page = await activeTab().wc.capturePage()
      const bar = await ui.capturePage()
      const own = await pPage.capturePage()
      const c = win.getContentBounds()
      const b = pWin.getBounds()
      save('prompter-notes.png', own.toPNG())
      save('prompter-composite.png', Buffer.from(await composite([page, own, bar], [{ x: 0, y: 0 }, { x: b.x - c.x, y: b.y - c.y }, { x: 0, y: 0 }], c.width), 'base64'))
      return { pass: own.getSize().width > 0, detail: JSON.stringify(own.getSize()) }
    } finally {
      reveal.setHover(false)
    }
  })

  await check('teleprompter: opacity, text size and addresses are checked in the main process', async () => {
    const was = prompter.state().opacity
    prompter.setOpacity(5)
    const hi = prompter.state().opacity
    prompter.setOpacity(-1)
    const lo = prompter.state().opacity
    prompter.setOpacity(Number.NaN)
    const nan = prompter.state().opacity
    prompter.setOpacity(was)
    await inPrompter('stagePrompter.setTextSize(500)')
    const big = await waitFor(() => prompter.state().textSize === 96, 2000).catch(() => false)
    await inPrompter('stagePrompter.setTextSize(28)')
    await inPrompter("stagePrompter.setUrl('javascript:alert(1)')")
    const refused = await waitFor(() => prompter.state().error === PROMPTER_BAD_URL, 2000).catch(() => false)
    const urlKept = prompter.state().url === ''
    const urls: [string, string | null][] = [
      ['docs.google.com/presentation/d/x', 'https://docs.google.com/presentation/d/x'],
      ['http://127.0.0.1:8080/slides', 'http://127.0.0.1:8080/slides'],
      ['javascript:alert(1)', null],
      ['file:///etc/hosts', null],
      ['data:text/html,hi', null],
      ['chrome://settings', null],
      ['https://user:pw@example.com/', null],
      ['https://' + 'a'.repeat(3000) + '.com', null],
      ['   ', null],
    ]
    const wrong = urls.filter(([input, want]) => prompterUrl(input) !== want).map(([input]) => input.slice(0, 40))
    const tiny = fitPrompter({ x: -50, y: 9000, width: 10, height: 10 }, 1280, 720)
    const fits = sameRect(tiny, { x: 0, y: 720 - PROMPTER_MIN.height, width: PROMPTER_MIN.width, height: PROMPTER_MIN.height })
    const ok = hi === 1 && lo === 0 && nan === 0 && prompter.state().opacity === was && big && refused && urlKept && !wrong.length && fits
    return { pass: ok, detail: JSON.stringify({ hi, lo, nan, big, refused, urlKept, wrong, tiny }) }
  })

  let webSession: Electron.Session | null = null
  await check('teleprompter web page: a private session with the tabs\' cookies; no extensions, Stage APIs, permissions, downloads, pop-ups or file navigation; Next and Previous send arrow keys', async () => {
    // Signed in in a tab before the teleprompter opens the page.
    await ctx.session.cookies.set({ url: pages.origin, name: 'signin', value: 'yes' })
    await inPrompter(`stagePrompter.setSource('web'); stagePrompter.setUrl(${JSON.stringify(`${pages.origin}/slides`)})`)
    const wc = await waitFor(() => {
      const p = prompter.page
      return p && !p.isLoading() && p.getURL().endsWith('/slides') && p
    }, 10_000)
    await sleep(300)
    prompter.step(1)
    prompter.step(1)
    prompter.step(-1)
    const keys = await waitFor(() => wc.executeJavaScript('window.keys.length >= 3 && window.keys.join()'), 3000).catch(() => 'none')
    const apis = await wc.executeJavaScript('[typeof window.stagePrompter, typeof window.stage, typeof require, typeof process].join()')
    const popup = await wc.executeJavaScript("window.open('https://example.com') === null")
    await wc.executeJavaScript("location.href = 'file:///etc/hosts'").catch(() => {})
    await sleep(500)
    const stayed = wc.getURL().endsWith('/slides')
    const ua: string = await wc.executeJavaScript('navigator.userAgent')
    webSession = wc.session
    const cookie = () => wc.executeJavaScript('document.cookie')
    const signedIn = await cookie()
    await ctx.session.cookies.set({ url: pages.origin, name: 'later', value: '1' })
    const followed = await waitFor(async () => (await cookie()).includes('later=1'), 3000).catch(() => false)
    await ctx.session.cookies.remove(pages.origin, 'later')
    await ctx.session.cookies.remove(pages.origin, 'signin')
    const signedOut = await waitFor(async () => (await cookie()) === '', 3000).catch(() => false)
    const own = wc.session !== ctx.session && wc.session !== pPage.session && !wc.session.isPersistent() && wc.session.extensions.getAllExtensions().length === 0
    const cookies = { signedIn, followed, signedOut, own }
    const state = (name: string) => `navigator.permissions.query({ name: '${name}' }).then((s) => s.state)`
    // Tabs may always write to the clipboard; the page here may not, so the lockdown stays in its own session.
    const permissions = {
      page: await wc.executeJavaScript(state('geolocation')),
      asked: await wc.executeJavaScript('Notification.requestPermission()'),
      write: await wc.executeJavaScript(state('clipboard-write')),
      tab: await activeTab().wc.executeJavaScript(state('clipboard-write')),
    }
    // Downloads go to a folder of the test's own, in case the guard ever lets one through.
    const dlDir = mkdtempSync(join(tmpdir(), 'stage-prompter-dl-'))
    app.setPath('downloads', dlDir)
    let dlSeen = false
    const onDownload = (_e: Electron.Event, _item: Electron.DownloadItem, from: Electron.WebContents) => {
      if (from === wc) dlSeen = true
    }
    wc.session.on('will-download', onDownload)
    await wc.executeJavaScript("{ const a = document.createElement('a'); a.href = '/slides'; a.download = 'slides.html'; a.click() }")
    await waitFor(() => dlSeen, 3000).catch(() => {})
    await sleep(500)
    wc.session.off('will-download', onDownload)
    const download = { seen: dlSeen, saved: readdirSync(dlDir).length }
    rmSync(dlDir, { recursive: true, force: true })
    const opacity = Math.abs(pWin.getOpacity() - Math.max(0.2, prompter.state().opacity)) < 0.01
    const page = await activeTab().wc.capturePage()
    const slides = await wc.capturePage()
    const c = win.getContentBounds()
    const b = pWin.getBounds()
    save('prompter-web-composite.png', Buffer.from(await composite([page, slides], [{ x: 0, y: 0 }, { x: b.x - c.x, y: b.y - c.y }], c.width), 'base64'))
    const tabApi = await activeTab().wc.executeJavaScript('typeof window.stagePrompter')
    const ok = keys === 'ArrowRight,ArrowRight,ArrowLeft' && apis === 'undefined,undefined,undefined,undefined' && popup && stayed && !/Electron|Stage\//.test(ua) && signedIn === 'signin=yes' && followed && signedOut && own && opacity && tabApi === 'undefined' &&
      permissions.page === 'denied' && permissions.asked === 'denied' && permissions.write === 'denied' && permissions.tab === 'granted' && download.seen && download.saved === 0
    return { pass: ok, detail: JSON.stringify({ keys, apis, popup, stayed, cookies, permissions, download, opacity: pWin.getOpacity(), tabApi }) }
  })

  await check('teleprompter web page: its own page lies clear over it for the Edit button; editing cuts it to the bar along the bottom', async () => {
    const wc = prompter.page
    if (!wc) return { pass: false, detail: 'no web page' }
    const b = pWin.getBounds()
    const whole = sameRect(prompter.notes.getBounds(), { x: 0, y: 0, width: b.width, height: b.height })
    const backdrop = await inPrompter<string>("getComputedStyle(document.body, '::before').display")
    cursorAt({ x: b.x + 60, y: b.y + b.height - 30 })
    let shown = false
    try {
      shown = await waitFor(hovered, 2000).catch(() => false)
      await sleep(400)
      await capturePrompter('prompter-web-hover.png', [await wc.capturePage()])
    } finally {
      cursorAt(null)
    }
    prompter.edit()
    const cut = await waitFor(() => prompter.state().editing && prompter.notes.getBounds().height === PROMPTER_BAR, 3000).catch(() => false)
    const nb = prompter.notes.getBounds()
    const bottom = nb.y === b.height - PROMPTER_BAR && nb.width === b.width
    const readable = pWin.getOpacity() >= 0.5
    await sleep(300)
    await capturePrompter('prompter-web-edit.png', [await wc.capturePage()], nb.y)
    await inPrompter("document.getElementById('done').click()")
    const back = await waitFor(() => !prompter.state().editing && sameRect(prompter.notes.getBounds(), { x: 0, y: 0, width: b.width, height: b.height }), 3000).catch(() => false)
    const ok = whole && backdrop === 'none' && shown && cut && bottom && readable && back && !pWin.isFocusable()
    return { pass: ok, detail: JSON.stringify({ whole, backdrop, shown, cut, notes: nb, opacity: pWin.getOpacity(), back }) }
  })

  await check('teleprompter: back on notes closes the web page and forgets its cookies; the shortcut hides it, before the page sees it; settings saved', async () => {
    await inPrompter("stagePrompter.setSource('notes')")
    await waitFor(() => prompter.source === 'notes' && !prompter.page, 3000)
    const solid = pWin.getOpacity() === 1
    // Closed, it keeps nothing and follows the tabs no more.
    await ctx.session.cookies.set({ url: pages.origin, name: 'after', value: '1' })
    await sleep(300)
    const left = webSession ? (await webSession.cookies.get({})).length : -1
    await ctx.session.cookies.remove(pages.origin, 'after')
    // Google Slides takes ⇧⌘P for its laser pointer; Stage takes it first.
    const tab = activeTab().wc
    await tab.executeJavaScript("window.sawP = false; addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'p') window.sawP = true }, true)")
    tab.sendInputEvent({ type: 'keyDown', keyCode: 'P', modifiers: ['shift', 'meta'] })
    tab.sendInputEvent({ type: 'keyUp', keyCode: 'P', modifiers: ['shift', 'meta'] })
    await waitFor(() => !pWin.isVisible(), 3000).catch(() => {})
    const sawP = await tab.executeJavaScript('window.sawP')
    prompter.flush()
    const saved = readPrompter()
    const ok = solid && left === 0 && sawP === false && !prompter.shown && menuItem('Next Note')?.enabled === false && saved.source === 'notes' && saved.url === `${pages.origin}/slides` && saved.textSize === 28 && typeof saved.notes === 'string' && saved.notes.includes('---')
    return { pass: ok, detail: JSON.stringify({ solid, left, sawP, shown: prompter.shown, saved: { ...saved, notes: saved.notes?.length } }) }
  })

  // --- Sidebar layouts. The poller reads the real cursor, so these checks stand in a fake one. ---
  const content = () => win.getContentBounds()
  // The UI window's rect for a sidebar on `side`, in screen coordinates.
  const sidebarRect = (side: 'left' | 'right', pinned: boolean): Rectangle => {
    const c = content()
    const width = SIDEBAR_WIDTH + (pinned ? 0 : SHADOW_ROOM)
    return { x: side === 'left' ? c.x : c.x + c.width - width, y: c.y, width, height: c.height }
  }
  const edgeCursor = (side: 'left' | 'right', along = 0.5) => {
    const c = content()
    return { x: side === 'left' ? c.x + 2 : c.x + c.width - 3, y: Math.round(c.y + c.height * along) }
  }
  const centerCursor = () => {
    const c = content()
    return { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) }
  }
  const viewFills = () => {
    const [cw = 0, ch = 0] = win.getContentSize()
    return sameRect(activeTab().view.getBounds(), { x: 0, y: 0, width: cw, height: ch })
  }
  const layoutRadios = () =>
    Menu.getApplicationMenu()
      ?.items.find((i) => i.label === 'View')
      ?.submenu?.items.filter((i) => i.type === 'radio')
      .map((i) => `${i.label}${i.checked ? '*' : ''}`)
      .join('|')
  const radiosFor = (layout: TabLayout) =>
    (['top', 'left', 'right'] as const).map((l) => `Tabs on ${l[0]?.toUpperCase()}${l.slice(1)}${l === layout ? '*' : ''}`).join('|')
  // Whatever a failed sidebar check left behind: layout, pin, hover, omnibox, fake cursor.
  const resetLayout = async () => {
    cursorAt(null)
    reveal.setHover(false)
    reveal.closeOverlay()
    reveal.setPinned(false)
    ctx.setTabLayout('top')
    reveal.hide()
    await sleep(350)
  }
  const proofDir = process.env.STAGE_SELFTEST_SIDEBAR_SHOTS || OUT
  const proof = async (name: string, side: 'left' | 'right', pinned: boolean) => {
    const page = await activeTab().wc.capturePage()
    const bar = await ui.capturePage()
    mkdirSync(proofDir, { recursive: true })
    const r = sidebarRect(side, pinned)
    const png = await composite([page, bar], [{ x: 0, y: 0 }, { x: r.x - content().x, y: 0 }], content().width)
    writeFileSync(join(proofDir, `${name}.png`), Buffer.from(png, 'base64'))
  }

  tabs.activate(t1.id)
  for (const side of ['left', 'right'] as const) {

    await check(`sidebar ${side}: pref switches and persists, menu radio and state follow, no restart`, async () => {
      try {
        ctx.setTabLayout(side)
        const r = { pref: ctx.prefs.tabLayout === side, saved: readPrefs().tabLayout === side, radios: layoutRadios() === radiosFor(side), state: ctx.getState().tabLayout === side }
        ctx.setTabLayout('top')
        const back = { pref: ctx.prefs.tabLayout === 'top', saved: readPrefs().tabLayout === 'top', radios: layoutRadios() === radiosFor('top') }
        return { pass: Object.values(r).every(Boolean) && Object.values(back).every(Boolean), detail: JSON.stringify({ r, back, radios: layoutRadios() }) }
      } finally {
        await resetLayout()
      }
    })

    await check(`sidebar ${side}: pinned strip sits on the ${side} edge at full height, floating adds shadow room, page view fills`, async () => {
      try {
        ctx.setTabLayout(side)
        reveal.setPinned(true)
        await sleep(300)
        const pinned = sameRect(uiWin.getBounds(), sidebarRect(side, true)) && uiWin.isVisible()
        const fillsPinned = viewFills()
        const guarded = uiWin.isContentProtected() && !uiWin.isFocusable()
        reveal.setPinned(false)
        reveal.show()
        await sleep(300)
        const floating = sameRect(uiWin.getBounds(), sidebarRect(side, false))
        const fills = viewFills()
        const dom: boolean = await ui.executeJavaScript(`document.documentElement.dataset.side === '${side}'`)
        const r = { pinned, fillsPinned, guarded, floating, fills, dom }
        return { pass: Object.values(r).every(Boolean), detail: JSON.stringify({ ...r, ui: uiWin.getBounds(), want: sidebarRect(side, false), content: content() }) }
      } finally {
        await resetLayout()
      }
    })

    await check(`sidebar ${side}: touching the ${side} edge reveals, leaving hides after the delay, the top edge does not reveal`, async () => {
      try {
        ctx.setTabLayout(side)
        reveal.hide()
        await sleep(400)
        const c = content()
        cursorAt({ x: c.x + Math.round(c.width / 2), y: c.y + 2 })
        await sleep(400)
        const topInert = !ctx.bar.visible && !uiWin.isVisible()
        const seen: boolean[] = []
        for (const along of [0.02, 0.5, 0.98]) {
          cursorAt(edgeCursor(side, along))
          await sleep(400)
          seen.push(ctx.bar.visible && uiWin.isVisible())
          cursorAt(centerCursor())
          reveal.setHover(false) // the real pointer may rest over the strip; the faked one has left
          await sleep(1100)
          seen.push(!ctx.bar.visible && !uiWin.isVisible())
        }
        // Inside the strip it stays up, however long the cursor rests there.
        cursorAt({ x: edgeCursor(side).x + (side === 'left' ? 100 : -100), y: edgeCursor(side).y })
        reveal.show()
        await sleep(900)
        const stays = ctx.bar.visible
        const r = { topInert, seen: seen.every(Boolean), stays }
        return { pass: Object.values(r).every(Boolean), detail: JSON.stringify({ ...r, seen }) }
      } finally {
        await resetLayout()
      }
    })

    await check(`sidebar ${side}: a click outside the sidebar reaches the page`, async () => {
      try {
        const [cw = 0] = win.getContentSize()
        const left = side === 'left' ? 230 : cw - 290 // spans the shadow room beside the sidebar
        const page = 'data:text/html,' + encodeURIComponent(`<body style="margin:0"><button style="position:absolute;left:${left}px;top:270px;width:100px;height:60px" onclick="window.clicked=(window.clicked||0)+1">x</button></body>`)
        const tab = tabs.create({ url: page, activate: true })
        await waitFor(() => !tab.loading && tab.url.startsWith('data:'))
        ctx.setTabLayout(side)
        reveal.show()
        reveal.setHover(true)
        cursorAt(centerCursor())
        await sleep(400)
        const x = side === 'left' ? SIDEBAR_WIDTH + SHADOW_ROOM / 2 : SHADOW_ROOM / 2
        for (const type of ['mouseDown', 'mouseUp'] as const) ui.sendInputEvent({ type, x, y: 300, button: 'left', clickCount: 1 })
        const clicked = await waitFor((): Promise<number> => tab.wc.executeJavaScript('window.clicked || 0'), 3000).catch(() => 0)
        await sleep(300)
        const hidden = !ctx.bar.visible && !uiWin.isVisible()
        tabs.close(tab.id)
        tabs.activate(t1.id)
        return { pass: clicked === 1 && hidden, detail: JSON.stringify({ clicked, hidden }) }
      } finally {
        await resetLayout()
      }
    })

    await check(`sidebar ${side}: pin keeps it up over an unchanged page; unpin and switching to Top restore the top bar`, async () => {
      try {
        ctx.setTabLayout(side)
        reveal.setPinned(true)
        await sleep(300)
        const up = ctx.bar.visible && ctx.bar.pinned && ctx.getState().bar.pinned && uiWin.isVisible() && viewFills()
        const item = Menu.getApplicationMenu()
          ?.items.find((i) => i.label === 'View')
          ?.submenu?.items.find((i) => i.label === 'Pin Tab Bar')
        const checked = !!item?.checked
        cursorAt(centerCursor())
        await sleep(900)
        const stays = uiWin.isVisible()
        ctx.setTabLayout('top')
        await sleep(300)
        const top = overContent(52) && viewFills() && ctx.bar.pinned
        reveal.setPinned(false)
        await sleep(100)
        const floatTop = ctx.bar.visible && uiWin.getBounds().height === 72 && uiWin.getBounds().width === content().width
        const dom: boolean = await ui.executeJavaScript('document.documentElement.dataset.side === undefined')
        const r = { up, checked, stays, top, floatTop, dom }
        return { pass: Object.values(r).every(Boolean), detail: JSON.stringify(r) }
      } finally {
        await resetLayout()
      }
    })

    await check(`sidebar ${side}: screenshots (revealed${side === 'left' ? ', pinned' : ''})`, async () => {
      try {
        ctx.setTabLayout(side)
        cursorAt(edgeCursor(side))
        await sleep(1400)
        await proof(`sidebar-${side}-revealed`, side, false)
        if (side === 'left') {
          cursorAt(centerCursor())
          reveal.setPinned(true)
          await sleep(1000)
          await proof('sidebar-left-pinned', side, true)
        }
        return { pass: true, detail: proofDir }
      } finally {
        await resetLayout()
      }
    })
  }

  await check('sidebar: switching layouts while visible, pinned or in the omnibox leaves no stale window', async () => {
    try {
      // Visible, unpinned: switching drops the window.
      ctx.setTabLayout('left')
      reveal.setHover(true)
      reveal.show()
      await sleep(300)
      ctx.setTabLayout('right')
      await sleep(300)
      const dropped = !ctx.bar.visible && !uiWin.isVisible()
      // Pinned: it follows to the new edge.
      reveal.setPinned(true)
      await sleep(300)
      ctx.setTabLayout('left')
      await sleep(300)
      const pinnedLeft = sameRect(uiWin.getBounds(), sidebarRect('left', true)) && uiWin.isVisible()
      ctx.setTabLayout('right')
      await sleep(300)
      const pinnedRight = sameRect(uiWin.getBounds(), sidebarRect('right', true)) && uiWin.isVisible()
      reveal.setPinned(false)
      reveal.setHover(false)
      reveal.hide()
      await sleep(400)
      // Omnibox open: the window keeps covering the content, and closing it leaves the sidebar's own rect.
      reveal.openOverlay('new', '')
      await sleep(400)
      ctx.setTabLayout('top')
      await sleep(300)
      const [, h = 0] = win.getContentSize()
      const covers = overContent(h) && !!ctx.overlay
      reveal.closeOverlay()
      reveal.hide()
      await sleep(500)
      const closed = !uiWin.isVisible() && !ctx.overlay && !uiWin.isFocusable()
      const r = { dropped, pinnedLeft, pinnedRight, covers, closed }
      return { pass: Object.values(r).every(Boolean), detail: JSON.stringify(r) }
    } finally {
      await resetLayout()
    }
  })

  await check('extension icons: shown with a button extension, hidden by the menu option, gone with none installed', async () => {
    const dir = writeExtension('stage-action-ext-', { manifest_version: 3, name: 'Stage action probe', version: '1.0', action: { default_title: 'Probe' } })
    const probe = await ctx.session.extensions.loadExtension(dir)
    const controlsShown = (): Promise<boolean> => ui.executeJavaScript("document.getElementById('controls').checkVisibility()")
    reveal.show()
    await sleep(400)
    const withExt = await controlsShown()
    ctx.setHideExtensionIcons(true)
    await sleep(250)
    const hiddenByOption = !(await controlsShown())
    const item = Menu.getApplicationMenu()
      ?.items.find((i) => i.label === 'Extensions')
      ?.submenu?.items.find((i) => i.label === 'Hide Icons in Tab Bar')
    const checked = !!item?.checked
    const saved = readPrefs().hideExtensionIcons
    ctx.setHideExtensionIcons(false)
    await sleep(250)
    const back = await controlsShown()
    ctx.session.extensions.removeExtension(probe.id)
    await sleep(400)
    const goneWithNone = !(await controlsShown())
    const noPinButton: boolean = await ui.executeJavaScript("!document.getElementById('pin')")
    reveal.hide()
    const r = { withExt, hiddenByOption, checked, saved, back, goneWithNone, noPinButton }
    return { pass: Object.values(r).every(Boolean), detail: JSON.stringify(r) }
  })

  await check('the page window holds only tab views', async () => {
    tabs.create({ url: 'about:blank', activate: false })
    const kids = win.contentView.children
    const onlyTabs = kids.length === tabs.list.length && kids.every((v) => tabs.list.some((t) => t.view === v))
    return { pass: onlyTabs, detail: `children=${kids.length} tabs=${tabs.list.length}` }
  })

  await check('content size 1280x720 sets and centers', async () => {
    win.setContentSize(1280, 720)
    win.center()
    const [w = 0, h = 0] = win.getContentSize()
    const [, outerH = 0] = win.getSize()
    // macOS keeps a window inside the screen's height, so on a small display (CI runners
    // have 1024x768) 720 tall can't fit and is shrunk. Only demand the full height when it fits.
    const area = screen.getDisplayMatching(win.getBounds()).workArea
    const fits = 720 + (outerH - h) <= area.height
    const pass = w === 1280 && (fits ? h === 720 : h > 0 && h <= area.height)
    return { pass, detail: `${w}x${h} workArea=${area.width}x${area.height}` }
  })

  await check('external scheme from page opens via shell, not in tab', async () => {
    const original = shell.openExternal
    let called = ''
    shell.openExternal = async (url) => {
      called = url
    }
    try {
      const r = tabs.openHandler({
        url: 'zoommtg://zoom.us/join?x=1',
        frameName: '',
        features: '',
        disposition: 'foreground-tab',
        referrer: { url: '', policy: 'default' },
      })
      return { pass: r.action === 'deny' && called.startsWith('zoommtg:'), detail: called }
    } finally {
      shell.openExternal = original
    }
  })

  // Site permissions. The prompts are answered here: `reply` is the button "pressed". Media is
  // never allowed, so the run doesn't depend on a camera or trigger macOS's own prompt.
  {
    const prompts: MessageBoxOptions[] = []
    let reply = 1
    const original = dialog.showMessageBox
    dialog.showMessageBox = (async (...args: unknown[]) => {
      prompts.push(args.find((a): a is MessageBoxOptions => !!a && typeof a === 'object' && 'message' in a) ?? { message: '' })
      return { response: reply, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
    const site = pages.origin
    const other = pages.other
    forget(site)
    forget(other)
    const openAt = async (url: string) => {
      const t = tabs.create({ url, activate: true })
      await waitFor(() => !t.loading && t.url.startsWith(url))
      return t
    }
    const js = <T>(t: Tab, code: string): Promise<T> => t.wc.executeJavaScript(code, true) as Promise<T>
    const asks = (from: number) => prompts.slice(from).map((p) => p.message)
    try {
      const page = await openAt(`${site}/?perms`)

      await check('site permissions: an unasked site reads as denied, gets no device names, and nothing asks', async () => {
        const state = await js<string>(page, 'Notification.permission')
        const camera = await js<string>(page, "navigator.permissions.query({ name: 'camera' }).then((p) => p.state)")
        const labels = await js<string[]>(page, 'navigator.mediaDevices.enumerateDevices().then((d) => d.map((x) => x.label).filter(Boolean))')
        return { pass: state === 'denied' && camera === 'denied' && labels.length === 0 && prompts.length === 0, detail: `${state} ${camera} labels=${labels.length} prompts=${prompts.length}` }
      })

      await check('site permissions: notifications ask once, naming the site, and Allow is remembered', async () => {
        reply = 0
        const n = prompts.length
        const first = await js<string>(page, 'Notification.requestPermission()')
        const again = await js<string>(page, 'Notification.requestPermission()')
        const state = await js<string>(page, 'Notification.permission')
        const asked = asks(n)
        const pass = first === 'granted' && again === 'granted' && state === 'granted' && asked.length === 1 && asked[0] === `Allow ${site} to show notifications?`
        return { pass, detail: `${first} ${again} ${state} ${JSON.stringify(asked)}` }
      })

      await check('site permissions: Don’t Allow is remembered without asking again', async () => {
        reply = 1
        const n = prompts.length
        const locate = 'new Promise((r) => navigator.geolocation.getCurrentPosition(() => r("ok"), (e) => r("error " + e.code)))'
        const first = await js<string>(page, locate)
        const again = await js<string>(page, locate)
        const asked = asks(n)
        const pass = first === 'error 1' && again === 'error 1' && asked.length === 1 && asked[0] === `Allow ${site} to know your location?`
        return { pass, detail: `${first} ${again} ${JSON.stringify(asked)}` }
      })

      // `npm run selftest` gives Chromium a fake camera and microphone, so this asks on a Mac with
      // neither, such as a CI runner. Without devices getUserMedia fails before anything is asked.
      await check('site permissions: camera and microphone share one prompt, and each answer is kept', async () => {
        reply = 1
        const n = prompts.length
        const media = 'navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(() => "ok", (e) => e.name)'
        const first = await js<string>(page, media)
        const again = await js<string>(page, media)
        const asked = asks(n)
        const kept = answersFor(site)
        const pass =
          first === 'NotAllowedError' && again === 'NotAllowedError' && asked.length === 1 && asked[0] === `Allow ${site} to use your camera and microphone?` &&
          kept.get('camera') === 'deny' && kept.get('microphone') === 'deny'
        return { pass, detail: `${first} ${again} ${JSON.stringify(asked)}` }
      })

      await check('site permissions: another site is asked separately', async () => {
        reply = 1
        const n = prompts.length
        const t = await openAt(`${other}/?perms`)
        const before = await js<string>(t, 'Notification.permission')
        const answer = await js<string>(t, 'Notification.requestPermission()')
        const asked = asks(n)
        tabs.close(t.id)
        const pass = before === 'denied' && answer === 'denied' && asked.length === 1 && asked[0] === `Allow ${other} to show notifications?`
        return { pass, detail: `${before} ${answer} ${JSON.stringify(asked)}` }
      })

      await check('site permissions: fullscreen is granted without asking; screen capture, unknown extensions and local files are not', async () => {
        const { session } = ctx
        const r = {
          fullscreen: isAllowed(session, site, 'fullscreen'),
          capture: isAllowed(session, site, 'display-capture'),
          extension: isAllowed(session, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'notifications'),
          file: isAllowed(session, null, 'notifications'),
        }
        return { pass: r.fullscreen && !r.capture && !r.extension && !r.file, detail: JSON.stringify(r) }
      })

      await check('site permissions: local network access reads as granted, as Electron never blocks or asks for it', async () => {
        const names = ['local-network-access', 'local-network', 'loopback-network']
        const states = await js<string[]>(page, `Promise.all(${JSON.stringify(names)}.map((name) => navigator.permissions.query({ name }).then((p) => p.state)))`)
        return { pass: states.length === names.length && states.every((state) => state === 'granted'), detail: states.join(' ') }
      })

      await check('site permissions: answers are saved to site-permissions.json', async () => {
        const file = JSON.parse(readFileSync(join(app.getPath('userData'), 'site-permissions.json'), 'utf8')) as Record<string, Record<string, string>>
        const mine = file[site] ?? {}
        const pass =
          mine.notifications === 'allow' && mine.geolocation === 'deny' && mine.camera === 'deny' && mine.microphone === 'deny' && file[other]?.notifications === 'deny'
        return { pass, detail: JSON.stringify(file) }
      })

      await check('site permissions: View › Reset Permissions for This Site lists the answers, Cancel keeps them, Reset forgets them', async () => {
        tabs.activate(page.id)
        const item = Menu.getApplicationMenu()
          ?.items.find((i) => i.label === 'View')
          ?.submenu?.items.find((i) => i.label === 'Reset Permissions for This Site…')
        const n = prompts.length
        reply = 1
        await resetSitePermissions(ctx)
        const kept = answersFor(site).size
        reply = 0
        await resetSitePermissions(ctx)
        const left = answersFor(site).size
        const detail = prompts[n]?.detail ?? ''
        const listed = detail.includes('Allowed to:\n• show notifications') && detail.includes('• know your location') && detail.includes('• use your camera')
        const state = await js<string>(page, 'Notification.permission')
        reply = 1
        const m = prompts.length
        await js<string>(page, 'Notification.requestPermission()')
        const askedAgain = asks(m).length === 1
        const pass = !!item && prompts[n]?.message === `Reset permissions for ${site}?` && listed && kept === 4 && left === 0 && state === 'denied' && askedAgain
        return { pass, detail: JSON.stringify({ item: !!item, message: prompts[n]?.message, listed, kept, left, state, askedAgain }) }
      })

      tabs.close(page.id)
    } finally {
      dialog.showMessageBox = original
      forget(site)
      forget(other)
    }
  }

  // Real clicks, so Electron's own window-open path runs (not just openHandler's return value).
  const LINKS_PAGE =
    'data:text/html,' +
    encodeURIComponent(
      `<a id="blank" target="_blank" href="${pages.origin}/?from=blank">blank</a>` +
        '<script>window.openWithOpener = () => { const w = window.open("about:blank"); return !!w && !w.closed && w.opener === window }</script>',
    )
  const openLinksPage = async () => {
    const src = tabs.create({ url: LINKS_PAGE, activate: true })
    await waitFor(() => !src.loading && src.url.startsWith('data:'))
    return src
  }

  await check('target=_blank link opens the URL in a new active tab', async () => {
    const errorsBefore = uncaught.length
    const src = await openLinksPage()
    const before = tabs.list.length
    await src.wc.executeJavaScript('document.getElementById("blank").click()', true)
    const t = await waitFor(() => tabs.list.length === before + 1 && tabs.list.find((x) => x.url.includes('from=blank')), 15_000)
    const ok = tabs.activeId === t.id && uncaught.length === errorsBefore
    tabs.close(t.id)
    tabs.close(src.id)
    return { pass: ok, detail: t.url }
  })

  await check('window.open() opens a tab that keeps window.opener', async () => {
    const errorsBefore = uncaught.length
    const src = await openLinksPage()
    const before = tabs.list.length
    const hasOpener: boolean = await src.wc.executeJavaScript('window.openWithOpener()', true)
    await waitFor(() => tabs.list.length === before + 1, 5000)
    const t = tabs.list.find((x) => x.id !== src.id && x.id === tabs.activeId)
    if (t) tabs.close(t.id)
    tabs.close(src.id)
    const clean = uncaught.length === errorsBefore
    return { pass: hasOpener && !!t && clean, detail: `opener=${hasOpener} tabs=${tabs.list.length} uncaught=${!clean}` }
  })

  // Opt-in compatibility suite against a real extension from the Web Store. The app itself
  // installs nothing. STAGE_SELFTEST_EXT_ID=<web store id> targets any other extension.
  const goodZip = makeZip([{ name: 'manifest.json', data: MANIFEST }])
  const key = newKey()
  const goodCrx = makeCrx(goodZip, key)
  const versionDirs = (id: string): string[] => (existsSync(join(extensionsDir(), id)) ? readdirSync(join(extensionsDir(), id)).filter((n) => n.endsWith('_0')) : [])

  await check('installer: a signed package installs with its key, loads under its ID, and removes cleanly', async () => {
    const ext = await installCrx(ctx.session, key.id, goodCrx, async () => true)
    const manifestPath = join(extensionsDir(), key.id, '1.0_0', 'manifest.json')
    const stored = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { key?: string }) : {}
    const r = { loadedId: ext?.id === key.id, keyStored: stored.key === key.spki.toString('base64'), listed: installed(ctx.session).some((e) => e.id === key.id) }
    await remove(ctx.session, key.id)
    const gone = !ctx.session.extensions.getExtension(key.id) && !existsSync(join(extensionsDir(), key.id))
    return { pass: Object.values(r).every(Boolean) && gone, detail: JSON.stringify({ ...r, gone }) }
  })

  await check('installer: one flipped byte in the archive is rejected', async () => {
    const bad = Buffer.from(goodCrx)
    bad.writeUInt8(bad.readUInt8(bad.length - 60) ^ 0xff, bad.length - 60)
    return { pass: throws(() => verifyCrx(bad, key.id)) }
  })

  await check('installer: a package checked against a different extension ID is rejected', async () => {
    return { pass: throws(() => verifyCrx(goodCrx, newKey().id)) && !throws(() => verifyCrx(goodCrx, key.id)) }
  })

  await check('installer: a signature from a key that is not the extension’s own is rejected', async () => {
    const other = newKey()
    const crx = makeCrx(goodZip, key, [other])
    return { pass: throws(() => verifyCrx(crx, key.id)) }
  })

  await check('installer: archive paths that climb out of the folder are rejected, and nothing is written', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'stage-unzip-'))
    const dest = join(parent, 'dest')
    mkdirSync(dest)
    const rejected = throws(() => unzip(makeZip([{ name: 'manifest.json', data: MANIFEST }, { name: '../evil.txt', data: 'x' }]), dest))
    const clean = readdirSync(dest).length === 0 && !existsSync(join(parent, 'evil.txt'))
    rmSync(parent, { recursive: true, force: true })
    return { pass: rejected && clean, detail: JSON.stringify({ rejected, clean }) }
  })

  await check('installer: a symlink in the archive is rejected', async () => {
    const dest = mkdtempSync(join(tmpdir(), 'stage-unzip-'))
    const rejected = throws(() => unzip(makeZip([{ name: 'manifest.json', data: MANIFEST }, { name: 'link', data: '/etc', mode: 0o120777 }]), dest))
    const clean = readdirSync(dest).length === 0
    rmSync(dest, { recursive: true, force: true })
    return { pass: rejected && clean, detail: JSON.stringify({ rejected, clean }) }
  })

  await check('installer: declining the prompt installs nothing', async () => {
    const k = newKey()
    let asked = 0
    const ext = await installCrx(ctx.session, k.id, makeCrx(goodZip, k), async () => {
      asked++
      return false
    })
    const r = { asked, resolvedNull: ext === null, noVersionDir: versionDirs(k.id).length === 0, notLoaded: !ctx.session.extensions.getExtension(k.id) }
    rmSync(join(extensionsDir(), k.id), { recursive: true, force: true })
    return { pass: r.asked === 1 && r.resolvedNull && r.noVersionDir && r.notLoaded, detail: JSON.stringify(r) }
  })

  await check('installer: Web Store listing URLs give their ID, other sites give none', async () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop'
    const r = [webStoreId(`https://chromewebstore.google.com/detail/some-name/${id}`) === id, webStoreId(`https://example.com/detail/${id}`) === null, webStoreId(undefined) === null]
    return { pass: r.every(Boolean), detail: JSON.stringify(r) }
  })

  if (process.env.STAGE_SELFTEST_OKTA || process.env.STAGE_SELFTEST_EXT_ID) {
    const extId = process.env.STAGE_SELFTEST_EXT_ID || OKTA_ID
    // Console output from every extension page and service worker, recorded from before the
    // install so startup errors are caught.
    const diag: Diagnostics = { pageConsole: [], swConsole: [], swRunning: null, popupDom: null }
    app.on('web-contents-created', (_e, wc) => {
      wc.on('console-message', (ev) => {
        const url = wc.isDestroyed() ? '' : wc.getURL()
        if (url.startsWith('chrome-extension://')) diag.pageConsole.push(`[${ev.level}] ${url.split('/').slice(3).join('/')}: ${ev.message} (${ev.sourceId}:${ev.lineNumber})`)
      })
    })
    ctx.session.serviceWorkers.on('console-message', (_e, d) => {
      diag.swConsole.push(`[${d.level}] ${d.message} (${d.sourceUrl}:${d.lineNumber})`)
    })
    const heard = (marker: string) => diag.swConsole.filter((l) => l.includes(marker)).length

    await check(`extension ${extId} installs from the Web Store`, async () => {
      await install(ctx.session, extId, async () => true)
      const list = installed(ctx.session)
      return { pass: list.some((e) => e.id === extId), detail: JSON.stringify(list) }
    })

    await check('extension responds to its toolbar button (popup or page)', async () => {
      tabs.activate(t1.id)
      reveal.setHover(true)
      reveal.show()
      await sleep(2500)
      const desc: string = await ui.executeJavaScript(`(() => {
        const l = document.querySelector('browser-action-list'); if (!l) return 'no element';
        const r = l.shadowRoot; const btns = r ? r.querySelectorAll('button, .action, [part]') : [];
        return 'buttons=' + btns.length + ' html=' + (r ? r.innerHTML.slice(0, 300) : 'no shadow')
      })()`)
      await shot('ext-bar-composite').catch(() => {}) // screenshots need an awake display; the check doesn't
      let popupInfo = 'not attempted'
      const tabsBefore = new Set(tabs.list.map((t) => t.id))
      const popupCreated = new Promise<ActionPopup>((res) => ctx.ext.once('browser-action-popup-created', (p: ActionPopup) => res(p)))
      await ui.executeJavaScript(`(() => {
        const l = document.querySelector('browser-action-list'); const b = l && l.shadowRoot && l.shadowRoot.querySelector('button, .action');
        if (b) b.click(); return !!b })()`)
      const popup = await Promise.race([popupCreated, sleep(6000).then(() => null)])
      let opened = false
      const bw = popup && (await popup.whenReady().catch(() => {}), await sleep(4000), popup.browserWindow)
      if (popup && bw && !bw.isDestroyed()) {
        opened = true
        diag.popupDom = await bw.webContents
          .executeJavaScript(`(() => {
            const t = (o) => typeof o
            const c = window.chrome || {}
            return {
              readyState: document.readyState,
              contentHtmlLength: (document.getElementById('content') || {}).innerHTML?.length,
              bodyText: document.body.innerText.slice(0, 300),
              apis: {
                'runtime.sendMessage': t(c.runtime && c.runtime.sendMessage), 'storage.local': t(c.storage && c.storage.local),
                'storage.session': t(c.storage && c.storage.session), 'tabs.query': t(c.tabs && c.tabs.query),
                scripting: t(c.scripting), declarativeNetRequest: t(c.declarativeNetRequest), webRequest: t(c.webRequest),
                cookies: t(c.cookies), i18n: t(c.i18n), permissions: t(c.permissions), privacy: t(c.privacy),
                windows: t(c.windows), action: t(c.action), alarms: t(c.alarms), idle: t(c.idle), management: t(c.management),
                downloads: t(c.downloads), offscreen: t(c.offscreen), contextMenus: t(c.contextMenus), notifications: t(c.notifications),
                'runtime.connectNative': t(c.runtime && c.runtime.connectNative), 'runtime.sendNativeMessage': t(c.runtime && c.runtime.sendNativeMessage),
                identity: t(c.identity), commands: t(c.commands), sidePanel: t(c.sidePanel), 'privacy.services': t(c.privacy && c.privacy.services),
              },
            }
          })()`)
          .catch((e: Error) => 'executeJavaScript failed: ' + e.message)
        diag.swRunning = Object.values(ctx.session.serviceWorkers.getAllRunning()).map((w) => w.scriptUrl)
        await bw.webContents
          .capturePage()
          .then((img) => save('ext-popup.png', img.toPNG()))
          .catch(() => {})
        popupInfo = 'popup url=' + bw.webContents.getURL() + ' revealHeld=' + ctx.popupOpen
        popup.destroy()
      }
      // An extension may answer a click by opening a page instead (1Password does on first run).
      if (!popup) await sleep(3000)
      const newTabs = tabs.list.filter((t) => !tabsBefore.has(t.id))
      diag.newTabsAfterClick = newTabs.map((t) => (t.wc.isDestroyed() ? '' : t.wc.getURL()))
      for (const t of newTabs) {
        await waitFor(() => !t.loading, 10_000).catch(() => {})
        await t.wc
          .capturePage()
          .then((img) => save('ext-click-tab.png', img.toPNG()))
          .catch(() => {})
        diag.newTabText = await t.wc.executeJavaScript('document.body ? document.body.innerText.slice(0, 300) : ""').catch(() => '')
      }
      save('ext-diag.json', JSON.stringify(diag, null, 2))
      const dom = diag.popupDom
      const popupText = dom && typeof dom === 'object' && 'bodyText' in dom ? String(dom.bodyText) : ''
      const respondedWithPage = newTabs.length > 0 && !!diag.newTabText
      return {
        pass: (opened && !!popupText) || respondedWithPage,
        detail: [desc.slice(0, 40), popupInfo, 'popup text: ' + JSON.stringify(popupText), 'new tabs: ' + JSON.stringify(diag.newTabsAfterClick) + ' ' + JSON.stringify((diag.newTabText ?? '').slice(0, 80))].join(' | '),
      }
    })

    // Okta injects its autofill scripts with chrome.scripting.executeScript from its service worker.
    await check('extension service worker can inject a script into the active tab', async () => {
      const dir = writeExtension(
        'stage-probe-ext-',
        { manifest_version: 3, name: 'Stage probe', version: '1.0', permissions: ['scripting', 'tabs'], host_permissions: ['<all_urls>'], background: { service_worker: 'sw.js' } },
        {
          'sw.js': `
            chrome.tabs.query({ active: true }).then(([tab]) =>
              chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => 'PROBE:' + document.title })
            ).then((r) => console.log(r[0].result)).catch((e) => console.log('PROBE-ERR:' + e.message))`,
        },
      )
      tabs.activate(t1.id)
      await ctx.session.extensions.loadExtension(dir)
      const line = await waitFor(() => diag.swConsole.find((l) => l.includes('PROBE')), 10_000).catch(() => null)
      return { pass: !!line?.includes('PROBE:Stage Test Page'), detail: line ?? 'no probe output' }
    })

    // Regression: a tracker iframe whose URL contains a UUID made Okta take over the tab, because
    // webNavigation URL filters were ignored.
    const UUID_IFRAME_PAGE = 'data:text/html,' + encodeURIComponent(`<h1>host</h1><iframe src="${pages.other}/?id=11111111-2222-4333-8444-555555555555"></iframe>`)

    await check('webNavigation URL filters: listeners hear only matching URLs', async () => {
      const dir = writeExtension(
        'stage-navfilter-ext-',
        { manifest_version: 3, name: 'Stage nav filter probe', version: '1.0', permissions: ['webNavigation'], host_permissions: ['<all_urls>'], background: { service_worker: 'sw.js' } },
        {
          'sw.js': `
            const oktaLike = '^https://personal\\\\.okta\\\\.com/okta-personal-app/([0-9a-f-]{36})/launch'
            chrome.webNavigation.onBeforeNavigate.addListener((d) => console.log('NAVOKTA:' + d.url), { url: [{ urlMatches: oktaLike }] })
            chrome.webNavigation.onBeforeNavigate.addListener((d) => console.log('NAVORG:' + d.url), { url: [{ hostEquals: '127.0.0.1' }] })
            chrome.webNavigation.onBeforeNavigate.addListener((d) => { if (d.url.includes('11111111-2222')) console.log('NAVALL:' + d.url) })`,
        },
      )
      await ctx.session.extensions.loadExtension(dir)
      await sleep(1000)
      const tab = tabs.create({ url: UUID_IFRAME_PAGE, activate: true })
      await waitFor(() => heard('NAVALL:') > 0, 10_000).catch(() => {})
      tab.wc.loadURL(`${pages.origin}/org`).catch(() => {})
      await waitFor(() => heard('NAVORG:') > 0, 10_000).catch(() => {})
      tabs.close(tab.id)
      const ok = heard('NAVALL:') > 0 && heard('NAVOKTA:') === 0 && heard('NAVORG:') > 0 && heard('NAVORG:' + pages.other) === 0
      return { pass: ok, detail: `unfiltered=${heard('NAVALL:')} oktaPattern=${heard('NAVOKTA:')} second host=${heard('NAVORG:')}` }
    })

    await check('Okta does not take over a tab when an iframe URL contains a UUID', async () => {
      const tab = tabs.create({ url: UUID_IFRAME_PAGE, activate: true })
      await waitFor(() => !tab.loading && tab.url.startsWith('data:'), 10_000).catch(() => {})
      await sleep(4000) // the takeover ran within about a second of the iframe navigating
      const url = tab.wc.isDestroyed() ? '(destroyed)' : tab.wc.getURL()
      tabs.close(tab.id)
      return { pass: !url.startsWith('chrome-extension://'), detail: url.slice(0, 120) }
    })
  }

  await check('closing the window with a push pending does not throw, and takes the UI window with it', async () => {
    ctx.push()
    win.close()
    await sleep(800) // give the push, poll, save and hide timers a chance to fire
    const left = BaseWindow.getAllWindows().filter((w) => !w.isDestroyed()).length
    const ok = uncaught.length === 0 && ctx.quitting && win.isDestroyed() && uiWin.isDestroyed() && ui.isDestroyed() && pWin.isDestroyed() && pPage.isDestroyed() && left === 0
    return { pass: ok, detail: `windows left=${left} ${uncaught.join(' | ').slice(0, 400)}` }
  })

  const failed = results.filter((r) => !r.pass).length
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ passed: results.length - failed, failed, results }, null, 2))
  console.log(`[selftest] ${results.length - failed}/${results.length} passed -> ${OUT}`)
  ctx.quitting = true
  app.exit(failed ? 1 : 0)
}
