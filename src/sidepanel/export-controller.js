import { exportAsSRT, exportAsTXT, exportAsMarkdown, triggerDownload } from '../shared/export.js';
import { getLines } from '../shared/history.js';

export function shifted(entries, offset) {
  return entries.map(e => {
    const startOffsetMs = Math.max(0, e.startOffsetMs + offset);
    return {...e, startOffsetMs, endOffsetMs:e.endOffsetMs == null ? null :
      Math.max(startOffsetMs + 1, e.endOffsetMs + offset)};
  });
}

export function bindExports(getView, getSettings, notify) {
  for (const type of ['copy-all','export-srt','export-txt','export-md']) {
    document.getElementById('btn-' + type).onclick = async () => {
      try {
        const state = getView();
        const {displayMode,offsetMs} = getSettings();
        let rows = state.transcripts;
        if (!rows.length) return notify('暂无可导出的字幕记录');
        if (state.total > rows.length) {
          const data = await getLines(state.sessionStartTime);
          const merged = new Map([...data,...rows].map(row => [row.seq,row]));
          rows = [...merged.values()].sort((a,b) => a.seq-b.seq);
          if (rows.length < state.total && !confirm('部分早期字幕未保存，继续导出现有记录？')) return;
        }
        const lines = shifted(rows, offsetMs);
        const title = state.targetTabTitle || 'TabSub';
        const name = title.replace(/[\\/:*?"<>|]/g, '_').slice(0,42) + '_' + state.sessionStartTime;
        if (type === 'copy-all') {
          await navigator.clipboard.writeText(exportAsTXT(lines,displayMode));
          return notify('已复制字幕');
        }
        const ext = type.slice(7);
        const text = ext === 'md' ? exportAsMarkdown(lines, {tabTitle:title, tabUrl:state.targetTabUrl},displayMode)
          : ext === 'srt' ? exportAsSRT(lines,displayMode) : exportAsTXT(lines,displayMode);
        triggerDownload(text, name + '.' + ext);
        notify('已导出 ' + lines.length + ' 句');
      } catch (err) { notify(err.message); }
    };
  }
}
