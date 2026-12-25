const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { catalogs, negotiate, dateTime, translator } = require('../src/shared/i18n')
const { applyNative, payload, canvas } = require('../src/shared/theme')

test('English and formal Spanish match keys, placeholders and all UI text attributes', () => {
  const { en, es } = catalogs
  const keys = Object.keys(en).sort()
  assert.deepEqual(keys, Object.keys(es).sort())
  const placeholders = text => (text.match(/{{\w+}}/g) || []).sort()
  for (const key of keys) {
    assert.ok(es[key].trim() && en[key].trim())
    assert.deepEqual(placeholders(es[key]), placeholders(en[key]), key)
    assert.doesNotMatch(es[key], /\b(tú|tu|tus|te|haz|elige|selecciona|intenta|genera|describe|escribe|guarda|inicia|puedes|quieres)\b/i)
  }
  const html = fs.readFileSync('src/renderer/index.html', 'utf8')
  for (const [, key] of html.matchAll(/data-(?:label|text|placeholder)="(\w+)"/g)) assert.ok(en[key], key)
  assert.match(es.title, /quiere/)
  assert.match(es.needAuth, /Inicie/)
  assert.equal(negotiate('auto', ['de', 'es-MX', 'en']), 'es')
  assert.equal(negotiate('en', ['es-ES']), 'en')
  assert.equal(translator('es')('events', { count: 3 }), '3 eventos')
  assert.notEqual(dateTime('en', 0), dateTime('es', 0))
})

test('local and native system, light and dark themes use matching canvas tokens', () => {
  const native = { shouldUseDarkColors: true }
  applyNative(native, 'dark')
  assert.equal(payload(native).source, 'dark')
  applyNative(native, 'unknown')
  assert.equal(native.themeSource, 'system')
  const css = fs.readFileSync('src/renderer/tokens.css', 'utf8')
  for (const dark of [true, false]) assert.ok(css.includes('--blasto-bg: ' + canvas(dark)))
  assert.match(css, /prefers-color-scheme: dark/)
})

test('repository source, locales, documentation, scripts and workflows exclude U+2014', () => {
  function check(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist', 'dist-app', '__pycache__'].includes(entry.name)) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) check(file)
      else if (entry.isFile() && !file.endsWith('.png')) {
        assert.equal(fs.readFileSync(file, 'utf8').includes(String.fromCodePoint(0x2014)), false, file)
      }
    }
  }
  check('.')
})
