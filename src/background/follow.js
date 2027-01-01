export const details = {
  paused: '播放已暂停 · 识别已暂停',
  waiting: '等待播放 · 若无法检测播放器，请切换手动模式',
  seeking: '正在定位播放进度…',
  ended: '播放结束 · 等待下一段',
  ad: '广告期间暂停识别',
  replay: '正在回放本次会话的已有字幕',
};

// Reuse only measured spans on the same player, never infer coverage across gaps.
export function replayAt(rows, time, key, languages) {
  if (!key || !Number.isFinite(time)) return null;
  return rows.findLast(row => row.playerKey === key && row.languages === languages &&
    row.mediaTime <= time && time < row.mediaEnd && row.mediaEnd - row.mediaTime <= 30) ?? null;
}

export function transition(previous, event) {
  const key = event.key || previous.key;
  const changed = !!(key && previous.key && key !== previous.key);
  const reset = changed || event.seek || event.phase === 'seeking' || event.phase === 'ad';
  return {key, phase:event.phase, changed, reset, playing:event.phase === 'playing'};
}
