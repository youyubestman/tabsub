import { WINDOW_SIZE } from '../shared/constants.js';

// A translation replaces its existing row and never increases the count.
export function upsertTranscript(state, entry, interim) {
  state.currentInterim = interim || null;
  if (!entry?.isFinal) return;
  const rows = state.transcripts;
  const index = rows.findIndex(t => t.id === entry.id);
  if (index >= 0) {
    rows[index] = entry;
    return;
  }
  rows.push(entry);
  state.total = entry.seq;
  if (rows.length > WINDOW_SIZE) return rows.shift();
}
