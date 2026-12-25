const path = require('node:path')

const development = path.basename(__dirname) === 'main'
const file = (source, compiled) => path.join(__dirname, development ? source : compiled)

module.exports = {
  page: file('../renderer/index.html', 'renderer/index.html'),
  preload: file('../preload/index.js', 'preload.js'),
  icon: file('../../assets/icon-256.png', '../assets/icon-256.png')
}
