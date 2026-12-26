const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { parse } = require('yaml')
const { plan, materialize, refFiles, verified, manifest } = require('../scripts/generated-app')
const { encodePayload, TARGETS } = require('../src/shared/project')
const { parseManifest } = require('../src/main/builder')
const { temp, files, options, windows, mac, linux, binary, hash } = require('./fixtures')

const workflowFile = fs.readFileSync('.github/workflows/build-generated-app.yml', 'utf8')
const workflow = parse(workflowFile)
const inputs = {
  project_name: 'hello', app_type: 'cli', project_payload: encodePayload(files),
  targets: [windows, mac, linux].join(', '), sign: 'true'
}

test('workflow validates exactly one project source and selects only requested native runners', () => {
  const { include, options: actual } = plan(inputs)
  assert.deepEqual(actual, options)
  assert.deepEqual(include.map(i => i.runner), ['windows-latest', 'macos-latest', 'ubuntu-latest'])
  assert.deepEqual(include.map(i => i.platform), ['win32', 'darwin', 'linux'])
  assert.ok(include.every(i => i.environment === undefined))
  assert.deepEqual(include.map(i => TARGETS[i.target].asset), ['win32-x64.zip', 'darwin-arm64.tar.gz', 'linux-x64.tar.gz'])
  const ref = { ...inputs, project_payload: '', project_ref: 'feature/hello', sign: 'false', targets: linux, app_type: 'desktop' }
  assert.equal(plan(ref).options.sign, false)
  assert.equal(plan({ ...inputs, sign: undefined }).options.sign, true)
  for (const bad of [{ project_ref: 'main' }, { project_payload: '' }, { sign: 'invalid' },
    { project_payload: 'xyz' }, { app_type: 'other' }, { targets: 'windows' }, { blasto_version: '../latest' }]) {
    assert.throws(() => plan({ ...inputs, ...bad }))
  }
  assert.throws(() => plan({ ...ref, project_ref: 'a/../b' }))
})

test('workflow isolates compilation and verifies signing before checksums', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.blasto_version.default, '0.7.0')
  assert.equal(workflow.on.workflow_dispatch.inputs.sign.default, true)
  const { compile, package: signing } = workflow.jobs
  const installsParser = job => job.steps.some(step => step.run?.startsWith('npm ci --omit=dev --ignore-scripts'))
  assert.ok(installsParser(workflow.jobs.plan) && installsParser(compile))
  assert.ok(!installsParser(signing))
  assert.doesNotMatch(JSON.stringify(compile), /secrets\.|id-token|AZURE_/)
  assert.equal(signing.environment, undefined)
  assert.equal(signing.permissions['id-token'], 'write')
  assert.ok(signing.needs.includes('compile'))
  assert.ok(signing.steps.some(s => s.uses === 'azure/login@v3'))
  const step = signing.steps.find(s => s.uses === 'azure/artifact-signing-action@v2')
  assert.equal(step.with['file-digest'], 'SHA256')
  assert.equal(step.with['timestamp-digest'], 'SHA256')
  assert.equal(step.with['timestamp-rfc3161'], 'http://timestamp.acs.microsoft.com')
  assert.match(workflowFile, /secrets\.AZURE_SIGNER_NAME/)
  assert.doesNotMatch(workflowFile, /REPOSITORY_SIGNER_NAME|environment:|blasto-.*-signing/)
  assert.match(workflowFile, /vars\.APPLE_API_KEY_ID/)
  assert.match(workflowFile, /vars\.APPLE_TEAM_ID/)
  assert.match(workflowFile, /verify-windows\.ps1/)
  assert.match(workflowFile, /sign-mac\.sh/)
  assert.match(workflowFile, /sign-linux\.js/)
  for (const platform of ['windows', 'mac', 'linux']) {
    const check = signing.steps.find(s => s.id === platform)
    assert.match(check.if, /inputs\.sign/)
    assert.doesNotMatch(check.if, /enabled/)
    assert.ok(signing.steps.indexOf(check) < signing.steps.findIndex(s => s.run === 'node scripts/generated-app.js manifest'))
  }
  assert.ok(signing.steps.some(s => s.run === 'node scripts/sign-linux.js --sums output'))
  assert.doesNotMatch(workflowFile, /--optional|MAC_CERTIFICATE|APPLE_ID|config\.outputs\.enabled/)
  const verify = fs.readFileSync('scripts/verify-windows.ps1', 'utf8')
  assert.match(verify, /Status -ne 'Valid'/)
  assert.match(verify, /TimeStamperCertificate/)
  assert.match(verify, /publisher of \$file is empty/)
  assert.match(verify, /-cne \$env:AZURE_SIGNER_NAME/)
})

test('desktop and runner accept only the preview entry point, including nested TOML declarations', t => {
  const withManifest = content => [
    { path: 'blasto.toml', content }, files[1], { path: 'src/other.blasto', content: 'function other(): void {}' }
  ]
  for (const content of [
    files[0].content, '[package]\nentry = "src/main.blasto" # main = "ignored"',
    "package.main = 'src/main.blasto'", 'bin = "src/main.blasto"',
    '[[bin]]\nname = "hello"\npath = "src/main.blasto"', 'bin = { path = "src/main.blasto" }'
  ]) {
    const project_payload = encodePayload(withManifest(content))
    assert.doesNotThrow(() => plan({ ...inputs, project_payload }))
  }
  const dir = temp(t)
  const destination = path.join(dir, 'project')
  for (const content of [
    '[package]\nentry = "src/other.blasto"', '"package"."main" = "../outside.blasto"',
    'package = { "entr\\u0079" = "src/other.blasto" }', 'bin = "/tmp/other.blasto"',
    '[bin]\npath = "src/missing.blasto"', 'bin = [{ path = "src/other.blasto" }]',
    '[[bin]]\npath = "src/main.blasto"\n[[bin]]\npath = "src/other.blasto"',
    '[[bin]]\nname = "other"', 'entry = false', 'entry = "src/main.blasto"\nentry = "src/other.blasto"',
    'entry = "unterminated'
  ]) {
    const sources = withManifest(content)
    assert.throws(() => encodePayload(sources), /invalidProject/)
    // Simulate a dispatch that bypassed the desktop checks.
    const project_payload = Buffer.from(JSON.stringify({ files: sources })).toString('base64')
    assert.throws(() => plan({ ...inputs, project_payload }), /invalidProject/)
    assert.throws(() => materialize(sources, destination), /invalidProject/)
    assert.ok(!fs.existsSync(destination))
  }
  materialize(files, destination)
  fs.writeFileSync(path.join(destination, 'blasto.toml'), '[package]\nentry = "../outside.blasto"')
  assert.throws(() => refFiles(destination), /invalidProject/)
})

test('runner writes only validated files in a new directory and rejects links from a ref', t => {
  const dir = temp(t)
  const root = path.join(dir, 'project')
  materialize(files, root)
  fs.writeFileSync(path.join(root, 'ignored.js'), 'ignored')
  assert.deepEqual(refFiles(root), files)
  assert.throws(() => materialize(files, root))
  const target = path.join(dir, 'bad')
  assert.throws(() => materialize([...files, { path: '../other.blasto', content: 'x' }], target))
  assert.equal(fs.existsSync(target), false)
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'blasto.toml'), path.join(root, 'link.blasto'))
    assert.throws(() => refFiles(root), /Links/)
  }
})

test('compiler digest requires exactly one matching asset and a correct checksum', () => {
  const name = 'blasto-0.7.0-win32-x64.zip'
  const sums = hash(binary) + '  ' + name + '\n'
  verified(binary, sums, name)
  assert.throws(() => verified(Buffer.from('changed'), sums, name))
  assert.throws(() => verified(binary, sums, name.slice(1)))
  assert.throws(() => verified(binary, sums + sums, name))
})

test('only workflow main is eligible for signing and missing credentials fail closed', t => {
  const dir = temp(t)
  const event = path.join(dir, 'event.json')
  const output = path.join(dir, 'output')
  fs.writeFileSync(event, JSON.stringify({ inputs }))
  const env = { GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_REF: 'refs/heads/feature' }
  const run = (...args) => execFileSync(process.execPath, args, { env, stdio: 'pipe' })
  assert.throws(() => run('scripts/generated-app.js', 'plan'))
  env.GITHUB_REF = 'refs/heads/main'
  run('scripts/generated-app.js', 'plan')
  assert.ok(fs.readFileSync(output, 'utf8').startsWith('matrix='))
  assert.throws(() => run('scripts/signing.js'), error => /Signing is on, but these are missing/.test(error.stderr))
})

test('runner and desktop agree on both signed and unsigned manifest fields and SHA256SUMS', t => {
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'hello.exe'), binary)
  for (const signed of [true, false]) {
    const data = manifest(dir, options, windows, signed)
    assert.equal(data.signer, signed ? 'Blasto Inc.' : null)
    const parsed = () => parseManifest(JSON.parse(fs.readFileSync(path.join(dir, 'build-manifest.json'))), windows, { ...options, sign: signed })
    if (signed) assert.deepEqual(parsed(), data)
    else {
      assert.deepEqual(parsed(), data)
      assert.throws(() => parseManifest(data, windows, options), /invalidArchive/)
    }
    assert.equal(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'), hash(binary) + '  hello.exe\n')
  }
})

test('requested signing cannot write an unsigned generated manifest', t => {
  const dir = temp(t)
  const event = path.join(dir, 'event.json')
  fs.writeFileSync(event, JSON.stringify({ inputs: { ...inputs, targets: windows } }))
  fs.mkdirSync(path.join(dir, 'output'))
  fs.writeFileSync(path.join(dir, 'output', 'hello.exe'), binary)
  const env = {
    ...process.env, GITHUB_EVENT_PATH: event, TARGET: windows, VERIFIED: 'skipped'
  }
  assert.throws(() => execFileSync(process.execPath, [path.join(process.cwd(), 'scripts/generated-app.js'), 'manifest'], {
    cwd: dir, env, stdio: 'pipe'
  }))
})
