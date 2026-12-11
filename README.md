# FunASR Desktop

FunASR Desktop 是一个 Windows x64 本地转录工具。用 Electron 选择音频或视频、管理模型和预览结果，Python 子进程负责离线推理。

## 安装使用

1. 从 [GitHub Releases](https://github.com/kasinglee/FunASR-Desktop/releases) 下载并运行 Setup，或解压 ZIP 后运行 `FunASR Desktop.exe`。
2. 已有参数时，在「模型管理 → 更改目录」选择原模型根目录。应用优先复用该目录、之前使用的路径以及 ModelScope 和 Hugging Face 的共享缓存。切换时可复制参数并保留原件，目标已有不同内容的同名文件时会停止复制。
3. 在「转录工作台」添加文件或目录，选模型和设备后开始转录。缺少模型时会按需下载。首次初始化 Python 推理环境可以在「运行诊断」查看日志。对于已有 CUDA 版 PyTorch 环境，可在设置里选择对应的 Python 解释器。
4. 转录结果可导出为 TXT、SRT、LRC、ASS、JSON 或 AI 简化文本。AI 简化文本按时间与说话人合并相邻片段，保留原始转录文字。导出的正文省略源文件名和路径，转录内容本身需要按分享场景检查。

模型加载和音轨解码没有可用的细粒度进度时，应用显示阶段。语音识别可按已完成的语音时长显示百分比，模型下载、复制和批处理使用当前阶段的完成量。进度旁的「运行诊断」可查看与复制后台日志。

模型管理可按模型选择 ModelScope、Hugging Face 官方或 HF-Mirror。Community-1 还提供 [Hugging Face 社区镜像](https://huggingface.co/pyannote-community/speaker-diarization-community-1)。官方 Community-1 下载需要在 [模型页面](https://huggingface.co/pyannote/speaker-diarization-community-1) 接受条款，再使用 `hf auth login` 或环境变量 `HF_TOKEN` 登录。镜像使用随应用发布的固定版本和文件校验清单，支持断点续传。

模型参数、已安装的 Python 环境和用户导出与应用程序分开保存。卸载时保留这些数据。

## 开发与发布

```powershell
npm ci
npm test
npm run test:desktop
npm start
npm run build:win
```

Windows 构建生成自解包 Setup 与完整 ZIP，并输出 SHA-256。安装版注册开始菜单与 Windows 卸载入口。Setup 安装到当前用户的 `%LOCALAPPDATA%\Programs\FunASR Desktop`。

发布新版本时更新 `package.json` 和锁文件版本，再触发 GitHub Actions 的 **FunASR Windows release**。工作流把附件上传为 Release 草稿。下载并审核附件后，在持有 Ed25519 私钥的电脑上执行 `node scripts/sign-release.mjs <附件目录>`。默认私钥路径为 `%LOCALAPPDATA%\FunASR-Release\ed25519.pem`，也可用 `FUNASR_RELEASE_KEY` 指定。把生成的 `funasr-update.json` 上传到同一草稿并正式发布。

已安装的应用从公开 Release 读取更新清单，验证签名及安装包大小、SHA-256，下载完整 Setup。安装器在新版本启动成功后完成替换，启动失败时恢复上一版本。Windows Setup 当前使用应用内 OTA 签名校验，Windows 系统发布者尚未配置 Authenticode 证书。

第三方项目及其许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
