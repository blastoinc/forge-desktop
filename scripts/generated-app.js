const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const {
  TARGETS, SIGNER, VERSION, MAX_FILES, MAX_BYTES, validatePath, validateFiles,
  validateOptions, decodePayload, filename
} = require('../src/shared/project')

const environments = { win32: 'blasto-windows-signing', darwin: 'blasto-mac-signing', linux: 'blasto-linux-signing' }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function payloadFiles(inputs) {
  const { project_payload: payload, project_ref: ref } = inputs
  if (!!payload === !!ref) throw new Error('Specify exactly one project source')
  if (ref && (!/^[a-zA-Z0-9][\w./-]{0,159}$/.test(ref) || ref.includes('..'))) throw new Error('Invalid project ref')
  return payload ? decodePayload(payload) : null
}

function buildOptions(inputs) {
  if (!['true', 'false'].includes(String(inputs.sign ?? false))) throw new Error('Invalid signing preference')
  return validateOptions({
    name: inputs.project_name, type: inputs.app_type, version: inputs.blasto_version || VERSION,
    targets: inputs.targets.split(',').map(t => t.trim()), sign: String(inputs.sign) === 'true'
  })
}

function plan(inputs) {
  payloadFiles(inputs)
  const options = buildOptions(inputs)
  const include = options.targets.map(target => {
    const { runner, platform } = TARGETS[target]
    return { target, runner, platform, environment: options.sign ? environments[platform] : 'unsigned' }
  })
  return { options, include }
}

function refFiles(root) {
  const files = []
  function visit(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const file = path.join(dir, entry.name)
      const name = prefix + entry.name
      if (entry.isSymbolicLink()) throw new Error('Links are not allowed')
      if (entry.isDirectory()) visit(file, name + '/')
      else if (name === 'blasto.toml' || name.endsWith('.blasto')) {
        validatePath(name)
        if (!entry.isFile() || fs.statSync(file).size > MAX_BYTES || files.length >= MAX_FILES) throw new Error('Project too large')
        files.push({ path: name, content: new TextDecoder('utf8', { fatal: true }).decode(fs.readFileSync(file)) })
      }
    }
  }
  visit(root)
  return validateFiles(files)
}

function materialize(files, root) {
  const entries = validateFiles(files)
  fs.mkdirSync(root)
  for (const { path: name, content } of entries) {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { flag: 'wx' })
  }
}

function verified(bytes, sums, asset) {
  const lines = sums.trim().split(/\r?\n/).map(line => line.match(/^([a-fA-F0-9]{64})\s+\*?(\S+)$/))
  const matches = lines.filter(m => m && m[2] === asset)
  if (matches.length !== 1 || matches[0][1].toLowerCase() !== hash(bytes)) throw new Error('Compiler checksum mismatch')
}

async function installCompiler(root, version, target) {
  const asset = `blasto-${version}-${TARGETS[target].asset}`
  const base = `https://github.com/blastoinc/blasto/releases/download/v${version}/`
  async function get(name) {
    const response = await fetch(base + name, { signal: AbortSignal.timeout(120000) })
    if (!response.ok) throw new Error('Compiler download failed')
    return Buffer.from(await response.arrayBuffer())
  }
  const [bytes, sums] = await Promise.all([get(asset), get('SHA256SUMS')])
  verified(bytes, sums.toString('utf8'), asset)
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, asset), bytes)
  // Windows runners provide bsdtar, which also reads ZIP.
  execFileSync('tar', ['-xf', asset], { cwd: root })
  const binary = process.platform === 'win32' ? 'blasto.exe' : 'blasto'
  const file = fs.readdirSync(root, { recursive: true }).find(f => path.basename(f) === binary)
  if (!file) throw new Error('Missing compiler')
  return path.join(root, file)
}

function compile(compiler, root, destination, target) {
  // Blasto 0.7.0 disables native modules such as blasto:fs when --target is explicit.
  // Select a native runner for each triple and check both OS and CPU here.
  const arch = target.startsWith('aarch64-') ? 'arm64' : 'x64'
  if (TARGETS[target].platform !== process.platform || process.arch !== arch) throw new Error('Wrong native runner')
  fs.mkdirSync(path.dirname(destination))
  // Keep GitHub workflow commands, environment files and credentials out of the compiler environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|ACTIONS_|RUNNER_|AZURE_|GH_)/i.test(k)))
  execFileSync(compiler, ['build', '--release', '-o', destination], {
    cwd: root, env, stdio: 'pipe', timeout: 900000
  })
  checkBinary(destination)
}

function checkBinary(file) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.size < 1 || stat.size > 128 * 1024 * 1024) throw new Error('Invalid build output')
}

function manifest(dir, options, target, signed) {
  const name = filename(options.name, target)
  const file = path.join(dir, name)
  checkBinary(file)
  const bytes = fs.readFileSync(file)
  const data = {
    signing_status: signed ? 'signed' : 'unsigned', signer: signed ? SIGNER : null,
    target, filename: name, sha256: hash(bytes), size: bytes.length, app_type: options.type,
    blasto_version: options.version, built_at: new Date().toISOString()
  }
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${data.sha256}  ${name}\n`)
  fs.writeFileSync(path.join(dir, 'build-manifest.json'), JSON.stringify(data, null, 2) + '\n')
  return data
}

async function main(command, env) {
  // Read the event directly. Never pass source text through shell interpolation or command logs.
  const inputs = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).inputs
  if (command === 'plan') {
    const { options, include } = plan(inputs)
    if (options.sign && env.GITHUB_REF !== 'refs/heads/main') throw new Error('Signing requires main')
    return fs.appendFileSync(env.GITHUB_OUTPUT, 'matrix=' + JSON.stringify({ include }) + '\n')
  }
  // Packaging only needs validated build options. Keep source parsing out of the signing job.
  const options = buildOptions(inputs)
  const target = env.TARGET
  if (!options.targets.includes(target) || TARGETS[target].platform !== process.platform) throw new Error('Invalid target')
  const name = filename(options.name, target)
  if (command === 'compile') {
    const root = path.join(env.RUNNER_TEMP, 'project')
    materialize(payloadFiles(inputs) ?? refFiles('source'), root)
    const compiler = await installCompiler(path.join(env.RUNNER_TEMP, 'compiler'), options.version, target)
    return compile(compiler, root, path.resolve('unsigned', name), target)
  }
  if (command === 'stage') {
    const files = fs.readdirSync('incoming')
    if (files.length !== 1 || files[0] !== name) throw new Error('Unexpected build files')
    checkBinary(path.join('incoming', name))
    fs.mkdirSync('output')
    fs.renameSync(path.join('incoming', name), path.join('output', name))
    return fs.appendFileSync(env.GITHUB_OUTPUT, 'file=output/' + name + '\n')
  }
  if (command === 'manifest') {
    if (options.sign && env.VERIFIED !== 'success') {
      throw new Error('Signing was requested, but platform verification did not succeed.')
    }
    return manifest('output', options, target, options.sign && env.VERIFIED === 'success')
  }
  throw new Error('Unknown command')
}

module.exports = { plan, refFiles, materialize, verified, installCompiler, compile, manifest }

if (require.main === module) main(process.argv[2], process.env).catch(() => {
  console.error('Generated app step failed. Check build inputs, compiler release, source and target.')
  process.exitCode = 1
})
