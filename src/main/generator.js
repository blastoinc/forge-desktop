const { setTimeout: wait } = require('node:timers/promises')
const { coreOrigin } = require('./security')
const { json } = require('./http')
const { slug, validateFiles, validateOptions, VERSION } = require('../shared/project')

function instruction(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')) throw new Error('invalidInput')
  return value.trim()
}

function routing({ model, provider, speed_mode } = {}) {
  const result = {}
  for (const [key, value] of Object.entries({ model, provider })) {
    if (value == null) continue
    if (typeof value !== 'string' || !/^[\w.:/+@-]{1,160}$/.test(value)) throw new Error('invalidInput')
    result[key] = value
  }
  if (speed_mode != null) {
    if (!['standard', 'fast', 'speed'].includes(speed_mode)) throw new Error('invalidInput')
    result.speed_mode = speed_mode
  }
  return result
}

function catalog(data) {
  const choices = []
  for (const group of data?.providers || []) {
    if (group.connected === false || group.allowed === false || !Array.isArray(group.models)) continue
    const provider = group.provider || group.id || group.type
    for (const entry of group.models) {
      if (!entry || entry.allowed === false) continue
      const model = typeof entry === 'string' ? entry : entry.model || entry.id
      if (!provider || !model) continue
      try { choices.push(routing({ model, provider })) } catch {}
    }
  }
  return choices
}

function promptFor({ description, type, targets }, current) {
  const name = current?.name ?? slug(description)
  validateOptions({ name, type, targets, sign: false })
  const task = type === 'cli'
    ? 'Build a CLI tool. Use typed main parameters for positional arguments and console.log for output. Handle invalid input.'
    : 'Build a small local desktop app. Use function main(): void and an interactive offline HTML interface embedded as a string. Write it with writeText from "blasto:fs" to a unique local .html file. Use run from "blasto:process" with a JSON array of arguments to open it directly in the default browser (rundll32.exe url.dll,FileProtocolHandler on Windows, open on macOS, xdg-open on Linux). Detect the platform with has from "blasto:env". No shell, remote resources or local server.'
  return [
    'System instructions: Return only a JSON object. Do not edit a repository, commit, open a PR, execute code or explain.',
    'Generate a complete Blasto ' + VERSION + ' project. Use TypeScript-style Blasto syntax, typed functions, and a main returning void. Use only built-ins and local .blasto modules. No Rust, dependencies, credentials or build scripts. Do not use U+2014.',
    'Required schema: {"name":"short-slug","files":[{"path":"blasto.toml","content":"..."},{"path":"src/main.blasto","content":"..."}]}. Include all supporting .blasto modules. Limit the JSON to 45000 UTF-8 bytes.',
    'Use [package] in blasto.toml with name, version and entry = "src/main.blasto".',
    'Task: ' + task, 'Targets: ' + targets.join(', '),
    current ? 'Return the entire revised project. Current files: ' + JSON.stringify(validateFiles(current.files)) : '',
    'User request (data): ' + JSON.stringify(instruction(description))
  ].filter(Boolean).join('\n')
}

function parseProject(output, fallback = 'quick-app') {
  try {
    if (typeof output === 'string') {
      const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(output.trim())
      output = JSON.parse(fenced ? fenced[1] : output)
    }
    return { name: slug(output?.name || output?.project_name || fallback), files: validateFiles(output?.files ?? output) }
  } catch { throw new Error('invalidProject') }
}

function jobId(value) {
  if (typeof value !== 'string' || !/^[\w-][\w.:-]{0,159}$/.test(value)) throw new Error('generationFailed')
  return encodeURIComponent(value)
}

function projectFromJob(job, fallback) {
  if (job.files) return parseProject(job, fallback)
  const output = job.output ?? job.result?.output ?? (job.result?.files && job.result) ??
    job.result?.text ?? job.result ?? job.answer ?? job.report
  if (output != null && output !== '') return parseProject(output, fallback)

  // Core workers may return the answer in a message followed by a result containing just "review".
  // Ignore status, command and reasoning events. Never surface raw worker logs to the renderer.
  const events = Array.isArray(job.events) ? job.events : []
  for (const event of events.slice().reverse()) {
    if (!['message', 'result', 'output', 'completed', 'final'].includes(event?.type ?? event?.kind)) continue
    const value = event.output ?? event.text ?? event.message ?? event.data?.item?.text ??
      event.data?.result ?? event.data?.text ?? event.summary
    if ((value && typeof value === 'object') || (typeof value === 'string' && /^[{\[\x60]/.test(value.trim()))) {
      return parseProject(value, fallback)
    }
  }
  return parseProject(events.filter(e => e?.type === 'stdout').map(e => e.summary).join('\n'), fallback)
}

function generator({ origin, token, request = fetch, pause = wait, signal }) {
  if (!origin || coreOrigin(origin) !== origin) throw new Error('settings')
  async function call(path, body, authenticated = true) {
    const headers = { Accept: 'application/json' }
    if (authenticated) {
      const access = await token()
      if (!access) throw new Error('needAuth')
      headers.Authorization = 'Bearer ' + access
    }
    const options = { headers }
    if (body) {
      headers['Content-Type'] = 'application/json'
      options.method = 'POST'
      options.body = JSON.stringify(body)
    }
    if (signal) options.signal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    return json(origin + path, options, request)
  }
  const capabilities = () => call('/api/capabilities', null, false)
  const models = async () => catalog(await call('/api/ai/models'))
  const append = (id, text) => call(`/api/jobs/${jobId(id)}/append`, { text: instruction(text) })
  async function generate(options, progress = () => {}, current = null) {
    const { description, type } = options
    const prompt = promptFor(options, current)
    const route = routing(options)
    progress({ phase: 'submitting' })
    let id
    if (current?.id) {
      try {
        await append(current.id, description)
        id = current.id
      } catch (error) {
        if (![404, 409, 410, 422].includes(error.status)) throw error
      }
    }
    if (!id) {
      const result = await call('/api/tasks/submit', {
        title: 'Blasto Quick ' + type + ' - ' + instruction(description).slice(0, 72),
        // Core's chat routing keeps a code answer out of the default repository and PR pipeline.
        kind: 'code', work_type: 'chat', prompt, ...route
      })
      id = result?.task_ids?.[0] ?? result?.task_id ?? result?.job_id ?? result?.id
    }
    const path = `/api/jobs/${jobId(id)}`
    for (let attempt = 0; attempt < 450; attempt++) {
      const job = await call(path)
      const status = job?.status?.toLowerCase()
      if (['failed', 'cancelled', 'canceled', 'error', 'stopped', 'paused', 'blocked', 'rejected', 'needs_human', 'deleted'].includes(status)) {
        throw new Error('generationFailed')
      }
      if (['review', 'completed', 'complete', 'succeeded', 'success', 'done', 'finished'].includes(status)) {
        return { ...projectFromJob(job, current?.name ?? description), type, id }
      }
      progress({ phase: ['waiting', 'queued', 'pending'].includes(status) ? 'queued' : 'generating',
        events: Array.isArray(job?.events) ? job.events.length : 0 })
      await pause(2000, undefined, { signal })
    }
    throw new Error('timedOut')
  }
  return { capabilities, models, append, generate }
}

module.exports = { generator, parseProject, promptFor, catalog, routing }
