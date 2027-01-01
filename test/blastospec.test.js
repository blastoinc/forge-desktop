const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { temp } = require('./fixtures')

const spec = JSON.parse(fs.readFileSync('spec/service.blastospec', 'utf8'))

test('the v5 task submission contract permits automatic model selection', () => {
  const jobs = spec.consumes.find(service => service.interface === 'core.jobs.v1')
  const submit = jobs.required_endpoints.find(e => e.method === 'POST' && e.path === '/api/tasks/submit')
  assert.deepEqual(submit.required_request_fields.toSorted(), ['kind', 'prompt', 'title'])
  for (const field of ['model', 'provider', 'speed_mode']) {
    assert.ok(spec.compatibility.rules.some(rule => rule.includes(field) && rule.includes('optional')))
  }
})

// Runs the real script, as CI does. Repository variables from the host must not leak in.
function check(root, overrides = {}) {
  const env = { ...process.env, GITHUB_ACTIONS: '' }
  for (const key of Object.keys(env)) if (key.startsWith('BLASTOSPEC_')) delete env[key]
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['scripts/blastospec_coverage.py', '--root', root, '--json'], { encoding: 'utf8', env: { ...env, ...overrides } })
  assert.ok(result.stdout, result.stderr)
  return { status: result.status, ...JSON.parse(result.stdout) }
}

// A repository that passes every check, with the committed enforcement levels.
function repository(t, files, paths = []) {
  const root = temp(t)
  const contract = structuredClone(spec)
  contract.consumes = [{ service: 'core', required_endpoints: paths.map(path => ({ method: 'GET', path })) }]
  const all = {
    'spec/service.blastospec': JSON.stringify(contract),
    'blastospec.enforcement.json': fs.readFileSync('blastospec.enforcement.json', 'utf8'),
    'CLAUDE.md': 'Read spec/service.blastospec.',
    'AGENTS.md': 'Read spec/service.blastospec.',
    '.github/pull_request_template.md': 'Update the BlastoSpec.',
    ...files
  }
  for (const [name, content] of Object.entries(all)) {
    if (content === null) continue
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  return root
}

const gap = (route, file = 'worker.blasto') => `${route} (${file}) is not listed in the BlastoSpec.`

test('required coverage fails when any pinned Core SSO route is removed', t => {
  const root = temp(t)
  fs.mkdirSync(path.join(root, 'spec'))
  fs.copyFileSync('src/main/sso.js', path.join(root, 'sso.js'))
  function coverage(omit) {
    const contract = structuredClone(spec)
    const sso = contract.consumes.find(service => service.interface === 'core.sso.v1')
    sso.required_endpoints = sso.required_endpoints.filter(endpoint => endpoint.path !== omit)
    fs.writeFileSync(path.join(root, 'spec/service.blastospec'), JSON.stringify(contract))
    const result = check(root, { BLASTOSPEC_COVERAGE_CHECK: 'required',
      BLASTOSPEC_REQUIRE_SPEC: 'off', BLASTOSPEC_PR_REMINDER: 'off', BLASTOSPEC_CROSS_REPO: 'off' })
    assert.equal(result.status, omit ? 1 : 0)
    return result.findings.coverage_check
  }
  assert.deepEqual(coverage(), [])
  for (const route of ['/.well-known/openid-configuration', '/authorize', '/token', '/logout']) {
    assert.deepEqual(coverage(route), [route + ' (sso.js) is not listed in the BlastoSpec.'])
  }
})

test('Blasto routes are scanned in every declaration form', t => {
  const cases = [
    ['@GET("/api/seats")\nfunction seats(): string { return "4"; }', 'GET /api/seats', '/api/seats'],
    ['@POST("/checkout", "total", bags >= 1)', 'POST /checkout', '/checkout'],
    ['return match (path) { "/api/license/redeem" => "redeem", _ => "" };', '/api/license/redeem', '/api/license/redeem'],
    ['return match (route) { "PUT /usage" => "usage", _ => "" };', 'PUT /usage', '/usage'],
    ['if (path == "/api/health") { return "ok"; }', '/api/health', '/api/health'],
    ['if (text(input, "path") === "/api/profile") { return "me"; }', '/api/profile', '/api/profile'],
    ['if ("/v1/moderate" === path) { return "moderate"; }', '/v1/moderate', '/v1/moderate'],
    ['if (path.startsWith("/api/nodes/")) { return "node"; }', '/api/nodes/*', '/api/nodes/{id}'],
    ['if (path.startsWith("/api/trust")) { return "trust"; }', '/api/trust*', '/api/trust'],
    ['const rest = path.stripPrefix("/api/admin/");', '/api/admin/*', '/api/admin/{id}'],
    ['return ["/api/help/"].some(root => path.startsWith(root));', '/api/help/*', '/api/help/ask'],
    ['if (path === "/api/exact/") { return "exact"; }', '/api/exact', '/api/exact'],
    ['const step = "{\\"path\\":\\"/api/escaped\\"}";', '/api/escaped', '/api/escaped'],
    ['const own = "/api/users/" + id + suffix;', '/api/users/*', '/api/users/{id}/mfa'],
    ['const own = `/api/jobs/${id == "" ? "x" : id}/append`;', '/api/jobs/{}/append', '/api/jobs/{id}/append']
  ]
  for (const [source, route, documented] of cases) {
    const missing = check(repository(t, { 'worker.blasto': source }))
    assert.equal(missing.status, 1, source)
    assert.deepEqual(missing.findings.coverage_check, [gap(route)], source)
    const covered = check(repository(t, { 'worker.blasto': source }, [documented]))
    assert.deepEqual(covered.findings.coverage_check, [], source)
    assert.equal(covered.status, 0, source)
  }
})

test('every alternative in a Blasto match arm needs coverage', t => {
  const source = 'return match (path) {\n  "/api/a" | "/api/b" | "/api/c" => "x",\n  _ => ""\n};'
  const result = check(repository(t, { 'src/routes.blasto': source }, ['/api/b']))
  assert.equal(result.status, 1)
  assert.deepEqual(result.findings.coverage_check,
    ['/api/a', '/api/c'].map(route => gap(route, path.join('src', 'routes.blasto'))))
})

test('a Blasto prefix is not covered by a sibling path or by its bare parent', t => {
  const source = 'if (path.startsWith("/api/nodes/")) { return "node"; }'
  const result = check(repository(t, { 'worker.blasto': source }, ['/api/nodes', '/api/nodes-old/{id}']))
  assert.equal(result.status, 1)
  assert.deepEqual(result.findings.coverage_check, [gap('/api/nodes/*')])
})

test('Blasto comments and inline tests are ignored without hiding code after a URL', t => {
  const source = [
    '/// Serves "/api/commented".', '/* path === "/api/blocked" */',
    'test(route("GET", "/api/asserted") === "missing");',
    'const site = "https://blasto.dev"; if (path === "/api/real") { return site; }'
  ].join('\n')
  const result = check(repository(t, { 'worker.blasto': source, 'worker.test.blasto': 'path === "/api/tested"' }))
  assert.deepEqual(result.findings.coverage_check, [gap('/api/real')])
})

test('Blasto CLI commands and screens need coverage', t => {
  const result = check(repository(t, {
    'src/cli.blasto': 'const HELP = `\n  blasto frobnicate   Do it\n`;', 'src/orders_page.blasto': '', 'src/preview.blasto': ''
  }))
  assert.equal(result.status, 1)
  assert.deepEqual(result.findings.coverage_check, [
    "CLI command 'blasto frobnicate' is not listed in the BlastoSpec.",
    'Screen src/orders_page.blasto is not listed in the BlastoSpec.'
  ])
})

test('strict enforcement is committed and a missing spec fails', t => {
  const levels = JSON.parse(fs.readFileSync('blastospec.enforcement.json', 'utf8'))
  assert.equal(levels.coverage_check, 'required')
  assert.equal(levels.require_spec, 'required')
  const result = check(repository(t, { 'spec/service.blastospec': null }))
  assert.equal(result.status, 1)
  assert.ok(result.findings.require_spec.some(finding => finding.startsWith('No BlastoSpec file found')))
  const workflow = fs.readFileSync('.github/workflows/blastospec-coverage.yml', 'utf8')
  assert.match(workflow, /run: python3 scripts\/blastospec_coverage\.py\s*$/)
  // These two lines choose when the check runs. Nothing else may hide a failure.
  const conditions = [
    '  group: blastospec-${{ github.event.pull_request.number || github.run_id }}\n',
    "    if: github.event_name == 'workflow_dispatch' || !github.event.pull_request.draft\n"
  ]
  let rest = workflow
  for (const line of conditions) {
    assert.ok(rest.includes(line), line)
    rest = rest.replace(line, '')
  }
  assert.doesNotMatch(rest, /continue-on-error|\|\|/)
})
