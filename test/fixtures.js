const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { buffer } = require('node:stream/consumers')
const { ZipFile } = require('yazl')
const { TARGETS, VERSION, filename } = require('../src/shared/project')

const files = [
  { path: 'blasto.toml', content: '[package]\nname = "hello"\nversion = "0.1.0"' },
  { path: 'src/main.blasto', content: 'function main(): void { console.log("Hello!"); }' }
]
const project = { name: 'hello', type: 'cli', files }
const [windows, mac, linux] = Object.keys(TARGETS)
const options = { name: project.name, type: 'cli', targets: [windows, mac, linux], version: VERSION, sign: true }
const binary = Buffer.from('an example binary')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function manifest(target = windows, signed = false) {
  return {
    signing_status: signed ? 'signed' : 'unsigned', signer: signed ? 'Blasto Inc.' : null,
    target, filename: filename(project.name, target),
    sha256: hash(binary), size: binary.length, app_type: project.type, blasto_version: VERSION,
    built_at: new Date().toISOString()
  }
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function archive(entries) {
  const zip = new ZipFile()
  const result = buffer(zip.outputStream)
  for (const [file, data] of entries) zip.addBuffer(Buffer.from(data), file)
  zip.end()
  return result
}

module.exports = { project, files, windows, mac, linux, options, binary, hash, manifest, temp, archive, token: randomUUID() }
