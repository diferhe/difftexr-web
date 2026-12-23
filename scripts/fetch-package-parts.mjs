export async function fetchPackageParts(packageUrl, size, expectedHash, parts, onProgress, signal) {
  const data = new Uint8Array(size)
  let offset = 0

  for (const { name, size: partSize } of parts) {
    signal?.throwIfAborted()
    const url = new URL(name, packageUrl)
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw new Error(`Could not load ${url} (HTTP ${response.status})`)
    }

    const end = offset + partSize
    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (offset + value.byteLength > end) {
          throw new Error(`TeX Live package part ${name} exceeds ${partSize} bytes`)
        }
        data.set(value, offset)
        offset += value.byteLength
        onProgress(offset, size)
      }
      if (offset !== end) {
        throw new Error(`TeX Live package part ${name} ended before ${partSize} bytes`)
      }
    } catch (error) {
      void reader.cancel(error).catch(() => {})
      throw error
    } finally {
      reader.releaseLock()
    }
  }

  signal?.throwIfAborted()
  if (offset !== size) {
    throw new Error(`TeX Live package has ${offset} bytes, expected ${size}`)
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  signal?.throwIfAborted()
  if (`sha256-${hash}` !== expectedHash) {
    throw new Error('TeX Live package SHA-256 does not match the BusyTeX loader')
  }
  return data.buffer
}
