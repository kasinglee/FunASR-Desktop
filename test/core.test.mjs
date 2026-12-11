import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { copyModels, inventory } from '../desktop/models.mjs';
import { exportResults, render } from '../desktop/export.mjs';
import { downloadUpdate, readManifest, setupName } from '../desktop/update.mjs';

async function temp(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'funasr-test-'));
  t.after(() => fs.rm(folder, { force: true, recursive: true }));
  return folder;
}

test('migration copies parameter bytes, keeps the source and keeps runtimes out of the destination', async t => {
  const root = await temp(t);
  const from = path.join(root, 'old');
  const to = path.join(root, 'new');
  await fs.mkdir(path.join(from, '.moss-runtime'), { recursive: true });
  await fs.writeFile(path.join(from, '.moss-runtime', 'python.exe'), 'runtime');
  await fs.mkdir(path.join(from, 'org', 'asr'), { recursive: true });
  await fs.writeFile(path.join(from, 'org', 'asr', 'model.pt'), '12345');
  const samples = [];
  await copyModels(from, to, (...progress) => samples.push(progress));
  assert.deepEqual(samples, [[5, 5]]);
  assert.equal(await fs.readFile(path.join(to, 'org', 'asr', 'model.pt'), 'utf8'), '12345');
  await assert.rejects(fs.stat(path.join(to, '.moss-runtime')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(from, 'org', 'asr', 'model.pt'), 'utf8'), '12345');
  await fs.writeFile(path.join(to, 'org', 'asr', 'model.pt'), 'abcde');
  await assert.rejects(copyModels(from, to, () => {}), /内容不同/);
  assert.equal(await fs.readFile(path.join(to, 'org', 'asr', 'model.pt'), 'utf8'), 'abcde');
});

test('inventory reuses a complete legacy snapshot in preference to downloading an alternate source', async t => {
  const root = await temp(t);
  const legacy = path.join(root, 'legacy');
  const managed = path.join(root, 'managed');
  const snapshot = path.join(legacy, 'models', 'org--test', 'snapshots', 'master');
  await fs.mkdir(snapshot, { recursive: true });
  await fs.mkdir(managed);
  await fs.writeFile(path.join(snapshot, 'params'), 'cached');
  const catalog = { assets: {
    sample: { ms: 'org/test', hf: 'other/test', files: ['params'] },
    vad: { ms: 'org/vad', files: ['params'] },
  }, models: [{ id: 'sample', assets: ['sample', 'vad'] }] };
  let [model] = await inventory(catalog, managed, 'hf', [legacy]);
  assert.equal(model.primaryPresent, true);
  assert.equal(model.ready, false);
  assert.deepEqual(model.sources.map(source => source.id), ['ms']);
  const dependency = path.join(managed, 'org', 'vad');
  await fs.mkdir(dependency, { recursive: true });
  await fs.writeFile(path.join(dependency, 'params'), 'cached vad');
  [model] = await inventory(catalog, managed, 'hf', [legacy]);
  assert.equal(model.ready, true);
  assert.deepEqual(model.sources.map(source => source.id), ['ms', 'hf', 'hf-cn']);
  assert.equal(model.managed, false);
  assert.equal(model.locations[0].path, snapshot);
});

test('AI export groups consecutive turns and omits source filenames and subtitle metadata', async t => {
  const folder = await temp(t);
  const records = [{ file: path.join(folder, 'private-name.mp3'), entries: [
    { start_ms: 0, end_ms: 1000, speaker: 'S1', text: '你好。' },
    { start_ms: 1100, end_ms: 2000, speaker: 'S1', text: '现在开始。' },
    { start_ms: 2100, end_ms: 3900, speaker: 'S2', text: '好的。' },
  ] }];
  const ai = render('AI', records);
  assert.equal(ai, '# 音频 1\n[00:00:00] S1： 你好。 现在开始。\n[00:00:02] S2： 好的。\n');
  assert.match(render('SRT', records), /00:00:00,000 --> 00:00:01,000/);
  const first = await exportResults(records, 'AI', folder, false);
  const second = await exportResults(records, 'AI', folder, false);
  assert.notEqual(first[0], second[0]);
  assert.equal(await fs.readFile(first[0], 'utf8'), ai);
});

test('OTA checks the signed version and downloaded contents before exposing an installer', async t => {
  const folder = await temp(t);
  const keys = generateKeyPairSync('ed25519');
  const version = '0.2.0';
  const binary = Buffer.from('synthetic update');
  const payload = Buffer.from(JSON.stringify({
    schema: 1, target: 'win32-x64', version, file: setupName(version), size: binary.length,
    sha256: createHash('sha256').update(binary).digest('hex'),
  }));
  const envelope = { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') };
  assert.equal(readManifest(envelope, version, keys.publicKey), null);
  assert.throws(() => readManifest({ ...envelope, payload: Buffer.from('tampered').toString('base64') }, '0.1.0', keys.publicKey), /签名/);
  const update = readManifest(envelope, '0.1.0', keys.publicKey);
  await assert.rejects(downloadUpdate(update, folder, () => {}, async () => new Response('corrupted')), /SHA-256/);
  assert.deepEqual(await fs.readdir(folder), []);
  const file = await downloadUpdate(update, folder, () => {}, async () => new Response(binary));
  assert.deepEqual(await fs.readFile(file), binary);
});
