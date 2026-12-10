import fs from 'node:fs/promises';
import path from 'node:path';

const pad = (value, digits = 2) => String(value).padStart(digits, '0');
const time = (ms, precision, separator) => {
  const number = Math.max(0, Math.floor(ms));
  const whole = Math.floor(number / 1000);
  const clock = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map(value => pad(value)).join(':');
  return precision ? clock + separator + pad(Math.floor(number % 1000 / (10 ** (3 - precision))), precision) : clock;
};
const cueText = cue => cue.speaker ? `[${cue.speaker}] ${cue.text}` : cue.text;
const compact = value => String(value).replace(/\s+/gu, ' ').trim();

function aiTranscript(results) {
  return results.map((result, index) => {
    const lines = [`# 音频 ${index + 1}`];
    let block;
    for (const cue of result.entries) {
      const text = compact(cue.text);
      if (!text) continue;
      const speaker = compact(cue.speaker ?? '');
      if (block && block.speaker === speaker && cue.start_ms <= block.end + 1500 && block.text.length + text.length <= 240) {
        block.text += ' ' + text;
        block.end = cue.end_ms;
      } else {
        if (block) lines.push(aiLine(block));
        block = { speaker, text, start: cue.start_ms, end: cue.end_ms };
      }
    }
    if (block) lines.push(aiLine(block));
    return lines.join('\n');
  }).join('\n\n') + '\n';
}

function aiLine({ speaker, text, start, end }) {
  return [end > 0 ? `[${time(start, 0)}]` : '', speaker ? `${speaker}：` : '', text].filter(Boolean).join(' ');
}

export function render(format, results) {
  if (format === 'AI') return aiTranscript(results);
  const entries = results[0].entries;
  if (format === 'JSON') return JSON.stringify(entries.map(cue => ({
    start: cue.start_ms / 1000, end: cue.end_ms / 1000, speaker: cue.speaker ?? null, text: cue.text,
  })), null, 2) + '\n';
  if (format === 'SRT') return entries.map((cue, index) =>
    `${index + 1}\n${time(cue.start_ms, 3, ',')} --> ${time(Math.max(cue.end_ms, cue.start_ms + 1), 3, ',')}\n${cueText(cue)}\n`).join('\n');
  if (format === 'LRC') return entries.map(cue => {
    const cs = Math.floor(cue.start_ms / 10);
    return `[${pad(Math.floor(cs / 6000))}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}]${cueText(cue)}`;
  }).join('\n') + '\n';
  if (format === 'ASS') return '\uFEFF' + [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1920', 'PlayResY: 1080', '',
    '[V4+ Styles]',
    'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    'Style: Default,Microsoft YaHei,45,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,60,60,40,1', '',
    '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
    ...entries.map(cue => {
      const text = cueText(cue).replace(/[{}\\]/g, character => ({ '{': '｛', '}': '｝', '\\': '＼' })[character]).replace(/\r?\n/g, '\\N');
      return `Dialogue: 0,${time(cue.start_ms, 2, '.')},${time(Math.max(cue.start_ms + 10, cue.end_ms), 2, '.')},Default,,0,0,0,,${text}`;
    }), '',
  ].join('\n');
  return results.map(result => {
    const body = result.entries.map(cueText).join('\n');
    return results.length > 1 ? `===== ${path.basename(result.file)} =====\n${body}` : body;
  }).join('\n\n') + '\n';
}

export async function exportResults(results, format, output, merge) {
  if (!['TXT', 'SRT', 'ASS', 'JSON', 'AI', 'LRC'].includes(format)) throw new Error('未知的导出格式。');
  const valid = results.filter(result => result.entries.length);
  const groups = merge && ['TXT', 'AI'].includes(format) && valid.length ? [valid] : valid.map(result => [result]);
  const exported = [];
  for (const group of groups) {
    const file = group[0].file;
    const folder = output || path.dirname(file);
    const stem = group.length > 1 ? 'ASR_merged' : path.parse(file).name;
    const extension = format === 'AI' ? '.ai.txt' : '.' + format.toLowerCase();
    await fs.mkdir(folder, { recursive: true });
    const body = render(format, group);
    for (let suffix = 0; ; suffix++) {
      const candidate = path.join(folder, stem + (suffix ? ' (' + suffix + ')' : '') + extension);
      try {
        await fs.writeFile(candidate, body, { encoding: 'utf8', flag: 'wx' });
        exported.push(candidate);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  return exported;
}
