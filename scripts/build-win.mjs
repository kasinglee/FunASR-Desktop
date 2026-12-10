import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../desktop/models.mjs';
import { setupName } from '../desktop/update.mjs';

const require = createRequire(import.meta.url);
const { rcedit } = await import('rcedit');
const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');
const unpacked = path.join(dist, 'win-unpacked');
const scratch = path.join(root, 'stage');
const compiled = path.join(unpacked, 'resources', 'app');
const csc = path.join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const uvVersion = '0.13.14';
const uvHash = '6590eab7ee7abf178b34ac8213e3b9ecff61c79c04a4f84cc381481cd0269113';
const uvAsset = 'uv-x86_64-pc-windows-msvc.zip';

function run(exe, args) {
  const result = spawnSync(exe, args, { cwd: root, windowsHide: true, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error ?? new Error(exe + ' exited with ' + result.status);
}

async function download(url, file) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(url + ' returned ' + response.status);
  await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
}

async function prepareTools() {
  const uv = path.join(scratch, uvAsset);
  const base = 'https://github.com/astral-sh/uv/releases/download/' + uvVersion + '/';
  if (await sha256(uv).catch(() => '') !== uvHash) {
    await download(base + uvAsset, uv).catch(() =>
      run('gh', ['release', 'download', uvVersion, '--repo', 'astral-sh/uv', '--pattern', uvAsset, '--dir', scratch, '--clobber']));
  }
  if (await sha256(uv) !== uvHash) throw new Error('uv archive failed its pinned SHA-256 check.');
  const tools = path.join(unpacked, 'resources', 'tools');
  await fs.mkdir(tools, { recursive: true });
  run('tar.exe', ['-xf', uv, '-C', tools, 'uv.exe']);
  for (const license of ['LICENSE-MIT', 'LICENSE-APACHE']) {
    await download('https://raw.githubusercontent.com/astral-sh/uv/' + uvVersion + '/' + license, path.join(tools, license));
  }
}

async function compile(output, payload) {
  const versionFile = path.join(scratch, 'AssemblyInfo.cs');
  await fs.writeFile(versionFile, [
    '[assembly: System.Reflection.AssemblyTitle("FunASR Desktop Setup")]',
    '[assembly: System.Reflection.AssemblyProduct("FunASR Desktop")]',
    `[assembly: System.Reflection.AssemblyVersion("${pkg.version}.0")]`,
    `[assembly: System.Reflection.AssemblyFileVersion("${pkg.version}.0")]`,
  ].join('\n'));
  const args = ['/nologo', '/optimize+', '/target:winexe', '/platform:x64', '/codepage:65001',
    '/win32icon:' + path.join(root, 'windows', 'FunASR.ico'),
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll',
    '/out:' + output, path.join(root, 'windows', 'Installer.cs'), versionFile];
  if (payload) args.push('/resource:' + payload + ',FunASR.Payload.zip',
    '/resource:' + path.join(scratch, 'payload.sha256') + ',FunASR.Payload.sha256');
  run(csc, args);
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64.');
await fs.mkdir(scratch, { recursive: true });
await fs.rm(unpacked, { recursive: true, force: true, maxRetries: 3 });
await fs.mkdir(dist, { recursive: true });
run(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')]);
const electron = path.dirname(require('electron'));
await fs.cp(electron, unpacked, { recursive: true,
  filter: file => !['default_app.asar', 'version', 'electron.d.ts'].includes(path.basename(file)) });
const executable = path.join(unpacked, 'FunASR Desktop.exe');
await fs.rename(path.join(unpacked, 'electron.exe'), executable);
await rcedit(executable, {
  icon: path.join(root, 'windows', 'FunASR.ico'), 'file-version': pkg.version, 'product-version': pkg.version,
  'version-string': { ProductName: 'FunASR Desktop', FileDescription: 'FunASR Desktop', CompanyName: 'kasinglee' },
});
await fs.mkdir(compiled, { recursive: true });
await fs.writeFile(path.join(compiled, 'package.json'), JSON.stringify({
  name: pkg.name, productName: pkg.productName, version: pkg.version, type: pkg.type, main: pkg.main,
}, null, 2));
await fs.cp(path.join(root, 'desktop'), path.join(compiled, 'desktop'), { recursive: true });
await fs.copyFile(path.join(root, 'windows', 'FunASR.ico'), path.join(compiled, 'desktop', 'FunASR.ico'));
await fs.cp(path.join(root, 'backend'), path.join(unpacked, 'resources', 'backend'), {
  recursive: true, filter: file => path.basename(file) !== '__pycache__',
});
await fs.copyFile(path.join(root, 'speaker_inference.py'), path.join(unpacked, 'resources', 'speaker_inference.py'));
await fs.copyFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(unpacked, 'THIRD_PARTY_NOTICES.md'));
await prepareTools();
await compile(path.join(unpacked, 'Uninstall.exe'));
const zip = path.join(dist, `FunASR-Desktop-${pkg.version}-win-x64.zip`);
const setup = path.join(dist, setupName(pkg.version));
await fs.rm(zip, { force: true });
run('tar.exe', ['-a', '-cf', zip, '-C', unpacked, '.']);
await fs.writeFile(path.join(scratch, 'payload.sha256'), await sha256(zip));
await compile(setup, zip);
for (const file of [zip, setup]) {
  await fs.writeFile(file + '.sha256', await sha256(file) + '  ' + path.basename(file) + '\n');
  console.log(file);
}
