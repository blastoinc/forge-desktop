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
  assert.deepEqual(include.map(i => i.environment), ['blasto-windows-signing', 'blasto-mac-signing', 'blasto-linux-signing'])
  assert.deepEqual(include.map(i => TARGETS[i.target].asset), ['win32-x64.zip', 'darwin-arm64.tar.gz', 'linux-x64.tar.gz'])
  const ref = { ...inputs, project_payload: '', project_ref: 'feature/hello', sign: 'false', targets: linux, app_type: 'desktop' }
  assert.equal(plan(ref).include[0].environment, 'unsigned')
  for (const bad of [{ project_ref: 'main' }, { project_payload: '' }, { sign: 'invalid' },
    { project_payload: 'xyz' }, { app_type: 'other' }, { targets: 'windows' }, { blasto_version: '../latest' }]) {
    assert.throws(() => plan({ ...inputs, ...bad }))
  }
  assert.throws(() => plan({ ...ref, project_ref: 'a/../b' }))
})

test('workflow isolates compilation and verifies signing before checksums', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.blasto_version.default, '0.7.0')
  const { compile, package: signing } = workflow.jobs
  assert.doesNotMatch(JSON.stringify(compile), /secrets\.|id-token|AZURE_/)
  assert.equal(signing.permissions['id-token'], 'write')
  assert.ok(signing.needs.includes('compile'))
  assert.ok(signing.steps.some(s => s.uses === 'azure/login@v3'))
  const step = signing.steps.find(s => s.uses === 'azure/artifact-signing-action@v2')
  assert.equal(step.with['file-digest'], 'SHA256')
  assert.equal(step.with['timestamp-digest'], 'SHA256')
  assert.equal(step.with['timestamp-rfc3161'], 'http://timestamp.acs.microsoft.com')
  assert.match(workflowFile, /secrets\.AZURE_SIGNER_NAME \|\| secrets\.REPOSITORY_SIGNER_NAME/)
  assert.match(workflowFile, /verify-windows\.ps1/)
  assert.match(workflowFile, /sign-mac\.sh/)
  assert.match(workflowFile, /sign-linux\.js/)
  for (const platform of ['windows', 'mac', 'linux']) {
    const check = signing.steps.find(s => s.id === platform)
    assert.match(check.if, /config\.outputs\.enabled == 'true'/)
    assert.ok(signing.steps.indexOf(check) < signing.steps.findIndex(s => s.run === 'node scripts/generated-app.js manifest'))
  }
  assert.match(fs.readFileSync('scripts/verify-windows.ps1', 'utf8'), /TimeStamperCertificate[\s\S]*-cne \$env:AZURE_SIGNER_NAME/)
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

test('only workflow main is eligible for signing and missing credentials select unsigned builds', t => {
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
  run('scripts/signing.js', '--optional')
  assert.match(fs.readFileSync(output, 'utf8'), /enabled=false/)
})

test('runner and desktop agree on both signed and unsigned manifest fields and SHA256SUMS', t => {
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'hello.exe'), binary)
  for (const signed of [true, false]) {
    const data = manifest(dir, options, windows, signed)
    assert.equal(data.signer, signed ? 'Blasto Inc.' : null)
    assert.deepEqual(parseManifest(JSON.parse(fs.readFileSync(path.join(dir, 'build-manifest.json'))), windows, options), data)
    assert.equal(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'), hash(binary) + '  hello.exe\n')
  }
})
