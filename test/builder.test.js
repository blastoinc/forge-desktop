const test = require('node:test')
const assert = require('node:assert/strict')
const { builder, parseManifest, jobPhase } = require('../src/main/builder')
const { decodePayload } = require('../src/shared/project')
const { manifest, project, options, windows, mac, linux, token, archive } = require('./fixtures')

const repo = 'blastoinc/forge-desktop'
const base = 'https://api.github.com/repos/' + repo + '/actions'
const pause = async () => {}

test('dispatches validated payload and polls one run, preserving a successful target after a partial failure', async () => {
  const records = []
  let polls = 0, dispatch
  const items = ['binary-', 'manifest-'].map((name, i) => ({ name: name + windows, id: i + 1 }))
  async function request(url, init) {
    assert.ok(init.headers.Authorization === 'Bearer ' + token)
    assert.equal(init.redirect, url.endsWith('/zip') ? 'manual' : 'error')
    assert.ok(url.startsWith(base))
    switch (url.slice(base.length)) {
      case '/workflows/build-generated-app.yml/dispatches':
        assert.equal(init.method, 'POST')
        dispatch = JSON.parse(init.body)
        return Response.json({ workflow_run_id: 321 })
      case '/runs/321':
        polls++
        return Response.json({ status: polls > 1 ? 'completed' : 'in_progress', conclusion: polls > 1 ? 'failure' : null })
      case '/runs/321/jobs?per_page=100':
        return Response.json({ jobs: [
          { name: 'Compile ' + windows, status: 'in_progress' },
          { name: 'Compile ' + linux, conclusion: 'failure' }
        ] })
      case '/runs/321/artifacts?per_page=100': return Response.json({ artifacts: items })
      case '/artifacts/2/zip': return new Response(await archive([['build-manifest.json', JSON.stringify(manifest(windows, true))]]))
      default: assert.fail('Unexpected action route')
    }
  }
  const polling = new AbortController()
  const api = builder({ repo, token, request, pause, signal: polling.signal })
  await api.build(project, { targets: [windows, linux], sign: true }, event => records.push(event))
  polling.abort()
  assert.ok(!api.artifact(windows).signal?.aborted)
  assert.equal(dispatch.ref, 'main')
  const { project_payload, request_id, ...inputs } = dispatch.inputs
  assert.ok(request_id)
  assert.deepEqual(decodePayload(project_payload), project.files)
  assert.deepEqual(inputs, { project_name: project.name, app_type: 'cli', blasto_version: '0.7.0', sign: true, targets: windows + ',' + linux })
  assert.deepEqual(records.map(r => [r.target, r.phase]), [[windows, 'compiling'], [linux, 'failed'], [windows, 'ready']])
  assert.ok(!JSON.stringify(records).includes(token))
  assert.equal(api.artifact(windows)?.url, base + '/artifacts/1/zip')
  assert.equal(api.artifact(linux), undefined)
  assert.equal(api.artifact(windows).manifest.sha256, manifest().sha256)
})

test('204 dispatch matches the unique run title, never the latest unrelated run', async () => {
  let id
  async function request(url, init) {
    if (url.endsWith('dispatches')) {
      id = JSON.parse(init.body).inputs.request_id
      return new Response(null, { status: 204 })
    }
    if (url.includes('runs?event=')) return Response.json({ workflow_runs: [
      { id: 20, display_title: 'Quick another' }, { id: 10, display_title: 'Quick ' + id }
    ] })
    assert.ok(url.startsWith(base + '/runs/10'))
    if (url.includes('/jobs')) return Response.json({ jobs: [] })
    if (url.includes('/artifacts')) return Response.json({ artifacts: [] })
    return Response.json({ status: 'completed' })
  }
  const events = []
  await builder({ repo, token, request, pause }).build(project, options, event => events.push(event))
  assert.deepEqual(events.map(e => e.phase), ['failed', 'failed', 'failed'])
})

test('manifest validation binds filename, target, type, version, size, digest, timestamp and signer', () => {
  const valid = manifest()
  assert.throws(() => parseManifest(valid, windows, options), /invalidArchive/)
  const signed = { ...valid, signer: 'Blasto Inc.', signing_status: 'signed' }
  assert.deepEqual(parseManifest(signed, windows, options), signed)
  assert.deepEqual(parseManifest(valid, windows, { ...options, sign: false }), valid)
  assert.throws(() => parseManifest(signed, windows, { ...options, sign: false }))
  for (const patch of [{ target: linux }, { filename: '../hello.exe' }, { filename: 'other.exe' }, { size: 0 },
    { size: 1.5 }, { size: 1e10 }, { sha256: 'z'.repeat(64) }, { built_at: 'yesterday' }, { app_type: 'desktop' },
    { blasto_version: '100' }, { signer: 'Blasto Inc.' }, { signing_status: 'signed', signer: 'Other' }]) {
    assert.throws(() => parseManifest({ ...valid, ...patch }, windows, options), /invalidArchive/)
  }
  assert.equal(jobPhase([{ name: 'Package ' + mac, status: 'in_progress' }], mac), 'packaging')
})

test('bad repository, missing token, targets and invalid projects cannot trigger a workflow', async () => {
  assert.throws(() => builder({ repo: 'other/repo?query', token }))
  assert.throws(() => builder({ repo, token: '' }))
  const api = builder({ repo, token, request: () => assert.fail('No dispatch expected') })
  await assert.rejects(api.build(project, { ...options, targets: ['anything'] }), /invalidProject/)
  await assert.rejects(api.build({ ...project, files: [] }, options), /invalidProject/)
  const files = [{ path: 'blasto.toml', content: '[package]\nentry = "src/other.blasto"' },
    project.files[1], { path: 'src/other.blasto', content: 'function main(): void {}' }]
  await assert.rejects(api.build({ ...project, files }, options), /invalidProject/)
})
