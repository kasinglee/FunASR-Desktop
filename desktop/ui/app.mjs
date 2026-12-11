const $ = selector => document.querySelector(selector);
const api = window.asr;
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const button = (text, run, className) => {
  const node = element('button', text, className);
  node.addEventListener('click', run);
  return node;
};
const basename = path => path.split(/[\\/]/).at(-1);
const media = new Map();
let activeModels = [];
let resultList = [];
let settings;
let currentVersion;
let canInstall;
let busy = false;
let currentUpdate;
let outputFolder = '';
let logs = [];
let modelRequest;
const systemTheme = matchMedia('(prefers-color-scheme: dark)');

async function action(run) {
  $('#notice').hidden = true;
  try {
    return await run();
  } catch (error) {
    const message = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
    if ($('#status-dot').classList.contains('error') && $('#status-text').textContent === message) return undefined;
    $('#notice').textContent = message;
    $('#notice').hidden = false;
    return undefined;
  }
}

function go(view) {
  for (const item of document.querySelectorAll('[data-view]')) {
    const selected = item.dataset.view === view;
    item.classList.toggle('nav-active', selected);
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
    $('#' + item.dataset.view).hidden = !selected;
  }
  $('#queue-panel').hidden = view !== 'workspace';
  $('main').scrollTop = 0;
}

function theme() {
  document.documentElement.dataset.theme = settings?.theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : settings?.theme || 'dark';
}

function controls() {
  $('#start').disabled = busy || media.size === 0 || !$('#model').value;
  $('#clear-queue').disabled = busy || media.size === 0;
  $('#copy-result').disabled = !resultList.some(item => item.entries.length);
  $('#export-result').disabled = busy || !resultList.some(item => item.entries.length);
  for (const selector of ['#pick-files', '#pick-folder', '#change-root', '#select-python', '#reset-python', '#theme',
    '#source', '#model', '#device', '#format', '#output-mode', '#pick-output', '#merge-output', '#hotword', '#install-update']) {
    $(selector).disabled = busy;
  }
  for (const item of document.querySelectorAll('.model-action, .remove')) item.disabled = busy;
}

function displayStatus(status) {
  busy = Boolean(status.busy);
  $('#status-text').textContent = status.message;
  $('#status-dot').className = 'status-dot ' + (status.phase === 'error' ? 'error' : busy ? 'busy' : '');
  const determinate = Number.isFinite(status.percent);
  $('#status-percent').textContent = determinate && (busy || status.phase === 'done') ? status.percent + '%' : '';
  const progress = $('#progress');
  progress.hidden = !busy;
  if (determinate) progress.value = status.percent;
  else progress.removeAttribute('value');
  $('#cancel').hidden = !busy || !status.cancellable;
  controls();
}

function modelHint() {
  const model = activeModels.find(item => item.id === $('#model').value);
  $('#model-hint').textContent = model ? (model.ready ? '本地可用' : '需下载') : '';
}

function listModels(value) {
  activeModels = value;
  const select = $('#model');
  const previous = select.value;
  select.replaceChildren(...value.map(model => {
    const option = element('option', model.name);
    option.value = model.id;
    return option;
  }));
  const defaultModel = value.find(model => model.id === 'sense' && model.ready) || value.find(model => model.ready);
  select.value = previous || defaultModel?.id || value[0]?.id || '';
  const list = $('#model-list');
  list.replaceChildren(...value.map(model => {
    const card = element('article', null, 'card model-row');
    const info = element('div');
    const heading = element('div', null, 'model-meta');
    const status = model.ready ? (model.managed ? '本地可用' : '复用本地缓存')
      : model.primaryPresent ? '本体已就绪 · 缺少依赖' : '需要参数';
    heading.append(element('h3', model.name), element('span', status, 'model-state' + (model.ready ? ' ready' : '')));
    info.append(heading);
    if (model.locations.some(item => item.path)) {
      const details = element('details', null, 'model-location');
      details.append(element('summary', '本地参数位置'));
      for (const item of model.locations) if (item.path) details.append(element('div', item.path));
      info.append(details);
    }
    const actions = element('div', null, 'actions');
    const verb = model.ready ? '更新' : model.primaryPresent ? '补齐依赖' : '下载';
    actions.append(button(verb, () => selectModelSource(model, verb), 'model-action' + (model.ready ? '' : ' primary')));
    if (model.managed) actions.append(button('移除', () => modelAction('model-delete', model.id), 'model-action quiet'));
    card.append(info, actions);
    return card;
  }));
  modelHint();
  controls();
}

function selectModelSource(model, verb) {
  modelRequest = { id: model.id, update: model.ready };
  $('#model-source-title').textContent = verb + ' · ' + model.name;
  const select = $('#model-source');
  select.replaceChildren(...model.sources.map(source => {
    const option = element('option', source.label);
    option.value = source.id;
    return option;
  }));
  select.value = model.defaultSource;
  $('#confirm-model-source').textContent = verb;
  $('#model-source-dialog').showModal();
}

async function refresh() { listModels(await api.invoke('models')); }
function modelAction(name, ...args) {
  return action(async () => {
    try { await api.invoke(name, ...args); }
    finally { await refresh(); }
  });
}

function configure(value) {
  if (!value) return;
  settings = value;
  $('#theme').value = value.theme;
  $('#source').value = value.source;
  $('#model-root').textContent = value.modelRoot;
  $('#python-path').textContent = value.python || '自动复用本机环境，缺少依赖时按需安装';
  theme();
}

function queue() {
  const list = $('#queue');
  list.hidden = media.size === 0;
  $('#file-count').textContent = media.size;
  list.replaceChildren(...[...media.values()].map(({ file, name, state, detail }) => {
    const row = element('li');
    const label = element('span', name, 'filename');
    label.title = file;
    const indicator = element('span', state || '待处理', 'file-state' + (state === '失败' ? ' error' : ''));
    if (detail) indicator.title = detail;
    const remove = button('×', () => { media.delete(file); queue(); }, 'remove quiet');
    remove.setAttribute('aria-label', '移除 ' + name);
    row.append(label, indicator, remove);
    return row;
  }));
  controls();
}

async function addMedia(command, value) {
  const selected = await api.invoke(command, value);
  for (const item of selected) if (!media.has(item.file)) media.set(item.file, item);
  queue();
}

function setOutput() {
  const format = $('#format').value;
  $('#output-options').hidden = format === 'UI';
  $('#merge-field').hidden = !['TXT', 'AI'].includes(format);
  $('#path-field').hidden = $('#output-mode').value !== 'custom';
}

function displayResult(result) {
  resultList.push(result);
  if (!result.entries.length) return;
  const summary = element('details');
  summary.open = resultList.filter(item => item.entries.length).length === 1;
  summary.append(element('summary', basename(result.file)));
  const fragment = document.createDocumentFragment();
  for (const cue of result.entries) {
    const line = element('p', null, 'cue');
    const seconds = Math.floor(cue.start_ms / 1000);
    if (cue.end_ms > 0) {
      const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(value => String(value).padStart(2, '0')).join(':');
      line.append(element('span', clock));
    }
    line.append(document.createTextNode((cue.speaker ? cue.speaker + ' · ' : '') + cue.text));
    fragment.append(line);
  }
  summary.append(fragment);
  $('#result-list').append(summary);
  $('#result-list').hidden = false;
  $('#empty-result').hidden = true;
  controls();
}

function showSaved(files = []) {
  const section = $('#saved-files');
  section.hidden = files.length === 0;
  section.replaceChildren(...files.map(file => {
    const row = element('div');
    row.append(element('span', file.name, 'filename'),
      button('打开目录', () => action(() => api.invoke('open-export', file.folder)), 'quiet'));
    return row;
  }));
}

function displayLogs() {
  const node = $('#logs');
  node.textContent = logs.map(line => new Date(line.time).toLocaleTimeString() + '  ' + line.message).join('\n') || '暂无运行日志';
  node.scrollTop = node.scrollHeight;
}

function showUpdate(update) {
  currentUpdate = update;
  $('#update-status').textContent = update ? '可更新至 v' + update.version : '当前版本 v' + currentVersion;
  $('#update-detail').textContent = update ? (canInstall ? '更新后会自动重启' : '可在发布页下载 Windows 安装包') : '未发现更高版本';
  $('#install-update').hidden = !update || !canInstall;
  const shortcut = $('#update-shortcut');
  shortcut.hidden = !update;
  if (update) {
    shortcut.title = '可更新至 v' + update.version;
    shortcut.setAttribute('aria-label', '查看 v' + update.version + ' 更新');
  }
}

for (const item of document.querySelectorAll('[data-view]')) item.onclick = () => go(item.dataset.view);
$('#pick-files').onclick = () => action(() => addMedia('pick-media', 'files'));
$('#pick-folder').onclick = () => action(() => addMedia('pick-media', 'folder'));
$('#clear-queue').onclick = () => { media.clear(); queue(); };
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!busy && !$('#workspace').hidden) $('#drop').classList.add('over');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) $('#drop').classList.remove('over');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  $('#drop').classList.remove('over');
  if (!busy && !$('#workspace').hidden) action(() => addMedia('drop-media', [...event.dataTransfer.files].map(api.pathFor)));
});
$('#model').onchange = modelHint;
$('#format').onchange = $('#output-mode').onchange = setOutput;
$('#pick-output').onclick = () => action(async () => {
  outputFolder = await api.invoke('pick-output') || outputFolder;
  $('#output-path').textContent = outputFolder || '请选择目录';
});
$('#start').onclick = () => action(async () => {
  const format = $('#format').value;
  const output = format !== 'UI' && $('#output-mode').value === 'custom' ? outputFolder : '';
  if (format !== 'UI' && $('#output-mode').value === 'custom' && !output) throw new Error('请选择导出目录。');
  resultList = [];
  $('#result-list').replaceChildren();
  $('#result-list').hidden = true;
  $('#empty-result').hidden = false;
  for (const item of media.values()) { item.state = ''; item.detail = ''; }
  queue();
  showSaved();
  try {
    const saved = await api.invoke('transcribe', { files: [...media.keys()], model: $('#model').value, device: $('#device').value,
      hotword: $('#hotword').value, format, output, merge: $('#merge-output').checked });
    showSaved(saved);
  } finally { await refresh(); }
});
$('#cancel').onclick = () => action(() => api.invoke('cancel'));
$('#copy-result').onclick = () => action(() => api.invoke('copy-text', resultList
  .map(item => item.entries.map(cue => (cue.speaker ? cue.speaker + '：' : '') + cue.text).join('\n')).join('\n\n')));
$('#export-result').onclick = () => $('#export-dialog').showModal();
$('#close-export').onclick = () => $('#export-dialog').close();
$('#manual-format').onchange = () => {
  const format = $('#manual-format').value;
  $('#manual-merge-field').hidden = !['TXT', 'AI'].includes(format);
};
$('#save-export').onclick = () => action(async () => {
  const folder = await api.invoke('pick-output');
  if (!folder) return;
  $('#export-dialog').close();
  showSaved(await api.invoke('export', $('#manual-format').value, folder, $('#manual-merge').checked));
});
$('#refresh-models').onclick = () => action(refresh);
$('#close-model-source').onclick = () => $('#model-source-dialog').close();
$('#confirm-model-source').onclick = () => {
  const source = $('#model-source').value;
  $('#model-source-dialog').close();
  modelAction('model-download', modelRequest.id, modelRequest.update, source);
};
$('#open-models').onclick = () => action(async () => {
  const error = await api.invoke('open-model-root');
  if (error) throw new Error(error);
});
$('#change-root').onclick = () => action(async () => { configure(await api.invoke('model-root')); await refresh(); });
$('#source').onchange = () => action(async () => { configure(await api.invoke('save-options', { source: $('#source').value })); await refresh(); });
$('#theme').onchange = () => action(async () => configure(await api.invoke('save-options', { theme: $('#theme').value })));
$('#select-python').onclick = () => action(async () => configure(await api.invoke('choose-python')));
$('#reset-python').onclick = () => action(async () => configure(await api.invoke('save-options', { python: '' })));
systemTheme.addEventListener('change', theme);
$('#diagnostic-toggle').onclick = () => { displayLogs(); $('#diagnostics').showModal(); };
$('#close-logs').onclick = () => $('#diagnostics').close();
$('#copy-logs').onclick = () => action(() => api.invoke('copy-text', $('#logs').textContent));
$('#check-update').onclick = () => action(async () => {
  $('#check-update').disabled = true;
  $('#update-detail').textContent = '正在连接 GitHub…';
  try { showUpdate(await api.invoke('check-update')); }
  catch (error) { $('#update-detail').textContent = '检查失败'; throw error; }
  finally { $('#check-update').disabled = false; }
});
$('#release-page').onclick = () => action(() => api.invoke('release-page'));
$('#install-update').onclick = () => action(() => api.invoke('apply-update'));
$('#update-shortcut').onclick = () => {
  if (!currentUpdate) return;
  go('settings');
  $(canInstall && !busy ? '#install-update' : '#release-page').focus();
};

api.on('status', displayStatus);
api.on('log', line => {
  logs.push(line);
  if (logs.length > 600) logs.shift();
  if ($('#diagnostics').open) displayLogs();
});
api.on('file-state', ({ file, state, detail }) => {
  if (!media.has(file)) return;
  Object.assign(media.get(file), { state, detail });
  queue();
});
api.on('result', displayResult);
api.on('update', showUpdate);
window.funAsrReady = (async () => {
  const state = await api.invoke('state');
  currentVersion = state.version;
  canInstall = state.installed;
  $('#version').textContent = 'v' + state.version;
  $('#update-status').textContent = '当前版本 v' + state.version;
  logs = state.logs;
  configure(state.settings);
  listModels(state.models);
  displayStatus(state.status);
})().catch(error => {
  $('#notice').textContent = error.message;
  $('#notice').hidden = false;
  throw error;
});
