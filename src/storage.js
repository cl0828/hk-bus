import { DATA_CACHE_KEY } from "./constants.js";
import { validDataShape } from "./utils.js";

// IndexedDB storage for large datasets (bus index + TD notices).
// Replaces the legacy synchronous ~2.3 MB localStorage cache that risked iOS quota errors.
const DB_NAME = "hkbus-cache-db";
const DB_VERSION = 1;
const STORE_NAME = "kv";

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function idbGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbSet(key, value) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function idbDelete(key) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export function lsGet(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v != null ? v : fallback;
  } catch {
    return fallback;
  }
}

export function lsSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch { /* ignore */ }
}

const IDB_BUS_DATA_KEY = "bus-data-v1";
const IDB_NOTICES_KEY = "td-notices-v1";
const IDB_BBI_KEY = "bbi-data-v1";

// Load cached bus data from IndexedDB; transparently migrate & clear any legacy
// 2.3 MB localStorage cache to free up localStorage quota.
export async function loadCachedBusData() {
  let idbData = null;
  try {
    const raw = await idbGet(IDB_BUS_DATA_KEY);
    if (validDataShape(raw) && raw.builtAt) idbData = raw;
  } catch { /* ignore */ }

  let legacyData = null;
  try {
    const raw = localStorage.getItem(DATA_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (validDataShape(parsed) && parsed.builtAt) legacyData = parsed;
      // Migrate to IndexedDB and remove from localStorage
      if (legacyData && (!idbData || legacyData.builtAt > idbData.builtAt)) {
        const saved = await idbSet(IDB_BUS_DATA_KEY, legacyData);
        if (saved) localStorage.removeItem(DATA_CACHE_KEY);
        return legacyData;
      }
      localStorage.removeItem(DATA_CACHE_KEY);
    }
  } catch { /* ignore */ }

  return idbData;
}

export async function saveCachedBusData(data) {
  if (!validDataShape(data)) return false;
  const ok = await idbSet(IDB_BUS_DATA_KEY, data);
  if (ok) {
    lsRemove(DATA_CACHE_KEY);
    lsSet("hkbus-has-idb", "1");
    return true;
  }
  // Fallback only if IndexedDB is unavailable (e.g., restricted private browsing)
  return lsSet(DATA_CACHE_KEY, JSON.stringify(data));
}

export async function loadCachedNotices() {
  try {
    const v = await idbGet(IDB_NOTICES_KEY);
    if (v && Array.isArray(v.notices) && typeof v.at === "number") return v;
  } catch { /* ignore */ }
  return null;
}

export async function saveCachedNotices(entry) {
  try {
    await idbSet(IDB_NOTICES_KEY, entry);
  } catch { /* ignore */ }
}

export async function loadCachedBbi() {
  try {
    const v = await idbGet(IDB_BBI_KEY);
    if (v && v.data && v.data.rules && Array.isArray(v.data.dests) && Array.isArray(v.data.stops) && typeof v.at === "number") {
      return v;
    }
  } catch { /* ignore */ }
  return null;
}

export async function saveCachedBbi(entry) {
  try {
    await idbSet(IDB_BBI_KEY, entry);
  } catch { /* ignore */ }
}
