const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { controller } = require('../src/main/controller')
const { createStore, defaults } = require('../src/main/store')
const { decodePayload } = require('../src/shared/project')
const { project, linux, token, archive, binary, manifest, temp } = require('./fixtures')

test('main retains the last valid preview and hands only its checked artifact to the downloader', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  const events = []
  const apiKey = randomUUID()
  let github, shown, submitted = 0
  const request = async (url, init) => {
    const { pathname } = new URL(url)
    if (url.startsWith(defaults.core + '/')) {
      assert.ok(!init.headers.Authorization || init.headers.Authorization === 'Bearer ' + apiKey)
      if (pathname === '/api/tasks/submit') return Response.json({ task_ids: ['job-' + ++submitted] })
      if (pathname === '/api/jobs/job-1') return Response.json({ status: 'review', output: project })
      if (pathname === '/api/jobs/job-1/append') return new Response(null, { status: 409 })
      if (pathname === '/api/jobs/job-2') return Response.json({ status: 'review', output: 'invalid' })
    }
    assert.ok(url.startsWith('https://api.github.com/repos/' + defaults.repo + '/actions/'))
    assert.ok(init.headers.Authorization === 'Bearer ' + token)
    if (pathname.endsWith('/dispatches')) {
      const { inputs } = JSON.parse(init.body)
      assert.deepEqual(decodePayload(inputs.project_payload), project.files)
      return Response.json({ workflow_run_id: 8 })
    }
    if (pathname.endsWith('/runs/8')) return Response.json({ status: 'completed' })
    if (pathname.endsWith('/jobs')) return Response.json({ jobs: [{ name: 'Package ' + linux, conclusion: 'success' }] })
    if (pathname.endsWith('/artifacts')) {
      return Response.json({ artifacts: [{ name: 'manifest-' + linux, id: 12 }, { name: 'binary-' + linux, id: 13 }] })
    }
    if (pathname.endsWith('/12/zip')) return new Response(await archive([['build-manifest.json', JSON.stringify(manifest(linux))]]))
    if (pathname.endsWith('/13/zip')) return new Response(await archive([['hello', binary]]))
    assert.fail('Unexpected route')
  }
  const { invoke } = controller({
    store, request, downloads: dir, languages: ['es-MX'],
    github: { read: () => github, save: value => { github = value }, secure: () => true },
    sso: { token: () => apiKey, signedIn: () => true }, emit: event => events.push(event), show: file => { shown = file }
  })
  const state = await invoke('save', { ...defaults, token, remove: false })
  assert.equal(state.value.language, 'es')
  const query = { type: 'cli', targets: [linux], description: 'Say hello' }
  const preview = await invoke('generate', query)
  assert.deepEqual(preview.value, project)
  assert.equal((await invoke('refine', query)).error, 'invalidProject')
  const build = await invoke('build', { targets: [linux], sign: true, files: [] })
  assert.equal(build.error, undefined)
  assert.equal(events.at(-1).phase, 'ready')
  const download = await invoke('download', linux)
  assert.equal(download.error, undefined)
  assert.deepEqual(fs.readFileSync(shown), binary)
  assert.equal(events.at(-1).percent, 100)
  const publicData = JSON.stringify([state, preview, build, download, events])
  for (const secret of [token, apiKey, 'api.github.com', shown]) assert.ok(!publicData.includes(secret))
})

test('only one generation is active, and cancellation interrupts polling without submitting again', async t => {
  let submitted = 0
  const { invoke } = controller({
    store: createStore(path.join(temp(t), 'settings.json')), sso: { token: () => token }, emit() {},
    request: async url => {
      if (url.endsWith('/submit')) {
        submitted++
        return Response.json({ task_ids: ['queued'] })
      }
      return Response.json({ status: 'waiting' })
    }
  })
  const params = { type: 'cli', targets: [linux], description: 'Count files' }
  const task = invoke('generate', params)
  assert.equal((await invoke('generate', params)).error, 'busy')
  await invoke('cancel')
  assert.equal((await task).error, 'cancelled')
  assert.equal(submitted, 1)
})
