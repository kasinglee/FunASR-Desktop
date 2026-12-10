# 第三方组件

- [Electron](https://github.com/electron/electron) 及随附 Chromium 组件以其各自许可分发。Windows 包随附 Electron 的 LICENSE 和 LICENSES.chromium.html。
- [uv](https://github.com/astral-sh/uv) 以 MIT 或 Apache-2.0 许可分发，Windows 包在 resources/tools 随附两份许可。构建脚本固定版本和下载校验值。
- [FunASR](https://github.com/modelscope/FunASR)、[ModelScope](https://github.com/modelscope/modelscope)、[Transformers](https://github.com/huggingface/transformers)、[PyTorch](https://github.com/pytorch/pytorch)、[pyannote.audio](https://github.com/pyannote/pyannote-audio) 等依赖由原上游分发，按需安装到本机环境。
- [imageio-ffmpeg](https://github.com/imageio/imageio-ffmpeg) 提供按需获取的 FFmpeg 后备解码器，可优先使用系统已有的 FFmpeg。
- 模型权重从各自的 ModelScope / Hugging Face 模型仓库获取。MOSS 模型包含官方实现模块，Community-1 按其仓库条款提供。
