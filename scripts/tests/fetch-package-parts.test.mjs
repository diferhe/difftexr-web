import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fetchPackageParts } from '../fetch-package-parts.mjs'

const packageUrl = 'https://example.test/demo/core/busytex/version/texlive-extra.data'
const parts = [
  { name: 'first.data', size: 2 },
  { name: 'second.data', size: 2 },
]
const hash = `sha256-${createHash('sha256').update('abcd').digest('hex')}`

test('joins the parts in order and reports progress against the full size', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url.href)
    return new Response(url.pathname.endsWith('first.data') ? 'ab' : 'cd')
  })

  const progress = []
  const data = await fetchPackageParts(packageUrl, 4, hash, parts, (...step) => progress.push(step))
  assert.equal(new TextDecoder().decode(data), 'abcd')
  assert.deepEqual(requests, parts.map(({ name }) => new URL(name, packageUrl).href))
  assert.deepEqual(progress, [[2, 4], [4, 4]])
})

test('reports a 404 on the second part', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => (
    url.pathname.endsWith('first.data') ? new Response('ab') : new Response(null, { status: 404 })
  ))

  await assert.rejects(fetchPackageParts(packageUrl, 4, hash, parts, () => {}), /second\.data.*404/)
  assert.equal(fetch.mock.callCount(), 2)
})

test('rejects a short part even if a later part could make up the difference', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => (
    new Response(url.pathname.endsWith('first.data') ? 'a' : 'bcd')
  ))

  await assert.rejects(fetchPackageParts(packageUrl, 4, hash, parts, () => {}), /first\.data ended before 2 bytes/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('rejects corrupt data of the expected length', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => (
    new Response(url.pathname.endsWith('first.data') ? 'ab' : 'ef')
  ))

  await assert.rejects(fetchPackageParts(packageUrl, 4, hash, parts, () => {}), /SHA-256 does not match/)
})

test('cancels the active download without fetching another part', async (t) => {
  const abort = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    assert.equal(signal, abort.signal)
    return new Response(new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        controller.enqueue(Uint8Array.of(97))
      },
    }))
  })

  const download = fetchPackageParts(packageUrl, 4, hash, parts, () => abort.abort(), abort.signal)
  await assert.rejects(download, { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 1)
})
