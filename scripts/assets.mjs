import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, link, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const assetRoot = fileURLToPath(new URL('../assets/', import.meta.url));

export async function assetManifest() {
  const manifest = JSON.parse(await readFile(path.join(assetRoot, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'stellar-draw/assets/1' || !manifest.files) throw new Error('素材清单格式无效');
  for (const [url, file] of Object.entries(manifest.files)) {
    if (url !== '/' + file.path || !/^[a-zA-Z0-9_./-]+$/.test(file.path) || file.path.split('/').includes('..') ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('素材清单包含无效路径或校验值');
  }
  return manifest;
}

export async function fileHash(file, decompress = false) {
  const hash = createHash('sha256');
  const source = createReadStream(file), input = decompress ? source.pipe(createGunzip()) : source;
  if (decompress) source.on('error', error => input.destroy(error));
  for await (const chunk of input) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyAssets(manifest) {
  manifest ??= await assetManifest();
  let bytes = 0;
  for (const file of Object.values(manifest.files)) {
    const location = path.join(assetRoot, file.path), info = await stat(location);
    if (!info.isFile() || info.size !== file.bytes || await fileHash(location) !== file.sha256) throw new Error(`素材校验失败：${file.path}`);
    const payload = /^(?:ui-textures|ui-fonts|gacha-audio)\/([a-f0-9]{64})\.[^/]+\.gzip$/.exec(file.path);
    if (payload && await fileHash(location, true) !== payload[1]) throw new Error(`素材解压校验失败：${file.path}`);
    bytes += info.size;
  }
  return { files: Object.keys(manifest.files).length, bytes };
}

export async function publishAssets(output) {
  const manifest = await assetManifest();
  await verifyAssets(manifest);
  const records = [...Object.values(manifest.files), { path: 'manifest.json', sha256: await fileHash(path.join(assetRoot, 'manifest.json')) }];
  for (const file of records) {
    const source = path.join(assetRoot, file.path), destination = path.join(output, file.path);
    await mkdir(path.dirname(destination), { recursive: true });
    try { if (await fileHash(destination) === file.sha256) continue; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const pending = destination + '.pending';
    await link(source, pending);
    await rename(pending, destination);
  }
}
