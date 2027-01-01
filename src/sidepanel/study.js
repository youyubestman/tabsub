import { triggerDownload } from '../shared/export.js';

const field = value => String(value || '').replace(/[\r\n\t]+/g,' ').trim();
export function ankiText(words) {
  return ['#separator:tab', '#html:false', ...words.map(w => [
    field(w.word), [w.phonetic,w.pos,w.jlpt && 'JLPT 估计 ' + w.jlpt,w.meaning,w.note,w.example].map(field).filter(Boolean).join(' · ')
  ].join('\t'))].join('\n');
}

export function bindStudy(notify) {
  const read = async () => (await chrome.storage.local.get('vocab')).vocab || [];
  document.getElementById('vocab-export').onclick = async () => {
    const words = await read();
    if (!words.length) return notify('在「分析」中点击词汇旁的收藏按钮');
    triggerDownload(ankiText(words), 'TabSub-Anki.tsv');
  };
  document.getElementById('clear-words').onclick = async () => {
    if (!confirm('清空本机收藏的所有生词？')) return;
    await chrome.storage.local.remove('vocab');
    notify('已清空生词');
  };
  return async (v, example) => {
    const words = await read();
    const existing = words.find(w => w.word === v.word && w.meaning === v.meaning);
    if (existing) {
      if (v.jlpt && !existing.jlpt) {
        existing.jlpt = v.jlpt;
        await chrome.storage.local.set({vocab:words});
        return notify('已补充收藏词的 JLPT 估计等级');
      }
      return notify('已收藏该词');
    }
    words.push({...v,example});
    await chrome.storage.local.set({vocab:words});
    notify('已收藏，可通过 Anki 按钮导出');
  };
}
