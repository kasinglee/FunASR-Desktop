import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, complete, copies, copyModels, inside, inventory, placeModel, sourceFor, sourceLabels } from './models.mjs';
import { exportResults } from './export.mjs';
import { Runtime } from './runtime.mjs';
import { checkUpdate, downloadUpdate, launchInstaller, repository } from './update.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const resources = app.isPackaged ? process.resourcesPath : project;
const backend = path.join(resources, 'backend');
const catalog = JSON.parse(await fs.readFile(path.join(backend, 'catalog.json'), 'utf8'));
const media = ['wav', 'mp3', 'mp4', 'mkv', 'mov', 'webm', 'ogg', 'opus', 'flac', 'aac', 'm4a', 'm4v', 'wma', 'avi', 'caf', 'aiff', 'amr', 'mpeg', 'ts', '3gp'];
const smoke = process.argv.includes('--ui-smoke');
const health = process.argv.find(arg => arg.startsWith('--health-file='))?.slice(14);
const legacyRoot = path.join(project, 'model');
const knownFiles = new Set();
const exportedFolders = new Set();
const logs = [];
let results = [];
let window;
let settings;
let child;
let busy = false;
let status = { message: '就绪' };
let candidate;
let shuttingDownForUpdate = false;
let cancelled = false;
let legacy;
let runtime;
let data;
let settingsWrite = Promise.resolve();

function send(channel, payload) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

function log(message) {
  message = String(message).replace(/hf_[a-zA-Z0-9]+|github_pat_[a-zA-Z0-9_]+|gh[oprsu]_[A-Za-z0-9]+/g, '[凭据]');
  const line = { time: Date.now(), message };
  logs.push(line);
  if (logs.length > 600) logs.shift();
  send('log', line);
}

function report(message, current, total, phase = 'task') {
  const percent = Number.isFinite(current) && Number.isFinite(total) && total > 0
    ? Math.max(0, Math.min(100, Math.floor(current / total * 100))) : null;
  status = { message, percent, phase, busy, cancellable: Boolean(child?.pid) };
  send('status', status);
}

async function operation(label, action) {
  if (busy) throw new Error('已有任务正在运行。');
  busy = true;
  cancelled = false;
  report(label);
  log(label);
  try {
    return await action();
  } catch (error) {
    const message = cancelled ? '任务已停止' : error.message;
    log(message);
    report(message, undefined, undefined, cancelled ? 'done' : 'error');
    if (!cancelled) throw error;
  } finally {
    busy = false;
    status = { ...status, busy };
    send('status', status);
  }
}

function stopChild() {
  if (!child?.pid) return false;
  cancelled = true;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child?.kill());
    killer.unref();
  } else child.kill();
  return true;
}

const hooks = event => ({
  log, event,
  setChild: value => {
    child = value;
    status = { ...status, cancellable: Boolean(value?.pid) };
    send('status', status);
  },
});
const cacheRoots = () => [...new Set([legacy, ...settings.previousRoots].filter(Boolean))];
const findCopies = (asset, includeShared = true) => copies(asset, settings.modelRoot, settings.source, includeShared, cacheRoots());
const models = () => inventory(catalog, settings.modelRoot, settings.source, cacheRoots());

async function saveSettings(patch) {
  const queued = settingsWrite.then(async () => {
    const next = { ...settings, ...patch };
    const file = path.join(data, 'settings.json');
    const temporary = file + '.new';
    await fs.writeFile(temporary, JSON.stringify(next, null, 2) + '\n');
    await fs.rename(temporary, file);
    settings = next;
    return next;
  });
  settingsWrite = queued.catch(() => {});
  return queued;
}

function modelById(id) {
  const model = catalog.models.find(value => value.id === id);
  if (!model) throw new Error('未知模型。');
  return model;
}

async function resolveWeights(model, update, preferred = settings.source) {
  const set = {};
  let python;
  for (const [index, id] of model.assets.entries()) {
    if (cancelled) throw new Error('已停止。');
    const asset = catalog.assets[id];
    const existing = (await findCopies(asset))[0];
    if (existing && (!update || id !== model.id)) {
      set[id] = existing.path;
      log(`复用 ${id} · ${existing.path}`);
      continue;
    }
    python ??= await getPython('asr', 'auto');
    const source = sourceFor(asset, preferred);
    const downloads = path.join(settings.modelRoot, '.downloads');
    await fs.mkdir(downloads, { recursive: true });
    if (!inside(await fs.realpath(settings.modelRoot), await fs.realpath(downloads))) throw new Error('模型下载目录链接超出所选根目录。');
    const stage = path.join(downloads, id + '-' + source);
    await fs.mkdir(stage, { recursive: true });
    if (!inside(await fs.realpath(downloads), await fs.realpath(stage))) throw new Error('模型下载目录链接无效。');
    const destination = canonical(settings.modelRoot, asset, source);
    if (update && existing?.path === destination && await complete(destination, asset)) {
      if (!(await fs.readdir(stage)).length) {
        await fs.cp(destination, stage, { recursive: true, dereference: true, force: false, errorOnExist: false });
      }
    }
    report(`正在从 ${sourceLabels[source]} 获取 ${id}（${index + 1}/${model.assets.length}）`, undefined, undefined, 'download');
    const events = hooks(event => {
      if (event.kind === 'status') report(event.message, event.current, event.total, 'download');
    });
    if (source === 'ms') events.log = message => {
      const line = message.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
      const files = /^Downloading:\s+\d+%\|[^|]*\|\s*(\d+)\/(\d+)\s+\[/.exec(line);
      const bytes = /^(.+?):\s+(\d+)%\|[^|]*\|.*B\/s/.exec(line);
      if (files) report(`下载 ${id} · ${files[1]}/${files[2]} 个文件`, Number(files[1]), Number(files[2]), 'download');
      else if (bytes) report(`下载 ${id} · ${bytes[1]}`, Number(bytes[2]), 100, 'download');
      else log(line);
    };
    await runtime.request(python, { action: 'download', asset, source, sourceLabel: sourceLabels[source], target: stage }, events);
    set[id] = await placeModel(stage, settings.modelRoot, asset, source);
  }
  return set;
}

async function getPython(profile, device) {
  report('正在检查 Python 推理环境', undefined, undefined, 'load');
  return runtime.get({ profile, device, python: settings.python, roots: [settings.modelRoot, ...cacheRoots()] }, hooks());
}

async function importFiles(values) {
  const selected = [];
  const seen = new Set();
  async function add(file) {
    const info = await fs.lstat(file).catch(() => null);
    if (info?.isDirectory()) {
      const real = await fs.realpath(file);
      if (seen.has(real)) return;
      seen.add(real);
      if (inside(data, real)) return;
      const children = await fs.readdir(file);
      for (const child of children.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
        if (selected.length >= 5000) break;
        await add(path.join(file, child));
      }
    } else if ((info?.isFile() || info?.isSymbolicLink()) && media.includes(path.extname(file).slice(1).toLowerCase())) {
      const absolute = path.resolve(file);
      if (!knownFiles.has(absolute)) knownFiles.add(absolute);
      if (!selected.includes(absolute)) selected.push(absolute);
    }
  }
  for (const value of values.slice(0, 5000)) if (typeof value === 'string' && path.isAbsolute(value)) await add(value);
  return selected.map(file => ({ file, name: path.basename(file) }));
}

function handle(name, fn) {
  ipcMain.handle(name, async (event, ...params) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('无效的窗口请求。');
    try {
      return { value: await fn(...params) };
    } catch (error) {
      return { error: error.message };
    }
  });
}

function connect() {
  handle('state', async () => ({ version: app.getVersion(), settings, status, logs, models: await models(), installed: isInstalled() }));
  handle('models', models);
  handle('pick-media', async mode => {
    const opts = mode === 'folder' ? { properties: ['openDirectory'] }
      : { properties: ['openFile', 'multiSelections'], filters: [{ name: '音频和视频', extensions: media }] };
    return importFiles((await dialog.showOpenDialog(window, opts)).filePaths);
  });
  handle('drop-media', importFiles);
  handle('pick-output', async () => (await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })).filePaths[0]);
  handle('choose-python', async () => {
    if (busy) throw new Error('请先结束当前任务。');
    const { filePaths: [python] } = await dialog.showOpenDialog(window, {
      title: '选择 Python 解释器', properties: ['openFile'], filters: [{ name: 'Python', extensions: ['exe'] }],
    });
    if (python) {
      if (!/^python(?:3(?:\.\d+)?)?\.exe$/i.test(path.basename(python))) throw new Error('请选择 Python 解释器（python.exe）。');
      return saveSettings({ python });
    }
  });
  handle('save-options', options => {
    if (busy) throw new Error('请先结束当前任务。');
    const patch = {};
    if (['ms', 'hf', 'hf-cn'].includes(options.source)) patch.source = options.source;
    if (['dark', 'light', 'system'].includes(options.theme)) patch.theme = options.theme;
    if (options.python === '') patch.python = '';
    return saveSettings(patch);
  });
  handle('model-root', async () => {
    if (busy) throw new Error('请先结束当前任务。');
    const { filePaths: [root] } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
    if (!root || root.toLowerCase() === settings.modelRoot.toLowerCase()) return settings;
    if (app.isPackaged && (inside(path.dirname(process.execPath), root) ||
        inside(path.dirname(process.execPath), await fs.realpath(root)))) {
      throw new Error('请选择应用安装目录之外的位置。');
    }
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', message: '切换模型目录', detail: '可以复制已有参数并保留原目录，也可以直接切换。',
      buttons: ['复制并切换', '直接切换', '取消'], defaultId: 0, cancelId: 2,
    });
    if (response === 2) return settings;
    return operation('正在切换模型目录', async () => {
      if (response === 0) {
        const local = (await Promise.all(Object.values(catalog.assets).map(asset => findCopies(asset, false))))
          .flat().filter(copy => copy.managed).map(copy => copy.path);
        await copyModels(settings.modelRoot, root,
          (done, total) => report('正在复制本地模型参数', done, total, 'download'), local);
      }
      await fs.mkdir(root, { recursive: true });
      const previousRoots = [...new Set([settings.modelRoot, ...cacheRoots()])].filter(item => item !== root);
      await saveSettings({ modelRoot: root, previousRoots });
      report('模型目录已切换', 1, 1, 'done');
      return settings;
    });
  });
  handle('open-model-root', () => shell.openPath(settings.modelRoot));
  handle('model-download', (id, update, source) => operation(update ? '正在更新模型' : '正在准备模型', async () => {
    if (!Object.hasOwn(sourceLabels, source)) throw new Error('请选择有效的下载来源。');
    const model = modelById(id);
    await resolveWeights(model, update === true, source);
    report('模型已就绪', 1, 1, 'done');
  }));
  handle('model-delete', id => operation('正在移除本地模型', async () => {
    const model = modelById(id);
    const asset = catalog.assets[model.id];
    const local = (await findCopies(asset, false)).filter(copy => copy.managed);
    if (!local.length) throw new Error('所选目录中没有可移除的模型。');
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning', message: `将 ${model.name} 移到回收站？`,
      detail: id === 'nano' ? '依赖 Nano 的 Community-1 也可能需要重新下载 Nano。' : '当前目录中该模型的本地副本将被移除。',
      buttons: ['移到回收站', '取消'], defaultId: 1, cancelId: 1,
    });
    if (response !== 0) { report('已取消移除', undefined, undefined, 'done'); return; }
    for (const item of local) await shell.trashItem(item.path);
    report('模型已移到回收站', 1, 1, 'done');
  }));
  handle('transcribe', ({ files, model: id, device, hotword, format, output, merge }) => operation('正在准备转录', async () => {
    if (!Array.isArray(files) || !files.length || files.some(file => !knownFiles.has(file))) throw new Error('请先导入要转录的文件。');
    if (!['auto', 'cpu', 'cuda'].includes(device)) throw new Error('未知的计算设备。');
    if (!['UI', 'TXT', 'SRT', 'ASS', 'JSON', 'AI', 'LRC'].includes(format)) throw new Error('未知的导出格式。');
    if (output && !path.isAbsolute(output)) throw new Error('请选择有效的导出目录。');
    const model = modelById(id);
    const weights = await resolveWeights(model, false);
    const python = await getPython(['community', 'moss'].includes(id) ? id : 'asr', device);
    results = [];
    let finished = 0;
    let failed = 0;
    let progressAt = 0;
    await runtime.request(python, { action: 'transcribe', files, model: id, weights, device,
      hotword: String(hotword ?? '').slice(0, 1000) }, hooks(event => {
      if (event.kind === 'load') {
        log(event.message);
        report(event.message, event.current, event.total, 'load');
      } else if (event.kind === 'file') {
        const message = `文件 ${event.index + 1}/${files.length} · ${event.message}`;
        if (Date.now() - progressAt > 350 || event.current == null || event.current >= 1) {
          progressAt = Date.now();
          report(message, event.current, event.total, 'transcribe');
        }
        send('file-state', { file: files[event.index], state: '转录中' });
      } else if (event.kind === 'file-error' || event.kind === 'result') {
        const file = files[event.index];
        finished++;
        if (event.kind === 'file-error') {
          failed++;
          log(path.basename(file) + ' · ' + event.message);
          send('file-state', { file, state: '失败', detail: event.message });
        } else {
          const result = { file, entries: event.entries };
          results.push(result);
          send('result', result);
          send('file-state', { file, state: event.entries.length ? '已完成' : '无语音' });
        }
        report(`已处理 ${finished}/${files.length} 个文件`, finished, files.length, 'batch');
      }
    }));
    let saved = [];
    if (format !== 'UI') {
      report('正在写入导出文件', undefined, undefined, 'export');
      saved = await saveExports(format, output, merge);
    }
    report(failed ? `处理结束 · ${failed} 个文件失败` : `转录完成 · ${finished} 个文件`, 1, 1, failed ? 'error' : 'done');
    return saved;
  }));
  handle('export', (format, output, merge) => operation('正在导出结果', async () => {
    const saved = await saveExports(format, output, merge);
    report(`已导出 ${saved.length} 个文件`, 1, 1, 'done');
    return saved;
  }));
  handle('open-export', folder => exportedFolders.has(folder) ? shell.openPath(folder) : undefined);
  handle('cancel', stopChild);
  handle('copy-text', text => clipboard.writeText(String(text)));
  handle('check-update', async () => candidate = await checkUpdate(app.getVersion()));
  handle('release-page', () => shell.openExternal(candidate?.tag ?? repository + '/releases'));
  handle('apply-update', () => operation('正在下载应用更新', async () => {
    if (!candidate || !isInstalled()) throw new Error('请从发布页下载安装包。');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'funasr-ota-'));
    const file = await downloadUpdate(candidate, directory,
      (done, total) => report('正在下载并校验应用更新', done, total, 'download'));
    await launchInstaller(file, process.pid);
    shuttingDownForUpdate = true;
    setTimeout(() => app.quit(), 100);
  }));
}

async function saveExports(format, output, merge) {
  if (output && !path.isAbsolute(output)) throw new Error('请选择有效的导出目录。');
  const files = await exportResults(results, format, output, merge === true);
  return files.map(file => {
    const folder = path.dirname(file);
    exportedFolders.add(folder);
    log('已导出 ' + file);
    return { name: path.basename(file), folder };
  });
}

const isInstalled = () => app.isPackaged &&
  path.dirname(process.execPath).toLowerCase() === path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'FunASR Desktop').toLowerCase();

async function start() {
  data = app.getPath('userData');
  await fs.mkdir(data, { recursive: true });
  if (!app.isPackaged && await fs.stat(legacyRoot).then(info => info.isDirectory(), () => false)) legacy = legacyRoot;
  settings = { modelRoot: legacy || path.join(data, 'models'), source: 'ms', theme: 'dark', python: '', previousRoots: [] };
  try { Object.assign(settings, JSON.parse(await fs.readFile(path.join(data, 'settings.json'), 'utf8'))); }
  catch (error) { if (error.code !== 'ENOENT') log('设置读取失败：' + error.message); }
  if (!Array.isArray(settings.previousRoots)) settings.previousRoots = [];
  await fs.mkdir(settings.modelRoot, { recursive: true }).catch(error => log('当前模型目录不可用：' + error.message));
  runtime = new Runtime({ backend, data, packaged: app.isPackaged, uv: path.join(resources, 'tools', 'uv.exe') });
  connect();
  Menu.setApplicationMenu(null);
  const screenshot = smoke ? process.env.FUNASR_SMOKE_SCREENSHOT : '';
  window = new BrowserWindow({ width: 1130, height: 800, minWidth: 770, minHeight: 600, show: !smoke,
    backgroundColor: '#181818', title: 'FunASR Desktop',
    icon: path.join(project, 'desktop', 'ui', 'FunASR.ico'),
    webPreferences: { preload: path.join(project, 'desktop', 'preload.cjs'), contextIsolation: true, sandbox: true,
      offscreen: Boolean(screenshot) } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => {
    if (!busy || shuttingDownForUpdate) return;
    event.preventDefault();
    log('任务运行中。请等待完成，或先停止转录。');
  });
  await window.loadFile(path.join(project, 'desktop', 'ui', 'index.html'));
  if (health) {
    await window.webContents.executeJavaScript('window.funAsrReady');
    await fs.writeFile(health, app.getVersion(), { flag: 'wx' });
  }
  if (smoke) {
    if (screenshot && path.isAbsolute(screenshot)) {
      await window.webContents.executeJavaScript('window.funAsrReady');
      await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const frame = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the UI to paint.')), 5000);
        window.webContents.once('paint', (_event, _dirty, image) => {
          clearTimeout(timer);
          resolve(image);
        });
        window.webContents.invalidate();
      });
      await fs.writeFile(screenshot, frame.toPNG());
    }
    const audio = process.env.FUNASR_SMOKE_AUDIO;
    let verifiedTranscription = false;
    if (audio && path.isAbsolute(audio)) {
      const [entry] = await importFiles([audio]);
      verifiedTranscription = await window.webContents.executeJavaScript(`(async () => {
        await window.funAsrReady;
        const files = await window.asr.invoke('drop-media', [${JSON.stringify(entry.file)}]);
        await window.asr.invoke('transcribe', { files: files.map(file => file.file), model: 'sense', device: 'auto', format: 'AI', output: ${JSON.stringify(path.dirname(entry.file))}, merge: true });
        return /quick brown fox/i.test(document.querySelector('#result-list').innerText);
      })()`);
    }
    const result = await window.webContents.executeJavaScript(`(async () => {
      await window.funAsrReady;
      const version = document.querySelector('#version');
      const settings = document.querySelector('#settings-trigger');
      const update = document.querySelector('#update-shortcut');
      if (!version.textContent.startsWith('v') || version.nextElementSibling !== update
          || update.nextElementSibling !== settings || !update.hidden
          || !document.querySelector('.brand img').naturalWidth
          || document.querySelector('.page-header p')) return 'brand';
      settings.click();
      if (document.querySelector('#settings').hidden || !document.querySelector('#queue-panel').hidden) return 'settings';
      document.querySelector('[data-view=models]').click();
      if (document.querySelector('#models').hidden || document.querySelectorAll('#model-list article').length !== 6) return 'models';
      const community = [...document.querySelectorAll('#model-list article')].find(row => row.textContent.includes('Community-1'));
      community.querySelector('button.model-action').click();
      const providers = [...document.querySelector('#model-source').options].map(option => option.value);
      const communityState = (await window.asr.invoke('models')).find(model => model.id === 'community');
      if (!document.querySelector('#model-source-dialog').open ||
          (!communityState.primaryPresent || communityState.ready) &&
          !['hf', 'hf-cn', 'hf-community'].every(provider => providers.includes(provider))) return 'sources';
      document.querySelector('#close-model-source').click();
      document.querySelector('[data-view=workspace]').click();
      if (document.querySelector('#workspace').hidden || document.querySelector('#queue-panel').hidden) return 'workspace';
      document.querySelector('#diagnostic-toggle').click();
      if (!document.querySelector('#diagnostics').open) return 'diagnostics';
      return 'ok';
    })()`);
    let hasUpdate = false;
    if (result === 'ok') {
      await window.webContents.executeJavaScript(`{
        document.querySelector('#diagnostics').close();
        window.updateSmoke = new Promise(resolve => window.asr.on('update', () => {
          const update = document.querySelector('#update-shortcut');
          update.click();
          resolve(!update.hidden && !document.querySelector('#settings').hidden);
        }));
        void 0;
      }`);
      send('update', { version: '99.0.0' });
      hasUpdate = await window.webContents.executeJavaScript('window.updateSmoke');
    }
    const ok = result === 'ok' && hasUpdate && (!audio || verifiedTranscription);
    process.stdout.write('Electron smoke: ' + result + ', update: ' + hasUpdate +
      (audio ? ', transcription: ' + verifiedTranscription : '') + '\n',
      () => app.exit(ok ? 0 : 1));
  } else if (!health && isInstalled()) {
    setTimeout(async () => {
      try {
        candidate = await checkUpdate(app.getVersion());
        if (candidate) send('update', candidate);
      } catch (error) { log(error.message); }
    }, 7000).unref();
  }
}

app.setName('FunASR Desktop');
if (smoke && process.env.FUNASR_SMOKE_SCREENSHOT) app.disableHardwareAcceleration();
if (smoke) app.setPath('userData', await fs.mkdtemp(path.join(os.tmpdir(), 'funasr-ui-smoke-')));
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(start).catch(error => {
    if (smoke || health) { console.error(error); app.exit(1); }
    else { dialog.showErrorBox('FunASR Desktop', error.message); app.exit(1); }
  });
  app.on('window-all-closed', () => app.quit());
}
