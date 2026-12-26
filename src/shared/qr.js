'use strict'

// Byte-mode QR Model 2, error correction M, versions 1-10.
const ECC = [
  null,
  { data: 16, ecc: 10, blocks: [16] },
  { data: 28, ecc: 16, blocks: [28] },
  { data: 44, ecc: 26, blocks: [44] },
  { data: 64, ecc: 18, blocks: [32, 32] },
  { data: 86, ecc: 24, blocks: [43, 43] },
  { data: 108, ecc: 16, blocks: [27, 27, 27, 27] },
  { data: 124, ecc: 18, blocks: [31, 31, 31, 31] },
  { data: 154, ecc: 22, blocks: [38, 38, 39, 39] },
  { data: 182, ecc: 22, blocks: [36, 36, 36, 37, 37] },
  { data: 216, ecc: 26, blocks: [43, 43, 43, 43, 44] }
]
const ALIGN = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
]
const VERSION_INFO = [0, 0, 0, 0, 0, 0, 0, 0x07C94, 0x085BC, 0x09A99, 0x0A4D3]
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
;(() => {
  let value = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = value
    LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

function mul(a, b) {
  return a && b ? EXP[LOG[a] + LOG[b]] : 0
}

function rsGenerator(degree) {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= mul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

function rsEncode(data, degree) {
  const gen = rsGenerator(degree)
  const ecc = new Array(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ ecc[0]
    ecc.shift()
    ecc.push(0)
    if (!factor) continue
    for (let i = 0; i < degree; i++) ecc[i] ^= mul(gen[i + 1], factor)
  }
  return ecc
}

function bitsPush(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
}

function chooseVersion(length) {
  for (let version = 1; version <= 10; version++) {
    const countBits = version < 10 ? 8 : 16
    const needed = 4 + countBits + length * 8 + 4
    if (Math.ceil(needed / 8) <= ECC[version].data) return version
  }
  throw new Error('QR payload is too large')
}

function encodeData(bytes, version) {
  const bits = []
  bitsPush(bits, 0b0100, 4)
  bitsPush(bits, bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) bitsPush(bits, byte, 8)
  const capacity = ECC[version].data * 8
  bitsPush(bits, 0, Math.min(4, capacity - bits.length))
  while (bits.length % 8) bits.push(0)
  const data = []
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((sum, bit) => (sum << 1) | bit, 0))
  }
  const pads = [0xec, 0x11]
  for (let i = 0; data.length < ECC[version].data; i++) data.push(pads[i % 2])
  return data
}

function interleave(data, version) {
  const spec = ECC[version]
  const blocks = []
  let offset = 0
  for (const size of spec.blocks) {
    const block = data.slice(offset, offset + size)
    offset += size
    blocks.push({ data: block, ecc: rsEncode(block, spec.ecc) })
  }
  const out = []
  const max = Math.max(...spec.blocks)
  for (let i = 0; i < max; i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i])
  for (let i = 0; i < spec.ecc; i++) for (const block of blocks) out.push(block.ecc[i])
  return out
}

function sizeOf(version) {
  return 21 + (version - 1) * 4
}

function inFinder(size, x, y) {
  return (x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)
}

function placeFinders(grid, reserved, size) {
  const draw = (ox, oy) => {
    for (let y = -1; y <= 7; y++) {
      for (let x = -1; x <= 7; x++) {
        const xx = ox + x, yy = oy + y
        if (xx < 0 || yy < 0 || xx >= size || yy >= size) continue
        const on = x >= 0 && x <= 6 && y >= 0 && y <= 6 && (x === 0 || x === 6 || y === 0 || y === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4))
        grid[yy][xx] = on ? 1 : 0
        reserved[yy][xx] = 1
      }
    }
  }
  draw(0, 0)
  draw(size - 7, 0)
  draw(0, size - 7)
}

function placeAlign(grid, reserved, version) {
  const centers = ALIGN[version]
  const size = grid.length
  for (const cy of centers) {
    for (const cx of centers) {
      if (inFinder(size, cx, cy)) continue
      for (let y = -2; y <= 2; y++) {
        for (let x = -2; x <= 2; x++) {
          const on = Math.max(Math.abs(x), Math.abs(y)) !== 1
          grid[cy + y][cx + x] = on ? 1 : 0
          reserved[cy + y][cx + x] = 1
        }
      }
    }
  }
}

function placeTiming(grid, reserved, size) {
  for (let i = 8; i < size - 8; i++) {
    if (!reserved[6][i]) { grid[6][i] = i % 2 === 0 ? 1 : 0; reserved[6][i] = 1 }
    if (!reserved[i][6]) { grid[i][6] = i % 2 === 0 ? 1 : 0; reserved[i][6] = 1 }
  }
}

function reserveFormat(reserved, size) {
  for (let i = 0; i < 9; i++) {
    reserved[8][i] = 1
    reserved[i][8] = 1
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1
    reserved[size - 1 - i][8] = 1
  }
  reserved[size - 8][8] = 1
}

function placeVersion(grid, reserved, version, size) {
  if (version < 7) return
  const bits = VERSION_INFO[version]
  for (let i = 0; i < 18; i++) {
    const bit = (bits >>> i) & 1
    const a = Math.floor(i / 3)
    const b = i % 3
    grid[a][size - 11 + b] = bit
    grid[size - 11 + b][a] = bit
    reserved[a][size - 11 + b] = 1
    reserved[size - 11 + b][a] = 1
  }
}

function placeData(grid, reserved, codewords, size) {
  const bits = []
  for (const byte of codewords) bitsPush(bits, byte, 8)
  let index = 0
  let upward = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i
      for (const x of [col, col - 1]) {
        if (reserved[y][x]) continue
        grid[y][x] = bits[index++] || 0
      }
    }
    upward = !upward
  }
}

function maskBit(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0
    case 5: return (x * y) % 2 + (x * y) % 3 === 0
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0
    default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0
  }
}

function applyMask(grid, reserved, mask) {
  const size = grid.length
  const out = grid.map(row => row.slice())
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!reserved[y][x] && maskBit(mask, x, y)) out[y][x] ^= 1
    }
  }
  return out
}

function formatBits(mask) {
  let data = (0b00 << 3) | mask
  let bits = data << 10
  for (let i = 14; i >= 10; i--) if ((bits >>> i) & 1) bits ^= 0x537 << (i - 10)
  return ((data << 10) | bits) ^ 0x5412
}

function placeFormat(grid, mask) {
  const size = grid.length
  const bits = formatBits(mask)
  const positions = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ]
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> (14 - i)) & 1
    grid[positions[i][0]][positions[i][1]] = bit
  }
  // The second copy starts with the lowest bit at the right edge and ends with the highest at the bottom.
  for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (bits >>> i) & 1
  for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = (bits >>> i) & 1
  grid[size - 8][8] = 1
}

function penalty(grid) {
  const size = grid.length
  let score = 0
  const run = line => {
    let last = line[0], count = 1
    for (let i = 1; i < line.length; i++) {
      if (line[i] === last) count++
      else {
        if (count >= 5) score += count - 2
        last = line[i]
        count = 1
      }
    }
    if (count >= 5) score += count - 2
  }
  for (let y = 0; y < size; y++) run(grid[y])
  for (let x = 0; x < size; x++) run(grid.map(row => row[x]))
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const value = grid[y][x]
      if (value === grid[y][x + 1] && value === grid[y + 1][x] && value === grid[y + 1][x + 1]) score += 3
    }
  }
  const finder = [1, 0, 1, 1, 1, 0, 1]
  const hasFinder = (line, i) => finder.every((bit, offset) => line[i + offset] === bit)
  const quiet = (line, start, end) => {
    for (let i = start; i < end; i++) if (line[i]) return false
    return true
  }
  const scan = line => {
    for (let i = 0; i <= line.length - 7; i++) {
      if (!hasFinder(line, i)) continue
      if (i >= 4 && quiet(line, i - 4, i)) score += 40
      if (i + 11 <= line.length && quiet(line, i + 7, i + 11)) score += 40
    }
  }
  for (let y = 0; y < size; y++) scan(grid[y])
  for (let x = 0; x < size; x++) scan(grid.map(row => row[x]))
  let dark = 0
  for (const row of grid) for (const cell of row) dark += cell
  score += Math.floor(Math.abs(dark * 100 / (size * size) - 50) / 5) * 10
  return score
}

function encodeQr(text) {
  if (typeof text !== 'string' || !text) throw new Error('QR payload is required')
  const bytes = Buffer.from(text, 'utf8')
  const version = chooseVersion(bytes.length)
  const size = sizeOf(version)
  const grid = Array.from({ length: size }, () => new Array(size).fill(0))
  const reserved = Array.from({ length: size }, () => new Array(size).fill(0))
  placeFinders(grid, reserved, size)
  placeAlign(grid, reserved, version)
  placeTiming(grid, reserved, size)
  reserveFormat(reserved, size)
  placeVersion(grid, reserved, version, size)
  placeData(grid, reserved, interleave(encodeData(bytes, version), version), size)
  let best = null, bestScore = Infinity, bestMask = 0
  for (let mask = 0; mask < 8; mask++) {
    const masked = applyMask(grid, reserved, mask)
    placeFormat(masked, mask)
    const score = penalty(masked)
    if (score < bestScore) {
      best = masked
      bestScore = score
      bestMask = mask
    }
  }
  return {
    version, size, mask: bestMask,
    rows: best.map(row => row.join(''))
  }
}

module.exports = { encodeQr }
