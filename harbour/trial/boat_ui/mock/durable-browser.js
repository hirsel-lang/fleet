// TRIAL ONLY. Stands in for the generated SDK's IndexedDB-backed durable store. It opens the
// real database under the given name, so discarding a principal's store is observable.
export class BrowserStorage {
  constructor(name) {
    this.name = name;
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pending');
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('pending', 'readwrite');
      tx.objectStore('pending').put({ opened: Date.now() }, 'session');
      tx.oncomplete = () => db.close();
    };
  }
}
