import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export async function runProcess(executable, args, { env, log, event, setChild, cwd } = {}) {
  const child = spawn(executable, args, { cwd, env: { ...process.env, ...env }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
  setChild?.(child);
  let fatal;
  const stdout = readline.createInterface({ input: child.stdout });
  const stderr = readline.createInterface({ input: child.stderr });
  stdout.on('line', line => {
    if (line.startsWith('ASR_EVENT ')) {
      try {
        const message = JSON.parse(line.slice(10));
        if (message.kind === 'fatal') fatal = message.message;
        event?.(message);
      } catch (error) {
        log?.('读取后端事件失败：' + error.message);
      }
    } else if (line.trim()) {
      log?.(line);
    }
  });
  stderr.on('line', line => { if (line.trim()) log?.(line); });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(fatal || `后台进程退出（${code ?? '已停止'}），可在诊断中查看日志。`)));
    });
  } finally {
    stdout.close();
    stderr.close();
    setChild?.(null);
  }
}

export class Runtime {
  constructor({ backend, data, uv, packaged }) {
    this.backend = backend;
    this.data = data;
    this.uv = uv;
    this.packaged = packaged;
  }

  async probe(python, profile, cuda) {
    let probe;
    try {
      await runProcess(python, ['-X', 'utf8', path.join(this.backend, 'worker.py'), '--probe', ...(cuda ? ['--cuda'] : [])],
        { event: value => { probe = value; } });
    } catch {
      return null;
    }
    const modules = ['torch', 'funasr', 'modelscope', 'huggingface_hub', 'soundfile'];
    if (profile === 'community') modules.push('pyannote.audio');
    if (profile === 'moss') modules.push('moss_transcribe_diarize');
    return modules.every(name => probe?.modules[name]) && (!cuda || probe.cuda) ? probe.python : null;
  }

  async get({ profile, device, python: configured, roots }, hooks) {
    const flavour = device === 'cuda' ? 'cuda' : 'cpu';
    const folder = path.join(this.data, 'runtime', profile + '-' + flavour);
    const managed = path.join(folder, 'Scripts', 'python.exe');
    const legacy = roots.map(root => path.join(root, profile === 'community' ? '.nano-community-runtime' : '.moss-runtime', 'Scripts', 'python.exe'));
    const candidates = device === 'cuda' ? [configured, ...legacy, managed, 'python'] : [configured, ...legacy, 'python', managed];
    for (const command of [...new Set(candidates.filter(Boolean))]) {
      const valid = await this.probe(command, profile, device === 'cuda');
      if (valid) return valid;
      if (command === configured) throw new Error('所选 Python 缺少对应的 ASR 或 CUDA 依赖，请在设置中重新选择或切回自动环境。');
    }
    const uv = this.packaged ? this.uv : 'uv';
    const env = {
      UV_CACHE_DIR: path.join(this.data, 'uv-cache'),
      UV_PYTHON_INSTALL_DIR: path.join(this.data, 'python'),
      UV_NO_PROGRESS: '1',
    };
    const run = args => runProcess(uv, args, { ...hooks, env, cwd: this.backend });
    hooks.log('初始化 Python 3.12 推理环境，依赖只需安装一次。');
    await fs.mkdir(path.dirname(folder), { recursive: true });
    await run(['venv', '--managed-python', '--allow-existing', '--python', '3.12', folder]);
    const torchIndex = 'https://download.pytorch.org/whl/' + (device === 'cuda' ? 'cu126' : 'cpu');
    const requirement = profile === 'asr' ? 'requirements.txt' : `requirements-${profile}.txt`;
    await run(['pip', 'install', '--python', managed, '--index', 'pytorch=' + torchIndex,
      '-r', requirement, 'torch==2.11.0', 'torchaudio==2.11.0']);
    const valid = await this.probe(managed, profile, device === 'cuda');
    if (!valid) throw new Error('Python 依赖安装后未通过检测。');
    return valid;
  }

  async request(python, request, hooks) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'funasr-worker-'));
    try {
      const file = path.join(temporary, 'request.json');
      await fs.writeFile(file, JSON.stringify(request), 'utf8');
      await runProcess(python, ['-X', 'utf8', '-u', path.join(this.backend, 'worker.py'), file], {
        ...hooks, env: { PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', FUNASR_DISABLE_UPDATE: '1' },
      });
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }
}
