// Server connections, which hold credentials, live in the extension's own IndexedDB.
// Content scripts see the page's IndexedDB instead, in every browser.
// storage.local would be readable from a content script in Firefox.
let db;
function open() {
  db ||= new Promise((resolve, reject) => {
    const r = indexedDB.open('sendfromgmail', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('vault');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { db = null; reject(r.error); };
  });
  return db;
}
async function run(mode, fn) {
  const tx = (await open()).transaction('vault', mode);
  return new Promise((resolve, reject) => {
    const r = fn(tx.objectStore('vault'));
    tx.oncomplete = () => resolve(r.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
export const readConnections = async () => (await run('readonly', (s) => s.get('connections'))) || {};
export const writeConnections = (value) => run('readwrite', (s) => s.put(value, 'connections'));
