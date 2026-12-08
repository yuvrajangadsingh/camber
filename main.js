const { app, BaseWindow, WebContentsView, Menu, MenuItem, dialog, ipcMain, session, nativeTheme, net, screen, shell, safeStorage, clipboard, webContents, components } = require('electron')
const { ElectronChromeExtensions } = require('electron-chrome-extensions')
const { installChromeWebStore } = require('electron-chrome-web-store')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const arc = require('./arc')
const tabs = require('./tabs')
const { nodes, detach } = tabs
const updates = require('./update')
const passwords = require('./passwords')

const SIDEBAR = 248
const GAP = 8
const views = new Map() // tab id -> WebContentsView, only for tabs opened this run
let win, ui
let sidebarOpen = true
let floating = null // while the hidden sidebar is out over the page, the timer watching the pointer (float)
let paletteOpen = false

let state = {
  active: 0,
  spaces: [{ id: 's1', name: 'Space 1', color: '#5b6ee1', profile: 'default', activeId: null, pinned: [], today: [] }],
}
const COLORS = ['#5b6ee1', '#d9485f', '#2f9e77', '#e8890c', '#7b52c7', '#3d8fd1']

const uid = () => Math.random().toString(36).slice(2, 10)
const space = () => state.spaces[state.active]

// favorites belong to the profile, so every space on that profile sees them
const favoritesOf = (s) => state.favorites?.[s.profile] || []

function* tabsOf(s) {
  for (const it of nodes([...s.pinned, ...s.today, ...favoritesOf(s)])) if (!it.children) yield it
}

// the active space first, so a favorite shared by several spaces stays in the current one
function find(id) {
  for (const s of [space(), ...state.spaces].filter(Boolean)) for (const t of tabsOf(s)) if (t.id === id) return { s, t }
}

const statePath = () => path.join(app.getPath('userData'), 'state.json')

function load() {
  try {
    state = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return
    // keep the unreadable file for the user instead of overwriting it with defaults
    return fs.renameSync(statePath(), statePath() + '.bad')
  }
  // saved by a camber from before this list: the extensions installed then are not new to the
  // profiles that ran them, which are the ones with a folder in Partitions, space or no space
  if (!state.extensionsSeen) {
    const ls = (name) => { const dir = path.join(app.getPath('userData'), name); return fs.existsSync(dir) ? fs.readdirSync(dir) : [] }
    const ids = ls('Extensions').filter((n) => /^[a-p]{32}$/.test(n))
    state.extensionsSeen = Object.fromEntries(ls('Partitions').map((p) => [p, [...ids]]))
  }
}

function save() {
  const tmp = statePath() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, statePath())
}

// --demo: throwaway profile and a synthetic Arc file, safe to screen-record.
// Chromium keeps writing to the profile until exit, so old ones are cleared on the next start.
const DEMO = process.argv.includes('--demo')
if (DEMO) {
  for (const d of fs.readdirSync(os.tmpdir())) {
    if (d.startsWith('camber-demo-')) fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true })
  }
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'camber-demo-')))
}

// links from other apps: macOS sends open-url, Windows and Linux start a second camber with
// the URL in argv, which hands it over here and quits. Links that come before the ui is up wait.
const solo = app.requestSingleInstanceLock()
if (!solo) app.quit()
let ready = false
const waiting = []
const linksIn = (argv) => argv.filter(tabs.web)
// camber --profile=<name> opens a blank tab in the space on that profile (a new space when there is none),
// for a script driving camber over --remote-debugging-port: CDP can't open a tab in Electron, and it can't
// pick a session. Blank, so the script is attached before the page it loads makes its first request.
const profileIn = (argv) => argv.map((a) => /^--profile=([a-z0-9-]{1,40})$/.exec(a)?.[1]).find((p) => p && !(p in {}))
if (!solo && process.argv.some((a) => a.startsWith('--profile=')) && !profileIn(process.argv)) {
  console.error('camber: --profile takes up to 40 lowercase letters, digits and dashes')
  app.exit(2)
}
// outside input that isn't http(s) is dropped here, before it can reach a loadURL
const allowed = (url) => tabs.web(url) || void console.warn('camber: dropped a non-web URL:', String(url).slice(0, 80))
// window.open from a page asking for a window (a size, or "popup": a sign-in or payment popup) opens in a
// little window and stays the page's popup, so it can answer its opener and close itself. Any other allowed
// URL (a target=_blank link, a shift-click, a bare window.open) goes to `open`.
const popups = (open) => ({ url, disposition, features }) => {
  if (!allowed(url)) return { action: 'deny' }
  if (disposition === 'new-window' && features) return {
    action: 'allow',
    // the popup shares its opener's session but not its preload, which is what saves passwords and lets Google sign in
    overrideBrowserWindowOptions: { webPreferences: { preload: path.join(__dirname, 'page-preload.js') } },
    createWindow: (opened) => littles.get(little(url, opened)).page.webContents,
  }
  open(url)
  return { action: 'deny' }
}
// the one gate for every page camber loads (typed, restored, imported, extension-made); a page's own
// navigations and redirects get tabs.navigable. No file:, data:, javascript: or chrome: page ever loads
const loadable = (url) => tabs.loadable(url) || void console.warn('camber: did not load', String(url).slice(0, 80))
function guard(wc) {
  // extensions (chrome.tabs.update) call loadURL directly, and a loadURL never fires will-navigate
  const load = wc.loadURL.bind(wc)
  wc.loadURL = (url, ...rest) => loadable(url) ? load(url, ...rest) : Promise.resolve()
  const stay = (e, url) => { if (!tabs.navigable(url)) { console.warn('camber: did not load', String(url).slice(0, 80)); e.preventDefault() } }
  wc.on('will-navigate', stay)
  wc.on('will-redirect', stay)
}
function openLink(url) {
  if (!allowed(url)) return
  if (!ready) return waiting.push(url)
  const ids = state.spaces.map((s) => s.id)
  const i = ids.indexOf(tabs.route(state.routes, url, ids))
  if (i < 0) return little(url)
  state.active = i
  newTab(url)
  front()
}
const front = () => { if (win.isMinimized()) win.restore(); win.focus() }
app.on('open-url', (e, url) => { e.preventDefault(); openLink(url) })
app.on('second-instance', (_, argv) => { linksIn(argv).forEach(openLink); openInProfile(profileIn(argv)) })
const profilesWaiting = []
function openInProfile(profile) {
  if (!profile) return
  if (!ready) return void profilesWaiting.push(profile)
  let i = state.spaces.findIndex((s) => s.profile === profile)
  if (i < 0) i = state.spaces.push({ id: uid(), name: profile, color: COLORS[state.spaces.length % COLORS.length], profile, activeId: null, pinned: [], today: [] }) - 1
  state.active = i
  newTab('')
}

// no window or dialog on success, the OS settings pane shows the result
function makeDefault() {
  const ok = ['http', 'https'].map((p) => app.setAsDefaultProtocolClient(p))
  if (!ok.every(Boolean)) dialog.showErrorBox('Default browser', 'The system did not let camber register for http and https links.')
}

// CAMBER_ARC_FILE points the importer at a copy instead of Arc's live file
const arcPath = () => process.env.CAMBER_ARC_FILE ||
  (DEMO ? path.join(__dirname, 'demo', 'arc-demo.json')
    : arc.arcFile(process.platform, { appData: app.getPath('appData'), localAppData: process.env.LOCALAPPDATA }, fs.readdirSync))

// for a StorableSidebar.json copied over from another machine, e.g. a Mac to Linux
async function pickArcFile() {
  const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Arc sidebar', extensions: ['json'] }] })
  if (!canceled) importArc(filePaths[0])
}

function importArc(file = arcPath()) {
  if (!file) return pickArcFile()
  let spaces, favorites
  try {
    ({ spaces, favorites } = arc.convert(JSON.parse(fs.readFileSync(file, 'utf8')), uid))
  } catch (e) {
    dialog.showErrorBox('Import from Arc', `Could not read ${file}\n\n${e.message}`)
    return
  }
  state.importedArc = true
  // a fresh install's single starter space just gets in the way (one imported before is kept for merge)
  const [only] = state.spaces
  if (state.spaces.length === 1 && !only.arcId && !only.pinned.length && only.today.length <= 1) {
    only.today.forEach((t) => dropView(t.id))
    state.spaces = []
  }
  const gone = arc.merge(state, { spaces, favorites })
  gone.forEach(dropView)
  for (const s of state.spaces) tabs.forget(s, gone) // replaced favorites
  // Arc's history joins camber's, when Arc's data sits beside the sidebar file; the later visit to a page wins
  const old = arc.history(path.dirname(file), new Set(spaces.map((s) => s.profile)), HISTORY_MAX)
  for (const [p, list] of Object.entries(old)) {
    const m = new Map()
    for (const e of [...list, ...(history[p]?.values() || [])].sort((a, b) => a.at - b.at)) { m.delete(e.url); m.set(e.url, e) }
    history[p] = new Map([...m].slice(-HISTORY_MAX))
  }
  if (Object.keys(old).length) saveHistory()
  showSpace(state.spaces.findIndex((s) => s.arcId === spaces[0]?.arcId))
}

// a newer release on GitHub, shown as a dismissible banner. On Windows, a Linux AppImage and a
// Developer ID signed Mac app electron-updater downloads it (only from this repo's GitHub releases,
// set at build time by build.publish) and the banner offers a restart; it never restarts by itself.
// Any updater error falls back to the banner that links to the release page.
let update = null // { version, url, ready }
const macSigned = () => MAC && app.isPackaged &&
  /Authority=Developer ID Application/.test(require('node:child_process').spawnSync('codesign', ['-dvv', path.join(process.execPath, '../../..')]).stderr || '')
let updater = null
async function notice() {
  if (update?.ready) return
  update = await updates.check(app.getVersion(), net.fetch, process.env.CAMBER_UPDATE_URL || undefined)
  render()
}
function checkUpdate() {
  if (!updater) return notice()
  // failures, the download's included, arrive as 'error'
  if (!update?.ready) updater.checkForUpdates().then((r) => r?.downloadPromise?.catch(() => {}), () => {})
}
function startUpdates() {
  const auto = updates.mode({ platform: process.platform, packaged: app.isPackaged, signed: macSigned(), appImage: !!process.env.APPIMAGE }) === 'auto'
  if (auto) {
    updater = require('electron-updater').autoUpdater
    updater.on('error', (e) => { console.warn('camber update:', e?.message); notice() })
    updater.on('update-downloaded', ({ version }) => {
      update = { version, url: 'https://github.com/yuvrajangadsingh/camber/releases/tag/v' + version, ready: true }
      render()
    })
  }
  setTimeout(checkUpdate, 10 * 1000)
  setInterval(checkUpdate, 6 * 60 * 60 * 1000)
}

// GitHub's issue form in the default browser, with this version and the OS filled in.
// On Linux getSystemVersion is the kernel, so the form asks for the distribution.
function reportBug() {
  const name = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] || process.platform
  const q = new URLSearchParams({ template: 'feedback.yml', version: app.getVersion(), os: `${name} ${process.getSystemVersion()} ${process.arch}` })
  shell.openExternal('https://github.com/yuvrajangadsingh/camber/issues/new?' + q).catch((e) => console.warn('camber feedback:', e?.message))
}

let saveTimer
function render() {
  const file = arcPath()
  const offerArc = !state.importedArc && !!file && fs.existsSync(file)
  const wc = current()
  const nav = { back: !!wc?.navigationHistory.canGoBack(), forward: !!wc?.navigationHistory.canGoForward(), loading: !!wc?.isLoading() }
  const notice = update && state.dismissedUpdate !== update.version ? update : null
  const pane = pair() && paneBounds(space().activeId)
  const pb = findInPeek() && peekBounds(), fb = finding && !pb && paneBounds(space().activeId)
  const at = pb ? { x: pb.x + 6, y: pb.y + 5, width: pb.width - 130, height: STRIP - 10 } : fb && { x: fb.x, y: fb.y - FIND, width: fb.width, height: FIND - GAP }
  const find = finding && { text: finding.text, matches: finding.matches, active: finding.active, ...at }
  ui.webContents.send('state', { state: { ...state, boosts: undefined }, sidebarOpen: sidebarOpen || !!floating, offerArc, tabId: wc?.id, extensionsVersion, nav, platform: process.platform, update: notice, beta: !DEMO && !state.betaDismissed, pane, peek: peek && { url: peek.url, ...peekBounds() }, find,
    downloads: downloads.map(({ id, name, received, total, done, state }) => ({ id, name, done, state, pct: total ? Math.floor((received * 100) / total) : null })) })
  saveSoon()
}
const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(save, 500) }

// macOS draws traffic lights over the sidebar; Windows and Linux get native caption buttons
// (titleBarOverlay) in a strip across the top, so the page starts below that strip
const MAC = process.platform === 'darwin'
const CAPTION = 40

// Find in page (Cmd+F): the page moves down to make room for the find bar, which ui.html draws in that strip
const FIND = 40
let finding = null // { wc, text, req, matches, active }, for one tab or the peek
const findInPeek = () => !!finding && finding.wc === peek?.view.webContents

const contentBounds = () => {
  const { width, height } = win.getContentBounds()
  const x = sidebarOpen ? SIDEBAR : GAP
  const y = (MAC ? GAP : CAPTION) + (finding && !findInPeek() ? FIND : 0)
  return { x, y, width: width - x - GAP, height: height - y - GAP }
}

// split view: while the active tab is one of the space's pair (s.split = [left, right]), both
// share the content area half and half
const pair = () => {
  const s = space()
  if (s.split && !tabs.pairOk(s.split, [...tabsOf(s)].map((t) => t.id))) s.split = null
  return s.split?.includes(s.activeId) ? s.split : null
}
function paneBounds(id) {
  const b = contentBounds()
  const p = pair()
  if (!p?.includes(id)) return b
  const w = Math.floor((b.width - GAP) / 2)
  return p[0] === id ? { ...b, width: w } : { ...b, x: b.x + w + GAP, width: b.width - w - GAP }
}

// the caption buttons sit on the space's tint, roughly where the sidebar gradient starts
function tintCaption() {
  if (MAC) return
  const dark = nativeTheme.shouldUseDarkColors
  const mix = (hex, to, k) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * k + to * (1 - k)).toString(16).padStart(2, '0')).join('')
  win.setTitleBarOverlay({ color: mix(space().color, dark ? 20 : 255, dark ? 0.42 : 0.58), symbolColor: dark ? '#f2f2f4' : '#1d1d1f', height: CAPTION })
}

// auto picture-in-picture: a tab that goes off screen with a video playing pops it out, and
// coming back puts it back. Top-level <video> only; one inside an iframe (most embeds) stays.
const autoPip = () => state.autoPip ?? true
// The scripts run in their own world, so a page's own querySelectorAll or pictureInPictureElement
// never runs inside them, and the user gesture goes only to a page with a video to pop out.
const WORLD = 1001
const PLAYING = `document.pictureInPictureEnabled && [...document.querySelectorAll('video')].some((v) => !v.paused && !v.ended && v.readyState > 2 && !v.disablePictureInPicture)`
const POP = `(async () => {
  try {
    const v = [...document.querySelectorAll('video')].find((v) => !v.paused && !v.ended && v.readyState > 2 && !v.disablePictureInPicture)
    if (v) await v.requestPictureInPicture()
  } catch (e) { console.warn('camber pip:', e.message) }
})()`
const UNPOP = `document.pictureInPictureElement && document.exitPictureInPicture().catch((e) => console.warn('camber pip:', e.message))`
const run = (wc, code, gesture, world = WORLD) => wc.executeJavaScriptInIsolatedWorld(world, [{ code }], gesture)
// a page's answer to `code`, or true when it doesn't answer within a second (still loading, hung)
const asked = (wc, code, world) => Promise.race([run(wc, code, false, world), new Promise((r) => setTimeout(r, 1000, true))]).catch(() => true)
// one request at a time per page: coming back waits for a pop-out still in flight, then undoes it.
// Coming back undoes a pop-out even with the setting off, so turning it off never leaves one stuck,
// and a pop-out still waiting when the setting goes off doesn't happen.
const pipQueue = new WeakMap()
function pip(wc, pop) {
  if ((pop && !autoPip()) || wc.isDestroyed() || !/^https?:/.test(wc.getURL())) return
  const job = async () => {
    if (wc.isDestroyed()) return
    if (!pop) await run(wc, UNPOP, false)
    else if (await run(wc, PLAYING, false) && autoPip()) await run(wc, POP, true)
  }
  pipQueue.set(wc, (pipQueue.get(wc) || Promise.resolve()).then(job).catch(() => {}))
}

// the ui view fills the window behind the tabs (sidebar + tinted frame) and
// moves on top only while the command bar is open. Leaving a space ends its split and its peek.
let shownSpace
let onScreen = new Set()
function layout() {
  // the find bar belongs to one tab: showing another closes it
  if (finding && finding.wc !== current() && !findInPeek()) { if (!finding.wc.isDestroyed()) finding.wc.stopFindInPage('clearSelection'); finding = null }
  if (shownSpace && shownSpace !== space()) { shownSpace.split = null; closePeek(); closePalette() }
  shownSpace = space()
  win.setBackgroundColor(space().color)
  tintCaption()
  const { width, height } = win.getContentBounds()
  ui.setBounds({ x: 0, y: 0, width: floating ? Math.min(SIDEBAR, width) : width, height })
  const p = pair()
  // both panes count as in use, so the one that isn't active doesn't age into the archive
  p?.forEach((id) => { const { t } = find(id); t.lastActive = Date.now(); viewFor(t) })
  const shown = new Set([...views.keys()].filter((id) => p ? p.includes(id) : id === space().activeId))
  for (const [id, v] of views) {
    if (onScreen.has(id) !== shown.has(id)) {
      pip(v.webContents, !shown.has(id))
      // archive and unload count from when a tab left the screen, not from when it was picked
      if (!shown.has(id)) { const f = find(id); if (f) f.t.lastActive = Date.now() }
    }
    v.setVisible(shown.has(id))
    v.setBounds(paneBounds(id))
  }
  onScreen = shown
  // a tab view loaded just now goes on top, so the ui and the peek are put back over it
  if (peek) { win.contentView.addChildView(ui); win.contentView.addChildView(peek.view); fitPeek() }
  else if (floating) win.contentView.addChildView(ui)
}

// chrome.* extension APIs and the Web Store, set up once per profile session
const extensions = new Map()
let extensionsVersion = 0
function extensionsFor(profile) {
  if (extensions.has(profile)) return extensions.get(profile)
  const ses = session.fromPartition('persist:' + profile)
  const tabOf = (wc) => [...views].find(([, v]) => v.webContents === wc)?.[0]
  const ext = new ElectronChromeExtensions({
    session: ses,
    createTab({ url }) {
      newTab(url || 'about:blank')
      return [current(), win]
    },
    selectTab(wc) {
      const id = tabOf(wc)
      if (id) select(id)
    },
    removeTab(wc) {
      const id = tabOf(wc)
      if (id) closeTab(id)
      else if (ownerOf(wc) !== win) ownerOf(wc).close() // a popup in its little window
    },
    // the library's own destroy() throws on a window that is already closing (a popup closed from its title bar)
    removeWindow: (w) => w.isDestroyed() || w.close(),
  })
  for (const type of ['frame', 'service-worker']) ses.registerPreloadScript({ id: 'browser-alias-' + type, type, filePath: path.join(__dirname, 'extension-preload.js') })
  // Electron never fires runtime.onInstalled, so an extension's worker asks once
  // (extension-preload.js): it was just installed if this profile never ran it, or if the Web
  // Store installed it again. Extensions share one folder, so a profile can get one it never ran.
  const installing = new Set(), asked = new WeakSet()
  const beforeInstall = async ({ id }) => { if (!ses.extensions.getExtension(id)) installing.add(id); return { action: 'allow' } }
  installChromeWebStore({ session: ses, beforeInstall }).catch((e) => console.error('web store:', e))
  ses.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
    if (runningStatus !== 'starting') return
    const w = ses.serviceWorkers.getWorkerFromVersionID(versionId)
    if (!w?.scope?.startsWith('chrome-extension://') || asked.has(w)) return
    asked.add(w)
    w.ipc.handle('camber-installed', () => {
      const id = new URL(w.scope).host, seen = ((state.extensionsSeen ??= {})[profile] ??= [])
      const first = !seen.includes(id)
      if (first) { seen.push(id); saveSoon() }
      return installing.delete(id) || first
    })
  })
  // the toolbar element doesn't notice installs, so the ui rebuilds it when this changes
  const bump = () => { extensionsVersion++; if (ui) render() }
  ses.extensions.on('extension-loaded', bump)
  ses.extensions.on('extension-unloaded', bump)
  extensions.set(profile, ext)
  return ext
}

// a view for a web page: each space's profile is its own cookie jar, like Arc's profile-per-space,
// and page-preload.js saves and fills passwords
const sessionProfiles = new Map() // session -> profile, for history
function pageView(profile) {
  sessionProfiles.set(session.fromPartition('persist:' + profile), profile)
  return new WebContentsView({ webPreferences: { partition: 'persist:' + profile, preload: path.join(__dirname, 'page-preload.js') } })
}

// Boosts, the CSS part of Arc's: state.boosts[host] = { css, off } goes into every tab page on that host when
// its document is ready, and again on each edit. Tab > Boost This Site… edits the current site's in the sidebar.
const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }
const boosted = new WeakMap() // page -> promise of the key of the CSS it has in; each change waits for the last
function boostPage(wc) {
  boosted.set(wc, (boosted.get(wc) || Promise.resolve()).then(async (key) => {
    // a key from the document before a navigation no longer matches anything
    if (key) await wc.removeInsertedCSS(key).catch(() => {})
    if (wc.isDestroyed()) return
    // read now, after the wait: the page may be on another host than when this was asked for
    const b = state.boosts?.[hostOf(wc.getURL())]
    return b?.css && !b.off ? wc.insertCSS(b.css) : undefined
  }).catch(() => undefined))
}
function editBoost() {
  closePalette()
  const host = hostOf(find(space().activeId)?.t.url)
  if (!host || peek) return
  if (!sidebarOpen) toggleSidebar()
  const b = state.boosts?.[host]
  ui.webContents.send('palette', { mode: 'boost', boost: { host, css: b?.css || '', on: !b?.off } })
  ui.webContents.focus()
}

function countMatches(wc, of = () => finding, done = render) {
  wc.on('found-in-page', (_, r) => {
    // only the answer to the latest request: an older, slower one would count the wrong text
    const f = of()
    if (f?.wc !== wc || r.requestId !== f.req) return
    if (r.activeMatchOrdinal >= 0) f.active = r.activeMatchOrdinal
    if (r.finalUpdate) f.matches = r.matches
    done()
  })
}

// `adopt` is an already loaded view (a peek) that becomes this tab's page as it is
function viewFor(t, adopt) {
  if (views.has(t.id)) return views.get(t.id)
  const { profile } = find(t.id).s
  const v = adopt || pageView(profile)
  v.setBorderRadius(10)
  const wc = v.webContents
  wc.on('page-title-updated', (_, title) => { t.title = title; render() })
  wc.on('page-favicon-updated', (_, icons) => { t.favicon = icons[0]; render() })
  wc.on('did-navigate', (_, url) => { t.url = url; render() })
  wc.on('did-navigate-in-page', (_, url, main) => { if (main) { t.url = url; render() } })
  wc.on('did-start-loading', render)
  wc.on('did-stop-loading', render)
  wc.on('dom-ready', () => boostPage(wc))
  if (adopt) boostPage(wc) // a peek turned tab is past its dom-ready, and already counts its matches
  else countMatches(wc)
  // clicking the other pane of a split makes it the active tab
  wc.on('before-mouse-event', (_, m) => { if (m.type === 'mouseDown' && pair()?.includes(t.id) && space().activeId !== t.id) select(t.id) })
  wc.setWindowOpenHandler(popups(newTab))
  pageMenu(wc)
  // window.close() in the page closes the tab; dropView takes the view out first, so its own close() doesn't
  wc.on('close', () => views.get(t.id) === v && closeTab(t.id))
  // the blank tab a script asked for (openInProfile); CDP shows a page only once a document commits
  if (!adopt && !t.url) wc.loadURL('about:blank')
  if (!adopt) guard(wc) // a peek was guarded when it opened
  extensionsFor(profile).addTab(wc, win)
  win.contentView.addChildView(v)
  // a tab whose url can't load stays in the sidebar with its url, on a blank page
  if (!adopt && t.url) wc.loadURL(t.url)
  views.set(t.id, v)
  return v
}

function select(id) {
  const found = find(id)
  if (!found) return
  state.active = state.spaces.indexOf(found.s)
  found.s.activeId = id
  found.s.mru = tabs.touch(found.s.mru, id)
  found.t.lastActive = Date.now()
  const v = viewFor(found.t)
  extensionsFor(found.s.profile).selectTab(v.webContents)
  layout()
  render()
  v.webContents.focus()
}

function newTab(url, adopt) {
  const t = { id: uid(), url, title: adopt?.webContents.getTitle() || url }
  space().today.unshift(t)
  if (adopt) viewFor(t, adopt)
  select(t.id)
}

function dropView(id) {
  for (const s of state.spaces) if (s.split?.includes(id)) s.split = null
  const v = views.get(id)
  if (!v) return
  views.delete(id)
  win.contentView.removeChildView(v)
  if (!v.webContents.isDestroyed()) v.webContents.close()
}

// closing a pinned tab only unloads it, like Arc; closing a today tab removes it.
// The space then goes back to the tab used before, not to the top of the list.
function closeTab(id = space().activeId) {
  const s = find(id)?.s
  if (!s) return
  const shown = id === s.activeId
  dropView(id)
  if (s.today.some((t) => t.id === id)) { tabs.archive(state, s, detach(s, id), Date.now()); tabs.forget(s, [id]) }
  if (!shown) { layout(); return render() } // a split's other pane takes the full width
  const ids = [...tabsOf(s)].map((t) => t.id)
  const next = tabs.afterClose(id, s.mru, ids, s.today.map((t) => t.id), ids.filter((i) => views.has(i)))
  // an extension can close the tab another space comes back to; that space stays off screen
  if (s !== space()) { s.activeId = next || null; return render() }
  closePeek() // it was over the page that just went
  s.activeId = null
  if (next) select(next)
  else { layout(); render() }
}

// Reopen Closed Tab (Cmd+Shift+T) brings back the space's newest archived tab, Archived Tabs… a picked one,
// at the top of today with its name
function reopen(id) {
  const e = tabs.unarchive(state, space().id, id)
  if (!e) return
  front()
  closePalette()
  closePeek()
  newTab(e.url)
  Object.assign(space().today[0], { title: e.title }, e.name && { name: e.name })
  render()
}

// a tab or folder dropped on another space's button moves there. A page going to another profile can't keep
// its view (other cookies and logins), so it loads again there when opened; a split it was in comes apart.
// A page that couldn't load again (a blob: document it made) doesn't go to another profile at all.
function moveToSpace(id, i) {
  const from = space(), to = state.spaces[i]
  if (!to) return
  const it = [...nodes([...from.pinned, ...from.today])].find((x) => x.id === id)
  const other = to.profile !== from.profile
  if (other && [...nodes(it ? [it] : [])].some((t) => views.has(t.id) && !tabs.loadable(t.url))) return
  const shown = from.activeId
  const ids = tabs.toSpace(from, to, id, Date.now())
  if (!ids) return
  const partner = from.split?.includes(shown) ? from.split.find((t) => !ids.includes(t)) : undefined
  if (from.split?.some((t) => ids.includes(t))) from.split = null
  if (other) ids.forEach(dropView)
  // the tab on screen left: its split's other pane stays, else the same fallback as closing it
  const rest = [...tabsOf(from)].map((t) => t.id)
  const next = ids.includes(shown) && (partner || tabs.afterClose(shown, from.mru, rest, from.today.map((t) => t.id), rest.filter((x) => views.has(x))))
  if (next) select(next)
  else { if (ids.includes(shown)) from.activeId = null; layout(); render() }
}

// Cmd+D and drag both go through tabs.move; favorites stay favorites
function moveTab(id, target, where) {
  if (tabs.move(space(), id, target, where, Date.now())) render()
}
function togglePin() {
  const s = space()
  if (s.activeId) moveTab(s.activeId, s.today.some((t) => t.id === s.activeId) ? 'pinned' : 'today')
}

function splitWith(id) {
  const s = space()
  if (!s.activeId || id === s.activeId || ![...tabsOf(s)].some((t) => t.id === id)) return
  s.split = [s.activeId, id]
  layout()
  render()
}
const closeSplit = () => { space().split = null; layout(); render() }

// Air Traffic Control: links from other apps to this site open in this space.
// www. is dropped so a rule made on www.github.com also covers github.com.
// With a little window in front, its page is the site meant.
const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, '') } catch {} }
function frontSite() {
  const l = littles.get(focusedLittle())
  return siteOf(l ? l.page.webContents.getURL() || l.url : find(space().activeId)?.t.url)
}
function routeHere() {
  const host = frontSite()
  if (!host) return
  state.routes = [...(state.routes || []).filter((r) => r.host !== host), { host, spaceId: space().id }]
  render()
}
function forgetRoute() {
  const host = frontSite()
  if (host) { state.routes = (state.routes || []).filter((r) => !tabs.covers(r, host)); render() }
}

// Arc-style archive: today tabs nobody activated for archiveHours (state.json, default 12, 0 = off) are closed
const archiveHours = () => state.archiveHours ?? 12
function archive() {
  // a tab playing sound is in use wherever it is
  for (const [id, v] of views) if (v.webContents.isCurrentlyAudible()) { const f = find(id); if (f) f.t.lastActive = Date.now() }
  const gone = tabs.prune(state, Date.now(), archiveHours())
  gone.forEach(dropView)
  return gone.length
}

// tabs not used for unloadMinutes (state.json, default 60, 0 = off) give their page back and stay in
// the sidebar; selecting one loads it again. Never the tab on screen, a split pane, the peek's source,
// or a tab playing sound or showing a picture-in-picture video.
const unloadMinutes = () => state.unloadMinutes ?? 60
async function unload(minutes) {
  // the pages are asked side by side, and a page that doesn't answer within a second (still loading,
  // hung) is kept. Sound and the peek can change meanwhile, so they are read after the wait.
  // Only the page's own document is asked: a muted video popped out of an iframe isn't seen.
  const pips = await Promise.all([...views].map(([id, v]) =>
    asked(v.webContents, '!!document.pictureInPictureElement').then((on) => on && id)))
  const keep = [peek?.source, ...pips, ...[...views].filter(([, v]) => v.webContents.isCurrentlyAudible()).map(([id]) => id)]
  const loaded = [...views.keys()].map((id) => find(id)?.t).filter(Boolean)
  const gone = tabs.idle(state, loaded, Date.now(), minutes, keep)
  gone.forEach(dropView)
  if (gone.length) { layout(); render() }
  return gone.length
}

function setArchiveHours(h) {
  state.archiveHours = h
  archive()
  layout()
  render()
}

// Little Arc: a link from outside with no routing rule opens in a small window of its own, on
// the current space's profile so logins work. Open in camber (Cmd+O) moves it into the space.
const littles = new Map() // BaseWindow -> { bar, page, url, popup, sync, find }, find as finding is for the main window
const BAR = 38
// `opened`: a page's popup (see popups), whose page Electron made, on the opener's profile
function little(url, opened) {
  const w = new BaseWindow({ width: opened?.width || 900, height: (opened?.height || 602) + BAR, useContentSize: true,
    ...(opened?.x != null && opened?.y != null ? { x: opened.x, y: opened.y } : { center: true }), ...(MAC ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 12 } } : { autoHideMenuBar: true }) })
  const bar = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: false } })
  const page = opened ? new WebContentsView({ webContents: opened.webContents, webPreferences: opened.webPreferences }) : pageView(space().profile)
  w.contentView.addChildView(page)
  w.contentView.addChildView(bar)
  const fit = () => {
    const { width, height } = w.getContentBounds()
    bar.setBounds({ x: 0, y: 0, width, height: BAR })
    page.setBounds({ x: 0, y: BAR, width, height: height - BAR })
  }
  fit()
  w.on('resize', fit)
  const wc = page.webContents
  const l = { bar, page, url: url || 'about:blank', popup: !!opened }
  littles.set(w, l)
  // a page that failed to load (bad host, offline) has no URL, so the one asked for stands in
  const sync = l.sync = () => bar.webContents.send('state', { url: wc.getURL() || l.url, back: wc.navigationHistory.canGoBack(), mac: MAC, popup: l.popup,
    find: l.find && { text: l.find.text, matches: l.find.matches, active: l.find.active } })
  countMatches(wc, () => l.find, sync)
  wc.on('did-navigate', sync)
  wc.on('did-navigate-in-page', sync)
  wc.on('page-title-updated', (_, title) => w.setTitle(title))
  // links that want a new window stay in this one; a popup's go to tabs, so it isn't replaced mid sign-in
  wc.setWindowOpenHandler(popups(opened ? newTab : (u) => wc.loadURL(u)))
  pageMenu(wc)
  // a popup is a tab to extensions, as it was when popups became tabs (a password manager fills it)
  if (opened) extensionsFor(state.spaces.find((s) => session.fromPartition('persist:' + s.profile) === wc.session)?.profile || space().profile).addTab(wc, w)
  guard(wc)
  bar.webContents.loadFile('little.html')
  bar.webContents.once('did-finish-load', () => {
    sync()
    if (!url) { bar.webContents.focus(); bar.webContents.send('palette') }
  })
  if (!opened) wc.loadURL(l.url) // a popup's page is already on its way
  // the page ending closes the window: window.close() (a popup that's done), or a popup's opener going
  wc.once('destroyed', () => w.isDestroyed() || w.close())
  w.on('closed', () => { littles.delete(w); if (!wc.isDestroyed()) wc.close(); bar.webContents.close() })
  return w
}

// the window a page sits in: its little window, else the main one (tabs and the peek)
const ownerOf = (wc) => [...littles].find(([, l]) => l.page.webContents === wc)?.[0] || win
const focusedLittle = () => { const w = BaseWindow.getFocusedWindow(); return littles.has(w) ? w : null }

function intoCamber(w) {
  const l = littles.get(w)
  if (l.popup) return // a new tab would lose the opener the popup answers to
  const url = l.page.webContents.getURL() || l.url
  w.close()
  if (!url || url === 'about:blank') return
  newTab(url)
  win.focus()
}

const littleCommands = {
  back: (w) => littles.get(w).page.webContents.navigationHistory.goBack(),
  go(w, text) {
    const l = littles.get(w), url = toURL(String(text))
    if (!allowed(url)) return
    l.url = url
    l.page.webContents.loadURL(url)
  },
  open: intoCamber,
  find(w, text, forward) { const l = littles.get(w); if (l.find) seek(l.find, String(text ?? ''), forward !== false, l.sync) },
  closeFind(w, keepFocus) {
    const l = littles.get(w)
    if (!l.find) return
    l.find = null
    if (!l.page.webContents.isDestroyed()) { l.page.webContents.stopFindInPage('clearSelection'); if (!keepFocus) l.page.webContents.focus() }
    l.sync()
  },
}

// a space with tabs never shows an empty content area: last active tab, else its first tab
function showSpace(i) {
  state.active = i
  const s = space()
  const id = find(s.activeId) ? s.activeId : [...tabsOf(s)][0]?.id
  if (id) return select(id)
  layout()
  render()
}

const moveSpace = (d) => showSpace((state.active + d + state.spaces.length) % state.spaces.length)

function newSpace() {
  const n = state.spaces.length
  state.spaces.push({ id: uid(), name: `Space ${n + 1}`, color: COLORS[n % COLORS.length], profile: 'default', activeId: null, pinned: [], today: [] })
  showSpace(n)
}

function toURL(text) {
  text = text.trim()
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/\s/.test(text)) return text
  if (!/\s/.test(text) && (text.includes('.') || text.startsWith('localhost'))) return 'https://' + text
  return search(text)
}
const search = (text) => 'https://duckduckgo.com/?q=' + encodeURIComponent(text.trim())

// Right-click on a page (a tab, a peek, a little window): Chrome's basics for spelling, links, images,
// text fields and selected text, else back/forward/reload; then extensions' own items, then Inspect
const menued = new WeakSet() // a peek moved into a tab keeps its page, and its one menu
function pageMenu(wc) {
  if (menued.has(wc)) return
  menued.add(wc)
  wc.on('context-menu', (_, p) => {
    const sep = { type: 'separator' }
    const act = (label, click, enabled = true) => ({ label, click, enabled })
    const items = []
    if (p.misspelledWord) {
      items.push(...p.dictionarySuggestions.slice(0, 5).map((w) => act(w, () => wc.replaceMisspelling(w))))
      items.push(act('Add to Dictionary', () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord)), sep)
    }
    // opening a javascript:, data: or file: link would only make a blank tab: the load guard refuses it
    if (p.linkURL) items.push(act('Open Link in New Tab', () => newTab(p.linkURL), tabs.web(p.linkURL)),
      act('Open Link in Little Window', () => little(p.linkURL), tabs.web(p.linkURL)), act('Copy Link Address', () => clipboard.writeText(p.linkURL)), sep)
    // a big inline image comes with no srcURL, and can still be copied
    if (p.mediaType === 'image' && (p.srcURL || p.hasImageContents)) {
      if (p.srcURL) items.push(act('Open Image in New Tab', () => newTab(p.srcURL), tabs.web(p.srcURL)),
        act('Save Image As…', () => { askWhere.push([wc, p.srcURL]); wc.downloadURL(p.srcURL, { headers: { Referer: p.frameURL || p.pageURL } }) }))
      items.push(act('Copy Image', () => wc.copyImageAt(p.x, p.y)))
      if (p.srcURL) items.push(act('Copy Image Address', () => clipboard.writeText(p.srcURL)))
      items.push(sep)
    }
    const f = p.editFlags
    const q = p.selectionText.trim().replace(/\s+/g, ' ')
    const find = q && act(`Search for “${q.length > 30 ? q.slice(0, 30) + '…' : q}”`, () => newTab(search(q)))
    if (p.isEditable) items.push(act('Undo', () => wc.undo(), f.canUndo), act('Redo', () => wc.redo(), f.canRedo), sep,
      act('Cut', () => wc.cut(), f.canCut), act('Copy', () => wc.copy(), f.canCopy), act('Paste', () => wc.paste(), f.canPaste),
      act('Select All', () => wc.selectAll(), f.canSelectAll), ...(find ? [find] : []), sep)
    else if (q) items.push(act('Copy', () => wc.copy()), find, sep)
    if (!items.length) items.push(act('Back', () => wc.navigationHistory.goBack(), wc.navigationHistory.canGoBack()),
      act('Forward', () => wc.navigationHistory.goForward(), wc.navigationHistory.canGoForward()), act('Reload', () => wc.reload()), sep)
    const menu = Menu.buildFromTemplate(items)
    // extensions act only on pages they know as tabs: camber's tabs and sites' popups, not a peek or a plain little window
    const known = [...views.values()].some((v) => v.webContents === wc) || [...littles.values()].some((l) => l.popup && l.page.webContents === wc)
    const profile = state.spaces.find((s) => session.fromPartition('persist:' + s.profile) === wc.session)?.profile
    const ext = known && profile ? extensionsFor(profile).getContextMenuItems(wc, p) : []
    // the template drops its trailing separator, so the ones before the extensions and Inspect go in here
    for (const i of [sep, ...ext, ...(ext.length ? [sep] : []), act('Inspect', () => wc.inspectElement(p.x, p.y))]) menu.append(i instanceof MenuItem ? i : new MenuItem(i))
    menu.popup({ window: ownerOf(wc) })
  })
}

// css blur can't see into another view, so the backdrop is a snapshot of the page
async function backdrop() {
  const shot = await current()?.capturePage().catch(() => null)
  return shot && !shot.isEmpty() ? { src: shot.resize({ width: 640 }).toDataURL(), ...paneBounds(space().activeId) } : null
}

async function openPalette(mode) {
  if (paletteOpen || peek) return
  float(false) // the palette needs ui at full size
  closeFind() // its box would stay clickable beside the palette, and closing it would hand focus to the page underneath
  paletteOpen = true
  const snap = await backdrop()
  if (!paletteOpen) return // closed meanwhile (Cmd+Shift+T)
  win.contentView.addChildView(ui) // re-adding moves it to the top
  const t = find(space().activeId)?.t
  ui.webContents.send('palette', { mode, url: mode === 'edit' ? t?.url || '' : '', backdrop: snap,
    ...(mode === 'new' || mode === 'edit') && { history: [...(history[space().profile]?.values() || [])].reverse(), profile: space().profile } })
  ui.webContents.focus()
}

// Peek: Shift+click a favorite (Cmd+Shift+click a pinned tab) opens it in a panel over the page,
// on the space's profile. ui.html draws the panel and its strip under the page view; Esc or a
// click outside closes it, Open as tab (Cmd+O) moves it to today.
let peek = null // { view, url, source, loading, toTab }; loading is set once its page has been asked for
const INSET = 48
const STRIP = 36
const peekBounds = () => {
  const b = contentBounds()
  return { x: b.x + INSET, y: b.y + INSET, width: b.width - 2 * INSET, height: b.height - 2 * INSET }
}
const fitPeek = () => {
  const b = peekBounds()
  peek.view.setBounds({ x: b.x + 1, y: b.y + STRIP, width: b.width - 2, height: b.height - STRIP - 1 })
}

async function openPeek(id) {
  const t = find(id)?.t
  if (!t || peek || paletteOpen || !allowed(t.url)) return
  float(false)
  closeFind() // as for the palette
  const p = peek = { view: pageView(space().profile), url: t.url, source: id }
  const snap = await backdrop()
  if (peek !== p) return
  p.view.setBorderRadius(10)
  const wc = p.view.webContents
  wc.on('did-navigate', (_, url) => { p.url = url; render() })
  wc.on('did-navigate-in-page', (_, url, main) => { if (main) { p.url = url; render() } })
  wc.on('before-input-event', (e, i) => { if (peek === p && i.type === 'keyDown' && i.key === 'Escape') { e.preventDefault(); closePeek() } })
  wc.setWindowOpenHandler(popups((u) => wc.loadURL(u)))
  pageMenu(wc)
  countMatches(wc)
  wc.on('close', () => peek === p && closePeek())
  guard(wc)
  win.contentView.addChildView(ui)
  win.contentView.addChildView(p.view)
  ui.webContents.send('palette', { mode: 'peek', backdrop: snap })
  fitPeek()
  wc.loadURL(t.url)
  p.loading = true
  if (p.toTab) return peekToTab()
  render()
  if (!findInPeek()) wc.focus()
}

// keep: the view lives on as a tab (peekToTab), so it is not closed
function closePeek(keep) {
  const p = peek
  if (!p) return
  // not closeFind: its layout() would close this peek a second time when a space switch is closing it
  if (findInPeek()) { if (!p.view.webContents.isDestroyed()) p.view.webContents.stopFindInPage('clearSelection'); finding = null }
  peek = null
  if (!keep) { win.contentView.removeChildView(p.view); if (!p.view.webContents.isDestroyed()) p.view.webContents.close() }
  win.contentView.removeChildView(ui)
  win.contentView.addChildView(ui, 0)
  render()
  current()?.focus()
}

// the peeked page moves into the tab with its form input, history and scroll. Before its
// page is asked for (the backdrop is still being taken) there is nothing to move, so openPeek does it then.
function peekToTab() {
  const p = peek
  if (!p) return
  if (!p.loading) { p.toTab = true; return }
  closePeek(true)
  newTab(p.url, p.view)
}

function closePalette() {
  if (!paletteOpen) return
  paletteOpen = false
  win.contentView.removeChildView(ui)
  win.contentView.addChildView(ui, 0)
  ui.webContents.send('palette', { mode: 'close' }) // closed from here (a shortcut), the scrim must go too
  current()?.focus()
}

const current = () => views.get(space().activeId)?.webContents
// Chrome's zoom steps; Chromium keeps one zoom per site
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]
function openFind() {
  const l = littles.get(focusedLittle())
  if (l) {
    l.find ??= { wc: l.page.webContents, text: '', req: 0, matches: 0, active: 0 }
    l.sync()
    l.bar.webContents.focus()
    return l.bar.webContents.send('find')
  }
  const wc = peek ? peek.view.webContents : current()
  if (!wc || paletteOpen) return
  float(false) // the find bar runs across the top of the page
  if (!finding) { finding = { wc, text: '', req: 0, matches: 0, active: 0 }; layout(); render() }
  ui.webContents.focus()
  ui.webContents.send('find')
}
// a new text starts a new search; the same text again steps to the next (or previous) match
function seek(f, text, forward, done) {
  if (f.wc.isDestroyed()) return
  const again = text === f.text
  f.text = text
  if (!text) { f.wc.stopFindInPage('clearSelection'); f.req = f.matches = f.active = 0; return done() }
  f.req = f.wc.findInPage(text, { forward, findNext: !again })
}
const findText = (text, forward) => finding && seek(finding, text, forward, render)
// Cmd+G and Shift+Cmd+G, in a little window for its own search, else only while the tab is what's in front
function findStep(forward) {
  const l = littles.get(focusedLittle())
  if (l) return l.find && seek(l.find, l.find.text, forward, l.sync)
  if (finding && (!peek || findInPeek()) && !paletteOpen) findText(finding.text, forward)
}
function closeFind() {
  if (!finding) return
  const { wc } = finding
  finding = null
  if (!wc.isDestroyed()) wc.stopFindInPage('clearSelection')
  layout()
  render()
  if (wc === current() || wc === peek?.view.webContents) wc.focus()
}
function zoom(d) {
  const wc = target()
  if (!wc) return
  const f = wc.getZoomFactor()
  wc.setZoomFactor(d > 0 ? ZOOMS.find((z) => z > f + 0.001) ?? 5 : d < 0 ? ZOOMS.findLast((z) => z < f - 0.001) ?? 0.25 : 1)
}
// the menu's back/forward/reload act on what is in front: a little window, else the peek
const target = () => littles.get(focusedLittle())?.page.webContents || peek?.view.webContents || current()
const back = () => target()?.navigationHistory.goBack()
const forward = () => target()?.navigationHistory.goForward()
const reload = () => { const wc = target(); if (wc?.isLoading()) wc.stop(); else wc?.reload() }
// the next or previous tab down the sidebar as it is drawn (favorites, pinned, today; a closed folder's
// tabs are skipped), wrapping around. Only while the tab is what's in front.
const shownTabs = (items) => items.flatMap((it) => (it.children ? (it.open ? shownTabs(it.children) : []) : [it]))
function stepTab(d) {
  if (paletteOpen || peek || focusedLittle()) return
  const s = space(), ids = shownTabs([...favoritesOf(s), ...s.pinned, ...s.today]).map((t) => t.id), i = ids.indexOf(s.activeId)
  const to = ids[i < 0 ? (d > 0 ? 0 : ids.length - 1) : (i + d + ids.length) % ids.length]
  if (to && to !== s.activeId) select(to)
}
// the address asked for stands in while a page hasn't loaded (or failed to)
function copyURL() {
  const l = littles.get(focusedLittle())
  const url = l ? l.page.webContents.getURL() || l.url : peek ? peek.url : find(space().activeId)?.t.url
  if (url && url !== 'about:blank') clipboard.writeText(url)
}
const toggleSidebar = () => { float(false); sidebarOpen = !sidebarOpen; layout(); render() }
// Arc's hidden sidebar: the pointer at the window's left edge slides it out over the page, and it goes when the
// pointer leaves it. ui comes up over the pages, cut to the sidebar's width so the page beside it stays live.
// Leaving is read from where the OS has the pointer, so the sidebar can't stay stuck out if ui never hears it go;
// on Linux ui's mouseleave puts it away too, as Electron can't say where the pointer is under Wayland.
// Not with the find bar open: ui cut to the sidebar's width would hide it.
function float(on) {
  if (!!floating === on || (on && (sidebarOpen || paletteOpen || peek || finding))) return
  if (on) {
    win.contentView.addChildView(ui)
    floating = setInterval(() => {
      if (win.isDestroyed()) return clearInterval(floating)
      const p = screen.getCursorScreenPoint(), b = win.getContentBounds()
      if (p.x < b.x || p.x >= b.x + Math.min(SIDEBAR, b.width) || p.y < b.y || p.y >= b.y + b.height) float(false)
    }, 100)
  } else {
    clearInterval(floating)
    floating = null
    const typing = ui.webContents.isFocused()
    win.contentView.removeChildView(ui)
    win.contentView.addChildView(ui, 0)
    if (typing) current()?.focus() // a rename left in the sidebar would otherwise keep the keyboard
  }
  layout()
  render()
}

const commands = {
  select(id) { closePalette(); select(id) },
  newSpace,
  closeTab: (id) => closeTab(id),
  importArc: () => importArc(), // never a renderer-supplied path
  // Windows and Linux have no menu bar (titleBarStyle hidden): the sidebar's menu button opens it.
  // Focus goes back to the page first, so Edit and DevTools act on it and not on the sidebar.
  // ponytail: opens at the pointer, also when the button is pressed from the keyboard
  appMenu() { target()?.focus(); Menu.getApplicationMenu()?.popup({ window: win }) },
  closePalette,
  openPalette: (mode) => openPalette(['edit', 'split'].includes(mode) ? mode : 'new'),
  split(id) { closePalette(); splitWith(id) },
  peek: openPeek,
  closePeek: () => closePeek(), // never keep from the renderer
  peekToTab,
  go(text, mode) {
    closePalette()
    const url = toURL(String(text))
    if (!loadable(url)) return
    const wc = current()
    if (mode === 'edit' && wc) wc.loadURL(url)
    else newTab(url)
  },
  showSpace: (i) => state.spaces[i] && showSpace(i),
  moveSpace: (d) => (d === 1 || d === -1) && moveSpace(d),
  find: (text, forward) => findText(String(text ?? ''), forward !== false),
  closeFind,
  back,
  forward,
  reload,
  toggleSidebar,
  openUpdate: () => update && newTab(update.url),
  restartToUpdate: () => update?.ready && updater.quitAndInstall(),
  dismissUpdate() { if (update) { state.dismissedUpdate = update.version; render() } },
  reportBug,
  floatSidebar: (on) => (on !== false ? float(true) : LINUX && float(false)),
  dismissBeta() { state.betaDismissed = true; render() },
  // a finished download shows in its folder; one that stopped partway picks up where it was
  openDownload(id) {
    const d = downloads.find((d) => d.id === id)
    if (d?.state === 'completed') shell.showItemInFolder(d.file)
    else if (d && !d.done && d.state === 'interrupted' && d.item.canResume()) d.item.resume()
  },
  // a download's ×: stops one still going, else takes it off the list (the file stays)
  dropDownload(id) {
    const d = downloads.find((d) => d.id === id)
    if (d && !d.done) d.item.cancel()
    else if (d) { downloads.splice(downloads.indexOf(d), 1); render() }
  },
  // drag and drop in the sidebar; a today tab dropped among the pinned ones is pinned, and back
  moveTab,
  editBoost,
  // the sidebar's Boost editor, as you type: an empty one is deleted
  boost(host, css, on) {
    if (typeof host !== 'string' || !host || typeof css !== 'string' || css.length > 100000) return
    state.boosts = { ...state.boosts }
    if (css.trim()) state.boosts[host] = { css, ...(!on && { off: true }) }
    else delete state.boosts[host]
    for (const v of views.values()) if (hostOf(v.webContents.getURL()) === host) boostPage(v.webContents)
    saveSoon()
  },
  boostDone: () => current()?.focus(),
  toSpace(id, i) { if (typeof id === 'string' && Number.isInteger(i)) moveToSpace(id, i) },
  reopen(id) { closePalette(); if (typeof id === 'string') reopen(id) },
  renameSpace(id, name) {
    const s = state.spaces.find((s) => s.id === id)
    name = String(name).trim().slice(0, 60)
    if (s && name) { s.name = name; render() }
  },
  toggleFolder(id) {
    const f = [...nodes(space().pinned)].find((f) => f.id === id)
    if (f?.children) { f.open = !f.open; render() }
  },
  rename(id, name) { tabs.rename(space(), id, name); render() }, // also when refused: the sidebar redraws from state
  // a rename started on a tab row: the click before it gave the keys to the page
  focusSidebar: () => ui.webContents.focus(),
}

ipcMain.on('cmd', (e, name, ...args) => {
  if (e.sender === ui.webContents && Object.hasOwn(commands, name)) return commands[name](...args)
  const w = [...littles].find(([, l]) => l.bar.webContents === e.sender)?.[0]
  if (w && Object.hasOwn(littleCommands, name)) littleCommands[name](w, ...args)
})

function menu() {
  const item = (label, accelerator, click) => ({ label, accelerator, click })
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        item('Import from Arc…', undefined, () => importArc()),
        item('Import Arc File…', undefined, pickArcFile),
        item('Chrome Web Store', undefined, () => newTab('https://chromewebstore.google.com/')),
        { label: 'Passwords', submenu: passwordMenu() },
        { type: 'separator' },
        item('Make camber the Default Browser', undefined, makeDefault),
        { type: 'separator' },
        item('Print…', 'CmdOrCtrl+P', () => target()?.print()),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Tab',
      submenu: [
        item('New Tab', 'CmdOrCtrl+T', () => openPalette('new')),
        item('Open Location', 'CmdOrCtrl+L', () => {
          const w = focusedLittle()
          if (!w) return openPalette('edit')
          littleCommands.closeFind(w, true) // the address is hidden while a search is open
          littles.get(w).bar.webContents.focus()
          littles.get(w).bar.webContents.send('palette')
        }),
        item('Close Tab', 'CmdOrCtrl+W', () => { const w = focusedLittle(); if (w) w.close(); else if (peek) closePeek(); else closeTab() }),
        item('Reopen Closed Tab', 'CmdOrCtrl+Shift+T', () => reopen()),
        item('Archived Tabs…', undefined, () => { front(); openPalette('archive') }),
        item('Boost This Site…', undefined, editBoost),
        item('Clear Archived Tabs', undefined, () => { closePalette(); state.archived = []; render() }),
        item('Clear History', undefined, () => { closePalette(); history = {}; saveHistory() }),
        item('New Little Window', 'CmdOrCtrl+Shift+N', () => little()),
        item('Open in camber', 'CmdOrCtrl+O', () => { const w = focusedLittle(); if (w) intoCamber(w); else peekToTab() }),
        item('Find in Page…', 'CmdOrCtrl+F', openFind),
        item('Find Next', 'CmdOrCtrl+G', () => findStep(true)),
        item('Find Previous', 'CmdOrCtrl+Shift+G', () => findStep(false)),
        item('Reload', 'CmdOrCtrl+R', reload),
        // Arc's Cmd+Shift+C: the address of what is in front (a little window, the peek, else the tab)
        item('Copy URL', 'CmdOrCtrl+Shift+C', copyURL),
        item('Back', 'CmdOrCtrl+[', back),
        item('Forward', 'CmdOrCtrl+]', forward),
        item('Pin / Unpin', 'CmdOrCtrl+D', togglePin),
        item('Split with…', undefined, () => space().activeId && openPalette('split')),
        item('Close Split', 'CmdOrCtrl+Shift+\\', closeSplit),
        { type: 'separator' },
        item('Always Open Links to This Site in This Space', undefined, routeHere),
        item('Forget Routing Rule for This Site', undefined, forgetRoute),
        { type: 'separator' },
        { label: 'Pop out video when leaving a tab', type: 'checkbox', checked: autoPip(), click: (m) => { state.autoPip = m.checked; render() } },
        {
          label: 'Archive After',
          submenu: [[12, '12h'], [24, '24h'], [0, 'Off']].map(([h, label]) =>
            ({ label, type: 'radio', checked: archiveHours() === h, click: () => setArchiveHours(h) })),
        },
        {
          label: 'Unload After',
          submenu: [[30, '30m'], [60, '1h'], [180, '3h'], [0, 'Off']].map(([m, label]) =>
            ({ label, type: 'radio', checked: unloadMinutes() === m, click: () => { state.unloadMinutes = m; render() } })),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        item('Next Space', MAC ? 'Cmd+Alt+Right' : 'Ctrl+Alt+Right', () => moveSpace(1)),
        item('Previous Space', MAC ? 'Cmd+Alt+Left' : 'Ctrl+Alt+Left', () => moveSpace(-1)),
        item('Next Tab', 'Ctrl+Tab', () => stepTab(1)),
        item('Previous Tab', 'Ctrl+Shift+Tab', () => stepTab(-1)),
        // Arc's Cmd+Option+Down and Up step through tabs too
        { ...item('Next Tab', MAC ? 'Cmd+Alt+Down' : 'Ctrl+Alt+Down', () => stepTab(1)), visible: false },
        { ...item('Previous Tab', MAC ? 'Cmd+Alt+Up' : 'Ctrl+Alt+Up', () => stepTab(-1)), visible: false },
        // Arc's Ctrl+1 to 9 on a Mac; a hidden item keeps its shortcut there
        ...(MAC ? [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
          ({ ...item('Space ' + n, 'Ctrl+' + n, () => state.spaces[n - 1] && showSpace(n - 1)), visible: false })) : []),
        item('Toggle Sidebar', 'CmdOrCtrl+S', toggleSidebar),
        { type: 'separator' },
        item('Actual Size', 'CmdOrCtrl+0', () => zoom(0)),
        item('Zoom In', 'CmdOrCtrl+=', () => zoom(1)),
        { ...item('Zoom In', 'CmdOrCtrl+Plus', () => zoom(1)), visible: false },
        item('Zoom Out', 'CmdOrCtrl+-', () => zoom(-1)),
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'help', submenu: [item('Report a Bug…', undefined, reportBug)] },
  ]))
}

// Downloads go straight to the Downloads folder, as in Chrome, and the sidebar lists them.
// Save Image As… still asks where: with no save path set, Electron shows its own save dialog.
const downloads = [] // { id, name, file, received, total, done, state, item }, newest last
const askWhere = [] // [webContents, url] for each Save Image As… not started yet
let downloadIds = 0
// "name (1).ext" when the name is taken. Creating the file claims the name (Electron then writes over it), so
// two downloads at once, or Report.zip and report.zip on a case-insensitive disk, never get the same file.
// Anything else (no Downloads folder, a name too long for its suffix) leaves it to Electron's save dialog.
function claimPath(dir, name) {
  const { name: base, ext } = path.parse(name)
  for (let i = 0; ; i++) {
    const file = path.join(dir, i ? `${base} (${i})${ext}` : name)
    try { fs.closeSync(fs.openSync(file, 'wx')); return file } catch (e) { if (e.code !== 'EEXIST') return }
  }
}
// running downloads always stay listed; finished ones go, oldest first, past four rows
function pruneDownloads() {
  for (let i = 0; downloads.length > 4 && i < downloads.length;) downloads[i].done ? downloads.splice(i, 1) : i++
}
function download(_, item, wc) {
  const d = { id: ++downloadIds, name: item.getFilename(), file: '', received: 0, total: item.getTotalBytes(), done: false, state: 'progressing', item }
  const ask = askWhere.findIndex(([w, url]) => w === wc && url === item.getURLChain()[0])
  const claimed = ask < 0 && claimPath(app.getPath('downloads'), d.name)
  if (ask >= 0) askWhere.splice(ask, 1)
  else if (claimed) item.setSavePath((d.file = claimed))
  downloads.push(d)
  pruneDownloads()
  const pct = () => d.total ? Math.floor((d.received * 100) / d.total) : null
  const sync = (state) => {
    const seen = d.state + pct()
    Object.assign(d, { state, received: item.getReceivedBytes(), total: item.getTotalBytes(), file: item.getSavePath() || d.file })
    if (d.file) d.name = path.basename(d.file)
    if (win.isDestroyed()) return // quitting with a download still going
    // a download of unknown size makes the Dock or taskbar bar indeterminate (macOS, Windows)
    const going = downloads.filter((x) => !x.done && x.state === 'progressing')
    const total = going.reduce((n, x) => n + x.total, 0)
    win.setProgressBar(!going.length ? -1 : going.some((x) => !x.total) ? 2 : going.reduce((n, x) => n + x.received, 0) / total)
    // the sidebar only redraws when what it shows changes, not on every chunk
    if (d.done || d.state + pct() !== seen) render()
  }
  item.on('updated', (_, state) => sync(state))
  item.once('done', (_, state) => {
    d.done = true
    // Chromium writes elsewhere until the end, so a download that never finished leaves only the claimed, empty name
    if (state !== 'completed' && claimed) fs.rm(claimed, { force: true }, () => {})
    if (state === 'cancelled') downloads.splice(downloads.indexOf(d), 1)
    else pruneDownloads()
    sync(state)
    if (state === 'completed' && MAC) app.dock.downloadFinished(d.file)
  })
  render()
}

// Google refuses sign-in from user agents that mention Electron, so look like plain Chrome
const cleanUA = (ua) => ua.replace(/ Electron\/\S+/, '').replace(new RegExp(` ${app.getName()}\\/\\S+`), '')
app.userAgentFallback = cleanUA(app.userAgentFallback)
// History: http(s) pages visited in tabs, peeks and little windows, one entry per address, newest last, per
// profile, for the command bar. 5000 per profile, in history.json beside state.json.
const HISTORY_MAX = 5000
let history = {} // profile -> Map(url -> { url, title, at })
const historyPath = () => path.join(app.getPath('userData'), 'history.json')
// Written at most every 5 s while pages change it (a page retitling itself every second can't hold it off),
// and when the window closes. A failed write is logged; history just isn't saved that time.
let historyTimer = null
function saveHistory() {
  clearTimeout(historyTimer)
  historyTimer = null
  try {
    const tmp = historyPath() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(Object.entries(history).map(([p, m]) => [p, [...m.values()]]))))
    fs.renameSync(tmp, historyPath())
  } catch (e) { console.error('history not saved:', e.message) }
}
const profileOf = (wc) => sessionProfiles.get(wc.session)
// a visit is a navigation; a new title only names the entry the page is on, it doesn't bring it back or move it up
function visited(wc, url, title) {
  const profile = /^https?:/.test(url) && profileOf(wc)
  if (!profile) return
  const m = (history[profile] ??= new Map())
  const was = m.get(url)
  m.delete(url)
  m.set(url, { url, title: title || was?.title || '', at: Date.now() })
  if (m.size > HISTORY_MAX) m.delete(m.keys().next().value)
  historyTimer ??= setTimeout(saveHistory, 5000)
}
app.on('web-contents-created', (_, wc) => {
  wc.on('did-navigate', (_, url) => visited(wc, url, ''))
  wc.on('did-navigate-in-page', (_, url, main) => main && visited(wc, url, wc.getTitle()))
  wc.on('page-title-updated', (_, title) => {
    const e = /^https?:/.test(wc.getURL()) && history[profileOf(wc)]?.get(wc.getURL())
    if (e) { e.title = title; historyTimer ??= setTimeout(saveHistory, 5000) }
  })
})

app.on('session-created', (s) => {
  s.setUserAgent(cleanUA(s.getUserAgent()))
  guardPermissions(s)
  s.on('will-download', download)
})

// without these handlers Electron grants every site whatever macOS has granted camber.
// Each origin is asked once per permission (camera and microphone separately) and the answer kept.
function guardPermissions(ses) {
  ses.setPermissionCheckHandler((wc, name, origin, details) =>
    tabs.checked(state.permissions, tabs.permOrigin(details.securityOrigin || origin, details.requestingUrl, wc?.getURL(), details.isMainFrame !== false), name, tabs.permKeys(name, [details.mediaType])))
  ses.setPermissionRequestHandler((wc, name, callback, details) => {
    const origin = tabs.permOrigin(details.securityOrigin, details.requestingUrl, wc.getURL(), details.isMainFrame !== false), keys = tabs.permKeys(name, details.mediaTypes)
    const known = () => tabs.permission(state.permissions, origin, name, keys)
    if (known() !== undefined) return callback(known())
    const key = origin + ' ' + keys.join(' ')
    if (!askers.has(key)) askers.set(key, new Set())
    askers.get(key).add(wc)
    askPermission(key, async () => {
      if (known() !== undefined) return known() // answered while this one waited its turn
      const live = [...askers.get(key)].filter((w) => !w.isDestroyed())
      if (!live.length) return false // every page that asked closed while waiting: no dialog, nothing remembered
      const { response } = await dialog.showMessageBox(ownerOf(live[0]), {
        message: `${new URL(origin).host} wants to use your ${keys.join(' and ')}`,
        buttons: ['Allow', 'Block'], defaultId: 1, cancelId: 1,
      })
      const ok = response === 0
      state.permissions ??= {}
      state.permissions[origin] = { ...state.permissions[origin], ...Object.fromEntries(keys.map((k) => [k, ok])) }
      render()
      return ok
    }).finally(() => askers.delete(key)).then(callback, () => callback(false))
  })
}
const askPermission = tabs.asker()
const askers = new Map() // question key -> the pages waiting on it, so a closed one does not answer for the rest

// Saved passwords. page-preload.js, in each page's top frame, says what was typed into a sign-in form
// and asks for the site's saved logins; the site is read off the frame, never taken from the message.
// The passwords are sealed with the OS keychain (safeStorage) and kept out of state.json, which goes to
// the sidebar whole. The keychain is touched only to save a password or to read the ones of the site
// on screen: on an unsigned Mac build macOS asks for the login password again after every update, and
// that must not happen at every launch.
let vault = { logins: [], never: [] }
const vaultPath = () => path.join(app.getPath('userData'), 'passwords.json')
// Linux: the sync calls, which refuse to work without a real keyring key (the async ones can fall back
// to a fixed key there, which protects nothing). Elsewhere the async ones, so a keychain prompt doesn't
// freeze the browser while it waits for an answer.
const LINUX = process.platform === 'linux'
const canSeal = () => !LINUX || safeStorage.isEncryptionAvailable()
const seal = async (text) => (LINUX ? safeStorage.encryptString(text) : await safeStorage.encryptStringAsync(text)).toString('base64')
async function unseal(secret) {
  try {
    const sealed = Buffer.from(secret, 'base64')
    return LINUX ? safeStorage.decryptString(sealed) : (await safeStorage.decryptStringAsync(sealed)).result
  } catch {
    return null
  }
}
function loadVault() {
  try {
    const v = JSON.parse(fs.readFileSync(vaultPath(), 'utf8'))
    const whole = (l) => passwords.site(l?.origin) && typeof l.username === 'string' && typeof l.secret === 'string'
    vault = { logins: (v.logins || []).filter(whole), never: (v.never || []).filter(passwords.site) }
  } catch (e) {
    // kept for the user, like state.json. A file that can't even be moved must not stop camber from starting
    if (e.code !== 'ENOENT') try { fs.renameSync(vaultPath(), vaultPath() + '.bad') } catch {}
  }
}
function saveVault() {
  let ok = true
  try {
    const tmp = vaultPath() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(vault, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, vaultPath())
  } catch (e) {
    ok = false
    dialog.showErrorBox('Passwords', `Could not write ${vaultPath()}, so this change is lost when camber quits.\n\n${e.message}`)
  }
  menu() // File > Passwords lists them
  // open pages keep their site's logins (page-preload.js) and ask for them again
  for (const wc of webContents.getAllWebContents()) wc.send('logins-changed')
  return ok
}

// File > Passwords > Import from CSV…: a password export from another browser or password manager. Each
// password is sealed like a saved one, replacing a login already here for the same site and name. The file
// holds every password in plain text, so camber offers to move it to the Trash afterwards.
async function importPasswords() {
  const title = 'Import Passwords'
  if (!canSeal()) return dialog.showErrorBox(title, 'Saving passwords needs a system keyring.')
  const { canceled, filePaths: [file] = [] } = await dialog.showOpenDialog(win, { title, filters: [{ name: 'CSV', extensions: ['csv'] }], properties: ['openFile'] })
  if (canceled || !file) return
  let found
  try {
    // an export of thousands of logins is well under this; anything bigger isn't one
    if (fs.statSync(file).size > 20e6) throw new Error('The file is too big to be a password export.')
    found = passwords.fromCsv(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return dialog.showErrorBox(title, `Could not read ${file}\n\n${e.message}`)
  }
  if (!found) return dialog.showErrorBox(title, 'This file has no url and password columns. Export the passwords as a CSV file from the other browser or password manager first.')
  let done = 0
  try {
    for (const l of found.logins) { passwords.put(vault, l.origin, l.username, await seal(l.password), Date.now()); done++ }
  } catch (e) {
    saveVault()
    return dialog.showErrorBox(title, `The system keychain did not seal the passwords, so the import stopped after ${done} of ${found.logins.length}.\n\n${e.message}`)
  }
  if (!saveVault()) return // it said why; the CSV stays, nothing else is offered
  const n = new Set(found.logins.map((l) => l.origin + '\n' + l.username)).size
  const { response } = await dialog.showMessageBox(win, {
    message: `Imported ${n} password${n === 1 ? '' : 's'}.`,
    detail: (found.skipped ? `${found.skipped} skipped: not an https site, or no password.\n\n` : '') + 'The CSV file holds every password in plain text. Move it to the Trash?',
    buttons: ['Move to Trash', 'Keep It'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 0) shell.trashItem(file).catch((e) => dialog.showErrorBox(title, e.message))
}

// how a site is named to the user: the host, with http:// kept so a local http site can't pass for the https one
const siteName = (origin) => origin.replace(/^https:\/\//, '')

// File > Passwords: every saved login with Copy and Delete, the sites told Never, and the switch for asking.
// ponytail: a plain menu, no search and no system password before a copy; a window of its own when the list gets long
function passwordMenu() {
  const forget = (list, x) => () => { vault[list] = vault[list].filter((y) => y !== x); saveVault() }
  return [
    ...[...vault.logins].sort((a, b) => siteName(a.origin).localeCompare(siteName(b.origin))).map((l) => ({
      label: `${siteName(l.origin)}: ${l.username || 'no username'}`,
      submenu: [
        {
          label: 'Copy Password',
          async click() {
            const password = await unseal(l.secret)
            if (password === null) dialog.showErrorBox('Passwords', 'The system keychain did not give this password back.')
            else clipboard.writeText(password)
          },
        },
        { label: 'Delete', click: forget('logins', l) },
      ],
    })),
    ...vault.never.map((o) => ({ label: `${siteName(o)}: never saved`, submenu: [{ label: 'Offer to Save Again', click: forget('never', o) }] })),
    ...(vault.logins.length + vault.never.length ? [{ type: 'separator' }] : []),
    { label: 'Import from CSV…', click: importPasswords },
    // read off the configuration only: asking the keyring itself here would be a keyring prompt at launch
    LINUX && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
      ? { label: 'Saving passwords needs a system keyring', enabled: false }
      : { label: 'Offer to Save Passwords', type: 'checkbox', checked: state.savePasswords ?? true, click: (m) => { state.savePasswords = m.checked; render() } },
  ]
}

const typedName = new WeakMap() // page -> { origin, username } from a sign-in that asks for the name on a page of its own
const typedLogin = new WeakMap() // page -> the login waiting to see whether its sign-in worked; a newer one replaces it
let questions = 0
// Electron runs preload scripts in world 999 (context isolation). page-preload.js answers there, because
// only it knows a box that a "show password" button turned into a text box
const PRELOAD_WORLD = 999
// a sign-in that failed leaves its password box on the page; one that worked takes it away or moves on.
// ponytail: looks for ten seconds, so a site that still shows a password box after signing in is never offered
async function signedIn(wc, login) {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    if (typedLogin.get(wc) !== login || wc.isDestroyed()) return false // typed again since, or the page was closed
    if (!wc.isLoading() && !await asked(wc, 'camberBoxShown()', PRELOAD_WORLD)) return true
  }
  return false
}

ipcMain.on('login-typed', async (e, m) => {
  const wc = e.sender, origin = passwords.site(e.senderFrame?.origin)
  if (!origin || e.senderFrame.parent) return
  const text = (v) => typeof v === 'string' && v.length <= 1000 ? v : ''
  let username = text(m?.username)
  const password = text(m?.password)
  if (!password) return void (username && typedName.set(wc, { origin, username }))
  // no name on the password's page: the one typed a page earlier, else the site's only saved login
  const saved = passwords.forSite(vault, origin)
  if (!username) username = typedName.get(wc)?.origin === origin ? typedName.get(wc).username : saved.length === 1 ? saved[0].username : ''
  typedName.delete(wc)
  // set before anything is awaited: whatever is typed on the page next replaces this one, so an older
  // password (a wrong one, say) can't be offered or saved after a newer one
  const login = { origin, username, password }
  typedLogin.set(wc, login)
  const waiting = () => typedLogin.get(wc) === login
  try {
    const old = passwords.match(vault, origin, username)
    if (old && await unseal(old.secret) === password) {
      // signed in with the saved one. "Last used" is kept to the minute, so a page can't make this write in a loop
      if (Date.now() - old.used > 60000) { old.used = Date.now(); saveVault() }
      return
    }
    if (!waiting() || state.savePasswords === false || vault.never.includes(origin) || !canSeal()) return
    if (!await signedIn(wc, login)) return
    // every question is its own (the numbered key): one answer never covers a second password
    const answer = await askPermission(`login ${++questions}`, async () => {
      // also when Never or the switch was chosen in a question answered before this one
      if (!waiting() || wc.isDestroyed() || vault.never.includes(origin) || state.savePasswords === false) return 1
      const update = passwords.match(vault, origin, username)
      return (await dialog.showMessageBox(ownerOf(wc), {
        message: `${update ? 'Update the saved password' : 'Save the password'} for ${siteName(origin)}?`,
        detail: username.replace(/\s+/g, ' ').slice(0, 80) || 'No username', // page text: one short line, so it can't pose as the question
        buttons: update ? ['Update', 'Not Now'] : ['Save', 'Not Now', 'Never for This Site'], defaultId: 0, cancelId: 1,
      })).response
    })
    if (!waiting()) return
    if (answer === 2) vault.never.push(origin)
    else if (answer !== 0) return
    else {
      let secret
      try {
        secret = await seal(password)
      } catch (err) {
        return dialog.showErrorBox('Passwords', `The system keychain refused, so the password for ${siteName(origin)} was not saved.\n\n${err.message}`)
      }
      if (!waiting()) return
      passwords.put(vault, origin, username, secret, Date.now())
    }
    saveVault()
  } finally {
    if (waiting()) typedLogin.delete(wc)
  }
})

// the site's logins for the fill, and the name typed a page earlier for a form that has no name box
ipcMain.handle('logins', async (e) => {
  const origin = passwords.site(e.senderFrame?.origin)
  if (!origin || e.senderFrame.parent) return { typed: '', logins: [] }
  const name = typedName.get(e.sender)
  const logins = await Promise.all(passwords.forSite(vault, origin).map(async (l) => ({ username: l.username, password: await unseal(l.secret) })))
  return { typed: name?.origin === origin ? name.username : '', logins: logins.filter((l) => l.password !== null) }
})

app.whenReady().then(async () => {
  // no file yet is the usual start; a broken one starts history over
  try { history = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(historyPath(), 'utf8'))).map(([p, list]) => [p, new Map(list.slice(-HISTORY_MAX).map((e) => [e.url, e]))])) } catch {}
  if (!solo) return
  // castLabs Electron installs or updates the Widevine CDM (Netflix, Spotify) here; a first run with no network
  // must still open, so wait at most 10 s and let playback work from the next launch
  await Promise.race([
    components.whenReady().catch((e) => console.warn('camber widevine:', e?.message)),
    new Promise((r) => setTimeout(r, 10000)),
  ])
  load()
  loadVault()
  // the tab that was on screen at quit counts as just used, then the overnight backlog goes
  const shown = find(space().activeId)
  if (shown) shown.t.lastActive = Date.now()
  archive()
  setInterval(() => { if (archive()) { layout(); render() } }, 10 * 60 * 1000)
  setInterval(() => { if (unloadMinutes()) unload(unloadMinutes()) }, 5 * 60 * 1000)
  // the sidebar's nav row is laid out around this exact traffic light position
  win = new BaseWindow(MAC
    ? { width: 1280, height: 820, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 }, backgroundColor: space().color }
    : { width: 1280, height: 820, titleBarStyle: 'hidden', titleBarOverlay: { height: CAPTION }, backgroundColor: space().color })
  // the extension toolbar element needs a non-sandboxed preload; ui.html is local and trusted
  ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: false } })
  ElectronChromeExtensions.handleCRXProtocol(session.defaultSession)
  extensionsFor(space().profile) // registers the ipc handlers the toolbar calls on load
  ui.setBackgroundColor('#00000000')
  win.contentView.addChildView(ui)
  ui.webContents.loadFile('ui.html')
  ui.webContents.once('did-finish-load', () => {
    if (!DEMO || process.env.CAMBER_UPDATE_URL) startUpdates()
    if ([...tabsOf(space())].length) showSpace(state.active)
    else if (!DEMO) newTab('https://duckduckgo.com')
    else render() // demo starts empty, ready for Import from Arc
    ready = true
    ;[...linksIn(process.argv), ...waiting].forEach(openLink)
    ;[profileIn(process.argv), ...profilesWaiting].forEach(openInProfile)
  })
  win.on('resize', () => { layout(); render() }) // render moves the split's focus ring
  win.on('closed', () => { clearTimeout(saveTimer); if (!DEMO) save(); saveHistory(); app.quit() })
  menu()
  layout()
})

// reachable from the main process inspector (--inspect), which is how the memory numbers in the README were taken
module.exports = { unload }
