import { DISPLAY_MODES } from './constants.js';

export function formatTimeMMSS(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatSrtTime(ms) {
  const safe = Math.max(0, Math.floor(ms));
  const hrs = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return (
    String(hrs).padStart(2, '0') +
    ':' +
    String(mins).padStart(2, '0') +
    ':' +
    String(secs).padStart(2, '0') +
    ',' +
    String(millis).padStart(3, '0')
  );
}

function getLinesForEntry(entry, displayMode) {
  const lines = [];
  if (displayMode !== DISPLAY_MODES.TRANSLATED_ONLY && entry.original) {
    lines.push(entry.original.trim());
  }
  if (displayMode !== DISPLAY_MODES.ORIGINAL_ONLY && entry.translated) {
    lines.push(entry.translated.trim());
  }
  if (lines.length === 0 && entry.original) {
    lines.push(entry.original.trim());
  }
  return lines;
}

export function exportAsSRT(entries, displayMode = DISPLAY_MODES.BILINGUAL) {
  const finals = entries.filter((e) => e.isFinal && (e.original || e.translated));
  return finals
    .map((entry, idx) => {
      const start = entry.startOffsetMs ?? 0;
      const nextEntry = finals[idx + 1];
      const hasExplicitEnd = typeof entry.endOffsetMs === 'number' && entry.endOffsetMs > start;
      const defaultEnd = hasExplicitEnd
        ? Math.max(start + 600, entry.endOffsetMs)
        : start + 3000;
      const end = nextEntry
        ? Math.min(defaultEnd, Math.max(start + 600, (nextEntry.startOffsetMs ?? defaultEnd) - 50))
        : defaultEnd;
      const text = getLinesForEntry(entry, displayMode).join('\n');
      return `${idx + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`;
    })
    .join('\n\n');
}

export function exportAsTXT(entries, displayMode = DISPLAY_MODES.BILINGUAL) {
  return entries
    .filter((e) => e.isFinal && (e.original || e.translated))
    .map((entry) => {
      const ts = formatTimeMMSS(entry.startOffsetMs ?? 0);
      const lines = getLinesForEntry(entry, displayMode);
      return `[${ts}] ${lines.join('\n       ')}`;
    })
    .join('\n\n');
}

export function exportAsMarkdown(entries, meta = {}, displayMode = DISPLAY_MODES.BILINGUAL) {
  const header = [
    `# ${meta.tabTitle || 'TabSub 字幕记录'}`,
    '',
    meta.tabUrl ? `- 来源: ${meta.tabUrl}` : null,
    `- 导出时间: ${new Date().toLocaleString()}`,
    '',
    '---',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');

  const body = entries
    .filter((e) => e.isFinal && (e.original || e.translated))
    .map((entry) => {
      const ts = formatTimeMMSS(entry.startOffsetMs ?? 0);
      const lines = getLinesForEntry(entry, displayMode);
      if (lines.length === 2) {
        return `**\`${ts}\`** ${lines[0]}\n> ${lines[1]}`;
      }
      return `**\`${ts}\`** ${lines[0]}`;
    })
    .join('\n\n');

  return header + body + '\n';
}

export function triggerDownload(content, filename, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
