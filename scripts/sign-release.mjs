import { createPublicKey, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestName, publicKey, readManifest, setupName } from '../desktop/update.mjs';
import { sha256 } from '../desktop/models.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json')));
const folder = path.resolve(process.argv[2] || path.join(root, 'dist'));
const key = await fs.readFile(process.env.FUNASR_RELEASE_KEY ||
  path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'FunASR-Release', 'ed25519.pem'));
if (createPublicKey(key).export({ type: 'spki', format: 'pem' }).trim() !== publicKey) {
  throw new Error('Release key does not match the trust anchor in the desktop client.');
}
const file = setupName(version);
const artifact = path.join(folder, file);
const size = (await fs.stat(artifact)).size;
const hash = await sha256(artifact);
const payload = Buffer.from(JSON.stringify({ schema: 1, target: 'win32-x64', version, file, size, sha256: hash }));
const envelope = { payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') };
readManifest(envelope, '0.0.0');
await fs.writeFile(path.join(folder, manifestName), JSON.stringify(envelope, null, 2) + '\n');
console.log(path.join(folder, manifestName));
