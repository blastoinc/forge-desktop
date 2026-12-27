const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { parse } = require('yaml')
const { CREDENTIALS, requireCredentials, signedConfig } = require('../scripts/signing')
const { pinWindowsPublisher } = require('../scripts/pin-windows-publisher')
const { PUBLIC_KEY, afterAllArtifactBuild, signChecksums, signFiles, signPackages } = require('../scripts/sign-linux')
const { scripts } = require('../package.json')
const read = file => fs.readFileSync(file, 'utf8')
const complete = platform => Object.fromEntries(Object.keys(CREDENTIALS[platform]).map(name => [name, 'set']))

test('signing fails when any credential is missing or blank', () => {
  for (const [platform, settings] of Object.entries(CREDENTIALS)) {
    assert.doesNotThrow(() => requireCredentials(platform, complete(platform)))
    for (const [name, setting] of Object.entries(settings)) {
      for (const value of [undefined, '', ' ']) {
        assert.throws(() => signedConfig(platform, { ...complete(platform), [name]: value }),
          error => error.message.includes(`missing: ${setting}. `))
      }
    }
  }
  assert.throws(() => requireCredentials('freebsd', {}), /not supported/)
})

test('signed builds require a signature on every platform', () => {
  assert.equal(signedConfig('darwin', complete('darwin')).mac.forceCodeSigning, true)
  assert.equal(signedConfig('darwin', complete('darwin')).mac.notarize, true)
  assert.equal(signedConfig('darwin', complete('darwin')).mac.hardenedRuntime, true)
  assert.equal(signedConfig('darwin', complete('darwin')).dmg.sign, true)
  assert.doesNotMatch(read('electron-builder.yml'), /dmg:/)
  assert.equal(signedConfig('linux', complete('linux')).afterAllArtifactBuild, './scripts/sign-linux.js')
  const env = { ...complete('win32'), AZURE_SIGNER_NAME: 'Example Publisher' }
  const { win } = signedConfig('win32', env)
  assert.equal(win.forceCodeSigning, true)
  assert.equal(win.signtoolOptions.sign, './scripts/sign-windows.js')
  assert.equal(win.signtoolOptions.publisherName, 'Example Publisher')
  const unnamed = signedConfig('win32', complete('win32')).win
  assert.equal(unnamed.signtoolOptions.publisherName, undefined)
  const app = signedConfig('win32', { ...env, WINDOWS_SIGNING_STAGE: 'app' }).win
  assert.equal(app.forceCodeSigning, false)
  assert.equal(app.signtoolOptions.sign, undefined)
  assert.equal(app.signtoolOptions.publisherName, 'Example Publisher')
  for (const platform of Object.keys(CREDENTIALS)) {
    assert.equal(signedConfig(platform, complete(platform)).extends, './electron-builder.yml')
  }
})

test('release signing is the default and no build script publishes', () => {
  assert.equal(scripts.build, 'npm run bundle && electron-builder --publish never')
  assert.equal(scripts['build:signed'], 'npm run bundle && electron-builder --config electron-builder.signed.js --publish never')
  assert.doesNotMatch(read('electron-builder.yml'), /forceCodeSigning|signtoolOptions|azureSignOptions/)
  const source = read('.github/workflows/release.yml')
  const workflow = parse(source)
  assert.equal(workflow.on.workflow_dispatch.inputs.sign.type, 'boolean')
  assert.equal(workflow.on.workflow_dispatch.inputs.sign.default, true)
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'])
  const { steps } = workflow.jobs.package
  assert.equal(steps.find(step => step.run === 'npm run build').if, "env.SIGN_RELEASE != 'true'")
  assert.equal(steps.find(step => step.name === 'Require signing credentials').if, "env.SIGN_RELEASE == 'true'")
  assert.equal(workflow.jobs.package.env.SIGN_RELEASE, "${{ (github.event_name == 'push' || inputs.sign) && 'true' || 'false' }}")
  assert.equal(workflow.jobs.draft, undefined)
  assert.doesNotMatch(source, /WIN_CERTIFICATE|WIN_PASSWORD|MAC_CERTIFICATE|APPLE_ID|--optional|enabled=|environment:|blasto-.*-signing|REPOSITORY_SIGNER_NAME/)
  assert.match(source, /Authority=Developer ID Application: Chris Muench/)
  assert.doesNotMatch(source, /Authority=Developer ID Application: Blasto Inc/)
  assert.match(source, /TeamIdentifier=\$APPLE_TEAM_ID/)
  assert.match(source, /notarytool submit "\$image"/)
  assert.match(source, /codesign --verify --deep --strict/)
  assert.match(source, /codesign --verify --strict --verbose=2 "\$image"/)
  assert.match(source, /stapler validate/)
  assert.match(source, /spctl --assess/)
  assert.match(source, /pin-windows-publisher\.js dist\/win-unpacked/)
  const macSign = read('scripts/sign-mac.sh')
  assert.match(macSign, /Authority=Developer ID Application: Chris Muench/)
  assert.doesNotMatch(macSign, /Authority=Developer ID Application: Blasto Inc/)
  assert.match(macSign, /TeamIdentifier=\$APPLE_TEAM_ID/)
})

test('the workflow and setup guide cover every signing setting', () => {
  const workflows = [read('.github/workflows/release.yml'), read('.github/workflows/build-generated-app.yml')]
  const guide = read('docs/CODE_SIGNING.md')
  for (const settings of Object.values(CREDENTIALS)) {
    for (const [name, setting] of Object.entries(settings)) {
      const [kind, key] = setting.split(' ')
      const source = kind === 'secret' ? 'secrets.' : 'vars.'
      for (const workflow of workflows) {
        assert.match(workflow, new RegExp(`${name}: .*${source}${key}\\b`))
      }
      assert.ok(guide.includes('`' + key + '`'), key)
    }
  }
  for (const workflow of workflows) {
    assert.match(workflow, /AZURE_SIGNER_NAME: .*secrets\.AZURE_SIGNER_NAME\b/)
    assert.doesNotMatch(workflow, /secrets\.APPLE_API_KEY_ID|secrets\.APPLE_API_ISSUER_ID|vars\.MACOS_|vars\.APPLE_API_KEY_P8|secrets\.AZURE_CLIENT_ID|vars\.AZURE_SIGNER_NAME/)
    assert.doesNotMatch(workflow, /environment:|blasto-.*-signing|REPOSITORY_SIGNER_NAME/)
  }
  assert.ok(guide.includes('`AZURE_SIGNER_NAME`'))
  for (const name of ['MAC_CERTIFICATE', 'MAC_PASSWORD', 'APPLE_APP_SPECIFIC_PASSWORD', 'Blasto-Quick-Desktop-signing-key.asc', 'REPOSITORY_SIGNER_NAME']) {
    assert.doesNotMatch(guide, new RegExp(name))
    for (const workflow of workflows) assert.doesNotMatch(workflow, new RegExp(name))
  }
})

test('Windows prepackaged update metadata keeps the verified publisher', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-win-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'resources'))
  const file = path.join(dir, 'resources', 'app-update.yml')
  fs.writeFileSync(file, 'provider: github\nowner: blastoinc\nrepo: forge-desktop\n')
  pinWindowsPublisher(dir, 'Blasto Inc')
  assert.match(fs.readFileSync(file, 'utf8'), /publisherName:\n  - "Blasto Inc"/)
  pinWindowsPublisher(dir, 'Blasto Inc')
  assert.equal(fs.readFileSync(file, 'utf8').match(/publisherName:/g).length, 1)
  fs.writeFileSync(file, 'provider: github\npublisherName: Old Name\n')
  pinWindowsPublisher(dir, 'Blasto Inc')
  assert.match(fs.readFileSync(file, 'utf8'), /publisherName:\n  - "Blasto Inc"/)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Old Name/)
  assert.throws(() => pinWindowsPublisher(dir, '  '), /AZURE_SIGNER_NAME is missing/)
})

test('requested signing fails closed when credentials are missing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-cli-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const result = require('node:child_process').spawnSync(process.execPath, ['scripts/signing.js'], {
    encoding: 'utf8', env: { ...process.env, ...Object.fromEntries(Object.keys(CREDENTIALS[process.platform]).map(name => [name, ''])) }
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Signing is on, but these are missing:/)
  assert.doesNotMatch(result.stderr, /enabled=false/)
})

test('Linux packages get detached signatures from the expected key', { skip: process.platform !== 'linux' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-'))
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { mode: 0o700 })
  t.after(() => {
    execFileSync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'])
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const gpg = (...args) => execFileSync('gpg', ['--homedir', home, '--batch', '--pinentry-mode', 'loopback',
    '--passphrase', 'test only', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  gpg('--quick-generate-key', 'Quick signing test <test@example.invalid>', 'ed25519', 'sign', '1d')
  const fingerprint = gpg('--with-colons', '--list-keys').match(/^fpr:+(\w+):/m)[1]
  const env = {
    LINUX_GPG_PRIVATE_KEY: gpg('--armor', '--export-secret-keys', fingerprint),
    LINUX_GPG_PASSPHRASE: 'test only',
    LINUX_GPG_FINGERPRINT: fingerprint.replace(/(.{4})/g, '$1 ').toLowerCase()
  }
  const files = ['app.AppImage', 'app.deb'].map(name => path.join(dir, name))
  for (const file of files) fs.writeFileSync(file, file)

  assert.deepEqual(signPackages(files, dir, env), [
    ...files.map(file => file + '.asc'), path.join(dir, 'SHA256SUMS'), path.join(dir, 'SHA256SUMS.asc'), path.join(dir, PUBLIC_KEY)
  ])
  assert.equal(PUBLIC_KEY, 'blasto-release-key.asc')
  assert.match(read(path.join(dir, PUBLIC_KEY)), /BEGIN PGP PUBLIC KEY BLOCK/)
  assert.match(read(path.join(dir, 'SHA256SUMS')), /app\.AppImage/)
  for (const file of [...files, path.join(dir, 'SHA256SUMS')]) gpg('--verify', file + '.asc', file)
  fs.appendFileSync(files[0], 'changed')
  assert.throws(() => gpg('--verify', files[0] + '.asc', files[0]))

  const cli = path.join(dir, 'hello')
  fs.writeFileSync(cli, 'cli-binary')
  assert.deepEqual(signFiles([cli], dir, env).slice(0, 1), [cli + '.asc'])
  gpg('--verify', cli + '.asc', cli)
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), 'abc  hello\n')
  signChecksums(dir, env)
  gpg('--verify', path.join(dir, 'SHA256SUMS.asc'), path.join(dir, 'SHA256SUMS'))

  assert.throws(() => signPackages(files, dir, { ...env, LINUX_GPG_FINGERPRINT: 'A'.repeat(40) }))
  assert.throws(() => signPackages(files, dir, { ...env, LINUX_GPG_PASSPHRASE: 'wrong' }))
  assert.throws(() => signPackages(files, dir, { ...env, LINUX_GPG_FINGERPRINT: fingerprint.slice(0, 16) }), /40-character/)
  assert.throws(() => afterAllArtifactBuild({ outDir: dir, artifactPaths: [path.join(dir, 'latest-linux.yml')] }), /No Linux packages/)
})
