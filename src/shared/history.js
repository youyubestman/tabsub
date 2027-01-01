// One record per finalized sentence. Translation updates reuse its sequence number.
let connection;
function open() {
  return connection ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('tabsub-history', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('sessions', { keyPath: 'sessionStartTime' });
      req.result.createObjectStore('lines', { keyPath: ['sessionStartTime', 'seq'] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transaction(mode, run) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['sessions','lines'], mode);
    const result = run(tx.objectStore('sessions'), tx.objectStore('lines'));
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = () => reject(tx.error);
  });
}

const range = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
export const listSessions = () => transaction('readonly', sessions => sessions.getAll());
export const getLines = id => transaction('readonly', (_, lines) => lines.getAll(range(id)));
export const deleteSession = id => transaction('readwrite', (sessions, lines) => {
  sessions.delete(id);
  lines.delete(range(id));
});
export const saveLine = ({sessionStartTime, targetTabTitle, targetTabUrl}, entry) =>
  transaction('readwrite', (sessions, lines) => {
    sessions.put({sessionStartTime, targetTabTitle, targetTabUrl});
    lines.put({...entry, sessionStartTime});
  });

export async function lastLines(id, limit) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const rows = [];
    const cursor = db.transaction('lines').objectStore('lines').openCursor(range(id), 'prev');
    cursor.onsuccess = () => {
      if (!cursor.result || rows.length >= limit) return resolve(rows.reverse());
      rows.push(cursor.result.value);
      cursor.result.continue();
    };
    cursor.onerror = () => reject(cursor.error);
  });
}
