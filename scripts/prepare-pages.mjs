import { createHash } from 'node:crypto';
import { readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const busytex = join(dist, 'core/busytex');
const loaderPath = join(busytex, 'texlive-extra.js');
const dataPath = join(busytex, 'texlive-extra.data');
const fileLimit = 100_000_000;
const partSize = 90_000_000;

// BusyTeX reads the combined stream so its download progress and IndexedDB cache still work.
function fetchPackageParts(packageUrl, expectedSize, parts) {
  let partIndex = 0;
  let reader;
  let bytesRead = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      while (partIndex < parts.length) {
        if (!reader) {
          const url = new URL(parts[partIndex], packageUrl);
          const response = await fetch(url);
          if (!response.ok || !response.body) {
            throw new Error(`Could not load ${url}: HTTP ${response.status}`);
          }
          reader = response.body.getReader();
        }

        const { done, value } = await reader.read();
        if (!done) {
          bytesRead += value.byteLength;
          controller.enqueue(value);
          return;
        }
        reader = undefined;
        partIndex++;
      }

      if (bytesRead !== expectedSize) {
        throw new Error(`TeX Live package has ${bytesRead} bytes, expected ${expectedSize}`);
      }
      controller.close();
    },
    cancel(reason) {
      return reader?.cancel(reason);
    },
  }));
}

const loader = await readFile(loaderPath, 'utf8');
const fetchCall = 'await fetch(packageName)';
if (!loader.includes(fetchCall) || loader.indexOf(fetchCall) !== loader.lastIndexOf(fetchCall)) {
  throw new Error('Expected one package fetch in the BusyTeX loader. Check the upstream loader before packaging it.');
}

const data = await readFile(dataPath);
const parts = [];
for (let offset = 0; offset < data.length; offset += partSize) {
  const part = data.subarray(offset, offset + partSize);
  const hash = createHash('sha256').update(part).digest('hex').slice(0, 16);
  const name = `texlive-extra.${parts.length + 1}.${hash}.data`;
  await writeFile(join(busytex, name), part);
  parts.push(name);
}

const fetchParts = `await (${fetchPackageParts.toString()})(packageName, packageSize, ${JSON.stringify(parts)})`;
await writeFile(loaderPath, loader.replace(fetchCall, () => fetchParts));
await unlink(dataPath);

// The extra package already includes the files in the basic and recommended packages.
for (const name of await readdir(busytex)) {
  if (/^texlive-(basic|recommended)\./.test(name)) {
    await unlink(join(busytex, name));
  }
}

let total = 0;
let largest = 0;
for (const path of await readdir(dist, { recursive: true })) {
  const file = await stat(join(dist, path));
  if (!file.isFile()) continue;
  if (file.size > fileLimit) {
    throw new Error(`${path} is ${file.size} bytes and exceeds the ${fileLimit}-byte file limit`);
  }
  total += file.size;
  largest = Math.max(largest, file.size);
}
console.log(`[pages] Site: ${total} bytes. Largest file: ${largest} bytes.`);
