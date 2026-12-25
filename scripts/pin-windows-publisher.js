const fs = require('node:fs')
const path = require('node:path')

// electron-builder skips rewriting app-update.yml when --prepackaged is set.
// Write the verified Authenticode publisher into the unpacked app before the installer build.
function pinWindowsPublisher(appOutDir, publisherName) {
  const name = String(publisherName || '').trim()
  if (!name) throw new Error('AZURE_SIGNER_NAME is missing')
  const file = path.join(appOutDir, 'resources', 'app-update.yml')
  if (!fs.existsSync(file)) throw new Error(`${file} is missing`)
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  text = text.replace(/(?:^|\n)publisherName:(?:[ \t]+.*)?(?:\n(?:[ \t]+- .*)+)*/g, '\n').replace(/^\n/, '')
  if (!text.endsWith('\n')) text += '\n'
  fs.writeFileSync(file, `${text}publisherName:\n  - ${JSON.stringify(name)}\n`)
  return file
}

if (require.main === module) {
  try {
    const file = pinWindowsPublisher(process.argv[2], process.argv[3] || process.env.AZURE_SIGNER_NAME)
    console.log(`Wrote publisherName to ${file}`)
  } catch (error) {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message}` : error.message)
    process.exitCode = 1
  }
}

module.exports = { pinWindowsPublisher }
