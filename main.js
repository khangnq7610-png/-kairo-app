const { app, BrowserWindow, ipcMain, Menu, shell, safeStorage, Notification } = require('electron')
const { createClient } = require('@supabase/supabase-js')
const WebSocket = require('ws')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

let mainWindow
let dataDir
let supabase = null
let currentSession = null
let cloudSaveTimer = null
const activeNotifications = new Set()
const AUTH_SCHEME = 'kairo'
const APP_USER_MODEL_ID = 'com.kairo.app'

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
  supabase.auth.onAuthStateChange((_event, session) => { currentSession = session || null })
}

function userSaveName(userId) {
  const safeId = String(userId || '').replace(/[^a-f0-9-]/gi, '')
  return safeId ? `kairo-user-${safeId}.json` : 'kairo-pending.json'
}

function currentUserId() {
  return currentSession?.user?.id || null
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

async function saveStateToCloud(data, expectedUserId = currentUserId()) {
  const userId = currentUserId()
  if (!supabase || !userId || userId !== expectedUserId) return { success: false, error: 'Auth session changed before save' }
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 5 * 1024 * 1024) throw new Error('Save is larger than 5 MB')
  const { error } = await supabase.from('user_states').upsert({ user_id: userId, state: data, updated_at: new Date().toISOString() })
  if (error) throw error
  return { success: true }
}

function scheduleCloudSave(data) {
  const scheduledUserId = currentUserId()
  if (!supabase || !scheduledUserId) return
  clearTimeout(cloudSaveTimer)
  cloudSaveTimer = setTimeout(() => { saveStateToCloud(data, scheduledUserId).catch(() => {}) }, 800)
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    autoHideMenuBar: true,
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
  mainWindow.on('closed', () => { mainWindow = null })
}

function isTrustedSender(event) {
  return !!(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents)
}

ipcMain.handle('save-data', async (event, data) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid data')
    writeStateToDisk(data)
    scheduleCloudSave(data)
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('load-data', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    const paths = savePaths()
    const legacyFiles = currentUserId() ? [] : [path.join(dataDir, 'kairo-save.json'), path.join(dataDir, 'kairo-save.json.bak')]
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

ipcMain.handle('migration-snapshot-list', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    return { success: true, snapshots: listMigrationSnapshots() }
  } catch (error) {
    return { success: false, snapshots: [], error: error.message }
  }
})

ipcMain.handle('migration-snapshot-load', async (event, id) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    return { success: true, snapshot: loadMigrationSnapshot(id) }
  } catch (error) {
    return { success: false, snapshot: null, error: error.message }
  }
})

ipcMain.handle('clear-data', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    clearTimeout(cloudSaveTimer)
    const paths = savePaths()
    for (const file of [paths.target, paths.temp, paths.backup]) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    if (supabase && currentUserId()) {
      const { error } = await supabase.from('user_states').delete().eq('user_id', currentUserId())
      if (error) throw error
    }
    return { success: true }
  } catch (e) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('auth-status', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  return { success: true, configured: !!supabase && authIsConfigured(), user: publicUser(currentSession?.user) }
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

ipcMain.handle('auth-sign-out', async (event) => {
  if (!isTrustedSender(event)) return { success: false, error: 'Untrusted sender' }
  clearTimeout(cloudSaveTimer)
  let warning = ''
  try {
    if (supabase) await supabase.auth.signOut({ scope: 'local' })
  } catch (error) {
    warning = error.message
  } finally {
    currentSession = null
  }
  return { success: true, warning }
})

ipcMain.handle('cloud-load', async (event) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!supabase || !currentUserId()) throw new Error('Not signed in')
    const { data, error } = await supabase.from('user_states').select('state, updated_at').eq('user_id', currentUserId()).maybeSingle()
    if (error) throw error
    return { success: true, data: data?.state || null, updatedAt: data?.updated_at || null }
  } catch (error) {
    return { success: false, data: null, error: error.message }
  }
})

ipcMain.handle('cloud-save', async (event, data) => {
  try {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid data')
    return await saveStateToCloud(data)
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
  if (deepLink) handleAuthCallback(deepLink)
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  handleAuthCallback(url)
})

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  dataDir = path.join(app.getPath('userData'), 'kairo-data')
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })

  try {
    await initAuth()
  } catch (error) {
    console.error('Auth initialization failed; continuing in guest mode:', error)
    supabase = null
    currentSession = null
  }
  createWindow()
  const startupLink = process.argv.find(value => value.startsWith(`${AUTH_SCHEME}://`))
  if (startupLink) setTimeout(() => handleAuthCallback(startupLink), 500)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
