const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { temp, archive, binary, manifest, token } = require('./fixtures')
const { download, readManifest } = require('../src/main/downloads')
const url = 'https://api.github.com/repos/owner/repo/actions/artifacts/34/zip'
const info = manifest()
const source = request => ({ url, token, request, manifest: info })

test('strips authorization on storage redirects and publishes only verified bytes without overwriting', async t => {
  const dir = temp(t)
  const first = path.join(dir, info.filename)
  fs.writeFileSync(first, 'existing file')
  const progress = []
  const bytes = await archive([[info.filename, binary], ['SHA256SUMS', 'test']])
  const input = source(async (href, init) => {
    assert.equal(init.redirect, 'manual')
    if (href === url) {
      assert.ok(init.headers.Authorization === 'Bearer ' + token)
      return Response.redirect('https://store.blob.core.windows.net/example', 302)
    }
    assert.equal(href.hostname, 'store.blob.core.windows.net')
    assert.equal(init.headers, undefined)
    return new Response(bytes, { headers: { 'content-length': bytes.length } })
  })
  const result = await download(input, dir, p => progress.push(p))
  assert.equal(path.basename(result), 'hello (1).exe')
  assert.equal(fs.readFileSync(first, 'utf8'), 'existing file')
  assert.deepEqual(fs.readFileSync(result), binary)
  assert.equal(progress.at(-1), 100)
  assert.ok(progress.length >= 2)
  assert.equal(fs.readdirSync(dir).length, 2)
})

test('checksum mismatch, truncated contents, duplicate executable and missing entries leave no partial file', async t => {
  const dir = temp(t)
  for (const entries of [
    [[info.filename, Buffer.alloc(info.size)]], [[info.filename, binary.subarray(1)]], [[info.filename, Buffer.alloc(info.size + 1)]],
    [[info.filename, binary], [info.filename, binary]], [['nested/' + info.filename, binary]]
  ]) {
    const input = source(async () => new Response(await archive(entries)))
    await assert.rejects(download(input, dir), /checksumFailed|invalidArchive/)
    assert.deepEqual(fs.readdirSync(dir), [])
  }
})

test('reject arbitrary URLs, non-storage redirects, oversized metadata and wrong manifest path', async () => {
  const input = source(() => assert.fail('must not make a request'))
  await assert.rejects(readManifest({ ...input, url: 'https://other.example/file' }), /invalidArchive/)
  for (const href of ['https://evil.example', 'http://x.blob.core.windows.net/a', 'https://x.blob.core.windows.net.evil.example']) {
    await assert.rejects(readManifest(source(async () => Response.redirect(href, 302))), /invalidArchive/)
  }
  for (const entries of [[['build-manifest.json', Buffer.alloc(17000)]], [['dir/build-manifest.json', '{}']]]) {
    await assert.rejects(readManifest(source(async () => new Response(await archive(entries)))), /invalidArchive/)
  }
})
