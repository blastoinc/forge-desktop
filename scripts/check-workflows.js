const fs = require('node:fs')
const { parse } = require('yaml')
const root = '.github/workflows'
for (const name of fs.readdirSync(root).filter(name => /\.ya?ml$/.test(name))) {
  const workflow = parse(fs.readFileSync(root + '/' + name, 'utf8'))
  if (!workflow?.on || !workflow.jobs) throw new Error('Invalid workflow ' + name)
  console.log('Valid YAML: ' + name)
}
