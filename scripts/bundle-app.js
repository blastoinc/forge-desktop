const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const outdir = path.join(root, 'dist-app')
const common = { absWorkingDir: root, bundle: true, minify: true, legalComments: 'none', charset: 'ascii' }
fs.rmSync(outdir, { recursive: true, force: true })
buildSync({
  ...common, platform: 'node', format: 'cjs', external: ['electron'], outdir,
  entryPoints: { main: 'src/main/index.js', preload: 'src/preload/index.js' }
})
buildSync({
  ...common, platform: 'browser', format: 'iife', outdir: path.join(outdir, 'renderer'),
  entryPoints: ['src/renderer/app.js', 'src/renderer/app.css']
})
fs.copyFileSync(path.join(root, 'src/renderer/index.html'), path.join(outdir, 'renderer/index.html'))
