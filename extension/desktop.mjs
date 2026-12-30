const bridge = globalThis.location?.origin === "https://app.bili-follow-cleaner.invalid"
  ? globalThis.chrome?.webview : null;

let database;

function openStorage() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("bili-follow-cleaner", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("snapshot");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = null;
    throw error;
  });
  return database;
}

async function useStorage(mode, run) {
  const db = await openStorage();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("snapshot", mode, { durability: "strict" });
    tx.onabort = () => reject(tx.error ?? new Error("无法保存本机扫描进度。"));
    try {
      const read = run(tx.objectStore("snapshot"));
      tx.oncomplete = () => resolve(read?.());
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

const storage = {
  get() {
    return useStorage("readonly", store => {
      const keys = store.getAllKeys();
      const values = store.getAll();
      return () => Object.fromEntries(keys.result.map((key, index) => [key, values.result[index]]));
    });
  },
  set(entries) {
    return useStorage("readwrite", store => {
      for (const [key, value] of Object.entries(entries)) store.put(value, key);
    });
  },
  reset(key, value, prefix) {
    return useStorage("readwrite", store => {
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) { store.put(value, key); return; }
        if (typeof item.key === "string" && item.key.startsWith(prefix)) item.delete();
        item.continue();
      };
    });
  }
};

let requestId = 0;
const pending = new Map();

bridge?.addEventListener("message", ({ data }) => {
  const finish = pending.get(data?.id);
  if (!finish) return;
  const reply = data.evaluation?.exceptionDetails ? null : data.evaluation?.result?.value;
  finish(data.reply ?? reply ?? { problem: "network" });
});

export const desktop = bridge ? {
  storage,
  request(operation, payload) {
    return new Promise(resolve => {
      const id = ++requestId;
      const timer = setTimeout(() => finish({ problem: "network" }), 25_000);
      function finish(reply) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(reply);
      }
      pending.set(id, finish);
      try {
        bridge.postMessage(id + "\n" + JSON.stringify([operation, payload]));
      } catch {
        finish({ problem: "network" });
      }
    });
  },
  open(url) {
    bridge.postMessage("open\n" + url);
  },
  onReturn(listener) {
    bridge.addEventListener("message", ({ data }) => {
      if (data?.type === "returned") listener();
    });
  }
} : null;
