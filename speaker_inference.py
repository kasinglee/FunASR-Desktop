"""Inference functions loaded by the isolated speaker diarization processes."""

from bisect import bisect_left, bisect_right
from difflib import SequenceMatcher
from itertools import accumulate
from math import ceil, isfinite
from pathlib import Path
from time import monotonic
import unicodedata


def _entry(start, end, speaker, text):
    start_ms = round(start * 1000)
    return {
        "start_ms": start_ms,
        "end_ms": max(start_ms + 1, round(end * 1000)),
        "speaker": speaker,
        "text": " ".join(text.split()),
    }


def load_moss(weights, device, loaded=lambda *_: None):
    import torch
    from moss_transcribe_diarize import parse_transcript
    from moss_transcribe_diarize.inference_utils import build_transcription_messages, generate_transcription
    from transformers import AutoModelForCausalLM, AutoProcessor

    dtype = torch.float32
    if device.type == "cuda":
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    model_path = weights["moss"]
    model = AutoModelForCausalLM.from_pretrained(
        model_path, trust_remote_code=True, local_files_only=True,
        dtype=dtype, attn_implementation="sdpa",
    ).to(device).eval()
    loaded(1, 2)
    processor = AutoProcessor.from_pretrained(model_path, trust_remote_code=True, local_files_only=True)
    loaded(2, 2)

    def transcribe(wav, duration, report):
        # Keep one context per recording so its speaker labels stay consistent.
        token_limit = min(32768, max(512, ceil(duration * 20) + 128))
        report("MOSS 正在转写和区分说话人")

        def report_tokens(count):
            if count % 250 == 0:
                report(f"MOSS 正在生成，已处理 {count} 个输出 token")

        try:
            result = generate_transcription(
                model, processor, build_transcription_messages(wav),
                device=device, dtype=dtype, max_new_tokens=token_limit, token_callback=report_tokens,
            )
        except torch.cuda.OutOfMemoryError as exc:
            raise RuntimeError("MOSS 显存不足。可使用 Nano + Community-1 处理此文件。") from exc
        if result["generated_tokens"] >= token_limit:
            report("MOSS 达到输出上限，当前转录可能不完整。")
        segments = parse_transcript(result["text"])
        return sorted(
            (_entry(segment.start, min(segment.end, duration), segment.speaker, segment.text)
             for segment in segments if 0 <= segment.start < min(segment.end, duration) and segment.text.strip()),
            key=lambda entry: entry["start_ms"],
        )

    return transcribe


def load_nano_community(weights, device, loaded=lambda *_: None):
    import soundfile
    import torch
    from funasr import AutoModel
    from funasr.models.fun_asr_nano.model import FunASRNano
    from pyannote.audio import Pipeline

    class TimestampedNano(AutoModel):
        def inference(self, input, input_len=None, model=None, kwargs=None, key=None, progress_callback=None, **cfg):
            current = self.model if model is None else model
            is_nano = isinstance(current, FunASRNano)
            if is_nano:
                # VAD sets batch_size in milliseconds. Nano expects one sample per call.
                kwargs = {**(self.kwargs if kwargs is None else kwargs), "batch_size": 1}
            results = super().inference(input, input_len, model, kwargs, key, progress_callback, **cfg)
            if current is self.vad_model:
                # FunASR processes one file's VAD segments in ascending duration order.
                lengths = sorted(end - start for result in results for start, end in result["value"])
                self.speech_ms = [0, *accumulate(lengths)]
                self.completed_clips = 0
            elif is_nano:
                self.completed_clips = min(self.completed_clips + len(results), len(self.speech_ms) - 1)
            else:
                return results
            clips = f"{self.completed_clips}/{len(self.speech_ms) - 1} 个语音片段"
            self.report_progress("Nano 转写", self.speech_ms[self.completed_clips], self.speech_ms[-1], clips)
            return results

    recognizer = TimestampedNano(
        model=weights["nano"], vad_model=weights["vad"], vad_kwargs={"max_single_segment_time": 60000},
        device=str(device), disable_update=True, disable_pbar=True, trust_remote_code=False,
    )
    loaded(1, 2)
    diarizer = Pipeline.from_pretrained(Path(weights["community"]))
    diarizer.to(device)
    loaded(2, 2)

    def transcribe(wav, duration, report):
        last_stage = None
        last_update = 0.0

        def report_progress(stage, completed, total, detail=""):
            nonlocal last_stage, last_update
            if not total:
                return
            now = monotonic()
            if stage != last_stage or completed >= total or now - last_update >= 5:
                report(f"{stage} · {detail}" if detail else stage, min(completed / total, 1.0))
                last_stage, last_update = stage, now

        def diarization_progress(stage, artifact, *, total=None, completed=None, **kwargs):
            if stage == "embeddings" and total is None:
                report("Community-1 正在聚类说话人")
            if total and completed is not None:
                phase = {"segmentation": "检测语音", "embeddings": "提取说话人特征"}.get(stage, stage)
                report_progress(f"Community-1 {phase}", completed, total)

        recognizer.report_progress = report_progress
        report("Nano 正在检测语音片段")
        results = recognizer.generate(input=str(wav), batch_size_s=300, output_timestamp=True)
        text = (results[0].get("text") or "").strip() if results else ""
        if not text:
            return []
        tokens = results[0].get("timestamps")
        if not tokens:
            raise RuntimeError("Fun-ASR-Nano 未返回字词时间戳，无法对齐说话人。")

        report("Community-1 正在区分说话人")
        waveform, sample_rate = soundfile.read(wav, dtype="float32")
        result = diarizer({"waveform": torch.from_numpy(waveform).unsqueeze(0), "sample_rate": sample_rate},
                          hook=diarization_progress)
        turns = sorted(
            (segment.start, segment.end, str(label))
            for segment, _, label in result.exclusive_speaker_diarization.itertracks(yield_label=True)
        )
        report("正在对齐文字和说话人")
        entries = _align_nano(text, tokens, turns, duration)
        if any(entry["speaker"] is None for entry in entries):
            report("部分文字无法可靠对齐说话人，已标为「未分配」。")
        return entries

    return transcribe


def _characters(text):
    return "".join(char for char in unicodedata.normalize("NFKC", text).casefold() if char.isalnum())


def _token_speaker(start, end, turns, turn_starts):
    begin = max(0, bisect_right(turn_starts, start) - 1)
    stop = bisect_left(turn_starts, end)
    overlaps = [(min(end, hi) - max(start, lo), label) for lo, hi, label in turns[begin:stop]]
    overlap, label = max(overlaps, key=lambda item: item[0], default=(0, None))
    if overlap > 0:
        return label
    return None


def _align_nano(text, tokens, turns, duration):
    """Assign timed characters to speaker turns while preserving Nano's original text."""
    names = {}
    for _, _, label in turns:
        if label not in names:
            names[label] = f"S{len(names) + 1:02d}"
    turn_starts = [start for start, _, _ in turns]
    timed_chars = []
    for token in tokens:
        start, end = float(token["start_time"]), float(token["end_time"])
        if not (isfinite(start) and isfinite(end) and 0 <= start <= end and start < duration):
            continue
        end = min(max(start + 0.01, end), duration)
        speaker = names.get(_token_speaker(start, end, turns, turn_starts))
        timed_chars.extend((char, start, end, speaker) for char in _characters(token["token"]))

    reference = [(char, pos) for pos, original in enumerate(text) for char in _characters(original)]
    reference_text = "".join(char for char, _ in reference)
    timed_text = "".join(char for char, _, _, _ in timed_chars)
    anchors = {}
    blocks = [(0, 0, len(reference))] if reference_text == timed_text else (
        SequenceMatcher(None, reference_text, timed_text, autojunk=False).get_matching_blocks()
    )
    for source, timed, length in blocks:
        for offset in range(length):
            anchors[reference[source + offset][1]] = timed_chars[timed + offset][1:]
    if not anchors:
        raise RuntimeError("无法将 Fun-ASR-Nano 的文字与字词时间戳对齐。")

    positions = sorted({position for _, position in reference})
    anchor_positions = sorted(anchors)
    entries = []
    for index, position in enumerate(positions):
        # Keep spaces and punctuation with the preceding character.
        next_position = positions[index + 1] if index + 1 < len(positions) else len(text)
        fragment = text[position if index else 0:next_position]
        if position in anchors:
            start, end, speaker = anchors[position]
        else:
            nearest = bisect_left(anchor_positions, position)
            before = anchors[anchor_positions[nearest - 1]] if nearest else None
            after = anchors[anchor_positions[nearest]] if nearest < len(anchor_positions) else None
            start = before[1] if before else after[0]
            end = after[0] if after else before[1]
            speaker = before[2] if before and after and before[2] == after[2] and 0 <= end - start <= 0.35 else None

        if entries:
            last_start, last_end, last_speaker, last_text = entries[-1]
            if last_speaker == speaker and start - last_end <= 0.75 and end - last_start <= 8 and len(last_text + fragment) <= 42:
                entries[-1] = (last_start, max(last_end, end), speaker, last_text + fragment)
                continue
        start = min(start, end, max(0, duration - 0.001))
        entries.append((start, min(duration, max(start + 0.001, end)), speaker, fragment))

    return sorted(
        (_entry(start, end, speaker, fragment) for start, end, speaker, fragment in entries),
        key=lambda entry: entry["start_ms"],
    )
