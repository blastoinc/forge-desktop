const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, net, safeStorage, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { autoUpdater } = require('electron-updater')
const paths = require('./paths')
const { preferences, guard, trustedSender, githubDevice } = require('./security')
const { createStore, createVault } = require('./store')
const { createSharedAccounts, createAccountVault, sharedAccountsPath, sharedDir, accountFromSession } = require('./shared-accounts')
const { createRequest, ssoManager } = require('./sso')
const { qrAuth } = require('./qr-auth')
const { githubAuthManager } = require('./github-auth')
const { controller } = require('./controller')
const { updates } = require('./updater')
const { macMenu } = require('./menu')
const { canvas, applyNative } = require('../shared/theme')
const { negotiate, translator } = require('../shared/i18n')

function start() {
  let window, client
  const local = file => path.join(app.getPath('userData'), file)
  const store = createStore(local('settings.json'))
  const languages = app.getPreferredSystemLanguages()
  const language = () => negotiate(store.get().language, languages)
  const theme = () => store.get().theme
  const appearance = value => applyNative(nativeTheme, value)
  const page = pathToFileURL(paths.page).href
  appearance(theme())
  if (process.platform === 'darwin') macMenu(app, Menu, product)

  function emit(data) {
    const contents = window?.webContents
    if (contents && !contents.isDestroyed() && contents.getURL() === page) contents.send('quick:event', data)
  }

  const accounts = createSharedAccounts(sharedAccountsPath())
  const legacyVault = createVault(local('core.bin'), safeStorage)
  const vault = createAccountVault(accounts, () => store.get().clientId)
  try {
    const previous = legacyVault.read()
    if (previous?.access && previous?.issuer) {
      const hadActive = !!accounts.active()
      const account = accountFromSession({
        ...previous,
        email: previous.email || '',
        displayName: previous.displayName || previous.email || previous.sub
      })
      if (account) {
        accounts.upsert(account, { activate: !hadActive })
        if (!hadActive) store.setCore(previous.issuer)
        legacyVault.save(null)
      }
    }
  } catch {}
  const sso = ssoManager({
    settings: store.get, language, theme, request: createRequest(net),
    vault, open: url => shell.openExternal(url),
    done(ok) {
      window?.show()
      window?.focus()
      restoreSession()
      emit({ kind: 'auth', ok })
    },
    ended() { client.reset() }
  })
  const qr = qrAuth({
    settings: store.get, sso, restoreSession, emit,
    request: (...args) => fetch(...args)
  })
  let activeId = null
  function restoreSession() {
    accounts.load()
    const account = accounts.active()
    if (account) {
      if (accounts.snapshot().activeAccountId !== account.id) accounts.setActive(account.id)
      store.setCore(account.coreUrl)
    }
    const nextId = accounts.snapshot().activeAccountId
    sso.reload()
    if (client && nextId !== activeId) client.reset()
    activeId = nextId
  }
  restoreSession()
  autoUpdater.logger = null
  const update = updates(autoUpdater, dialog, key => translator(language())(key), () => app.isPackaged)
  const github = createVault(local('github.bin'), safeStorage)
  const githubAuth = githubAuthManager({
    settings: store.get, sso, vault: github, emit,
    open: url => {
      const target = githubDevice(url)
      if (!target) throw new Error('githubAuthFailed')
      return shell.openExternal(target)
    }
  })
  client = controller({
    store, sso, qr, github, githubAuth, accounts, languages, appearance, restoreSession,
    downloads: app.getPath('downloads'), show: file => shell.showItemInFolder(file), emit, update
  })
  for (const name of client.channels) {
    ipcMain.handle('quick:' + name, (event, data) => {
      if (!trustedSender(event, window?.webContents, page)) return { error: 'invalidInput' }
      return client.invoke(name, data)
    })
  }
  session.defaultSession.setPermissionRequestHandler((_, __, reply) => reply(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.on('will-download', event => event.preventDefault())

  function createWindow() {
    window = new BrowserWindow({
      width: 1200, height: 840, minWidth: 880, minHeight: 640, show: false,
      icon: paths.icon, backgroundColor: canvas(nativeTheme.shouldUseDarkColors),
      webPreferences: { ...preferences, preload: paths.preload }
    })
    window.removeMenu()
    guard(window.webContents)
    window.once('ready-to-show', () => window?.show())
    window.on('focus', () => {
      if (accounts.changed()) {
        restoreSession()
        emit({ kind: 'accounts' })
      }
    })
    window.on('closed', () => { window = null; sso.cancel(); qr.cancel(); githubAuth.cancel(); client.reset() })
    window.loadURL(page)
  }
  createWindow()
  try {
    fs.watch(sharedDir(accounts.file), { persistent: false }, () => {
      if (!accounts.changed()) return
      restoreSession()
      emit({ kind: 'accounts' })
    })
  } catch {}
  app.on('activate', () => { if (!window) createWindow() })
  app.on('before-quit', () => { sso.cancel(); qr.cancel(); githubAuth.cancel() })
}

// Keep the storage identity from before the Blasto Forge rename. macOS Keychain and Linux secret
// stores find the safeStorage key by app name, and Electron reads the name before app ready.
// The explicit userData path keeps settings, session data and the instance lock in the same folder.
const product = app.getName()
const legacy = 'Blasto Quick Desktop'
app.setName(legacy)
app.setPath('userData', path.join(app.getPath('appData'), legacy))

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    window?.show()
    window?.focus()
  })
  app.whenReady().then(start)
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
}
