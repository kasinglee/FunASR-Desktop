import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const missing = error => ['ENOENT', 'ENOTDIR'].includes(error.code);
const stat = async file => fs.stat(file).catch(error => {
  if (!missing(error)) throw error;
  return null;
});

export function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export const sourceLabels = {
  ms: 'ModelScope（国内）',
  hf: 'Hugging Face 官方',
  'hf-cn': 'HF-Mirror（国内镜像）',
  'hf-community': 'Hugging Face 社区镜像',
};

function repo(asset, source) {
  if (source === 'hf-cn') return asset['hf-community'] ?? asset.hf;
  return asset[source];
}

export function sourceFor(asset, preferred) {
  return [...new Set([preferred, 'ms', 'hf-community', 'hf', 'hf-cn'])].find(source => repo(asset, source));
}

export function canonical(root, asset, source) {
  return path.join(root, asset.local ?? repo(asset, source));
}

function variants(root, asset, provider) {
  const remote = repo(asset, provider);
  if (!remote) return [];
  const cache = path.join(root, 'models--' + remote.replaceAll('/', '--'), 'snapshots');
  return [canonical(root, asset, provider),
    path.join(root, 'models', remote.replaceAll('/', '--'), 'snapshots', 'master'), cache];
}

export async function complete(folder, asset) {
  for (const file of asset.files) {
    const info = await stat(path.join(folder, file));
    if (!info?.isFile() || info.size === 0) return false;
  }
  return true;
}

export function sharedRoots() {
  const home = os.homedir();
  return [...new Set([
    process.env.MODELSCOPE_CACHE, process.env.MODELSCOPE_CACHE && path.join(process.env.MODELSCOPE_CACHE, 'hub'),
    path.join(home, '.cache', 'modelscope'), path.join(home, '.cache', 'modelscope', 'hub'),
    path.join(home, '.cache', 'modelscope', 'hub', 'models'), process.env.HF_HUB_CACHE,
    path.join(process.env.HF_HOME ?? path.join(home, '.cache', 'huggingface'), 'hub'),
  ].filter(Boolean).map(root => path.resolve(root)))];
}

export async function copies(asset, root, preference, includeShared = true, additional = []) {
  const providers = [...new Set([preference, ...Object.keys(sourceLabels)])];
  const roots = [root, ...(includeShared ? [...additional, ...sharedRoots()] : [])];
  const results = new Map();
  for (const base of new Set(roots)) {
    for (const provider of providers) {
      for (const folder of variants(base, asset, provider)) {
        const entries = path.basename(folder) === 'snapshots'
          ? await fs.readdir(folder, { withFileTypes: true }).catch(error => {
            if (!missing(error)) throw error;
            return [];
          })
          : [];
        const candidates = [folder, ...entries.filter(entry => entry.isDirectory()).reverse().map(entry => path.join(folder, entry.name))];
        for (const candidate of candidates) {
          if (results.has(candidate) || !await complete(candidate, asset)) continue;
          const managed = inside(root, candidate) && inside(await fs.realpath(root), await fs.realpath(candidate));
          results.set(candidate, { path: candidate, managed });
        }
      }
    }
  }
  return [...results.values()];
}

export async function inventory(catalog, root, source, additional) {
  const assets = new Map(await Promise.all(Object.entries(catalog.assets).map(async ([id, asset]) =>
    [id, await copies(asset, root, source, true, additional)])));
  return catalog.models.map(model => {
    const missingAssets = model.assets.filter(id => !assets.get(id).length);
    const primaryPresent = assets.get(model.id).length > 0;
    const requestedAssets = primaryPresent && missingAssets.length ? missingAssets : [model.id];
    const sources = Object.entries(sourceLabels)
      .filter(([provider]) => requestedAssets.some(id => repo(catalog.assets[id], provider)))
      .map(([id, label]) => ({ id, label }));
    return {
      id: model.id, name: model.name, ready: missingAssets.length === 0, primaryPresent, sources,
      defaultSource: sourceFor(catalog.assets[requestedAssets[0]], source),
      managed: assets.get(model.id).some(copy => copy.managed),
      locations: model.assets.map(id => ({ id, ...assets.get(id)[0] })),
    };
  });
}

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function* filesForCopy(root, folder = root, ancestors = new Set()) {
  const real = await fs.realpath(folder);
  if (!inside(root, real) || ancestors.has(real)) throw new Error('模型目录包含越界或循环的链接。');
  const lineage = new Set([...ancestors, real]);
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (['.moss-runtime', '.nano-community-runtime', '.venv', '._____temp', '.lock', '.locks', '.downloads'].includes(entry.name)) continue;
    if (entry.name.startsWith('.asr-')) continue;
    const file = path.join(folder, entry.name);
    const info = await fs.stat(file);
    if (info.isDirectory()) yield* filesForCopy(root, file, lineage);
    else if (info.isFile()) {
      if (!inside(root, await fs.realpath(file))) throw new Error('模型文件链接指向源目录以外。');
      yield { file, size: info.size, relative: path.relative(root, file) };
    }
  }
}

export async function copyModels(from, to, progress, selected) {
  if (inside(from, to) || inside(to, from)) throw new Error('请选择与当前模型目录不重叠的位置。');
  const source = await fs.realpath(from);
  await fs.mkdir(to, { recursive: true });
  const destination = await fs.realpath(to);
  if (inside(source, destination) || inside(destination, source)) throw new Error('请选择与当前模型目录不重叠的位置。');
  const files = [];
  const folders = selected ? [...new Set(selected.map(folder => path.join(source, path.relative(from, folder))))] : [source];
  for (const folder of folders) {
    if (!inside(source, folder)) throw new Error('模型目录超出所选源目录。');
    for await (const item of filesForCopy(source, folder)) files.push(item);
  }
  const total = files.reduce((size, item) => size + item.size, 0);
  let done = 0;
  const created = [];
  try {
    for (const item of files) {
      const target = path.join(destination, item.relative);
      const parent = path.dirname(target);
      await fs.mkdir(parent, { recursive: true });
      if (!inside(destination, await fs.realpath(parent))) throw new Error('目标目录包含外部链接。');
      const existing = await fs.lstat(target).catch(error => {
        if (!missing(error)) throw error;
        return null;
      });
      if (existing) {
        if (!existing.isFile() || existing.size !== item.size || await sha256(item.file) !== await sha256(target)) {
          throw new Error('目标存在内容不同的文件：' + item.relative);
        }
      } else {
        const temporary = path.join(parent, '.asr-' + randomUUID());
        try {
          await fs.copyFile(item.file, temporary);
          await fs.link(temporary, target).catch(async error => {
            if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
            await fs.copyFile(temporary, target, 1);
          });
          created.push(target);
        } finally {
          await fs.rm(temporary, { force: true });
        }
      }
      done += item.size;
      progress(done, total);
    }
  } catch (error) {
    await Promise.allSettled(created.map(file => fs.unlink(file)));
    throw error;
  }
}

export async function placeModel(stage, root, asset, source) {
  const destination = canonical(root, asset, source);
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true });
  if (!inside(await fs.realpath(root), await fs.realpath(parent))) throw new Error('模型目录链接超出所选根目录。');
  const backup = path.join(parent, '.asr-' + randomUUID());
  const exists = await fs.lstat(destination).then(() => true, error => {
    if (!missing(error)) throw error;
    return false;
  });
  if (exists) await fs.rename(destination, backup);
  try {
    await fs.rename(stage, destination);
  } catch (error) {
    if (exists) await fs.rename(backup, destination);
    throw error;
  }
  if (exists) await fs.rm(backup, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  return destination;
}
