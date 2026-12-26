const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, net, safeStorage, session } = require('electron')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { autoUpdater } = require('electron-updater')
const paths = require('./paths')
const { preferences, guard, trustedSender, githubDevice } = require('./security')
const { createStore, createVault, core, clientId } = require('./store')
const { createRequest, ssoManager } = require('./sso')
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

  const shipped = () => ({ core, clientId })
  const sso = ssoManager({
    settings: shipped, language, theme, request: createRequest(net),
    vault: createVault(local('core.bin'), safeStorage), open: url => shell.openExternal(url),
    done(ok) {
      window?.show()
      window?.focus()
      emit({ kind: 'auth', ok })
    },
    ended() { client.reset() }
  })
  autoUpdater.logger = null
  const update = updates(autoUpdater, dialog, key => translator(language())(key), () => app.isPackaged)
  const github = createVault(local('github.bin'), safeStorage)
  const githubAuth = githubAuthManager({
    settings: shipped, sso, vault: github, emit,
    open: url => {
      const target = githubDevice(url)
      if (!target) throw new Error('githubAuthFailed')
      return shell.openExternal(target)
    }
  })
  client = controller({
    store, sso, github, githubAuth, languages, appearance,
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
    window.on('closed', () => { window = null; sso.cancel(); githubAuth.cancel(); client.reset() })
    window.loadURL(page)
  }
  createWindow()
  app.on('activate', () => { if (!window) createWindow() })
  app.on('before-quit', () => { sso.cancel(); githubAuth.cancel() })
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
