const fs = require('node:fs')
const path = require('node:path')
const { deflateSync } = require('node:zlib')

function word(value) {
  const result = Buffer.alloc(4)
  result.writeUInt32BE(value >>> 0)
  return result
}

function chunk(type, data) {
  const bytes = Buffer.concat([Buffer.from(type), data])
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return Buffer.concat([word(data.length), bytes, word(~crc)])
}

// Distinct Blasto Forge mark: a steel anvil over a copper forge glow, not the shared bolt.
const anvil = [
  [118, 168], [394, 168], [394, 214], [338, 214], [338, 248],
  [392, 292], [392, 338], [120, 338], [120, 292], [174, 248], [174, 214], [118, 214]
]
const spark = [[256, 78], [274, 126], [256, 118], [238, 126]]

function inside(poly, x, y) {
  let hit = false
  for (let i = 0; i < poly.length; i++) {
    const [a, b] = poly[i], [c, d] = poly[(i + 1) % poly.length]
    if ((b > y) !== (d > y) && x < a + (y - b) * (c - a) / (d - b)) hit = !hit
  }
  return hit
}

function sample(x, y) {
  const corner = n => Math.max(0, Math.abs(n - 256) - 140)
  if (corner(x)**2 + corner(y)**2 > 116**2) return null
  if (inside(spark, x, y) || (x - 256)**2 + (y - 96)**2 < 18**2) return [255, 214, 153]
  if (inside(anvil, x, y) || (y > 338 && y < 392 && x > 148 && x < 364)) return [255, 250, 244]
  const pos = y / 512
  return [
    Math.round(62 + pos * 90),
    Math.round(38 + pos * 28),
    Math.round(32 + pos * 18)
  ]
}

fs.writeFileSync(path.resolve(__dirname, '../assets/icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <linearGradient id="forge" x2="0" y2="1">
    <stop stop-color="#3e261f"/><stop offset="1" stop-color="#9a4a28"/>
  </linearGradient>
  <rect width="512" height="512" rx="116" fill="url(#forge)"/>
  <circle cx="256" cy="96" r="18" fill="#ffd699"/>
  <polygon points="${spark.join(' ')}" fill="#ffd699"/>
  <polygon points="${anvil.join(' ')}" fill="#fffaf4"/>
  <rect x="148" y="338" width="216" height="54" rx="10" fill="#fffaf4"/>
</svg>
`)

function generate(size, file) {
  const data = Buffer.alloc(size * (1 + size * 4))
  let offset = 0
  for (let y = 0; y < size; y++) {
    offset++
    for (let x = 0; x < size; x++) {
      const rgb = [0, 0, 0]
      let count = 0
      for (let i = 0; i < 16; i++) {
        const color = sample((x + (i%4 + .5)/4)*512/size, (y + (Math.floor(i/4)+.5)/4)*512/size)
        if (!color) continue
        count++
        for (let c = 0; c < 3; c++) rgb[c] += color[c]
      }
      for (const channel of rgb) data[offset++] = Math.round(channel / (count || 1))
      data[offset++] = Math.round(count * 255 / 16)
    }
  }
  const header = Buffer.concat([word(size), word(size), Buffer.from([8, 6, 0, 0, 0])])
  fs.writeFileSync(path.resolve(__dirname, '..', file), Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(data)), chunk('IEND', Buffer.alloc(0))
  ]))
}
generate(512, 'build/icon.png')
generate(256, 'assets/icon-256.png')
