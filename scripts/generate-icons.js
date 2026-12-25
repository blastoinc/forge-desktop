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

// The same bolt and gradient are used in the vector source and the packaged PNGs.
const bolt = [[285, 74], [108, 276], [226, 276], [193, 437], [405, 211], [274, 211], [320, 74]]
const stops = [[249, 115, 82], [139, 92, 246], [56, 189, 248]]
function sample(x, y) {
  const corner = n => Math.max(0, Math.abs(n - 256) - 140)
  if (corner(x)**2 + corner(y)**2 > 116**2) return null
  let inside = false
  for (let i = 0; i < bolt.length; i++) {
    const [a, b] = bolt[i], [c, d] = bolt[(i + 1) % bolt.length]
    if ((b > y) !== (d > y) && x < a + (y - b) * (c - a) / (d - b)) inside = !inside
  }
  if (inside) return [255, 255, 255]
  const pos = (x + y) / 1024
  const i = pos < .55 ? 0 : 1
  const ratio = i ? (pos - .55) / .45 : pos / .55
  return stops[i].map((c, k) => c + (stops[i+1][k] - c) * ratio)
}

fs.writeFileSync(path.resolve(__dirname, '../assets/icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <linearGradient id="brand" x2="1" y2="1">
    <stop stop-color="#f97352"/><stop offset=".55" stop-color="#8b5cf6"/><stop offset="1" stop-color="#38bdf8"/>
  </linearGradient>
  <rect width="512" height="512" rx="116" fill="url(#brand)"/>
  <polygon points="${bolt.join(' ')}" fill="white"/>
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
