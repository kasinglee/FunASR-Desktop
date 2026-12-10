import { createHash, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';

export const repository = 'https://github.com/kasinglee/FunASR-Desktop';
export const manifestName = 'funasr-update.json';
export const publicKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAcdPdHfj4h+ybzvzizdXneDBjXBDqEB7balkn4JMLNRQ=
-----END PUBLIC KEY-----`;
export const setupName = version => `FunASR-Desktop-${version}-win-x64-Setup.exe`;

function newer(next, current) {
  const installed = current.split('.').map(Number);
  for (const [index, value] of next.split('.').map(Number).entries()) {
    if (value !== installed[index]) return value > installed[index];
  }
  return false;
}

export function readManifest(envelope, current, key = publicKey) {
  const bytes = Buffer.from(envelope.payload ?? '', 'base64');
  const signature = Buffer.from(envelope.signature ?? '', 'base64');
  if (!verify(null, bytes, key, signature)) throw new Error('更新清单签名验证失败。');
  const doc = JSON.parse(bytes.toString('utf8'));
  if (doc.schema !== 1 || doc.target !== 'win32-x64' || !/^\d+\.\d+\.\d+$/.test(doc.version) ||
      doc.file !== setupName(doc.version) || !/^[a-f0-9]{64}$/.test(doc.sha256) ||
      !Number.isSafeInteger(doc.size) || doc.size <= 0 || doc.size > 750 * 1024 * 1024) {
    throw new Error('更新清单内容无效。');
  }
  if (!newer(doc.version, current)) return null;
  const tag = repository + '/releases/tag/v' + doc.version;
  return { ...doc, tag, url: repository + '/releases/download/v' + doc.version + '/' + doc.file };
}

export async function checkUpdate(current, fetcher = fetch) {
  const response = await fetcher(repository + '/releases/latest/download/' + manifestName, {
    signal: AbortSignal.timeout(30_000), cache: 'no-store',
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('GitHub 更新检查失败（HTTP ' + response.status + '）。');
  const text = await response.text();
  if (text.length > 32768) throw new Error('更新清单超过允许大小。');
  return readManifest(JSON.parse(text), current);
}

export async function downloadUpdate(update, folder, progress, fetcher = fetch) {
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, update.file);
  const partial = file + '.partial';
  const response = await fetcher(update.url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!response.ok || !response.body) throw new Error('更新下载失败（HTTP ' + response.status + '）。');
  const hash = createHash('sha256');
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > update.size) return callback(new Error('更新包大于签名清单记录的大小。'));
      hash.update(chunk);
      progress(received, update.size);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(response.body, meter, createWriteStream(partial, { flags: 'w' }));
    if (received !== update.size || hash.digest('hex') !== update.sha256) throw new Error('更新包的 SHA-256 校验失败。');
    await fs.rename(partial, file);
    return file;
  } finally {
    await fs.rm(partial, { force: true });
  }
}

export async function launchInstaller(file, pid) {
  const child = spawn(file, ['--update', String(pid)], { detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}
