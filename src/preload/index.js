const { contextBridge, ipcRenderer } = require('electron')

const bridge = {}
for (const name of ['state', 'save', 'preferences', 'models', 'listRepos', 'createRepo', 'signIn', 'cancelSignIn', 'signOut',
  'signOutAll', 'switchAccount', 'addAccount', 'cancelAddAccount', 'startQrSignIn', 'startQrLink', 'cancelQr',
  'signInGitHub', 'cancelGitHubSignIn', 'signOutGitHub', 'generate', 'refine',
  'build', 'download', 'cancel', 'update']) {
  bridge[name] = data => ipcRenderer.invoke('quick:' + name, data)
}
bridge.subscribe = callback => {
  const listener = (_, data) => callback(data)
  ipcRenderer.on('quick:event', listener)
  return () => ipcRenderer.removeListener('quick:event', listener)
}
contextBridge.exposeInMainWorld('quick', bridge)
