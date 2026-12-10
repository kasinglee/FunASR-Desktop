"""Convert FunASR results into ordered transcript cues."""

import re


def _format_srt_time(ms):
    """毫秒 → SRT 时间码 HH:MM:SS,mmm"""
    if ms < 0:
        ms = 0
    ms = int(ms)
    h = ms // 3_600_000
    ms %= 3_600_000
    m = ms // 60_000
    ms %= 60_000
    s = ms // 1000
    mi = ms % 1000
    return f"{h:02}:{m:02}:{s:02},{mi:03}"


def _ts_item_to_ms_pair(item):
    """单条时间戳 → (start_ms, end_ms)。
    兼容 Paraformer [ms, ms] list 与 FunASR-Nano {"start_time": sec} dict。"""
    if isinstance(item, (list, tuple)) and len(item) >= 2:
        return int(item[0]), int(item[1])
    if isinstance(item, dict):
        s = item.get("start_time", item.get("start", item.get("s")))
        e = item.get("end_time", item.get("end", item.get("e")))
        if s is not None and e is not None:
            return int(float(s) * 1000), int(float(e) * 1000)
    return None


def _seg_ts_is_seconds(seg):
    """判断该段的 timestamp 是否为秒 (dict/Nano) 而非毫秒 (list/Paraformer)。"""
    ts = seg.get("timestamp")
    if ts and isinstance(ts, list) and ts:
        return isinstance(ts[0], dict)
    return False


def _time_val_to_ms(value, is_seconds):
    if value is None:
        return None
    v = float(value)
    return int(v * 1000) if is_seconds else int(v)


def _safe_get_text(d):
    if not isinstance(d, dict):
        return ""
    for k in ("text", "sentence", "content", "raw_text"):
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def _segment_start_end_ms(seg):
    """取整段的 (start_ms, end_ms)。"""
    ts = seg.get("timestamp")
    if ts and isinstance(ts, list) and len(ts) > 0:
        first = _ts_item_to_ms_pair(ts[0])
        last = _ts_item_to_ms_pair(ts[-1])
        if first and last:
            return first[0], last[1]
        if first:
            return first[0], first[1]
    is_sec = _seg_ts_is_seconds(seg)
    for sk, ek in [("start_time", "end_time"), ("start", "end")]:
        if sk in seg and ek in seg:
            s = _time_val_to_ms(seg[sk], is_sec)
            e = _time_val_to_ms(seg[ek], is_sec)
            if s is not None and e is not None:
                return s, e
    return None


def _split_text_by_punctuation(text):
    """按中英标点拆分为短句列表。"""
    if not text:
        return []
    text = re.sub(r"\s+", " ", text.replace("\r\n", "\n").replace("\r", "\n")).strip()
    if not text:
        return []
    PUNCT = r"[，。！？；：、,.!?;:\n]"
    parts = re.split(f"({PUNCT}+)", text)
    lines, buf = [], ""
    for p in parts:
        if not p:
            continue
        if re.match(f"^{PUNCT}+$", p):
            buf += p
            stripped = buf.strip().strip("，。！？；：、,.!?;: ")
            if stripped:
                lines.append(stripped)
            buf = ""
        else:
            buf += p
    if buf.strip():
        stripped = buf.strip().strip("，。！？；：、,.!?;: ")
        if stripped:
            lines.append(stripped)
    merged, i = [], 0
    while i < len(lines):
        cur = lines[i]
        if len(cur) < 4 and i + 1 < len(lines):
            merged.append(cur + lines[i + 1])
            i += 2
        else:
            merged.append(cur)
            i += 1
    return merged if merged else [text.strip()]


def _extract_sentence_entries(seg):
    """从 sentence_info 提取 [{start_ms, end_ms, text}, ...]。"""
    info = seg.get("sentence_info") or seg.get("sentences") or seg.get("sentenceInfos")
    if not info or not isinstance(info, list):
        return []
    is_sec = _seg_ts_is_seconds(seg)
    out = []
    for item in info:
        if not isinstance(item, dict):
            continue
        text = _safe_get_text(item)
        if not text:
            continue
        s_raw = item.get("start_time") if item.get("start_time") is not None else item.get("start")
        e_raw = item.get("end_time") if item.get("end_time") is not None else item.get("end")
        s = _time_val_to_ms(s_raw, is_sec)
        e = _time_val_to_ms(e_raw, is_sec)
        out.append({"start_ms": s or 0, "end_ms": e or 0, "text": text})
    return out


def _try_char_ts_split(seg, seg_text):
    """利用字级时间戳 + 标点拆分为多条字幕条目 [{start_ms, end_ms, text}, ...]。"""
    ts = seg.get("timestamp")
    if not ts or not isinstance(ts, list) or len(ts) < 2:
        return []
    char_times = []
    for item in ts:
        pair = _ts_item_to_ms_pair(item)
        if pair is None:
            return []
        char_times.append(pair)

    PUNCT = set("，。！？；：、,.!?;: \t\n")
    chars = [i for i, c in enumerate(seg_text) if c not in PUNCT]
    if len(chars) != len(char_times):
        # Latin timestamps are often attached to words rather than letters.
        chars = [match.start() for match in re.finditer(r"[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*|[^\W_]", seg_text)]
    if len(chars) != len(char_times):
        return []
    char_to_ts = {offset: index for index, offset in enumerate(chars)}

    text_lines = _split_text_by_punctuation(seg_text)
    if len(text_lines) <= 1:
        return []

    out, pos = [], 0
    for line in text_lines:
        idx = seg_text.find(line[:min(3, len(line))], pos)
        if idx < 0:
            idx = pos
        first_ts_idx = last_ts_idx = None
        for j in range(idx, min(idx + len(line), len(seg_text))):
            if j in char_to_ts:
                if first_ts_idx is None:
                    first_ts_idx = char_to_ts[j]
                last_ts_idx = char_to_ts[j]
        if first_ts_idx is not None and first_ts_idx < len(char_times):
            s = char_times[first_ts_idx][0]
        elif out:
            s = out[-1]["end_ms"]
        else:
            s = char_times[0][0]
        if last_ts_idx is not None and last_ts_idx < len(char_times):
            e = char_times[last_ts_idx][1]
        else:
            e = char_times[-1][1] if char_times else s
        out.append({"start_ms": int(s), "end_ms": int(e), "text": line})
        pos = idx + len(line)

    for i in range(len(out) - 1):
        if out[i]["end_ms"] <= out[i]["start_ms"]:
            out[i]["end_ms"] = out[i + 1]["start_ms"]
    return out


def _proportional_split(seg_text, start_ms, end_ms):
    """按标点拆分文本，并按字符数比例分配时间区间。"""
    if end_ms < start_ms:
        start_ms, end_ms = end_ms, start_ms
    if start_ms == end_ms:
        return [{"start_ms": start_ms, "end_ms": end_ms, "text": seg_text.strip()}]
    lines = _split_text_by_punctuation(seg_text)
    if not lines:
        return [{"start_ms": start_ms, "end_ms": end_ms, "text": seg_text.strip()}]
    weights = [max(1, len(re.sub(r"\s+", "", t))) for t in lines]
    total = sum(weights) or 1
    dur = end_ms - start_ms
    out, acc = [], start_ms
    for i, line in enumerate(lines):
        w = weights[i]
        line_dur = int(dur * w / total)
        line_end = acc + line_dur
        if i == len(lines) - 1:
            line_end = end_ms
        out.append({"start_ms": int(acc), "end_ms": int(line_end), "text": line.strip()})
        acc = line_end
    return out


def _normalize_to_segments(res):
    """将 generate() 返回值统一为 list[dict]。"""
    if res is None:
        return []
    if isinstance(res, dict):
        return [res]
    if isinstance(res, (list, tuple)):
        return [x for x in res if isinstance(x, dict)]
    return []


def _build_srt_entries(model_name, segments):
    """
    从 generate() 返回的 segments 提取 SRT 条目。
    优先级: sentence_info → 字级 timestamp + 标点拆分 → 段级时间 + 比例拆分 → 无时间
    """
    if "SenseVoice" in model_name:
        from funasr.utils.postprocess_utils import rich_transcription_postprocess

    all_entries = []
    for seg in segments:
        if not isinstance(seg, dict):
            continue
        seg_text = (seg.get("text", "") or "").strip()
        if "SenseVoice" in model_name:
            seg_text = rich_transcription_postprocess(seg_text)
        seg_text = (seg_text or "").strip()
        if not seg_text:
            continue

        sent = _extract_sentence_entries(seg)
        if sent:
            for x in sent:
                t = (x.get("text") or "").strip()
                if "SenseVoice" in model_name:
                    t = rich_transcription_postprocess(t)
                x["text"] = t
                if t:
                    all_entries.append(x)
            continue

        char_split = _try_char_ts_split(seg, seg_text)
        if char_split:
            all_entries.extend(char_split)
            continue

        se = _segment_start_end_ms(seg)
        if se is not None:
            all_entries.extend(_proportional_split(seg_text, se[0], se[1]))
            continue

        text_lines = _split_text_by_punctuation(seg_text)
        if text_lines:
            for line in text_lines:
                all_entries.append({"start_ms": 0, "end_ms": 0, "text": line})
        else:
            all_entries.append({"start_ms": 0, "end_ms": 0, "text": seg_text})

    all_entries = [x for x in all_entries if x.get("text")]
    all_entries.sort(key=lambda x: x["start_ms"])

    for i in range(len(all_entries) - 1):
        if all_entries[i]["end_ms"] <= all_entries[i]["start_ms"]:
            all_entries[i]["end_ms"] = all_entries[i + 1]["start_ms"]

    deduped = []
    for item in all_entries:
        if deduped and deduped[-1]["start_ms"] == item["start_ms"] and deduped[-1]["text"] == item["text"]:
            continue
        deduped.append(item)
    return deduped
