const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const PUBLIC_KEY = 'blasto-release-key.asc'
const SKIP = new Set(['SHA256SUMS', 'SHA256SUMS.asc', PUBLIC_KEY, 'build-manifest.json', 'latest-linux.yml', 'latest.yml'])

function fingerprintOf(env) {
  const fingerprint = String(env.LINUX_GPG_FINGERPRINT || '').replace(/\s/g, '').toUpperCase()
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) {
    throw new Error('LINUX_GPG_FINGERPRINT must be the full 40-character fingerprint.')
  }
  return fingerprint
}

function linuxArtifacts(dir) {
  return fs.readdirSync(dir)
    .filter(name => !name.endsWith('.asc') && !SKIP.has(name) && !name.endsWith('.blockmap'))
    .map(name => path.join(dir, name))
    .filter(file => fs.statSync(file).isFile())
    .sort()
}

function withKey(env, run) {
  const fingerprint = fingerprintOf(env)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gpg-'))
  const gpg = (args, input) => execFileSync('gpg', ['--homedir', home, '--batch', '--yes', ...args], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore']
  })
  try {
    gpg(['--import'], env.LINUX_GPG_PRIVATE_KEY + '\n')
    try {
      gpg(['--list-secret-keys', fingerprint])
    } catch {
      throw new Error('The private key does not match LINUX_GPG_FINGERPRINT.')
    }
    return run({ fingerprint, gpg })
  } finally {
    try {
      execFileSync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { stdio: 'ignore' })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}

function detachSign(gpg, fingerprint, passphrase, file) {
  const signature = file + '.asc'
  gpg(['--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--local-user', fingerprint,
    '--digest-algo', 'SHA512', '--armor', '--output', signature, '--detach-sign', file], passphrase + '\n')
  const status = gpg(['--status-fd', '1', '--verify', signature, file])
  // VALIDSIG ends with the primary key fingerprint, including when a subkey signed.
  const valid = status.split(/\r?\n/).some(line => line.startsWith('[GNUPG:] VALIDSIG ') && line.trim().endsWith(' ' + fingerprint))
  if (!valid) throw new Error(`${path.basename(file)} was not signed by LINUX_GPG_FINGERPRINT.`)
  return signature
}

function exportKey(gpg, fingerprint, outDir) {
  const publicKey = path.join(outDir, PUBLIC_KEY)
  gpg(['--armor', '--output', publicKey, '--export', fingerprint])
  return publicKey
}

function writeChecksums(files, outDir) {
  const lines = files.map(file => {
    const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    return `${digest}  ${path.basename(file)}`
  })
  const sums = path.join(outDir, 'SHA256SUMS')
  fs.writeFileSync(sums, lines.join('\n') + (lines.length ? '\n' : ''))
  return sums
}

function signFiles(files, outDir, env = process.env) {
  if (!files.length) throw new Error('No Linux packages to sign.')
  return withKey(env, ({ fingerprint, gpg }) => {
    const signatures = files.map(file => detachSign(gpg, fingerprint, env.LINUX_GPG_PASSPHRASE, file))
    return [...signatures, exportKey(gpg, fingerprint, outDir)]
  })
}

function signPackages(files, outDir, env = process.env) {
  if (!files.length) throw new Error('No Linux packages to sign.')
  return withKey(env, ({ fingerprint, gpg }) => {
    const signatures = files.map(file => detachSign(gpg, fingerprint, env.LINUX_GPG_PASSPHRASE, file))
    const sums = writeChecksums(files, outDir)
    const sumsSignature = detachSign(gpg, fingerprint, env.LINUX_GPG_PASSPHRASE, sums)
    return [...signatures, sums, sumsSignature, exportKey(gpg, fingerprint, outDir)]
  })
}

function signChecksums(outDir, env = process.env) {
  const sums = path.join(outDir, 'SHA256SUMS')
  if (!fs.existsSync(sums)) throw new Error('SHA256SUMS is missing.')
  return withKey(env, ({ fingerprint, gpg }) => {
    const signature = detachSign(gpg, fingerprint, env.LINUX_GPG_PASSPHRASE, sums)
    const publicKey = path.join(outDir, PUBLIC_KEY)
    return [signature, fs.existsSync(publicKey) ? publicKey : exportKey(gpg, fingerprint, outDir)]
  })
}

function afterAllArtifactBuild({ outDir, artifactPaths }) {
  return signPackages(artifactPaths.filter(file => /\.(AppImage|deb|tar\.gz|zip)$/.test(file)), outDir)
}

module.exports = { PUBLIC_KEY, signFiles, signPackages, signChecksums, afterAllArtifactBuild, linuxArtifacts }

if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    if (args[0] === '--sums') signChecksums(args[1] || '.')
    else if (args[0] === '--dir') signPackages(linuxArtifacts(args[1] || '.'), args[1] || '.')
    else signFiles([args[0]], path.dirname(args[0]))
  } catch (error) {
    console.error(error.message || 'Linux signature or verification failed.')
    process.exitCode = 1
  }
}
