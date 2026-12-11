"""Local ASR worker. Standard output carries JSON events prefixed with ASR_EVENT."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from time import monotonic
import traceback
from urllib.parse import quote
from urllib.request import Request, urlopen

from timestamps import _build_srt_entries, _normalize_to_segments

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


def emit(kind, **fields):
    print("ASR_EVENT " + json.dumps({"kind": kind, **fields}, ensure_ascii=False), flush=True)


def matches_manifest(file, size, expected):
    if not file.is_file() or file.stat().st_size != size:
        return False
    with file.open("rb") as stream:
        if len(expected) == 64:
            return hashlib.file_digest(stream, "sha256").hexdigest() == expected
        blob = hashlib.sha1(f"blob {size}\0".encode("ascii"))
        while chunk := stream.read(1024 * 1024):
            blob.update(chunk)
        return blob.hexdigest() == expected


def fetch_mirror(asset, target, source, label):
    repo = asset.get("hf-community", asset["hf"])
    manifest = Path(__file__).with_name("hf-mirrors.json")
    pinned = json.loads(manifest.read_text(encoding="utf-8"))[repo]
    endpoint = "https://hf-mirror.com" if source == "hf-cn" else "https://huggingface.co"
    base = f"{endpoint}/{quote(repo)}/resolve/{pinned['revision']}/"
    total = sum(size for size, _ in pinned["files"].values())
    completed = 0
    last_report = 0
    for relative, (size, expected) in pinned["files"].items():
        file = target / relative
        if not matches_manifest(file, size, expected):
            file.parent.mkdir(parents=True, exist_ok=True)
            partial = file.with_name(file.name + ".partial")
            if not matches_manifest(partial, size, expected):
                start = partial.stat().st_size if partial.exists() else 0
                if start >= size:
                    partial.unlink(missing_ok=True)
                    start = 0
                headers = {"Range": f"bytes={start}-"} if start else {}
                with urlopen(Request(base + quote(relative), headers=headers), timeout=45) as response:
                    if response.status == 206:
                        match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
                        if not match or int(match[1]) != start or int(match[3]) != size:
                            raise RuntimeError(f"镜像返回的文件范围无效：{relative}")
                    else:
                        start = 0
                    received = start
                    with partial.open("ab" if start else "wb") as output:
                        while chunk := response.read(1024 * 1024):
                            received += len(chunk)
                            if received > size:
                                raise RuntimeError(f"镜像文件超过预期大小：{relative}")
                            output.write(chunk)
                            now = monotonic()
                            if now - last_report > 0.25:
                                emit("status", message=f"{label} · {relative}", current=completed + received, total=total)
                                last_report = now
                if received != size:
                    raise RuntimeError(f"镜像文件尚未下载完整：{relative}，重试可继续。")
                if not matches_manifest(partial, size, expected):
                    partial.unlink()
                    raise RuntimeError(f"镜像文件校验失败：{relative}")
            partial.replace(file)
        completed += size
        emit("status", message=f"{label} · {relative}", current=completed, total=total)


def download(request):
    asset = request["asset"]
    target = Path(request["target"])
    target.mkdir(parents=True, exist_ok=True)
    source = request["source"]
    source_label = request.get("sourceLabel", source)
    emit("status", message=f"正在连接 {source_label}")
    if source in ("hf-cn", "hf-community"):
        fetch_mirror(asset, target, source, source_label)
    elif source == "hf":
        from huggingface_hub import snapshot_download
        from huggingface_hub.errors import GatedRepoError
        from tqdm.auto import tqdm

        class FilesProgress(tqdm):
            def update(self, amount=1):
                super().update(amount)
                if self.total and not self.unit.startswith("B"):
                    emit("status", message=f"模型文件 {self.n}/{self.total}",
                         current=self.n, total=self.total)

        options = {"local_dir": str(target), "ignore_patterns": ["*.png", "*.jpg", "*.mp3", "example/*", "examples/*"],
                   "endpoint": "https://huggingface.co", "tqdm_class": FilesProgress}
        if "hf-community" in asset:
            options["allow_patterns"] = asset["files"]
        try:
            snapshot_download(asset["hf"], **options)
        except GatedRepoError as exc:
            raise RuntimeError("官方 Community-1 需要在 Hugging Face 接受条款并登录。可从模型管理选择已校验的社区镜像。") from exc
    else:
        from modelscope.hub.snapshot_download import snapshot_download
        snapshot_download(asset["ms"], local_dir=str(target), max_workers=4,
                          ignore_patterns=["*.png", "*.jpg", "*.mp3", "example/*", "examples/*"])
    if not all((target / relative).is_file() and (target / relative).stat().st_size > 0
               for relative in asset["files"]):
        raise RuntimeError("下载结果缺少必需的参数或配置文件。")


def ffmpeg_executable():
    local = shutil.which("ffmpeg")
    if local:
        return local
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def decode_media(source, output):
    process = subprocess.run(
        [ffmpeg_executable(), "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
         "-i", source, "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0",
         "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(output)],
        capture_output=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if process.returncode:
        raise RuntimeError("无法读取音轨：" + process.stderr.strip())


def load_asr(request, device):
    import funasr
    from funasr import AutoModel

    kind = request["model"]
    weights = request["weights"]
    if kind == "nano":
        sys.path.insert(0, str(Path(funasr.__file__).parent / "models" / "fun_asr_nano"))
        import funasr.models.fun_asr_nano.model  # Registers the local Nano implementation.

    parts = 3 if weights.get("punc") else 2
    loaded = 0

    class ProgressModel(AutoModel):
        @staticmethod
        def build_model(**kwargs):
            nonlocal loaded
            model = AutoModel.build_model(**kwargs)
            loaded += 1
            emit("load", message=f"已加载 {loaded}/{parts} 个模型组件", current=loaded, total=parts)
            return model

        def start_file(self, report):
            self.report = report
            self.speech = []
            self.completed = 0

        def inference(self, input, input_len=None, model=None, kwargs=None, key=None,
                      progress_callback=None, **cfg):
            if model is self.model and kind in ("nano", "streaming"):
                kwargs = {**(self.kwargs if kwargs is None else kwargs), "batch_size": 1}
            if model is self.model and kind == "streaming":
                cfg.update(is_final=True, cache={})
            result = super().inference(input, input_len, model, kwargs, key, progress_callback, **cfg)
            if model is self.vad_model and result:
                self.speech = sorted(end - start for start, end in result[0].get("value", []))
                self.report("正在识别语音", 0 if self.speech else None)
            if model is self.model and self.speech:
                self.completed += len(input)
                elapsed = sum(self.speech[:self.completed])
                self.report("正在识别语音", elapsed / max(1, sum(self.speech)))
            return result

    asr = ProgressModel(model=weights[kind], vad_model=weights["vad"],
                        punc_model=weights.get("punc"), device=device, disable_update=True,
                        disable_pbar=True, trust_remote_code=False,
                        vad_kwargs={"max_single_segment_time": 15000 if kind == "streaming" else 60000})

    def transcribe(wav, duration, report):
        del duration
        asr.start_file(report)
        result = asr.generate(input=str(wav), output_timestamp=True,
                              sentence_timestamp=kind in ("sense", "paraformer"), hotword=request.get("hotword", ""),
                              batch_size_s=0 if kind in ("nano", "streaming") else 60)
        name = "SenseVoiceSmall" if kind == "sense" else kind
        return _build_srt_entries(name, _normalize_to_segments(result))

    return transcribe


def transcribe(request):
    import soundfile
    import torch

    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["PYANNOTE_METRICS_ENABLED"] = "0"
    device = "cuda:0" if request["device"] != "cpu" and torch.cuda.is_available() else "cpu"
    if request["device"] == "cuda" and device == "cpu":
        raise RuntimeError("当前 Python 环境未检测到可用的 CUDA。请选择自动或 CPU，或配置 CUDA 版 PyTorch 环境。")
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    emit("load", message=f"正在加载本地模型 · {torch.cuda.get_device_name(device) if device != 'cpu' else 'CPU'}")
    kind = request["model"]
    if kind in ("moss", "community"):
        import speaker_inference
        loader = speaker_inference.load_moss if kind == "moss" else speaker_inference.load_nano_community
        def component(current, total):
            emit("load", message=f"已加载 {current}/{total} 个模型组件", current=current, total=total)
        recognize = loader(request["weights"], torch.device(device), component)
    else:
        recognize = load_asr(request, device)
    emit("load", message="模型加载完成", current=1, total=1)
    with tempfile.TemporaryDirectory(prefix="funasr-audio-") as temp:
        wav = Path(temp) / "audio.wav"
        for index, source in enumerate(request["files"]):
            def report(message, progress=None):
                fields = {"current": progress, "total": 1} if progress is not None else {}
                emit("file", index=index, message=message, **fields)

            try:
                report("正在读取音轨")
                decode_media(source, wav)
                duration = soundfile.info(wav).duration
                if duration <= 0:
                    raise RuntimeError("音轨为空。")
                entries = recognize(wav, duration, report)
                emit("result", index=index, entries=entries)
            except Exception as exc:
                traceback.print_exc()
                emit("file-error", index=index, message=str(exc))
            finally:
                wav.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        if len(sys.argv) > 1 and sys.argv[1] == "--probe":
            import importlib.util
            names = ("torch", "funasr", "modelscope", "huggingface_hub", "soundfile",
                     "pyannote.audio", "moss_transcribe_diarize")
            modules = {name: bool(importlib.util.find_spec(name))
                       for name in names if "." not in name or importlib.util.find_spec(name.split(".")[0])}
            cuda = None
            if "--cuda" in sys.argv[2:] and modules["torch"]:
                import torch
                cuda = torch.cuda.is_available()
            emit("probe", modules=modules, python=sys.executable, cuda=cuda)
        else:
            request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
            {"download": download, "transcribe": transcribe}[request["action"]](request)
    except Exception as exc:
        traceback.print_exc()
        emit("fatal", message=re.sub(r"hf_[a-zA-Z0-9]+", "[凭据]", str(exc)))
        sys.exit(1)
