const test = require('node:test')
const assert = require('node:assert/strict')
const { generator, parseProject, promptFor, routing, catalog } = require('../src/main/generator')
const { slug, validateFiles, validateOptions, encodePayload, decodePayload, MAX_BYTES } = require('../src/shared/project')
const { files, project, options, windows, token } = require('./fixtures')

const origin = 'https://core.example'
const input = { description: 'Make a counter', type: 'cli', targets: [windows] }
function server(steps) {
  const calls = []
  const request = async (url, init) => {
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.ok(url.startsWith(origin + '/api/'))
    const path = url.slice(origin.length)
    if (path === '/api/capabilities') assert.equal(init.headers.Authorization, undefined)
    else assert.ok(init.headers.Authorization === 'Bearer ' + token)
    calls.push({ path, method: init.method || 'GET', body: init.body && JSON.parse(init.body) })
    const response = steps.shift()
    return response instanceof Response ? response : Response.json(response)
  }
  const api = generator({ origin, token: () => token, request, pause: async () => {} })
  return { ...api, calls }
}

test('parse JSON, fenced JSON and direct file maps, sanitize project slugs and round trip base64', () => {
  const output = { name: '../My Project!*', files }
  assert.deepEqual(parseProject(JSON.stringify(output)), { name: 'my-project', files })
  const fence = String.fromCharCode(96).repeat(3)
  assert.deepEqual(parseProject(fence + 'json\n' + JSON.stringify(output) + '\n' + fence).files, files)
  assert.deepEqual(validateFiles(Object.fromEntries(files.map(f => [f.path, f.content]))), files)
  assert.equal(slug('NUL'), 'quick-app')
  assert.equal(slug('!@#'), 'quick-app')
  assert.equal(slug('foo'.repeat(400)).length, 48)
  const encoded = encodePayload(files)
  assert.deepEqual(decodePayload(encoded), files)
  for (const bad of [encoded + '\n', encoded + '%', '', 'e30=', 'a'.repeat(61000)]) assert.throws(() => decodePayload(bad))
})

test('reject absolute and ambiguous paths, reserved names, duplicates, malformed and oversized projects', () => {
  for (const path of ['../x.blasto', '/src/y.blasto', './x.blasto', 'C:/test.blasto', 'src\\a.blasto',
    'src//x.blasto', '.github/workflows/a.blasto', 'safe/../x.blasto', 'src/%2e%2e/y.blasto', 'src/main.blasto',
    'SRC/MAIN.blasto', 'aux.blasto', 'COM1/x.blasto', 'src/a.js', 'src/a.toml', 'src/x.blasto\0', 'a:b.blasto']) {
    assert.throws(() => encodePayload([...files, { path, content: 'x' }]), /invalidProject/)
  }
  for (const content of [null, undefined, ' ', 1, 'x\0', 'x\u2014', '\ud800', 'á'.repeat(MAX_BYTES / 2)]) {
    assert.throws(() => validateFiles([...files, { path: 'src/mod.blasto', content }]))
  }
  for (const bad of [null, [], [files[0]], [files[1]], [files[1], { path: 'x.blasto', content: 'x' }],
    [...files, ...Array.from({ length: 63 }, (_, i) => ({ path: i + '.blasto', content: 'x' }))]]) {
    assert.throws(() => parseProject({ files: bad }), /invalidProject/)
  }
  for (const bad of [{ name: '../x' }, { type: 'web' }, { targets: [] }, { targets: ['__proto__'] },
    { targets: [windows, windows] }, { sign: 'true' }, { version: 'v1.2.3/other' }]) {
    assert.throws(() => validateOptions({ ...options, ...bad }))
  }
})

test('system prompt differentiates CLI and local desktop and requires a complete bounded project', () => {
  for (const type of ['cli', 'desktop']) {
    const prompt = promptFor({ ...input, type })
    assert.match(prompt, /blasto\.toml/)
    assert.match(prompt, /src\/main\.blasto/)
    assert.ok(prompt.includes(windows))
    assert.match(prompt, type === 'cli' ? /CLI tool/ : /local desktop app/)
    assert.ok(prompt.includes(input.description))
  }
  assert.throws(() => promptFor({ ...input, description: ' '.repeat(4001) }))
  assert.throws(() => routing({ speed_mode: 'slow' }))
})

test('discovers publicly, loads allowed provider models, submits typed task and follows task_ids and events', async () => {
  const provider = { provider: 'test', type: 'backend', models: [{ model: 'writer-v1' }, { model: 'disabled', allowed: false }] }
  const api = server([{ capabilities: {} }, { providers: [provider, { ...provider, connected: false }] },
    { task_ids: ['job:42'] }, { status: 'queued' }, { status: 'running', events: [{ type: 'start' }] },
    { status: 'completed', output: JSON.stringify(project), events: [{ type: 'start' }] }])
  await api.capabilities()
  const models = await api.models()
  assert.deepEqual(models, [{ model: 'writer-v1', provider: 'test' }])
  assert.deepEqual(catalog({}), [])
  const updates = []
  const { boundary, ...result } = await api.generate({ ...input, ...models[0], speed_mode: 'fast' }, data => updates.push(data))
  assert.deepEqual(result, { ...project, id: 'job:42' })
  assert.equal(boundary.count, 1)
  assert.deepEqual(api.calls.map(c => c.path), ['/api/capabilities', '/api/ai/models', '/api/tasks/submit',
    '/api/jobs/job%3A42', '/api/jobs/job%3A42', '/api/jobs/job%3A42'])
  assert.deepEqual(updates.at(-1), { phase: 'generating', events: 1 })
  assert.equal(api.calls[2].method, 'POST')
  const { title, prompt, ...rest } = api.calls[2].body
  assert.ok(title && prompt)
  assert.deepEqual(rest, { kind: 'code', work_type: 'chat', ...models[0], speed_mode: 'fast' })
})

test('append uses text, while 409 triggers a new task with all current files', async () => {
  const current = { ...project, id: 'job' }
  const active = server([{ ok: true }, { status: 'running' }, { status: 'done', files }])
  assert.deepEqual((await active.generate(input, undefined, current)).files, files)
  assert.deepEqual(active.calls[0], { path: '/api/jobs/job/append', method: 'POST', body: { text: input.description } })
  const closed = server([new Response(null, { status: 409 }), { task_ids: ['next'] },
    { status: 'success', events: [{ kind: 'result', text: JSON.stringify(project) }] }])
  assert.equal((await closed.generate(input, undefined, current)).id, 'next')
  const followUp = closed.calls[1]
  assert.equal(followUp.path, '/api/tasks/submit')
  assert.ok(followUp.body.prompt.includes(JSON.stringify(files)))
  for (const field of ['model', 'provider', 'speed_mode']) assert.ok(!Object.hasOwn(followUp.body, field))
})

test('an accepted append waits through repeated terminal snapshots for the revised project', async () => {
  const saved = { status: 'review', result: project }
  const revised = [files[0], { ...files[1], content: 'function main(): void {}' }]
  const api = server([{ id: 'same' }, saved, { ok: true }, saved,
    { status: 'completed', output: JSON.stringify(project) }, { status: 'completed', files: revised }])
  const current = await api.generate(input)
  const updates = []
  const next = await api.generate(input, event => updates.push(event.phase), current)
  assert.equal(next.id, current.id)
  assert.deepEqual(next.files, revised)
  assert.deepEqual(updates, ['submitting', 'generating', 'generating'])
  assert.equal(api.calls.filter(call => call.method === 'POST').length, 2)
})

test('append uses the next worker answer even if the direct result is stale or the files are unchanged', async () => {
  const message = { type: 'message', text: JSON.stringify(project) }
  const status = { type: 'result', summary: 'review' }
  const events = [message, status]
  const saved = { status: 'review', result: 'review', events }
  const current = await server([{ id: 'job' }, saved]).generate(input)
  for (const name of [project.name, 'revised']) {
    const answer = { type: 'message', text: JSON.stringify({ name, files }) }
    const api = server([{ ok: true }, saved, { ...saved, events: [...events, status] },
      { ...saved, output: project, events: [...events, status, answer] }])
    const next = await api.generate(input, undefined, current)
    assert.equal(next.name, name)
    assert.equal(next.boundary.count, 4)
    assert.equal(api.calls.length, 4)
  }
})

test('append cannot return an old review when the new turn fails', async () => {
  const api = server([{ ok: true }, { status: 'review', output: project }, { status: 'failed' }])
  await assert.rejects(api.generate(input, undefined, { ...project, id: 'job' }), /generationFailed/)
})

test('a second refinement cannot reuse the older direct result that a worker answer superseded', async () => {
  const first = { status: 'review', output: project, events: [] }
  const answer = name => ({ type: 'message', text: JSON.stringify({ name, files }) })
  const second = { ...first, events: [answer('second')] }
  const third = { ...first, events: [...second.events, answer('third')] }
  const api = server([{ id: 'job' }, first, { ok: true }, second, { ok: true }, second, third])
  const original = await api.generate(input)
  const refined = await api.generate(input, undefined, original)
  assert.equal(refined.name, 'second')
  assert.equal((await api.generate(input, undefined, refined)).name, 'third')
})

test('status and metadata results permit a worker message, while invalid project files still fail', async () => {
  const events = [
    { type: 'message', text: JSON.stringify(project) },
    { type: 'result', data: { result: { status: 'review' } } }
  ]
  const fromResult = result => server([{ id: 'job' }, { status: 'review', result, events }]).generate(input)
  for (const result of ['review', 'completed', { status: 'review', model: 'example' },
    { text: 'review' }, { output: { status: 'review' } }, JSON.stringify({ status: 'review' })]) {
    assert.deepEqual((await fromResult(result)).files, files)
  }
  for (const result of [{ files: [] }, { output: { files: [files[1]] } }, JSON.stringify({ files: [] })]) {
    await assert.rejects(fromResult(result), /invalidProject/)
  }
})

test('no unauthenticated submissions, cross-origin redirects, unsafe job IDs or silent failure', async () => {
  const api = generator({ origin, token: () => null, request: () => assert.fail('No request expected') })
  await assert.rejects(api.generate(input), /needAuth/)
  assert.throws(() => generator({ origin: 'https://core.example/other' }))
  await assert.rejects(server([{ task_ids: ['../other'] }]).generate(input), /generationFailed/)
  await assert.rejects(server([{ id: '42' }, { status: 'failed' }]).generate(input), /generationFailed/)
  await assert.rejects(server([{ id: '42' }, { status: 'done', output: 'not a project' }]).generate(input), /invalidProject/)
})

test('Core waiting and review statuses use the JSON message before a trailing status result', async () => {
  for (const answer of [
    { events: [{ type: 'message', summary: JSON.stringify(project) }, { type: 'result', summary: 'review' }] },
    { events: [{ type: 'message', data: { item: { text: JSON.stringify(project) } } }] },
    { events: JSON.stringify(project, null, 2).split('\n').map(summary => ({ type: 'stdout', summary })) },
    { report: JSON.stringify(project) }
  ]) {
    const api = server([{ task_ids: ['queued-job'] }, { status: 'waiting' }, { status: 'review', ...answer }])
    const progress = []
    const result = await api.generate(input, step => progress.push(step.phase))
    assert.deepEqual(result.files, files)
    assert.deepEqual(progress, ['submitting', 'queued'])
  }
})
