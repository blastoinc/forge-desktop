// Windows titles an untitled dialog with the app name, which keeps its value from before the rename.
const title = 'Blasto Forge Desktop'

function updates(updater, dialog, translate, enabled, checked) {
  let manual = false
  const message = key => dialog.showMessageBox({ title, message: translate(key), detail: checked?.(), buttons: [translate('ok')] })
  updater.autoInstallOnAppQuit = false
  updater.allowDowngrade = false
  updater.allowPrerelease = false
  function failed() {
    if (manual) message('unavailable')
    manual = false
  }
  updater.on('error', failed)
  updater.on('update-not-available', () => {
    if (manual) message('current')
    manual = false
  })
  updater.on('update-downloaded', async () => {
    manual = false
    if (!enabled()) return
    const { response } = await dialog.showMessageBox({
      title, message: translate('ready'), detail: checked?.(), buttons: ['restart', 'later'].map(k => translate(k)), cancelId: 1
    })
    if (!response && enabled()) updater.quitAndInstall()
  })
  return async (interactive = false) => {
    if (!enabled()) return interactive && message('unavailable')
    manual = interactive
    try {
      const result = await updater.checkForUpdates()
      result?.downloadPromise?.catch(failed)
    } catch { failed() }
  }
}
module.exports = { updates }
