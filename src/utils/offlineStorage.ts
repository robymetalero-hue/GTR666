import { safeDispatchEvent } from "./events";

// Offline storage utility for GTR POS
// Manages offline sales queueing in IndexedDB with fallback to LocalStorage

const DB_NAME = 'gtr_pos_offline_db';
const STORE_NAME = 'offline_sales';
const ACTIONS_STORE_NAME = 'offline_actions';
const STATE_CACHE_STORE = 'app_state_cache';
const DB_VERSION = 3; // Incremented database version to support state persistence cache store

export interface OfflineSale {
    id: string; // Unique temporary ID
    salePayload: any;
    clientName?: string;
    clientPhone?: string;
    ownerUserId?: number | string;
    ownerUsername?: string;
    createdAt: string;
}

export interface OfflineAction {
    id: string; // Unique temporary ID
    type: string; // e.g., 'create_client', 'create_pending_sale', 'adjust_points', 'add_department'
    url: string;
    method: 'POST' | 'PUT' | 'DELETE' | 'PATCH';
    payload: any;
    metadata?: any;
    ownerUserId?: number | string;
    ownerUsername?: string;
    createdAt: string;
}

// Memory fallback queue in case both IndexedDB and LocalStorage are inaccessible
let memoryQueue: OfflineSale[] = [];
let memoryActionsQueue: OfflineAction[] = [];
const memoryStateCache: Record<string, any> = {};

let activeDbInstance: IDBDatabase | null = null;

function withTimeout<T>(promise: Promise<T>, ms: number, fallbackValue?: T): Promise<T | undefined> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fallbackValue), ms);
        promise
            .then((val) => {
                clearTimeout(timer);
                resolve(val);
            })
            .catch(() => {
                clearTimeout(timer);
                resolve(fallbackValue);
            });
    });
}

/**
 * Safely opens IndexedDB with onblocked protection
 */
function openDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) {
            reject(new Error('IndexedDB not supported'));
            return;
        }

        try {
            const request = window.indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = () => {
                reject(request.error || new Error('Database open failed'));
            };

            request.onblocked = () => {
                reject(new Error('Database open blocked'));
            };

            request.onsuccess = () => {
                const db = request.result;
                activeDbInstance = db;
                db.onversionchange = () => {
                    try { db.close(); } catch {}
                    if (activeDbInstance === db) activeDbInstance = null;
                };
                resolve(db);
            };

            request.onupgradeneeded = (event: any) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(ACTIONS_STORE_NAME)) {
                    db.createObjectStore(ACTIONS_STORE_NAME, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(STATE_CACHE_STORE)) {
                    db.createObjectStore(STATE_CACHE_STORE, { keyPath: 'key' });
                }
            };
        } catch (err) {
            reject(err);
        }
    });
}

const COMPLETED_OPS_STORAGE_KEY = 'gtr_completed_operation_ids';
const MAX_COMPLETED_OPS = 250;
let memoryCompletedOps = new Set<string>();

export function getCompletedOperations(): Set<string> {
    const result = new Set<string>(memoryCompletedOps);
    if (typeof window !== 'undefined' && window.localStorage) {
        try {
            const raw = localStorage.getItem(COMPLETED_OPS_STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        if (typeof item === 'string' && item) result.add(item);
                    }
                }
            }
        } catch {}
    }
    return result;
}

export function markOperationCompleted(opId?: string | null, offlineId?: string | null): void {
    const idsToAdd = [opId, offlineId].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (idsToAdd.length === 0) return;

    idsToAdd.forEach(id => memoryCompletedOps.add(id));

    if (typeof window !== 'undefined' && window.localStorage) {
        try {
            const current = Array.from(getCompletedOperations());
            for (const id of idsToAdd) {
                if (!current.includes(id)) current.push(id);
            }
            const trimmed = current.slice(-MAX_COMPLETED_OPS);
            localStorage.setItem(COMPLETED_OPS_STORAGE_KEY, JSON.stringify(trimmed));
        } catch {}
    }
}

export function isOperationCompleted(opId?: string | null, offlineId?: string | null): boolean {
    const completed = getCompletedOperations();
    if (opId && completed.has(opId)) return true;
    if (offlineId && completed.has(offlineId)) return true;
    return false;
}

/**
 * LocalStorage Fallback functions
 */
function getLocalStorageQueue(): OfflineSale[] {
    try {
        const stored = localStorage.getItem('gtr_offline_sales_queue');
        return stored ? JSON.parse(stored) : [];
    } catch (e) {
        console.warn('LocalStorage fallback failed:', e);
        return memoryQueue;
    }
}

function saveLocalStorageQueue(queue: OfflineSale[]): void {
    try {
        if (queue.length === 0) {
            localStorage.removeItem('gtr_offline_sales_queue');
        } else {
            localStorage.setItem('gtr_offline_sales_queue', JSON.stringify(queue));
        }
        memoryQueue = queue;
    } catch (e) {
        console.warn('Saving to LocalStorage failed:', e);
        memoryQueue = queue;
    }
}

/**
 * Offline mode permanently disabled (100% Online Atomic Cloud Architecture).
 */
export async function saveOfflineSale(_salePayload: any, _clientName?: string, _clientPhone?: string): Promise<OfflineSale> {
    throw new Error("Modo offline deshabilitado: se requiere conexión activa en línea con Cloud Firestore.");
}

/**
 * Retrieves offline sales: always purges any legacy queue remnants and returns [].
 */
export async function getOfflineSales(): Promise<OfflineSale[]> {
    memoryQueue = [];
    if (typeof window !== 'undefined' && window.localStorage) {
        try { localStorage.removeItem('gtr_offline_sales_queue'); } catch {}
    }
    withTimeout((async () => {
        try {
            const db = await openDB();
            if (db.objectStoreNames.contains(STORE_NAME)) {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).clear();
                await new Promise<void>((res) => {
                    tx.oncomplete = () => { try { db.close(); } catch {} res(); };
                    tx.onerror = () => { try { db.close(); } catch {} res(); };
                });
            } else {
                db.close();
            }
        } catch {}
    })(), 250).catch(() => {});
    return [];
}

/**
 * Deletes a sale from ALL offline queues (IndexedDB, LocalStorage, and memory) and records it in completed operations so it can never resurrect
 */
export async function deleteOfflineSale(id: string, clientOperationId?: string): Promise<void> {
    let resolvedOpId = clientOperationId;
    try {
        const lsQueue = getLocalStorageQueue();
        const foundInLs = lsQueue.find(item => item.id === id);
        if (!resolvedOpId && foundInLs) {
            resolvedOpId = foundInLs.salePayload?.clientOperationId || foundInLs.salePayload?.client_operation_id;
        }
        saveLocalStorageQueue([]);
    } catch {}
    markOperationCompleted(resolvedOpId, id);
    safeDispatchEvent('offline_queue_changed', { detail: { action: 'delete_sale', id } });
}

/**
 * Checks if there are pending offline sales in queue (always false in 100% Online mode)
 */
export async function hasOfflineSales(): Promise<boolean> {
    return false;
}

/**
 * LocalStorage Fallback functions for actions
 */
function getLocalStorageActionsQueue(): OfflineAction[] {
    try {
        const stored = localStorage.getItem('gtr_offline_actions_queue');
        return stored ? JSON.parse(stored) : [];
    } catch (e) {
        console.warn('LocalStorage fallback failed for actions:', e);
        return memoryActionsQueue;
    }
}

function saveLocalStorageActionsQueue(queue: OfflineAction[]): void {
    try {
        if (queue.length === 0) {
            localStorage.removeItem('gtr_offline_actions_queue');
        } else {
            localStorage.setItem('gtr_offline_actions_queue', JSON.stringify(queue));
        }
        memoryActionsQueue = queue;
    } catch (e) {
        console.warn('Saving actions to LocalStorage failed:', e);
        memoryActionsQueue = queue;
    }
}

/**
 * Offline mode permanently disabled (100% Online Atomic Cloud Architecture).
 */
export async function saveOfflineAction(
    _type: string, 
    _url: string, 
    _method: 'POST' | 'PUT' | 'DELETE' | 'PATCH', 
    _payload: any, 
    _metadata?: any
): Promise<OfflineAction> {
    throw new Error("Modo offline deshabilitado: se requiere conexión activa en línea con Cloud Firestore.");
}

/**
 * Retrieves offline actions: always purges any legacy queue remnants and returns [].
 */
export async function getOfflineActions(): Promise<OfflineAction[]> {
    memoryActionsQueue = [];
    if (typeof window !== 'undefined' && window.localStorage) {
        try { localStorage.removeItem('gtr_offline_actions_queue'); } catch {}
    }
    withTimeout((async () => {
        try {
            const db = await openDB();
            if (db.objectStoreNames.contains(ACTIONS_STORE_NAME)) {
                const tx = db.transaction(ACTIONS_STORE_NAME, 'readwrite');
                tx.objectStore(ACTIONS_STORE_NAME).clear();
                await new Promise<void>((res) => {
                    tx.oncomplete = () => { try { db.close(); } catch {} res(); };
                    tx.onerror = () => { try { db.close(); } catch {} res(); };
                });
            } else {
                db.close();
            }
        } catch {}
    })(), 250).catch(() => {});
    return [];
}

/**
 * Deletes an action from ALL offline action queues (IndexedDB, LocalStorage, and memory)
 */
export async function deleteOfflineAction(id: string): Promise<void> {
    markOperationCompleted(id, id);
    try { saveLocalStorageActionsQueue([]); } catch {}
    safeDispatchEvent('offline_queue_changed', { detail: { action: 'delete_action', id } });
}

/**
 * Checks if there are pending offline actions in queue (always false in 100% Online mode)
 */
export async function hasOfflineActions(): Promise<boolean> {
    return false;
}

export interface OfflineStats {
    salesCount: number;
    actionsCount: number;
    totalAmountBob: number;
    totalAmountUsd: number;
    oldestPendingDate: string | null;
}

/**
 * Computes live statistics for all items waiting in offline queues
 */
export async function getOfflineStats(): Promise<OfflineStats> {
    const [sales, actions] = await Promise.all([
        getOfflineSales(),
        getOfflineActions()
    ]);

    let totalBob = 0;
    let totalUsd = 0;
    let oldestDate: string | null = null;

    for (const sale of sales) {
        const payload = sale.salePayload || {};
        const currency = payload.currency || 'BOB';
        const total = Number(payload.total) || 0;

        if (currency === 'USD') {
            totalUsd += total;
        } else {
            totalBob += total;
        }

        if (sale.createdAt) {
            if (!oldestDate || new Date(sale.createdAt) < new Date(oldestDate)) {
                oldestDate = sale.createdAt;
            }
        }
    }

    for (const action of actions) {
        if (action.createdAt) {
            if (!oldestDate || new Date(action.createdAt) < new Date(oldestDate)) {
                oldestDate = action.createdAt;
            }
        }
    }

    return {
        salesCount: sales.length,
        actionsCount: actions.length,
        totalAmountBob: totalBob,
        totalAmountUsd: totalUsd,
        oldestPendingDate: oldestDate
    };
}

/**
 * Generates a full emergency export JSON payload containing all offline records
 */
export async function exportOfflineBackupJSON(): Promise<string> {
    const [sales, actions] = await Promise.all([
        getOfflineSales(),
        getOfflineActions()
    ]);

    const backup = {
        format: 'GTR_POS_OFFLINE_BACKUP_v2',
        generatedAt: new Date().toISOString(),
        deviceInfo: {
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
            platform: typeof navigator !== 'undefined' ? navigator.platform : ''
        },
        summary: {
            salesCount: sales.length,
            actionsCount: actions.length
        },
        offlineSales: sales,
        offlineActions: actions
    };

    return JSON.stringify(backup, null, 2);
}

/**
 * Triggers a direct browser download of the emergency offline backup file
 */
export async function downloadOfflineBackupFile(): Promise<void> {
    const jsonStr = await exportOfflineBackupJSON();
    const now = new Date();
    const dateStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `GTR_POS_Respaldo_Offline_${dateStr}.json`;

    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

/**
 * Persists generic app state (products, clients, settings, departments, cart) into IndexedDB
 */
export async function cacheAppState(key: string, data: any): Promise<void> {
    if (data === undefined || data === null) return;
    try {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(STATE_CACHE_STORE, 'readwrite');
            const store = transaction.objectStore(STATE_CACHE_STORE);
            const record = { key, data, updatedAt: new Date().toISOString() };
            const request = store.put(record);

            request.onsuccess = () => {
                db.close();
                resolve();
            };

            request.onerror = () => {
                db.close();
                reject(request.error || new Error('Failed to cache state in IndexedDB'));
            };
        });
    } catch (err) {
        console.warn(`[IndexedDB Cache] Failed to put key "${key}", falling back to LocalStorage:`, err);
        try {
            localStorage.setItem(`idxdb_fallback_${key}`, JSON.stringify(data));
        } catch (lsErr) {
            memoryStateCache[key] = data;
        }
    }
}

/**
 * Retrieves cached app state from IndexedDB
 */
export async function getCachedAppState<T>(key: string): Promise<T | null> {
    try {
        const db = await openDB();
        return new Promise((resolve) => {
            const transaction = db.transaction(STATE_CACHE_STORE, 'readonly');
            const store = transaction.objectStore(STATE_CACHE_STORE);
            const request = store.get(key);

            request.onsuccess = () => {
                db.close();
                if (request.result && request.result.data !== undefined) {
                    resolve(request.result.data as T);
                } else {
                    // Try LocalStorage fallback
                    const fallback = localStorage.getItem(`idxdb_fallback_${key}`);
                    if (fallback) {
                        try {
                            resolve(JSON.parse(fallback));
                        } catch {
                            resolve(null);
                        }
                    } else {
                        resolve(memoryStateCache[key] ?? null);
                    }
                }
            };

            request.onerror = () => {
                db.close();
                const fallback = localStorage.getItem(`idxdb_fallback_${key}`);
                if (fallback) {
                    try { resolve(JSON.parse(fallback)); } catch { resolve(null); }
                } else {
                    resolve(memoryStateCache[key] ?? null);
                }
            };
        });
    } catch (err) {
        console.warn(`[IndexedDB Cache] IndexedDB open error for "${key}", using fallback:`, err);
        const fallback = localStorage.getItem(`idxdb_fallback_${key}`);
        if (fallback) {
            try { return JSON.parse(fallback); } catch { return null; }
        }
        return memoryStateCache[key] ?? null;
    }
}

/**
 * Clears cached app state from IndexedDB
 */
export async function clearCachedAppState(key: string): Promise<void> {
    try {
        const db = await openDB();
        return new Promise((resolve) => {
            const transaction = db.transaction(STATE_CACHE_STORE, 'readwrite');
            const store = transaction.objectStore(STATE_CACHE_STORE);
            const request = store.delete(key);

            request.onsuccess = () => { db.close(); resolve(); };
            request.onerror = () => { db.close(); resolve(); };
        });
    } catch (err) {
        localStorage.removeItem(`idxdb_fallback_${key}`);
        delete memoryStateCache[key];
    }
}

/**
 * Purges ALL offline queues, offline sales, offline actions, and cached app state from IndexedDB and LocalStorage
 */
export async function clearAllOfflineStorage(): Promise<void> {
    memoryQueue = [];
    memoryActionsQueue = [];
    Object.keys(memoryStateCache).forEach(k => delete memoryStateCache[k]);

    try {
        localStorage.clear();
    } catch (e) {}

    try {
        const db = await openDB();
        const stores = [STORE_NAME, ACTIONS_STORE_NAME, STATE_CACHE_STORE];
        const tx = db.transaction(stores, 'readwrite');
        stores.forEach(s => {
            try { tx.objectStore(s).clear(); } catch (e) {}
        });
        await new Promise<void>((res) => {
            tx.oncomplete = () => { db.close(); res(); };
            tx.onerror = () => { db.close(); res(); };
        });
    } catch (e) {
        console.warn("Failed to clear IndexedDB stores:", e);
    }
}

/**
 * Automatically purges stale offline sales queues, offline action queues, and cached catalogs
 * (without logging out the user) so mobile devices reconnecting after days or weeks can never
 * overwrite or corrupt the main production database.
 */
export async function purgeStaleOfflineQueuesAndCaches(): Promise<void> {
    memoryQueue = [];
    memoryActionsQueue = [];
    Object.keys(memoryStateCache).forEach(k => delete memoryStateCache[k]);

    if (typeof window !== 'undefined' && window.localStorage) {
        const keysToPurge = [
            'gtr_offline_sales_queue',
            'gtr_offline_actions_queue',
            'cached_products',
            'cached_clients',
            'cached_departments',
            'idxdb_fallback_cached_products',
            'idxdb_fallback_cached_clients',
            'idxdb_fallback_cached_departments'
        ];
        for (const k of keysToPurge) {
            try {
                localStorage.removeItem(k);
            } catch {}
        }
    }

    await withTimeout((async () => {
        try {
            const db = await openDB();
            const stores = [STORE_NAME, ACTIONS_STORE_NAME, STATE_CACHE_STORE].filter(s => db.objectStoreNames.contains(s));
            if (stores.length > 0) {
                const tx = db.transaction(stores, 'readwrite');
                for (const s of stores) {
                    try {
                        tx.objectStore(s).clear();
                    } catch {}
                }
                await new Promise<void>((res) => {
                    tx.oncomplete = () => { try { db.close(); } catch {} res(); };
                    tx.onerror = () => { try { db.close(); } catch {} res(); };
                    tx.onabort = () => { try { db.close(); } catch {} res(); };
                });
            } else {
                db.close();
            }
        } catch {}
    })(), 350);

    safeDispatchEvent('offline_queue_changed', { detail: { action: 'purged_all' } });
}

/**
 * Returns the current calendar date in Bolivia (America/La_Paz) in YYYY-MM-DD format.
 */
export function getBoliviaDateString(): string {
    try {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/La_Paz',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());
    } catch {
        const now = new Date(Date.now() - 4 * 3600 * 1000);
        return now.toISOString().slice(0, 10);
    }
}

/**
 * Performs a 100% deep wipe of all local device data (localStorage, sessionStorage,
 * IndexedDB databases, localForage, and window.caches) when a new calendar day starts
 * or right before logging in, preserving only version acknowledgement & visual theme keys
 * so the device starts completely clean without any stale records.
 * Strictly time-bounded (<= 400ms) so mobile IndexedDB locks never stall page load.
 */
export async function performDailyDeepDeviceWipe(preserveAuth = false): Promise<void> {
    memoryQueue = [];
    memoryActionsQueue = [];
    Object.keys(memoryStateCache).forEach(k => delete memoryStateCache[k]);

    if (typeof window !== 'undefined' && window.localStorage) {
        try {
            const keysToKeep = [
                'pwa_acknowledged_server_version',
                'pwa_app_version',
                'pwa_build_timestamp',
                'last_auto_version_reload',
                'auto_version_reload_count',
                'last_logged_username',
                'darkMode',
                'theme',
                'rgb_theme_settings',
                'gtr_sandbox_mode',
                'kioskMode'
            ];
            if (preserveAuth) {
                keysToKeep.push('user', 'auth_token', 'gtr_session_date');
            }
            const preserved: Record<string, string> = {};
            for (const key of keysToKeep) {
                const val = localStorage.getItem(key);
                if (val !== null) preserved[key] = val;
            }
            localStorage.clear();
            for (const [k, v] of Object.entries(preserved)) {
                localStorage.setItem(k, v);
            }
        } catch {}
    }

    if (typeof window !== 'undefined' && window.sessionStorage) {
        try {
            const lastErr = sessionStorage.getItem('gtr_login_last_error');
            sessionStorage.clear();
            if (lastErr) sessionStorage.setItem('gtr_login_last_error', lastErr);
        } catch {}
    }

    // Close any open IndexedDB handle first so deleteDatabase/clear never triggers onblocked
    if (activeDbInstance) {
        try {
            activeDbInstance.close();
        } catch {}
        activeDbInstance = null;
    }

    // Run Cache Storage and IndexedDB purges in parallel with a strict 400ms ceiling
    await withTimeout(
        Promise.allSettled([
            (async () => {
                if (typeof window !== 'undefined' && 'caches' in window && window.caches) {
                    const cacheNames = await window.caches.keys();
                    await Promise.all(cacheNames.map(name => window.caches.delete(name)));
                }
            })(),
            (async () => {
                try {
                    const db = await openDB();
                    const stores = [STORE_NAME, ACTIONS_STORE_NAME, STATE_CACHE_STORE].filter(s => db.objectStoreNames.contains(s));
                    if (stores.length > 0) {
                        const tx = db.transaction(stores, 'readwrite');
                        for (const s of stores) {
                            try { tx.objectStore(s).clear(); } catch {}
                        }
                        await new Promise<void>((res) => {
                            tx.oncomplete = () => { try { db.close(); } catch {} res(); };
                            tx.onerror = () => { try { db.close(); } catch {} res(); };
                            tx.onabort = () => { try { db.close(); } catch {} res(); };
                        });
                    } else {
                        db.close();
                    }
                } catch {}
            })(),
            new Promise<void>((resolve) => {
                if (typeof window !== 'undefined' && 'indexedDB' in window && window.indexedDB) {
                    try {
                        const delReq = window.indexedDB.deleteDatabase('GTR_POS_APP');
                        delReq.onsuccess = () => resolve();
                        delReq.onerror = () => resolve();
                        delReq.onblocked = () => resolve();
                    } catch {
                        resolve();
                    }
                } else {
                    resolve();
                }
            })
        ]),
        400
    );
}


