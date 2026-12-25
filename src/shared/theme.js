const PREFERENCES = ['system', 'light', 'dark']
const CANVAS = { light: '#F8F7FC', dark: '#141318' }

function preference(value) {
  return PREFERENCES.includes(value) ? value : 'system'
}

function canvas(dark) {
  return dark ? CANVAS.dark : CANVAS.light
}

function payload(native, value) {
  const source = preference(value ?? native.themeSource)
  return { source, preference: source, dark: !!native.shouldUseDarkColors }
}

function applyNative(native, value) {
  native.themeSource = preference(value)
}

module.exports = { PREFERENCES, CANVAS, preference, canvas, payload, applyNative }
