const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, shell, safeStorage, Notification } = require('electron')
const { createClient } = require('@supabase/supabase-js')
const WebSocket = require('ws')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

let mainWindow
let tray = null
let dataDir
let supabase = null
let currentSession = null
let cloudSaveTimer = null
let cloudWritesBlocked = false
let accountDeletionInProgress = false
let isQuitting = false
let pendingShowRequested = false
let pendingAuthUrl = ''
const activeNotifications = new Set()
const AUTH_SCHEME = 'kairo'
const APP_USER_MODEL_ID = 'com.kairo.app'
const startHiddenRequested = process.argv.includes('--hidden')
// Background prefs are read from disk before the renderer loads, because the
// close/tray behaviour must be known the moment the window is created.
const backgroundPrefs = { closeToTray: false, launchAtLogin: false }

if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID)

function readAuthConfig() {
  let fileConfig = {}
  const candidates = [path.join(path.dirname(process.execPath), 'auth-config.json'), path.join(__dirname, 'auth-config.json')]
  for (const configPath of candidates) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      if (fileConfig.supabaseUrl || fileConfig.supabasePublishableKey) break
    } catch {}
  }
  return {
    supabaseUrl: process.env.KAIRO_SUPABASE_URL || fileConfig.supabaseUrl || '',
    supabasePublishableKey: process.env.KAIRO_SUPABASE_PUBLISHABLE_KEY || fileConfig.supabasePublishableKey || '',
    redirectUrl: fileConfig.redirectUrl || `${AUTH_SCHEME}://auth-callback`
  }
}

const authConfig = readAuthConfig()

function authIsConfigured() {
  return /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(authConfig.supabaseUrl) && authConfig.supabasePublishableKey.length > 20
}

function authStorePath() {
  return path.join(dataDir, 'auth-session.json')
}

function readAuthStore() {
  try { return JSON.parse(fs.readFileSync(authStorePath(), 'utf8')) } catch { return {} }
}

function writeAuthStore(store) {
  fs.writeFileSync(authStorePath(), JSON.stringify(store), 'utf8')
}

const authStorage = {
  getItem(key) {
    const item = readAuthStore()[key]
    if (!item) return null
    try {
      if (item.encrypted && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(item.value, 'base64'))
      }
      return Buffer.from(item.value, 'base64').toString('utf8')
    } catch { return null }
  },
  setItem(key, value) {
    const store = readAuthStore()
    const encrypted = safeStorage.isEncryptionAvailable()
    const buffer = encrypted ? safeStorage.encryptString(value) : Buffer.from(value, 'utf8')
    store[key] = { encrypted, value: buffer.toString('base64') }
    writeAuthStore(store)
  },
  removeItem(key) {
    const store = readAuthStore()
    delete store[key]
    writeAuthStore(store)
  }
}

function publicUser(user) {
  if (!user) return null
  return {
    id: user.id,
    email: user.email || '',
    name: user.user_metadata?.full_name || user.user_metadata?.name || '',
    avatarUrl: user.user_metadata?.avatar_url || user.user_metadata?.picture || ''
  }
}

async function initAuth() {
  if (!authIsConfigured()) return
  supabase = createClient(authConfig.supabaseUrl, authConfig.supabasePublishableKey, {
    auth: { storage: authStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, flowType: 'pkce' },
    realtime: { transport: WebSocket }
  })
  const { data } = await supabase.auth.getSession()
  currentSession = data.session || null
  if (currentSession) {
    const verified = await supabase.auth.getUser()
    if (verified.error || !verified.data.user) {
      await supabase.auth.signOut()
      currentSession = null
    } else {
      currentSession = { ...currentSession, user: verified.data.user }
    }
  }
  supabase.auth.onAuthStateChange((event, session) => {
    const previousUserId = currentUserId()
    currentSession = session || null
    const nextUserId = currentUserId()
    if (previousUserId !== nextUserId) {
      clearCloudQueue()
      mainWindow?.webContents.send('auth-changed', {
        success: true,
        event: nextUserId ? event || 'SIGNED_IN' : 'SIGNED_OUT',
        user: publicUser(currentSession?.user),
      })
    }
  })
}

function userSaveName(userId) {
  const safeId = String(userId || '').replace(/[^a-f0-9-]/gi, '')
  return safeId ? `kairo-user-${safeId}.json` : 'kairo-pending.json'
}

function currentUserId() {
  return currentSession?.user?.id || null
}

function expectedUserMatches(expectedUserId) {
  if (typeof expectedUserId === 'undefined') return true
  return currentUserId() === (expectedUserId || null)
}

function savePaths(userId = currentUserId()) {
  const target = path.join(dataDir, userSaveName(userId))
  return { target, temp: `${target}.tmp`, backup: `${target}.bak` }
}

function migrationSnapshotsDir() {
  return path.join(dataDir, 'migration-snapshots')
}

function safeSnapshotLabel(label) {
  return String(label || 'snapshot').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'snapshot'
}

function migrationSnapshotPath(id) {
  const safeId = path.basename(String(id || ''))
  if (safeId !== id || !/^[a-zA-Z0-9._-]+\.json$/.test(safeId)) throw new Error('Invalid snapshot id')
  return path.join(migrationSnapshotsDir(), safeId)
}

function saveMigrationSnapshot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid snapshot')
  if (!payload.state || typeof payload.state !== 'object' || Array.isArray(payload.state)) throw new Error('Invalid snapshot state')
  const createdAt = new Date(payload.createdAt || Date.now()).toISOString()
  const label = safeSnapshotLabel(payload.label)
  const snapshot = {
    schemaVersion: 1,
    createdAt,
    label,
    userId: String(payload.userId || ''),
    state: payload.state
  }
  const json = JSON.stringify(snapshot)
  if (Buffer.byteLength(json, 'utf8') > 6 * 1024 * 1024) throw new Error('Snapshot is larger than 6 MB')
  const dir = migrationSnapshotsDir()
  fs.mkdirSync(dir, { recursive: true })
  const timestamp = createdAt.replace(/[:.]/g, '-')
  const id = `${timestamp}-${label}-${crypto.randomBytes(4).toString('hex')}.json`
  const target = path.join(dir, id)
  const temp = `${target}.tmp`
  fs.writeFileSync(temp, json, 'utf8')
  fs.renameSync(temp, target)
  return { id, createdAt, label, userId: snapshot.userId }
}

function listMigrationSnapshots() {
  const dir = migrationSnapshotsDir()
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter(file => file.endsWith('.json'))
    .map(id => {
      try {
        const snapshot = JSON.parse(fs.readFileSync(path.join(dir, id), 'utf8'))
        return { id, createdAt: snapshot.createdAt || '', label: snapshot.label || 'snapshot', userId: snapshot.userId || '' }
      } catch { return null }
    })
    .filter(Boolean)
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''))
}

function loadMigrationSnapshot(id) {
  const snapshot = JSON.parse(fs.readFileSync(migrationSnapshotPath(id), 'utf8'))
  if (!snapshot?.state || typeof snapshot.state !== 'object' || Array.isArray(snapshot.state)) throw new Error('Snapshot is invalid')
  return snapshot
}

function writeStateToDisk(data, userId = currentUserId()) {
  const json = JSON.stringify(data)
  if (Buffer.byteLength(json, 'utf8') > 5 * 1024 * 1024) throw new Error('Save is larger than 5 MB')
  const { target, temp, backup } = savePaths(userId)
  fs.writeFileSync(temp, json, 'utf8')
  if (fs.existsSync(target)) fs.copyFileSync(target, backup)
  if (fs.existsSync(target)) fs.unlinkSync(target)
  fs.renameSync(temp, target)
}

const activeCloudWrites = new Set()

async function saveStateToCloud(data, expectedUserId = currentUserId(), signal = null) {
  const operation = (async () => {
    const userId = currentUserId()
    if (!supabase || !userId || userId !== expectedUserId) return { success: false, error: 'Auth session changed before save' }
    if (cloudWritesBlocked) return { success: false, error: 'Cloud writes are temporarily paused' }
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 5 * 1024 * 1024) throw new Error('Save is larger than 5 MB')
    let query = supabase.from('user_states').upsert({ user_id: userId, state: data, updated_at: new Date().toISOString() })
    if (signal) query = query.abortSignal(signal)
    const { error } = await query
    if (error) throw error
    return { success: true }
  })()
  activeCloudWrites.add(operation)
  try {
    return await operation
  } finally {
    activeCloudWrites.delete(operation)
  }
}

async function waitForActiveCloudWrites() {
  if (!activeCloudWrites.size) return
  await Promise.allSettled([...activeCloudWrites])
}

// ─── CLOUD SYNC STATE ────────────────────────────────────────────────────────
// Background saves used to swallow errors: a network drop meant "Backup &
// Sync" silently stopped backing up. This small state machine retries with
// backoff and keeps the renderer informed so the UI can show "not synced".
const CLOUD_RETRY_DELAYS_MS = [30000, 60000, 120000, 300000]
let cloudRetryTimer = null
let latestCloudSave = null
let cloudSaveRevision = 0
let cloudSyncGeneration = 0
let cloudSaveAbortController = null
let cloudSaveInFlight = null
let lastCloudSignature = ''
const cloudSync = { status: 'idle', lastError: '', lastSyncedAt: '', retryCount: 0, pending: false }

function cloudStateSignature(data) {
  const comparable = { ...data }
  delete comparable.updatedAt
  return crypto.createHash('sha256').update(JSON.stringify(comparable)).digest('hex')
}

function setCloudSyncState(patch) {
  Object.assign(cloudSync, patch)
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cloud-sync-status', { ...cloudSync })
  }
}

function clearCloudQueue(status = 'idle') {
  clearTimeout(cloudSaveTimer)
  clearTimeout(cloudRetryTimer)
  cloudSaveTimer = null
  cloudRetryTimer = null
  cloudSyncGeneration += 1
  if (cloudSaveAbortController) cloudSaveAbortController.abort()
  const settlingWrite = cloudSaveInFlight
  latestCloudSave = null
  lastCloudSignature = ''
  setCloudSyncState({ status, lastError: '', lastSyncedAt: '', retryCount: 0, pending: false })
  return settlingWrite ? settlingWrite.catch(() => {}) : Promise.resolve()
}

async function attemptCloudSave() {
  const queued = latestCloudSave
  const userId = currentUserId()
  if (!supabase || !userId || !queued) return
  if (queued.userId !== userId) {
    clearCloudQueue()
    return
  }
  if (cloudSync.status === 'syncing') return
  clearTimeout(cloudRetryTimer)
  cloudRetryTimer = null
  const generation = cloudSyncGeneration
  const controller = new AbortController()
  cloudSaveAbortController = controller
  setCloudSyncState({ status: 'syncing', pending: true })
  const savePromise = saveStateToCloud(queued.data, queued.userId, controller.signal)
  cloudSaveInFlight = savePromise
  try {
    const result = await savePromise
    if (generation !== cloudSyncGeneration || queued.userId !== currentUserId()) return
    if (!result || result.success !== true) throw new Error(result?.error || 'Cloud save failed')
    const syncedAt = new Date().toISOString()
    lastCloudSignature = queued.signature
    // Newer data arrived while this attempt was in flight — save it too.
    if (latestCloudSave?.revision !== queued.revision) {
      setCloudSyncState({ status: 'idle', lastError: '', lastSyncedAt: syncedAt, retryCount: 0, pending: true })
      void attemptCloudSave()
    } else {
      latestCloudSave = null
      setCloudSyncState({ status: 'synced', lastError: '', lastSyncedAt: syncedAt, retryCount: 0, pending: false })
    }
  } catch (error) {
    if (generation !== cloudSyncGeneration || queued.userId !== currentUserId()) return
    if (String(error.message).includes('Auth session changed')) {
      clearCloudQueue()
      return
    }
    const retryCount = cloudSync.retryCount + 1
    const delay = CLOUD_RETRY_DELAYS_MS[Math.min(retryCount - 1, CLOUD_RETRY_DELAYS_MS.length - 1)]
    setCloudSyncState({ status: 'error', lastError: String(error.message || 'Cloud save failed'), retryCount, pending: true })
    cloudRetryTimer = setTimeout(() => { attemptCloudSave() }, delay)
  } finally {
    if (cloudSaveInFlight === savePromise) cloudSaveInFlight = null
    if (cloudSaveAbortController === controller) cloudSaveAbortController = null
  }
}

function scheduleCloudSave(data, expectedUserId = currentUserId()) {
  const userId = currentUserId()
  if (!supabase || !userId || userId !== expectedUserId || cloudWritesBlocked) return
  const signature = cloudStateSignature(data)
  if (!latestCloudSave && signature === lastCloudSignature) return
  latestCloudSave = { userId, data, signature, revision: ++cloudSaveRevision }
  setCloudSyncState({ pending: true })
  // A newer state should replace the queued payload without collapsing the
  // current offline backoff window.
  if (cloudSync.status === 'error' && cloudRetryTimer) return
  clearTimeout(cloudSaveTimer)
  if (cloudSync.status === 'syncing') return
  cloudSaveTimer = setTimeout(() => { attemptCloudSave() }, 800)
}

async function handleAuthCallback(rawUrl) {
  if (!supabase || !rawUrl?.startsWith(`${AUTH_SCHEME}://`)) return
  try {
    const url = new URL(rawUrl)
    const oauthError = url.searchParams.get('error_description') || url.searchParams.get('error')
    if (oauthError) throw new Error(oauthError)
    const code = url.searchParams.get('code')
    if (!code) throw new Error('Google did not return an authorization code')
    const { data, error } = await supabase.auth.exchangeCodeForSession(code)
    if (error) throw error
    currentSession = data.session
    mainWindow?.webContents.send('auth-changed', { success: true, user: publicUser(data.user) })
    if (mainWindow) { mainWindow.show(); mainWindow.focus() }
  } catch (error) {
    mainWindow?.webContents.send('auth-changed', { success: false, error: error.message })
  }
}

// ─── BACKGROUND / TRAY PREFS ─────────────────────────────────────────────────
function backgroundPrefsPath() {
  return path.join(dataDir, 'window-prefs.json')
}

function loadBackgroundPrefs() {
  try {
    const saved = JSON.parse(fs.readFileSync(backgroundPrefsPath(), 'utf8'))
    backgroundPrefs.closeToTray = saved.closeToTray === true
    backgroundPrefs.launchAtLogin = saved.launchAtLogin === true
    if (backgroundPrefs.launchAtLogin) backgroundPrefs.closeToTray = true
  } catch {}
}

function loginItemOptions() {
  if (process.defaultApp) {
    return { path: process.execPath, args: [path.resolve(process.argv[1]), '--hidden'] }
  }
  return { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--hidden'] }
}

function applyLoginItem() {
  const target = loginItemOptions()
  app.setLoginItemSettings({ openAtLogin: backgroundPrefs.launchAtLogin, ...target })
  return app.getLoginItemSettings(target)
}

function reconcileLoginItemFromSystem() {
  try {
    const loginState = app.getLoginItemSettings(loginItemOptions())
    const actualLaunchAtLogin = loginState.openAtLogin === true
    if (backgroundPrefs.launchAtLogin === actualLaunchAtLogin) return
    backgroundPrefs.launchAtLogin = actualLaunchAtLogin
    if (actualLaunchAtLogin) backgroundPrefs.closeToTray = true
    writeBackgroundPrefs()
  } catch (error) {
    console.error('Could not read launch-at-login preference:', error)
  }
}

function writeBackgroundPrefs() {
  const target = backgroundPrefsPath()
  const temp = `${target}.tmp`
  fs.writeFileSync(temp, JSON.stringify(backgroundPrefs), 'utf8')
  if (fs.existsSync(target)) fs.unlinkSync(target)
  fs.renameSync(temp, target)
}

function updateTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Kairo', click: showMainWindow },
    { type: 'separator' },
    { label: 'Quit Kairo', click: () => { isQuitting = true; app.quit() } },
  ]))
}

function ensureTray() {
  if (tray && !tray.isDestroyed()) return true
  try {
    const source = nativeImage.createFromPath(path.join(__dirname, 'public', 'icon.png'))
    if (source.isEmpty()) throw new Error('Tray icon could not be loaded')
    const image = process.platform === 'win32' ? source.resize({ width: 16, height: 16 }) : source
    tray = new Tray(image)
    tray.setToolTip('Kairo')
    tray.on('double-click', showMainWindow)
    updateTrayMenu()
    return true
  } catch (error) {
    tray = null
    console.error('Tray unavailable:', error)
    return false
  }
}

function destroyTray() {
  if (!tray) return
  try { tray.destroy() } catch {}
  tray = null
}

function syncTrayState() {
  if (backgroundPrefs.closeToTray || backgroundPrefs.launchAtLogin) return ensureTray()
  destroyTray()
  return false
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ show: true })
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

ipcMain.handle('get-background-prefs', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  return { success: true, ...backgroundPrefs }
})

ipcMain.handle('set-background-prefs', async (event, prefs) => {
  const previous = { ...backgroundPrefs }
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    const nextLaunchAtLogin = prefs?.launchAtLogin === true
    backgroundPrefs.closeToTray = prefs?.closeToTray === true || nextLaunchAtLogin
    backgroundPrefs.launchAtLogin = nextLaunchAtLogin
    const loginState = applyLoginItem()
    if (backgroundPrefs.launchAtLogin && !loginState.openAtLogin) {
      throw new Error('Windows did not confirm launch at startup')
    }
    const trayAvailable = syncTrayState()
    if (backgroundPrefs.closeToTray && !trayAvailable) {
      throw new Error('System tray is unavailable, so background mode was not enabled')
    }
    writeBackgroundPrefs()
    return { success: true, ...backgroundPrefs }
  } catch (error) {
    Object.assign(backgroundPrefs, previous)
    try { applyLoginItem() } catch {}
    try { syncTrayState() } catch {}
    try { writeBackgroundPrefs() } catch {}
    return { success: false, ...backgroundPrefs, error: error.message }
  }
})

function createWindow({ show = true } = {}) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    autoHideMenuBar: true,
    show,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.loadFile('public/index.html')
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) event.preventDefault()
  })
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cloud-sync-status', { ...cloudSync })
  })
  // Closing to tray keeps the renderer (and its reminder loop) alive.
  mainWindow.on('close', (event) => {
    if (!isQuitting && backgroundPrefs.closeToTray && ensureTray()) {
      event.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.on('closed', () => { mainWindow = null })
}

function isTrustedSender(event) {
  return !!(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents)
}

ipcMain.handle('save-data', async (event, data, expectedUserId) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (cloudWritesBlocked) throw new Error('Saving is temporarily paused')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid data')
    if (!expectedUserMatches(expectedUserId)) {
      return { success: false, stale: true, error: 'Auth session changed before save' }
    }
    const userId = currentUserId()
    writeStateToDisk(data, userId)
    scheduleCloudSave(data, userId)
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('load-data', async (event, expectedUserId) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!expectedUserMatches(expectedUserId)) throw new Error('Auth session changed before local load')
    const userId = currentUserId()
    const paths = savePaths(userId)
    const legacyFiles = userId ? [] : [path.join(dataDir, 'kairo-save.json'), path.join(dataDir, 'kairo-save.json.bak')]
    for (const file of [paths.target, paths.backup, ...legacyFiles]) {
      if (!fs.existsSync(file)) continue
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (data && typeof data === 'object' && !Array.isArray(data)) return { success: true, data }
      } catch {}
    }
    return { success: false, data: null }
  } catch (e) {
    return { success: false, data: null }
  }
})

ipcMain.handle('migration-snapshot-save', async (event, payload) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    return { success: true, snapshot: saveMigrationSnapshot(payload) }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle('migration-snapshot-list', async (event, expectedOwner) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    const activeOwner = currentUserId() || 'guest'
    if (!expectedOwner || expectedOwner !== activeOwner) {
      return { success: false, stale: true, snapshots: [], error: 'Active profile changed before listing snapshots' }
    }
    return {
      success: true,
      snapshots: listMigrationSnapshots().filter(snapshot => String(snapshot.userId || 'guest') === expectedOwner),
    }
  } catch (error) {
    return { success: false, snapshots: [], error: error.message }
  }
})

ipcMain.handle('migration-snapshot-load', async (event, id, expectedOwner) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    const activeOwner = currentUserId() || 'guest'
    if (!expectedOwner || expectedOwner !== activeOwner) {
      return { success: false, stale: true, snapshot: null, error: 'Active profile changed before loading snapshot' }
    }
    const snapshot = loadMigrationSnapshot(id)
    if (String(snapshot.userId || 'guest') !== expectedOwner) {
      return { success: false, snapshot: null, error: 'Snapshot belongs to another profile' }
    }
    return { success: true, snapshot }
  } catch (error) {
    return { success: false, snapshot: null, error: error.message }
  }
})

ipcMain.handle('cloud-sync-status', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  return { success: true, ...cloudSync }
})

ipcMain.handle('cloud-retry', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!supabase || !currentUserId()) return { success: false, error: 'Not signed in' }
    if (!latestCloudSave) return { success: true, status: cloudSync.status }
    cloudSync.retryCount = 0
    void attemptCloudSave()
    return { success: true }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle('clear-data', async (event, expectedUserId) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  const userId = currentUserId()
  if (!expectedUserMatches(expectedUserId)) {
    return { success: false, stale: true, error: 'Auth session changed before data reset' }
  }
  cloudWritesBlocked = true
  try {
    await clearCloudQueue()
    await waitForActiveCloudWrites()
    if (!expectedUserMatches(expectedUserId)) {
      return { success: false, stale: true, error: 'Auth session changed before data reset' }
    }
    const paths = savePaths(userId)
    for (const file of [paths.target, paths.temp, paths.backup]) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    if (supabase && userId) {
      const { error } = await supabase.from('user_states').delete().eq('user_id', userId)
      if (error) throw error
    }
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  } finally {
    cloudWritesBlocked = false
  }
})

ipcMain.handle('auth-status', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  return { success: true, configured: !!supabase && authIsConfigured(), user: publicUser(currentSession?.user) }
})

ipcMain.handle('account-delete', async (event, confirmation, expectedUserId) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  if (String(confirmation || '').trim().toUpperCase() !== 'DELETE') {
    return { success: false, error: 'Confirmation did not match' }
  }
  if (accountDeletionInProgress || cloudWritesBlocked) {
    return { success: false, error: 'Another account operation is in progress' }
  }
  const userId = currentUserId()
  if (!supabase || !userId) return { success: false, error: 'Not signed in' }
  if (!expectedUserId || userId !== expectedUserId) {
    return { success: false, stale: true, error: 'Auth session changed before account deletion' }
  }

  accountDeletionInProgress = true
  cloudWritesBlocked = true
  let remoteDeleted = false
  const warnings = []
  try {
    await clearCloudQueue()
    await waitForActiveCloudWrites()
    if (currentUserId() !== userId) throw new Error('Auth session changed before deletion')

    // delete_user() is a security-definer RPC. Once this succeeds, the remote
    // deletion is committed and all later cleanup failures become warnings.
    const { error } = await supabase.rpc('delete_user', { expected_user_id: userId })
    if (error) throw error
    remoteDeleted = true

    // A different account may have become active in another auth surface while
    // the RPC was in flight. Never sign out or remove that newer session.
    if (currentUserId() === userId) {
      try {
        await supabase.auth.signOut({ scope: 'local' })
      } catch (error) {
        warnings.push(`Could not clear the Supabase session: ${error.message}`)
      }
      if (currentUserId() === userId) currentSession = null
    }
    try {
      const paths = savePaths(userId)
      for (const file of [paths.target, paths.temp, paths.backup]) {
        if (fs.existsSync(file)) fs.unlinkSync(file)
      }
    } catch (error) {
      warnings.push(`Could not remove the account save: ${error.message}`)
    }
    try {
      const dir = migrationSnapshotsDir()
      if (fs.existsSync(dir)) {
        for (const file of fs.readdirSync(dir)) {
          if (!file.endsWith('.json') && !file.endsWith('.json.tmp')) continue
          const target = path.join(dir, file)
          let snapshot = null
          try {
            snapshot = JSON.parse(fs.readFileSync(target, 'utf8'))
          } catch {
            continue
          }
          if (snapshot?.userId === userId) fs.unlinkSync(target)
        }
      }
    } catch (error) {
      warnings.push(`Could not remove every recovery snapshot: ${error.message}`)
    }
    if (!currentUserId()) {
      try {
        if (fs.existsSync(authStorePath())) fs.unlinkSync(authStorePath())
      } catch (error) {
        warnings.push(`Could not remove the local auth session: ${error.message}`)
      }
    }
    return { success: true, deletedUserId: userId, warning: warnings.join(' ') }
  } catch (error) {
    if (remoteDeleted) {
      warnings.push(error.message)
      return { success: true, deletedUserId: userId, warning: `Account deleted, but local cleanup was incomplete: ${warnings.join(' ')}` }
    }
    return { success: false, error: error.message }
  } finally {
    accountDeletionInProgress = false
    cloudWritesBlocked = false
  }
})

ipcMain.handle('auth-google', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!supabase) return { success: false, configured: false, error: 'Google sign-in is not configured yet' }
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: authConfig.redirectUrl, skipBrowserRedirect: true }
    })
    if (error) throw error
    if (!data?.url) throw new Error('No Google authorization URL was returned')
    await shell.openExternal(data.url)
    return { success: true, configured: true }
  } catch (error) {
    return { success: false, configured: authIsConfigured(), error: error.message }
  }
})

ipcMain.handle('auth-sign-out', async (event, expectedUserId) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  if (!expectedUserMatches(expectedUserId)) {
    return { success: false, stale: true, error: 'Auth session changed before sign-out' }
  }
  const userId = currentUserId()
  cloudWritesBlocked = true
  let warning = ''
  try {
    await clearCloudQueue()
    await waitForActiveCloudWrites()
    if (!expectedUserMatches(expectedUserId)) {
      return { success: false, stale: true, error: 'Auth session changed before sign-out' }
    }
    if (supabase) {
      await supabase.auth.signOut({ scope: 'local' })
      if (currentUserId() && currentUserId() !== userId) {
        return { success: false, stale: true, error: 'Auth session changed during sign-out' }
      }
    }
  } catch (error) {
    warning = error.message
  } finally {
    cloudWritesBlocked = false
  }
  if (currentUserId() === userId) currentSession = null
  return { success: true, warning }
})

ipcMain.handle('cloud-load', async (event, expectedUserId = '') => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    const userId = currentUserId()
    if (!supabase || !userId) throw new Error('Not signed in')
    if (expectedUserId && userId !== expectedUserId) throw new Error('Auth session changed before cloud load')
    const { data, error } = await supabase.from('user_states').select('state, updated_at').eq('user_id', userId).maybeSingle()
    if (error) throw error
    if (currentUserId() !== userId) {
      return { success: false, stale: true, data: null, error: 'Auth session changed during cloud load' }
    }
    return { success: true, data: data?.state || null, updatedAt: data?.updated_at || null }
  } catch (error) {
    return { success: false, data: null, error: error.message }
  }
})

ipcMain.handle('cloud-save', async (event, data, expectedUserId = '') => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (cloudWritesBlocked) throw new Error('Cloud writes are temporarily paused')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid data')
    const userId = currentUserId()
    if (expectedUserId && userId !== expectedUserId) throw new Error('Auth session changed before cloud save')
    const result = await saveStateToCloud(data, userId)
    if (currentUserId() !== userId) {
      return { success: false, stale: true, error: 'Auth session changed during cloud save' }
    }
    if (result?.success && userId === currentUserId()) {
      lastCloudSignature = cloudStateSignature(data)
      setCloudSyncState({
        status: latestCloudSave ? cloudSync.status : 'synced',
        lastError: '',
        lastSyncedAt: new Date().toISOString(),
        retryCount: latestCloudSave ? cloudSync.retryCount : 0,
        pending: !!latestCloudSave,
      })
    }
    return result
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle('notify', async (event, payload) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!Notification.isSupported()) return { success: false, error: 'Notifications are not supported on this system' }
    const title = String(payload?.title || 'Kairo').slice(0, 80)
    const body = String(payload?.body || '').slice(0, 200)
    const notification = new Notification({ title, body, icon: path.join(__dirname, 'public', 'icon.png'), silent: false })
    activeNotifications.add(notification)
    let settled = false
    let fallbackTimer = null
    const retentionTimer = setTimeout(() => activeNotifications.delete(notification), 5 * 60 * 1000)
    const release = () => {
      clearTimeout(retentionTimer)
      activeNotifications.delete(notification)
    }
    notification.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow()
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      release()
    })
    notification.once('close', release)
    return await new Promise(resolve => {
      const finish = result => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        resolve(result)
      }
      notification.once('show', () => finish({ success: true }))
      notification.once('failed', (_event, error) => {
        release()
        finish({ success: false, error: String(error || 'Notification delivery failed') })
      })
      try {
        notification.show()
      } catch (error) {
        release()
        finish({ success: false, error: error.message })
        return
      }
      // Some Windows builds do not emit "show" consistently even after
      // accepting the toast. Keep the object alive and treat that as queued.
      if (!settled) fallbackTimer = setTimeout(() => finish({ success: true }), 1200)
    })
  } catch (error) {
    return { success: false, error: error.message }
  }
})

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.quit()

if (process.defaultApp) {
  if (process.argv.length >= 2) app.setAsDefaultProtocolClient(AUTH_SCHEME, process.execPath, [path.resolve(process.argv[1])])
} else {
  app.setAsDefaultProtocolClient(AUTH_SCHEME)
}

app.on('second-instance', (_event, commandLine) => {
  const deepLink = commandLine.find(value => value.startsWith(`${AUTH_SCHEME}://`))
  if (deepLink) pendingAuthUrl = deepLink
  pendingShowRequested = true
  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow()
    pendingShowRequested = false
    if (pendingAuthUrl && supabase) {
      const authUrl = pendingAuthUrl
      pendingAuthUrl = ''
      void handleAuthCallback(authUrl)
    }
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  pendingAuthUrl = url
  if (mainWindow && !mainWindow.isDestroyed() && supabase) {
    const authUrl = pendingAuthUrl
    pendingAuthUrl = ''
    void handleAuthCallback(authUrl)
  }
})

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  dataDir = path.join(app.getPath('userData'), 'kairo-data')
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })

  loadBackgroundPrefs()
  reconcileLoginItemFromSystem()

  try {
    await initAuth()
  } catch (error) {
    console.error('Auth initialization failed; continuing in guest mode:', error)
    supabase = null
    currentSession = null
  }
  const canStartHidden = startHiddenRequested && backgroundPrefs.launchAtLogin && ensureTray()
  createWindow({ show: pendingShowRequested || !canStartHidden })
  pendingShowRequested = false
  syncTrayState()
  const startupLink = pendingAuthUrl || process.argv.find(value => value.startsWith(`${AUTH_SCHEME}://`))
  pendingAuthUrl = ''
  if (startupLink) setTimeout(() => handleAuthCallback(startupLink), 500)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow({ show: true })
    else showMainWindow()
  })
})

app.on('before-quit', () => { isQuitting = true })

app.on('window-all-closed', () => {
  // A renderer crash or an unexpected close must not silently kill reminders
  // while background mode is enabled. The tray can recreate the window.
  if (process.platform === 'darwin') return
  if (backgroundPrefs.closeToTray && ensureTray()) return
  app.quit()
})
