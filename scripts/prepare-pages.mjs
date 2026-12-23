import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { fetchPackageParts } from './fetch-package-parts.mjs'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const busytex = join(dist, 'core/busytex')
const loaderName = 'texlive-extra.js'
const loaderPath = join(busytex, loaderName)
const dataPath = join(busytex, 'texlive-extra.data')
const fileLimit = 100_000_000
const partSize = 90_000_000

function replaceSection(source, start, end, replacement) {
  const offset = source.indexOf(start)
  const endOffset = source.indexOf(end, offset + start.length)
  if (offset < 0 || offset !== source.lastIndexOf(start) || endOffset < 0) {
    throw new Error(`Could not patch "${start.trim()}". Check the upstream BusyTeX loader.`)
  }
  return source.slice(0, offset) + replacement + source.slice(endOffset)
}

const loader = await readFile(loaderPath, 'utf8')
const expectedHash = loader.match(/"package_uuid"\s*:\s*"(sha256-[a-f0-9]{64})"/)?.[1]
const expectedSize = Number(loader.match(/"remote_package_size"\s*:\s*(\d+)/)?.[1])
if (!expectedHash || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
  throw new Error('Missing TeX Live package hash or size in the BusyTeX loader')
}

const data = await readFile(dataPath)
const joined = createHash('sha256')
const parts = []
for (let offset = 0; offset < data.length; offset += partSize) {
  const part = data.subarray(offset, offset + partSize)
  joined.update(part)
  const hash = createHash('sha256').update(part).digest('hex').slice(0, 16)
  parts.push({ name: `texlive-extra.${parts.length + 1}.${hash}.data`, size: part.length })
}
if (data.length !== expectedSize || `sha256-${joined.digest('hex')}` !== expectedHash) {
  throw new Error('Joined TeX Live parts do not match the BusyTeX loader hash and size')
}

// Embed the same downloader that the tests import because BusyTeX loads classic worker scripts.
let patched = replaceSection(
  loader,
  '    var isNode = ',
  '    async function loadPackage(metadata)',
  `    ${fetchPackageParts.toString()}\n`,
)
patched = replaceSection(
  patched,
  '      async function fetchRemotePackage(packageName, packageSize) {',
  '    async function runWithFS(Module)',
  `      async function fetchRemotePackage(packageName, packageSize) {
        return fetchPackageParts(packageName, packageSize, metadata['package_uuid'], ${JSON.stringify(parts)}, (loaded, total) => {
          Module['setStatus']?.(\`Downloading data... (\${loaded}/\${total})\`)
        })
      }

`,
)

// Storage failures can fall back to a download, but a failed download must reach the caller.
patched = replaceSection(
  patched,
  '        async function preloadFallback(error) {',
  '\n    }\n    loadPackage(',
  `        const cacheKey = PACKAGE_PATH + PACKAGE_NAME
        let db
        let packageData
        try {
          try {
            db = await openDatabase()
            const cached = await checkCachedPackage(db, cacheKey)
            if (cached) packageData = await fetchCachedPackage(db, cacheKey, cached)
          } catch (error) {
            console.error(error)
          }

          Module['preloadResults'][PACKAGE_NAME] = { fromCache: Boolean(packageData) }
          if (!packageData) {
            packageData = await fetchRemotePackage(REMOTE_PACKAGE_NAME, REMOTE_PACKAGE_SIZE)
            if (db) {
              try {
                await cacheRemotePackage(db, cacheKey, packageData, { uuid: PACKAGE_UUID })
              } catch (error) {
                console.error(error)
              }
            }
          }
        } finally {
          db?.close()
        }
        await processPackageData(packageData)
    }

    // BusyTeX does not await preRun callbacks, so forward the error to the main thread.
    function preload(Module) {
      runWithFS(Module).catch((error) => {
        postMessage({ exception: \`Could not preload TeX Live: \${error.message || error}\` })
      })
    }

    if (Module['calledRun']) {
      preload(Module)
    } else {
      (Module['preRun'] ||= []).push(preload)
    }
`,
)
new Script(patched, { filename: loaderName })

const loaderHash = createHash('sha256').update(patched).digest('hex').slice(0, 16)
// BusyTeX derives the package URL from the loader basename.
const versionDir = `texlive-extra.${loaderHash}`
const outputDir = join(busytex, versionDir)
await mkdir(outputDir, { recursive: true })
for (const [index, part] of parts.entries()) {
  const offset = index * partSize
  await writeFile(join(outputDir, part.name), data.subarray(offset, offset + part.size))
}
await writeFile(join(outputDir, loaderName), patched)
await unlink(loaderPath)
await unlink(dataPath)

const indexPath = join(dist, 'index.html')
const indexHtml = await readFile(indexPath, 'utf8')
await writeFile(indexPath, replaceSection(
  indexHtml,
  '  </head>',
  '  <body>',
  `    <meta name="difftexr-texlive-loader" content="${versionDir}/${loaderName}" />\n  </head>\n`,
))

// The extra package already includes the files in the basic and recommended packages.
for (const name of await readdir(busytex)) {
  if (/^texlive-(basic|recommended)\./.test(name)) {
    await unlink(join(busytex, name))
  }
}

let total = 0
let largest = 0
for (const path of await readdir(dist, { recursive: true })) {
  const file = await stat(join(dist, path))
  if (!file.isFile()) continue
  if (file.size > fileLimit) {
    throw new Error(`${path} is ${file.size} bytes and exceeds the ${fileLimit}-byte file limit`)
  }
  total += file.size
  largest = Math.max(largest, file.size)
}
console.log(`[pages] Site is ${total} bytes. Largest file is ${largest} bytes.`)
