// Electron copies the app name into the About, Hide and Quit labels when it builds the menu.
// Build Electron's default macOS menu with the product name, then restore the storage identity.
function macMenu(app, Menu, product) {
  const identity = app.getName()
  app.setName(product)
  try {
    Menu.setApplicationMenu(Menu.buildFromTemplate(
      ['appMenu', 'fileMenu', 'editMenu', 'viewMenu', 'windowMenu'].map(role => ({ role }))
    ))
  } finally { app.setName(identity) }
}
module.exports = { macMenu }
