import { initializeApp, getApps, getApp } from 'firebase/app';

let quotaExceeded = false;
let quotaExceededTime = 0;
export function checkQuota(): boolean {
  if (quotaExceeded) {
    if (Date.now() - quotaExceededTime > 1000 * 60 * 60) {
      quotaExceeded = false;
      return false;
    }
    return true;
  }
  return false;
}

function handleSyncError(err: any, msg: string) {
  const errMsg = err?.message || String(err);
  const lower = errMsg.toLowerCase();
  if (lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('429')) {
    if (!quotaExceeded) {
      console.warn("[Sync] Firestore quota limit reached. Operating in standalone offline mode.");
      quotaExceeded = true;
      quotaExceededTime = Date.now();
    }
  } else if (!lower.includes('offline') && !lower.includes('network') && !lower.includes('unavailable') && !lower.includes('auth')) {
    console.warn(`${msg} ${errMsg}`);
  }
}

import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword } from 'firebase/auth';
import { 
  getFirestore, 
  collection, 
  doc, 
  getDoc, 
  setDoc, 
  getDocs, 
  writeBatch, 
  query, 
  limit,
  orderBy
} from 'firebase/firestore';
import { db, isCurrentContextSandbox, dbAsyncLocalStorage, getActiveDbPath, ensureSafeAutoincrementSequence, getBoliviaISOString } from './database.ts';

export function getCollectionName(tableName: string): string {
  if (isCurrentContextSandbox()) {
    return `sandbox_${tableName}`;
  }
  return tableName;
}

export function assertEnvironmentDatabaseIsolation(expectedSandbox: boolean, targetCollection: string): void {
  const activeDbFile = path.basename(getActiveDbPath());
  const isCollectionSandbox = targetCollection.startsWith('sandbox_');
  if (expectedSandbox) {
    if (activeDbFile !== 'gtr_pos_sandbox.db' || !isCollectionSandbox) {
      throw new Error(`[Firewall Isolation Error] Sandbox operation attempted to access production resource (DB: ${activeDbFile}, Collection: ${targetCollection})`);
    }
  } else {
    if (activeDbFile !== 'gtr_pos.db' || isCollectionSandbox) {
      throw new Error(`[Firewall Isolation Error] Production operation attempted to access sandbox resource (DB: ${activeDbFile}, Collection: ${targetCollection})`);
    }
  }
}
import { 
  validateFirestoreWriteOperation, 
  validateRemoteFirestoreDocument,
  confirmFirestoreWriteInLedger,
  markFirestoreWriteRolledBackInLedger,
  SYSTEM_SYNC_USER,
  type UserContext 
} from './firestoreIntegrityMiddleware.ts';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Load Firebase app configuration searching multiple potential locations
let firebaseConfig: any = {};
const configLocations = [
  path.resolve(process.cwd(), 'firebase-applet-config.json'),
  path.resolve(process.cwd(), '..', 'firebase-applet-config.json')
];

for (const loc of configLocations) {
  try {
    if (fs.existsSync(loc)) {
      firebaseConfig = JSON.parse(fs.readFileSync(loc, 'utf8'));
      break;
    }
  } catch (e: any) {
    console.warn(`[Firebase] Could not read config at ${loc}:`, e.message);
  }
}

// Initialize Client-Side Firebase SDK on Node.js server side
let app: any = null;
try {
  if (firebaseConfig.projectId) {
    if (getApps().length) {
      app = getApp();
    } else {
      app = initializeApp({
        apiKey: firebaseConfig.apiKey,
        authDomain: firebaseConfig.authDomain,
        projectId: firebaseConfig.projectId,
        storageBucket: firebaseConfig.storageBucket,
        messagingSenderId: firebaseConfig.messagingSenderId,
        appId: firebaseConfig.appId
      });
      console.log("[Firebase] SDK initialized with Project ID:", firebaseConfig.projectId);
    }
  }
} catch (e: any) {
  console.warn("[Firebase] SDK initialization deferred:", e.message);
}

let firestoreInstance: any = null;
try {
  firestoreInstance = app
    ? (firebaseConfig.firestoreDatabaseId 
        ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
        : getFirestore(app))
    : null;
} catch (e: any) {
  console.warn("[Firestore] Instance deferred:", e.message);
}

export const firestore = firestoreInstance;

let authDisabledUntil = 0;
let authAuthenticated = false;
let authPromise: Promise<void> | null = null;
let lastCloudCommitLatencyMs: number | null = null;
let lastCloudCommitAt: string | null = null;
let lastCloudError: string | null = null;
let sandboxSimulatedCloudFailureCount = 0;

export function setSandboxCloudFailureForTest(count: number) {
  sandboxSimulatedCloudFailureCount = Math.max(0, Math.floor(Number(count) || 0));
}

export function getCloudConnectionStatus() {
  return {
    firestoreInitialized: Boolean(app && firestore),
    authAuthenticated,
    quotaExceeded: checkQuota(),
    cloudConnected: Boolean(app && firestore && !checkQuota() && Date.now() >= authDisabledUntil),
    lastCloudLatencyMs: lastCloudCommitLatencyMs,
    lastCloudCommitAt,
    lastCloudError
  };
}

export async function ensureServerAuth(forceRetry: boolean = false) {
  if (!app || !firestore) return;
  if (authAuthenticated) return;
  if (forceRetry) {
    authDisabledUntil = 0;
  } else if (Date.now() < authDisabledUntil) {
    return;
  }

  const envEmail = String(process.env.FIREBASE_SYNC_EMAIL || '').trim();
  const envPassword = String(process.env.FIREBASE_SYNC_PASSWORD || '').trim();
  const defaultKey = 'GtrSync_' + crypto.createHash('sha256').update(String(firebaseConfig.appId || '') + ':gtrpos_sync_channel').digest('hex').slice(0, 24) + '!';
  const email = envEmail || 'server-sync@gtrpos.com';
  const password = envPassword || defaultKey;

  if (!authPromise) {
    authPromise = (async () => {
      const authTimeout = new Promise<void>((resolve) => setTimeout(resolve, 4000));
      const authTask = (async () => {
        try {
          const auth = getAuth(app);
          await signInWithEmailAndPassword(auth, email, password);
          authAuthenticated = true;
          lastCloudError = null;
        } catch (err: any) {
          const code = String(err?.code || '');
          if (!envEmail && (code === 'auth/user-not-found' || code === 'auth/invalid-credential')) {
            try {
              const auth = getAuth(app);
              await createUserWithEmailAndPassword(auth, email, password);
              authAuthenticated = true;
              lastCloudError = null;
              return;
            } catch (_) {}
          }
          lastCloudError = err?.message || code || 'auth_failed';
          // Short cooldown for transient network failures so recovery is immediate when internet returns
          const isNetwork = code.includes('network') || code.includes('timeout') || code.includes('unavailable');
          authDisabledUntil = Date.now() + (isNetwork ? 3000 : 60 * 1000);
        }
      })();
      await Promise.race([authTask, authTimeout]);
    })().finally(() => {
      authPromise = null;
    });
  }
  return authPromise;
}

export async function ensureCloudReadyForAtomicWrite(): Promise<void> {
  if (!app || !firestore) {
    const err: any = new Error('Sin conexión con Google Cloud Firestore. Operación bloqueada hasta restablecer el enlace en la nube.');
    err.statusCode = 503;
    throw err;
  }
  if (checkQuota()) {
    const err: any = new Error('Cuota de Cloud Firestore excedida temporalmente. Operación bloqueada para evitar desincronización.');
    err.statusCode = 503;
    throw err;
  }
  await ensureServerAuth(true);
  if (!authAuthenticated) {
    const err: any = new Error('Sin conexión activa autenticada con Google Cloud Firestore. Verifica tu internet e intenta nuevamente.');
    err.statusCode = 503;
    throw err;
  }
}

export const SYNC_TABLES = [
  'settings',
  'users',
  'products',
  'clients',
  'sales',
  'sale_items',
  'shifts',
  'exchange_rate_audit',
  'caja_cierres',
  'departments',
  'stock_arrivals',
  'pending_sales',
  'pending_sale_items',
  'accounts_receivable',
  'credit_payments',
  'pending_sale_payments',
  'cash_accounts',
  'cash_movements',
  'cash_settlements',
  'inventory_audit_logs',
  'system_audit_logs',
  'inventory_counts',
  'inventory_count_items',
  'sale_returns',
  'offline_pending_sales',
  'firestore_transaction_ledger'
];

export const SENSITIVE_SETTINGS_KEYS = new Set(['jwt_secret']);

const pullStateByEnv: Record<'prod' | 'sandbox', { inProgress: boolean; lastTimestamp: number }> = {
  prod: { inProgress: false, lastTimestamp: 0 },
  sandbox: { inProgress: false, lastTimestamp: 0 }
};
const PULL_COOLDOWN_MS = 10000; // 10 seconds rate limit for background pulls

let isCloudHydrated = false;
let initialCloudHydrationPromise: Promise<void> | null = null;

export function isServerCloudHydrated(): boolean {
  return isCloudHydrated || isCurrentContextSandbox();
}

function parseNormalizedTimestampMs(raw: any): number {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  // SQLite CURRENT_TIMESTAMP format 'YYYY-MM-DD HH:MM:SS' has no timezone and is stored in UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
    const ms = new Date(s.replace(' ', 'T') + 'Z').getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const ms = new Date(s).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export async function ensureCloudHydrated(timeoutMs: number = 6000): Promise<void> {
  if (isCloudHydrated || isCurrentContextSandbox() || !firestore || checkQuota()) {
    return;
  }
  let hasLocalData = false;
  try {
    const prodCount = (db.prepare("SELECT COUNT(*) as count FROM products").get() as any)?.count || 0;
    const salesCount = (db.prepare("SELECT COUNT(*) as count FROM sales").get() as any)?.count || 0;
    hasLocalData = prodCount > 0 || salesCount > 0;
  } catch (_) {}
  if (!initialCloudHydrationPromise) {
    // Empty local DB -> full initial hydrate (forceOverwrite = true).
    // Pre-populated local DB -> non-destructive merge pull (forceOverwrite = false) so newer Cloud
    // sales, stock arrivals, audit logs, and product stock from other instances are always synced on boot.
    initialCloudHydrationPromise = pullFirestoreToLocal(!hasLocalData).finally(() => {
      isCloudHydrated = true;
    });
  }
  const timeoutGuard = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
  await Promise.race([initialCloudHydrationPromise, timeoutGuard]);
}

const USERS_SYNC_COOLDOWN_MS = 10000;
const usersSyncStateByEnv: Record<'prod' | 'sandbox', { lastTimestamp: number; inFlight: Promise<{ synced: boolean; count: number }> | null }> = {
  prod: { lastTimestamp: 0, inFlight: null },
  sandbox: { lastTimestamp: 0, inFlight: null }
};

/**
 * Lightweight, quota-efficient sync strictly for the `users` table (credentials, roles, permissions).
 * Never reads or modifies products, stock, sales, or cash tables.
 */
export async function syncUsersFromFirestore(options?: { force?: boolean; timeoutMs?: number }): Promise<{ synced: boolean; count: number }> {
  const force = Boolean(options?.force);
  const timeoutMs = Math.max(1000, Number(options?.timeoutMs) || 5000);
  const isSandboxCtx = isCurrentContextSandbox();
  const envKey: 'prod' | 'sandbox' = isSandboxCtx ? 'sandbox' : 'prod';

  if (!firestore || checkQuota()) {
    return { synced: false, count: 0 };
  }

  const state = usersSyncStateByEnv[envKey];
  if (state.inFlight) {
    return state.inFlight;
  }

  if (!force && Date.now() - state.lastTimestamp < USERS_SYNC_COOLDOWN_MS) {
    return { synced: false, count: 0 };
  }

  const runSync = (async (): Promise<{ synced: boolean; count: number }> => {
    try {
      const targetCollection = getCollectionName('users');
      assertEnvironmentDatabaseIsolation(isSandboxCtx, targetCollection);
      await ensureServerAuth(force);
      if (!authAuthenticated) {
        return { synced: false, count: 0 };
      }

      const fetchTask = getDocs(query(collection(firestore, targetCollection), limit(100)));
      const timeoutTask = new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs));
      const snapshot = await Promise.race([fetchTask, timeoutTask]);
      if (!snapshot || snapshot.empty) {
        state.lastTimestamp = Date.now();
        return { synced: false, count: 0 };
      }

      let allowedColumns = new Set<string>();
      try {
        const info = db.pragma('table_info(users)') as any[];
        allowedColumns = new Set(info.map((col) => String(col.name)));
      } catch {
        allowedColumns = new Set(['id', 'username', 'password', 'role', 'permissions', 'email']);
      }

      let deletedIdsSet = new Set<string>();
      try {
        const deletedRows = db.prepare("SELECT record_id FROM deleted_records WHERE table_name = 'users'").all() as any[];
        deletedIdsSet = new Set(deletedRows.map((r) => String(r.record_id)));
      } catch (_) {}

      let syncedCount = 0;

      const upsertTx = db.transaction(() => {
        for (const docSnap of snapshot.docs) {
          const rawData = docSnap.data();
          if (!rawData || typeof rawData !== 'object') continue;
          const docId = String(rawData.id !== undefined ? rawData.id : docSnap.id);
          if (deletedIdsSet.has(docId)) continue;
          if (!validateRemoteFirestoreDocument('users', rawData, docId)) continue;

          const cleanUsername = typeof rawData.username === 'string' ? rawData.username.trim() : '';
          const cleanPassword = typeof rawData.password === 'string' ? rawData.password.trim() : '';
          if (!cleanUsername || !cleanPassword) continue;

          const data: Record<string, any> = {};
          for (const [k, v] of Object.entries(rawData)) {
            if (!allowedColumns.has(k) || v === undefined) continue;
            if (k === 'permissions' && v !== null && typeof v === 'object') {
              data[k] = JSON.stringify(v);
            } else {
              data[k] = v;
            }
          }
          if (data.id === undefined && /^\d+$/.test(docId)) {
            data.id = Number(docId);
          }
          data.username = cleanUsername;
          data.password = cleanPassword;

          const keys = Object.keys(data);
          if (keys.length === 0) continue;

          const existingById = data.id !== undefined
            ? (db.prepare('SELECT id FROM users WHERE id = ?').get(data.id) as any)
            : null;

          if (existingById) {
            const updateKeys = keys.filter((k) => k !== 'id');
            if (updateKeys.length > 0) {
              const setSql = updateKeys.map((k) => `"${k}" = ?`).join(', ');
              db.prepare(`UPDATE users SET ${setSql} WHERE id = ?`).run(...updateKeys.map((k) => data[k]), data.id);
              syncedCount++;
            }
          } else {
            const existingByName = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(cleanUsername) as any;
            if (existingByName) {
              const updateKeys = keys.filter((k) => k !== 'id');
              if (updateKeys.length > 0) {
                const setSql = updateKeys.map((k) => `"${k}" = ?`).join(', ');
                db.prepare(`UPDATE users SET ${setSql} WHERE id = ?`).run(...updateKeys.map((k) => data[k]), existingByName.id);
                syncedCount++;
              }
            } else {
              const colsSql = keys.map((k) => `"${k}"`).join(', ');
              const phSql = keys.map(() => '?').join(', ');
              db.prepare(`INSERT INTO users (${colsSql}) VALUES (${phSql})`).run(...keys.map((k) => data[k]));
              syncedCount++;
            }
          }

          try {
            const pulledDigest = computeCanonicalRecordDigest('users', data);
            lastSyncedDigestCache.set(`${targetCollection}:${docId}`, pulledDigest);
          } catch (_) {}
        }
      });

      upsertTx();
      state.lastTimestamp = Date.now();
      return { synced: syncedCount > 0, count: syncedCount };
    } catch (err: any) {
      handleSyncError(err, '[Sync Users]:');
      state.lastTimestamp = Date.now();
      return { synced: false, count: 0 };
    } finally {
      state.inFlight = null;
    }
  })();

  state.inFlight = runSync;
  return runSync;
}

/**
 * Lightweight, strictly monotonic pre-mutation refresh for specific products from Cloud Firestore.
 * Prevents multi-instance stale-stock overwrites by pulling ONLY the targeted product docs and
 * updating local SQLite ONLY when Cloud Firestore has a strictly newer `updated_at` timestamp
 * and valid non-negative stock. Never downgrades or zeroes newer local mutations.
 */
export async function syncSpecificProductsFromCloud(productIds: number[]): Promise<void> {
  if (!firestore || checkQuota() || !Array.isArray(productIds) || productIds.length === 0) {
    return;
  }
  const uniqueIds = Array.from(
    new Set(productIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))
  ).slice(0, 50);
  if (uniqueIds.length === 0) {
    return;
  }

  const isSandboxCtx = isCurrentContextSandbox();
  try {
    const targetCollection = getCollectionName('products');
    assertEnvironmentDatabaseIsolation(isSandboxCtx, targetCollection);
    await ensureServerAuth();
    if (!authAuthenticated) {
      return;
    }

    const fetchAll = Promise.all(
      uniqueIds.map(async (pid) => {
        try {
          const snap = await getDoc(doc(firestore, targetCollection, String(pid)));
          return snap.exists() ? { pid, data: snap.data() } : null;
        } catch {
          return null;
        }
      })
    );
    const timeoutGuard = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500));
    const results = await Promise.race([fetchAll, timeoutGuard]);
    if (!results) return;

    const validResults = results.filter((r): r is { pid: number; data: any } => Boolean(r && r.data));
    if (validResults.length === 0) return;

    let deletedIdsSet = new Set<string>();
    try {
      const deletedRows = db.prepare("SELECT record_id FROM deleted_records WHERE table_name = 'products'").all() as any[];
      deletedIdsSet = new Set(deletedRows.map((r) => String(r.record_id)));
    } catch (_) {}

    const syncTx = db.transaction(() => {
      for (const { pid, data } of validResults) {
        if (deletedIdsSet.has(String(pid))) continue;
        if (!validateRemoteFirestoreDocument('products', data, String(pid))) continue;

        const remoteStock = Number(data.stock);
        if (!Number.isFinite(remoteStock) || remoteStock < 0) continue;

        const remoteUpdatedMs = parseNormalizedTimestampMs(data.updated_at);
        if (remoteUpdatedMs <= 0) continue;

        const localProd = db.prepare('SELECT id, name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image, updated_at FROM products WHERE id = ?').get(pid) as any;
        if (!localProd) continue;

        const localUpdatedMs = parseNormalizedTimestampMs(localProd.updated_at);
        // Strictly monotonic: only adopt remote cloud state if remote updated_at is strictly newer than local
        if (remoteUpdatedMs > localUpdatedMs) {
          const nextName = (typeof data.name === 'string' && data.name.trim()) ? data.name : localProd.name;
          const nextCategory = (typeof data.category === 'string' && data.category.trim()) ? data.category : localProd.category;
          const nextPriceUnit = Number.isFinite(Number(data.price_unit)) && Number(data.price_unit) >= 0 ? Number(data.price_unit) : Number(localProd.price_unit ?? 0);
          const nextPriceBulk = Number.isFinite(Number(data.price_bulk)) && Number(data.price_bulk) >= 0 ? Number(data.price_bulk) : Number(localProd.price_bulk ?? 0);
          const nextPriceCost = Number.isFinite(Number(data.price_cost)) && Number(data.price_cost) >= 0 ? Number(data.price_cost) : Number(localProd.price_cost ?? 0);
          const nextAlarm = Number.isFinite(Number(data.stock_alarm)) && Number(data.stock_alarm) >= 0 ? Number(data.stock_alarm) : Number(localProd.stock_alarm ?? 5);
          const nextUpdatedAt = String(data.updated_at);

          db.prepare(
            'UPDATE products SET name = ?, category = ?, stock = ?, price_unit = ?, price_bulk = ?, price_cost = ?, stock_alarm = ?, updated_at = ? WHERE id = ?'
          ).run(nextName, nextCategory, remoteStock, nextPriceUnit, nextPriceBulk, nextPriceCost, nextAlarm, nextUpdatedAt, pid);

          try {
            const refreshedRow = db.prepare('SELECT * FROM products WHERE id = ?').get(pid) as any;
            if (refreshedRow) {
              const pulledDigest = computeCanonicalRecordDigest('products', refreshedRow);
              lastSyncedDigestCache.set(`${targetCollection}:${pid}`, pulledDigest);
            }
          } catch (_) {}
        }
      }
    });

    syncTx();
  } catch (err: any) {
    handleSyncError(err, '[Sync Specific Products]:');
  }
}

// List of tables that are append-only to avoid full collection scans & rewrites on sync
export const APPEND_ONLY_TABLES = [
  'sales',
  'sale_items',
  'shifts',
  'exchange_rate_audit',
  'caja_cierres',
  'stock_arrivals',
  'accounts_receivable',
  'credit_payments',
  'pending_sale_payments',
  'cash_settlements',
  'inventory_audit_logs',
  'system_audit_logs',
  'sale_returns',
  'firestore_transaction_ledger'
];

// In-memory cache of last successfully synchronized maximum IDs per table to prevent redundant Firestore operations
export const lastSyncedMaxIdCache: Record<string, number> = {};

// Zero-Defect Layer 2: SHA-256 Digest Cache & Sync Mutex Queue to prevent double synchronization
export const lastSyncedDigestCache = new Map<string, string>();
const VOLATILE_SYNC_META_KEYS = new Set([
  '_tx_hash',
  '_tx_timestamp',
  '_tx_user_id',
  '_tx_user_name',
  '_tx_user_role',
  '_tx_operation',
  '_syncedAt',
  '_integrity'
]);

export const syncDeduplicationStats = {
  evaluatedCount: 0,
  skippedIdenticalCount: 0,
  pushedCount: 0,
  coalescedWriteTriggers: 0
};

export function computeCanonicalRecordDigest(tableName: string, data: Record<string, any>): string {
  const canonicalObj: Record<string, any> = { __table: getCollectionName(tableName) };
  const sortedKeys = Object.keys(data || {})
    .filter(k => !VOLATILE_SYNC_META_KEYS.has(k) && data[k] !== undefined)
    .sort();
  for (const k of sortedKeys) {
    canonicalObj[k] = data[k];
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonicalObj)).digest('hex');
}

export function shouldPushRecordToCloud(
  tableName: string,
  docId: string | number,
  payload: Record<string, any>,
  markAsSynced: boolean = false
): { shouldPush: boolean; digest: string; cacheKey: string } {
  const cacheKey = `${getCollectionName(tableName)}:${String(docId)}`;
  const digest = computeCanonicalRecordDigest(tableName, payload);
  syncDeduplicationStats.evaluatedCount++;
  const existing = lastSyncedDigestCache.get(cacheKey);
  if (existing && existing === digest) {
    syncDeduplicationStats.skippedIdenticalCount++;
    return { shouldPush: false, digest, cacheKey };
  }
  if (markAsSynced) {
    lastSyncedDigestCache.set(cacheKey, digest);
    syncDeduplicationStats.pushedCount++;
  }
  return { shouldPush: true, digest, cacheKey };
}

export function getSyncDeduplicationStats() {
  return {
    ...syncDeduplicationStats,
    cachedDigestsCount: lastSyncedDigestCache.size
  };
}

const mutexByEnv: Record<'prod' | 'sandbox', Promise<any>> = {
  prod: Promise.resolve(),
  sandbox: Promise.resolve()
};

export function runWithCloudWriteLock<T>(taskFn: () => Promise<T>): Promise<T> {
  const isSandboxCtx = isCurrentContextSandbox();
  const envKey: 'prod' | 'sandbox' = isSandboxCtx ? 'sandbox' : 'prod';
  const runTask = () => dbAsyncLocalStorage.run({ isSandbox: isSandboxCtx }, taskFn);
  const next = mutexByEnv[envKey].then(runTask, runTask);
  mutexByEnv[envKey] = next.catch(() => {});
  return next;
}

export function enqueueSyncTask<T>(taskFn: () => Promise<T>): Promise<T> {
  return runWithCloudWriteLock(taskFn);
}

export interface AtomicCommitOptions {
  userContext?: UserContext;
  deleteMap?: Record<string, (string | number)[]>;
  inlineDocs?: Record<string, any[]>;
}

/**
 * Commits an entire multi-table mutation synchronously and atomically to Cloud Firestore.
 * Retries transient network errors briefly, confirms the ledger on success, and throws 503 on failure
 * so the caller deterministically rolls back SQLite with zero partial/ghost writes.
 */
export async function commitAtomicFirestoreSyncMap(
  syncMap: Record<string, (string | number)[]>,
  options: AtomicCommitOptions = {}
): Promise<{ committedOps: number; latencyMs: number }> {
  const isSandboxCtx = isCurrentContextSandbox();
  return dbAsyncLocalStorage.run({ isSandbox: isSandboxCtx }, async () => {
    await ensureCloudReadyForAtomicWrite();
    assertEnvironmentDatabaseIsolation(isSandboxCtx, getCollectionName('products'));

    const userCtx = options.userContext;
    const ops: Array<{
      type: 'set' | 'delete';
      table: string;
      colName: string;
      docId: string;
      payload?: any;
      txHash: string;
      digest?: string;
      cacheKey?: string;
    }> = [];

    // 1. Gather SQLite row upserts from syncMap
    for (const [table, rawIds] of Object.entries(syncMap || {})) {
      if (!Array.isArray(rawIds) || rawIds.length === 0) continue;
      const isSettings = table === 'settings';
      const uniqueIds = Array.from(new Set(rawIds.filter(v => v !== undefined && v !== null).map(String)));
      if (uniqueIds.length === 0) continue;

      const filteredIds = isSettings
        ? uniqueIds.filter(k => !SENSITIVE_SETTINGS_KEYS.has(k))
        : uniqueIds;
      if (filteredIds.length === 0) continue;

      const placeholders = filteredIds.map(() => '?').join(', ');
      const rows = (isSettings
        ? db.prepare(`SELECT * FROM settings WHERE key IN (${placeholders})`).all(...filteredIds)
        : db.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`).all(...filteredIds)) as any[];

      for (const row of rows) {
        const docId = isSettings ? String(row.key) : String(row.id);
        const cleanData: any = {};
        for (const [k, v] of Object.entries(row)) {
          if (v !== undefined) cleanData[k] = v;
        }
        if (isSettings && !cleanData.updated_at) {
          cleanData.updated_at = new Date().toISOString();
        }
        const validation = validateFirestoreWriteOperation(table, docId, 'CREATE', cleanData, userCtx);
        const digest = computeCanonicalRecordDigest(table, cleanData);
        ops.push({
          type: 'set',
          table,
          colName: getCollectionName(table),
          docId,
          payload: validation.enrichedPayload,
          txHash: validation.txHash,
          digest,
          cacheKey: `${getCollectionName(table)}:${docId}`
        });
      }
    }

    // 2. Gather inline docs (e.g. staged system_audit_logs)
    for (const [table, docsList] of Object.entries(options.inlineDocs || {})) {
      if (!Array.isArray(docsList) || docsList.length === 0) continue;
      for (const row of docsList) {
        if (!row) continue;
        const docId = table === 'settings' ? String(row.key) : String(row.id);
        const cleanData: any = {};
        for (const [k, v] of Object.entries(row)) {
          if (v !== undefined) cleanData[k] = v;
        }
        const validation = validateFirestoreWriteOperation(table, docId, 'CREATE', cleanData, userCtx);
        const digest = computeCanonicalRecordDigest(table, cleanData);
        ops.push({
          type: 'set',
          table,
          colName: getCollectionName(table),
          docId,
          payload: validation.enrichedPayload,
          txHash: validation.txHash,
          digest,
          cacheKey: `${getCollectionName(table)}:${docId}`
        });
      }
    }

    // 3. Gather explicit deletions
    for (const [table, rawIds] of Object.entries(options.deleteMap || {})) {
      if (!Array.isArray(rawIds) || rawIds.length === 0) continue;
      const uniqueIds = Array.from(new Set(rawIds.filter(v => v !== undefined && v !== null).map(String)));
      for (const docId of uniqueIds) {
        const validation = validateFirestoreWriteOperation(table, docId, 'DELETE', undefined, userCtx);
        ops.push({
          type: 'delete',
          table,
          colName: getCollectionName(table),
          docId,
          txHash: validation.txHash,
          cacheKey: `${getCollectionName(table)}:${docId}`
        });
      }
    }

    if (ops.length === 0) {
      return { committedOps: 0, latencyMs: 0 };
    }

    const txHashes = ops.map(o => o.txHash).filter(Boolean);
    const commitChunk = async (chunk: typeof ops) => {
      if (isSandboxCtx && sandboxSimulatedCloudFailureCount > 0) {
        sandboxSimulatedCloudFailureCount--;
        const simErr: any = new Error('[Sandbox Test Fault] Simulated Cloud Firestore network failure (unavailable).');
        simErr.code = 'unavailable';
        throw simErr;
      }
      const batch = writeBatch(firestore);
      for (const op of chunk) {
        const ref = doc(firestore, op.colName, op.docId);
        if (op.type === 'delete') {
          batch.delete(ref);
        } else {
          batch.set(ref, op.payload);
        }
      }
      await batch.commit();
    };

    const isTransientErr = (err: any): boolean => {
      const code = String(err?.code || '').toLowerCase();
      const msg = String(err?.message || '').toLowerCase();
      return (
        code.includes('unavailable') ||
        code.includes('deadline') ||
        code.includes('aborted') ||
        code.includes('internal') ||
        msg.includes('unavailable') ||
        msg.includes('network') ||
        msg.includes('timeout') ||
        msg.includes('etimedout') ||
        msg.includes('econnreset')
      );
    };

    const startMs = Date.now();
    try {
      const CHUNK_SIZE = 450;
      for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
        const chunk = ops.slice(i, i + CHUNK_SIZE);
        const delays = [300, 800];
        let attempt = 0;
        while (true) {
          try {
            await commitChunk(chunk);
            break;
          } catch (commitErr: any) {
            // Do not waste retry wait on deliberate sandbox simulation if only 1 failure was requested? Actually retrying once proves retry resilience; if sandboxSimulatedCloudFailureCount is set high (e.g. 5) retries exhaust deterministically.
            if (attempt < delays.length && isTransientErr(commitErr)) {
              await new Promise((r) => setTimeout(r, delays[attempt]));
              attempt++;
              continue;
            }
            throw commitErr;
          }
        }
      }

      const latencyMs = Date.now() - startMs;
      lastCloudCommitLatencyMs = latencyMs;
      lastCloudCommitAt = new Date().toISOString();
      lastCloudError = null;

      confirmFirestoreWriteInLedger(txHashes);
      for (const op of ops) {
        if (op.cacheKey) {
          if (op.type === 'delete') {
            lastSyncedDigestCache.delete(op.cacheKey);
          } else if (op.digest) {
            lastSyncedDigestCache.set(op.cacheKey, op.digest);
            syncDeduplicationStats.pushedCount++;
          }
        }
      }

      return { committedOps: ops.length, latencyMs };
    } catch (err: any) {
      markFirestoreWriteRolledBackInLedger(txHashes);
      lastCloudError = err?.message || String(err);
      handleSyncError(err, '[Atomic Cloud Commit Failed]');
      const cloudErr: any = new Error(
        `Sin confirmación de Google Cloud Firestore (${err?.message || 'Error de red'}). Operación revertida íntegramente.`
      );
      cloudErr.statusCode = 503;
      cloudErr.cause = err;
      throw cloudErr;
    }
  });
}

/**
 * Records a deletion in the local deleted_records tombstone table.
 */
export function recordDeletion(tableName: string, recordId: string | number) {
  try {
    const idStr = String(recordId);
    db.prepare("INSERT OR REPLACE INTO deleted_records (table_name, record_id, deleted_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))").run(tableName, idStr);
    lastSyncedDigestCache.delete(`${getCollectionName(tableName)}:${idStr}`);
  } catch (e: any) {
    console.warn(`[DeletedRecords] Warning recording deletion for ${tableName} #${recordId}:`, e.message);
  }
}

/**
 * Checks if a record was marked as deleted.
 */
export function isRecordDeleted(tableName: string, recordId: string | number): boolean {
  try {
    const row = db.prepare('SELECT 1 FROM deleted_records WHERE table_name = ? AND record_id = ?').get(tableName, String(recordId));
    return !!row;
  } catch (e: any) {
    return false;
  }
}

/**
 * Deletes document(s) directly and immediately from Firestore.
 */
export async function deleteFromFirestore(tableName: string, idOrIds: any | any[], userContext?: UserContext) {
  const isSandboxCtx = isCurrentContextSandbox();
  return dbAsyncLocalStorage.run({ isSandbox: isSandboxCtx }, async () => {
    if (!firestore || checkQuota()) {
      return;
    }
    await ensureServerAuth();

    const ids = Array.isArray(idOrIds) ? idOrIds.map(String) : [String(idOrIds)];
    if (ids.length === 0) return;

    const targetCollection = getCollectionName(tableName);
    try {
      assertEnvironmentDatabaseIsolation(isSandboxCtx, targetCollection);
      let batch = writeBatch(firestore);
      let count = 0;
      let pendingBatchHashes: string[] = [];
      for (const id of ids) {
        // Validate deletion operation and log to tamper-evident transaction ledger
        let txHash = '';
        try {
          const validation = validateFirestoreWriteOperation(tableName, id, 'DELETE', undefined, userContext);
          txHash = validation.txHash;
        } catch (valErr: any) {
          console.warn(`[Firestore Integrity Warning] Blocked delete operation on ${tableName} #${id}:`, valErr.message);
          continue;
        }

        const docRef = doc(firestore, targetCollection, String(id));
        batch.delete(docRef);
        if (txHash) pendingBatchHashes.push(txHash);
        count++;
        if (count >= 400) {
          await batch.commit();
          confirmFirestoreWriteInLedger(pendingBatchHashes);
          pendingBatchHashes = [];
          batch = writeBatch(firestore);
          count = 0;
        }
      }
      if (count > 0) {
        await batch.commit();
        confirmFirestoreWriteInLedger(pendingBatchHashes);
        pendingBatchHashes = [];
      }
      console.log(`[Sync Delete] Successfully deleted ${ids.length} document(s) from Firestore collection "${targetCollection}".`);
    } catch (err: any) {
      handleSyncError(err, `[Sync Delete Error] Could not delete from Firestore "${targetCollection}":`);
    }
  });
}

/**
 * Pushes a local SQLite table's content to Firestore.
 * Supports targeted synchronization for specific rows to optimize speed and network payload.
 */
export async function pushLocalToFirestore(tableName: string, idOrIds?: any | any[], userContext?: UserContext) {
  const isSandboxCtx = isCurrentContextSandbox();
  return dbAsyncLocalStorage.run({ isSandbox: isSandboxCtx }, async () => {
    if (!firestore || checkQuota()) {
      return;
    }
    await ensureServerAuth();

    const targetCollection = getCollectionName(tableName);
    try {
      assertEnvironmentDatabaseIsolation(isSandboxCtx, targetCollection);
      const isSettings = tableName === 'settings';
    let rows: any[] = [];
    let idList = idOrIds ? (Array.isArray(idOrIds) ? idOrIds.map(String) : [String(idOrIds)]) : null;
    if (isSettings && idList) {
      idList = idList.filter(k => !SENSITIVE_SETTINGS_KEYS.has(k));
      if (idList.length === 0) return;
    }

    // Filter out locally deleted records
    let deletedIdsSet = new Set<string>();
    try {
      const deletedRows = db.prepare("SELECT record_id FROM deleted_records WHERE table_name = ?").all(tableName) as any[];
      deletedIdsSet = new Set(deletedRows.map(r => String(r.record_id)));
    } catch (e) {}

    if (idList && idList.length > 0) {
      // Sync only specific rows to make it super fast
      if (isSettings) {
        const placeholders = idList.map(() => '?').join(', ');
        rows = db.prepare(`SELECT * FROM settings WHERE key IN (${placeholders})`).all(...idList) as any[];
        rows = rows.filter(r => !SENSITIVE_SETTINGS_KEYS.has(String(r.key)));
      } else {
        const validIds = idList.filter(id => !deletedIdsSet.has(String(id)));
        if (validIds.length === 0) {
          // If all targeted IDs are deleted, delete them from Firestore
          await deleteFromFirestore(tableName, idList, userContext);
          return;
        }
        const placeholders = validIds.map(() => '?').join(', ');
        rows = db.prepare(`SELECT * FROM ${tableName} WHERE id IN (${placeholders})`).all(...validIds) as any[];
      }
    } else {
      // Full table sync requested.
      // PILAR 1 & 4: Block full-table push of mutable catalog/drawer tables if server has not hydrated from Cloud Firestore yet
      if (!isCurrentContextSandbox() && !isCloudHydrated && !APPEND_ONLY_TABLES.includes(tableName)) {
        console.warn(`[Cloud-First Shield] Blocked bulk push of table "${tableName}" before initial Cloud Firestore hydration.`);
        return;
      }
      if (APPEND_ONLY_TABLES.includes(tableName)) {
        // 1. Obtener ID máximo local en SQLite
        let localMaxId = 0;
        try {
          const maxRow = db.prepare(`SELECT MAX(id) as maxId FROM ${tableName}`).get() as any;
          localMaxId = Number(maxRow?.maxId || 0);
        } catch (sqliteErr: any) {}

        // 2. Si localMaxId es 0, no hay datos locales, no hace falta hacer nada
        if (localMaxId === 0) {
          return;
        }

        // 3. Consultar cache local en memoria separado por entorno (prod vs sandbox). Si ya está sincronizado hasta el ID local máximo, omitir
        const cachedMax = lastSyncedMaxIdCache[targetCollection];
        if (cachedMax !== undefined && localMaxId <= cachedMax) {
          return;
        }

        // 4. Consultar ID máximo actual en Firestore
        let firestoreMaxId = 0;
        const colRef = collection(firestore, targetCollection);
        try {
          const q = query(colRef, orderBy('id', 'desc'), limit(1));
          const qSnapshot = await getDocs(q);
          if (!qSnapshot.empty) {
            const docData = qSnapshot.docs[0].data();
            if (docData && typeof docData.id === 'number') {
              firestoreMaxId = docData.id;
            }
          }
        } catch (firestoreErr: any) {
          handleSyncError(firestoreErr, `[Sync] Could not verify remote max ID for "${tableName}":`);
          firestoreMaxId = -1;
        }

        if (firestoreMaxId >= 0) {
          // S05: Detect and push any gap transactions with id <= firestoreMaxId not yet confirmed in transaction ledger
          let missedRows: any[] = [];
          try {
            missedRows = db.prepare(`
              SELECT * FROM ${tableName} 
              WHERE id <= ? 
                AND id NOT IN (
                  SELECT CAST(record_id AS INTEGER) 
                  FROM firestore_transaction_ledger 
                  WHERE table_name = ? AND status IN ('CONFIRMED_IN_CLOUD', 'VALIDATED_AND_COMMITTED')
                )
            `).all(firestoreMaxId, tableName) as any[];
          } catch (_) {
            missedRows = [];
          }

          const newRows = localMaxId > firestoreMaxId
            ? (db.prepare(`SELECT * FROM ${tableName} WHERE id > ?`).all(firestoreMaxId) as any[])
            : [];

          rows = [...missedRows, ...newRows];

          if (rows.length === 0) {
            lastSyncedMaxIdCache[targetCollection] = Math.max(localMaxId, firestoreMaxId);
            return;
          }

          let batch = writeBatch(firestore);
          let opCount = 0;
          let pendingBatchHashes: string[] = [];
          let pendingBatchDigests: Array<{ cacheKey: string; digest: string }> = [];

          for (const row of rows) {
            const docId = String(row.id);
            if (deletedIdsSet.has(docId)) continue;

            const cleanData: any = {};
            for (const [key, val] of Object.entries(row)) {
              if (val !== undefined) {
                cleanData[key] = val;
              }
            }

            const dedup = shouldPushRecordToCloud(tableName, docId, cleanData, false);
            if (!dedup.shouldPush) {
              continue;
            }

            // Strictly validate payload integrity and compute cryptographic transaction hash
            let enrichedData = cleanData;
            let txHash = '';
            try {
              const validation = validateFirestoreWriteOperation(tableName, docId, 'CREATE', cleanData, userContext);
              enrichedData = validation.enrichedPayload;
              txHash = validation.txHash;
            } catch (valErr: any) {
              console.warn(`[Firestore Anti-Ghost Violation] Blocked record on ${tableName} #${docId}:`, valErr.message);
              continue;
            }

            const docRef = doc(firestore, getCollectionName(tableName), docId);
            batch.set(docRef, enrichedData);
            if (txHash) pendingBatchHashes.push(txHash);
            pendingBatchDigests.push({ cacheKey: dedup.cacheKey, digest: dedup.digest });
            opCount++;

            if (opCount >= 400) {
              await batch.commit();
              confirmFirestoreWriteInLedger(pendingBatchHashes);
              for (const d of pendingBatchDigests) {
                lastSyncedDigestCache.set(d.cacheKey, d.digest);
                syncDeduplicationStats.pushedCount++;
              }
              pendingBatchHashes = [];
              pendingBatchDigests = [];
              batch = writeBatch(firestore);
              opCount = 0;
            }
          }

          if (opCount > 0) {
            await batch.commit();
            confirmFirestoreWriteInLedger(pendingBatchHashes);
            for (const d of pendingBatchDigests) {
              lastSyncedDigestCache.set(d.cacheKey, d.digest);
              syncDeduplicationStats.pushedCount++;
            }
            pendingBatchHashes = [];
            pendingBatchDigests = [];
          }

          lastSyncedMaxIdCache[targetCollection] = localMaxId;
          return;
        }
      }

      rows = db.prepare(`SELECT * FROM ${tableName}`).all() as any[];
      if (isSettings) {
        rows = rows.filter(r => !SENSITIVE_SETTINGS_KEYS.has(String(r.key)));
      }
      if (deletedIdsSet.size > 0 && !isSettings) {
        rows = rows.filter(r => !deletedIdsSet.has(String(r.id)));
      }
    }

    const colRef = collection(firestore, getCollectionName(tableName));

    // If this is a targeted update (idList was specified), we don't handle deletions of other rows.
    // We only upsert the specified rows. This runs in O(N) where N is the number of updated rows (usually 1 or a few).
    if (idList && idList.length > 0) {
      if (rows.length === 0) {
        console.log(`[Sync] Targeted sync requested for "${tableName}" but rows were empty locally.`);
        return;
      }
      let batch = writeBatch(firestore);
      let opCount = 0;
      let pendingBatchHashes: string[] = [];
      let pendingBatchDigests: Array<{ cacheKey: string; digest: string }> = [];

      for (const row of rows) {
        const docId = isSettings ? row.key : String(row.id);

        const cleanData: any = {};
        for (const [key, val] of Object.entries(row)) {
          if (val !== undefined) {
            cleanData[key] = val;
          }
        }

        const dedup = shouldPushRecordToCloud(tableName, docId, cleanData, false);
        if (!dedup.shouldPush) {
          continue;
        }
        if (isSettings && !cleanData.updated_at) {
          cleanData.updated_at = new Date().toISOString();
        }

        // Validate payload & compute transaction hash
        let enrichedData = cleanData;
        let txHash = '';
        try {
          const validation = validateFirestoreWriteOperation(tableName, docId, 'CREATE', cleanData, userContext);
          enrichedData = validation.enrichedPayload;
          txHash = validation.txHash;
        } catch (valErr: any) {
          console.warn(`[Firestore Anti-Ghost Violation] Blocked targeted row on ${tableName} #${docId}:`, valErr.message);
          continue;
        }

        const docRef = doc(firestore, getCollectionName(tableName), docId);
        batch.set(docRef, enrichedData);
        if (txHash) pendingBatchHashes.push(txHash);
        pendingBatchDigests.push({ cacheKey: dedup.cacheKey, digest: dedup.digest });
        opCount++;

        if (opCount >= 400) {
          await batch.commit();
          confirmFirestoreWriteInLedger(pendingBatchHashes);
          for (const d of pendingBatchDigests) {
            lastSyncedDigestCache.set(d.cacheKey, d.digest);
            syncDeduplicationStats.pushedCount++;
          }
          pendingBatchHashes = [];
          pendingBatchDigests = [];
          batch = writeBatch(firestore);
          opCount = 0;
        }
      }

      if (opCount > 0) {
        await batch.commit();
        confirmFirestoreWriteInLedger(pendingBatchHashes);
        for (const d of pendingBatchDigests) {
          lastSyncedDigestCache.set(d.cacheKey, d.digest);
          syncDeduplicationStats.pushedCount++;
        }
        pendingBatchHashes = [];
        pendingBatchDigests = [];
      }

      console.log(`[Sync] Targeted sync for table "${tableName}" (${rows.length} rows: [${idList.join(', ')}]) completed successfully.`);
      return;
    }

    // Fetch existing documents from Firestore for this collection to handle deletions
    const snapshot = await getDocs(colRef);
    
    // Set of local IDs currently in SQLite
    const localIds = new Set(rows.map(row => {
      if (tableName === 'settings') {
        return row.key;
      }
      return String(row.id);
    }));

    // ANTI-TRUNCATION PUSH SHIELD:
    // If local table has suspiciously few records (< 10) for products/sales, but remote Firestore has a healthy dataset (>= 50),
    // NEVER push and overwrite Firestore with an impoverished local dataset!
    if (tableName === 'products' && rows.length < 10) {
      try {
        if (snapshot.size >= 50) {
          console.warn(`[Anti-Truncation Push Shield] Local products count (${rows.length}) is critically lower than remote Firestore (${snapshot.size}). Aborting push to prevent cloud data loss.`);
          return;
        }
      } catch (_) {}
    }

    // ANTI-ZERO-STOCK PUSH SHIELD:
    // If local products have suspiciously low non-zero stock (e.g. < 30% positive while remote has healthy positive inventory),
    // NEVER push and wipe Cloud Firestore with corrupted zero-stock products!
    if (tableName === 'products') {
      try {
        const localPositive = rows.filter((r: any) => Number(r.stock) > 0).length;
        const remotePositive = snapshot.docs.filter(d => Number(d.data().stock) > 0).length;
        if (remotePositive > 30 && localPositive < remotePositive * 0.3) {
          console.warn(`[Anti-Zero-Stock Shield] Aborted push to Firestore: Local positive stock count (${localPositive}) is critically lower than remote Firestore (${remotePositive}). Protecting Cloud Firestore from zero-stock contamination.`);
          return;
        }
      } catch (_) {}
    }

    // Build remote updated_at map so a stale local row NEVER overwrites a newer remote document in Firestore
    const remoteUpdatedMsMap = new Map<string, number>();
    const parseTsForPush = (raw: any): number => {
      if (!raw) return 0;
      const s = String(raw).trim();
      if (!s) return 0;
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
        const ms = new Date(s.replace(' ', 'T') + 'Z').getTime();
        return Number.isFinite(ms) ? ms : 0;
      }
      const ms = new Date(s).getTime();
      return Number.isFinite(ms) ? ms : 0;
    };
    for (const rDoc of snapshot.docs) {
      const rData = rDoc.data() as any;
      if (rData && rData.updated_at) {
        remoteUpdatedMsMap.set(String(rDoc.id), parseTsForPush(rData.updated_at));
      }
    }

    // Start a Firestore batch
    let batch = writeBatch(firestore);
    let opCount = 0;
    let pendingBatchHashes: string[] = [];
    let pendingBatchDigests: Array<{ cacheKey: string; digest: string }> = [];

    // Upsert all local records to Firestore with strict verification
    for (const row of rows) {
      const docId = tableName === 'settings' ? row.key : String(row.id);

      // PILAR 3 & 4: Chronological Guard — never overwrite a newer Cloud Firestore document with an older local row
      if (['products', 'cash_accounts', 'clients', 'accounts_receivable', 'pending_sales'].includes(tableName)) {
        const remoteMs = remoteUpdatedMsMap.get(String(docId)) || 0;
        const localMs = parseTsForPush(row.updated_at);
        if (remoteMs > 0 && remoteMs > localMs) {
          continue;
        }
      }
      
      const cleanData: any = {};
      for (const [key, val] of Object.entries(row)) {
        if (val !== undefined) {
          cleanData[key] = val;
        }
      }

      const dedup = shouldPushRecordToCloud(tableName, docId, cleanData, false);
      if (!dedup.shouldPush) {
        continue;
      }
      if (tableName === 'settings' && !cleanData.updated_at) {
        cleanData.updated_at = new Date().toISOString();
      }

      let enrichedData = cleanData;
      let txHash = '';
      try {
        const validation = validateFirestoreWriteOperation(tableName, docId, 'CREATE', cleanData, userContext);
        enrichedData = validation.enrichedPayload;
        txHash = validation.txHash;
      } catch (valErr: any) {
        console.warn(`[Firestore Anti-Ghost Violation] Blocked upsert on ${tableName} #${docId}:`, valErr.message);
        continue;
      }

      const docRef = doc(firestore, getCollectionName(tableName), docId);
      batch.set(docRef, enrichedData);
      if (txHash) pendingBatchHashes.push(txHash);
      pendingBatchDigests.push({ cacheKey: dedup.cacheKey, digest: dedup.digest });
      opCount++;

      // Commit batches when approaching Firestore's 500 operation limit
      if (opCount >= 400) {
        await batch.commit();
        confirmFirestoreWriteInLedger(pendingBatchHashes);
        for (const d of pendingBatchDigests) {
          lastSyncedDigestCache.set(d.cacheKey, d.digest);
          syncDeduplicationStats.pushedCount++;
        }
        pendingBatchHashes = [];
        pendingBatchDigests = [];
        batch = writeBatch(firestore);
        opCount = 0;
      }
    }

    if (opCount > 0) {
      await batch.commit();
      confirmFirestoreWriteInLedger(pendingBatchHashes);
      for (const d of pendingBatchDigests) {
        lastSyncedDigestCache.set(d.cacheKey, d.digest);
        syncDeduplicationStats.pushedCount++;
      }
      pendingBatchHashes = [];
      pendingBatchDigests = [];
    }

    console.log(`[Sync] Successfully synchronized table "${targetCollection}" to Firestore (Local Row Count: ${rows.length})`);
    } catch (error: any) {
      handleSyncError(error, `[Sync Offline Mode] Unable to sync local table "${targetCollection}" to Firestore (will save locally):`);
    }
  });
}

/**
 * Syncs all SQLite tables to Firestore.
 */
export async function pushAllLocalToFirestore() {
  const isSandboxCtx = isCurrentContextSandbox();
  return dbAsyncLocalStorage.run({ isSandbox: isSandboxCtx }, async () => {
    console.log("[Sync] Triggered full push from SQLite to Google Cloud Firestore...");
    for (const table of SYNC_TABLES) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await pushLocalToFirestore(table);
    }
  });
}

/**
 * Pulls master documents from Google Cloud Firestore and populates SQLite.
 * If Firestore is empty, we perform an initial bootstrap sync from local SQLite data.
 * This function handles deletions in Firestore correctly by clearing local records before sync ONLY if forceOverwrite is true.
 */
export async function pullFirestoreToLocal(forceOverwrite: boolean = false) {
  const isSandboxCtx = isCurrentContextSandbox();
  const envKey: 'prod' | 'sandbox' = isSandboxCtx ? 'sandbox' : 'prod';
  return runWithCloudWriteLock(async () => {
    if (!firestore || checkQuota()) {
      return;
    }
    await ensureServerAuth();

    if (pullStateByEnv[envKey].inProgress) {
      return;
    }

    if (!forceOverwrite && (Date.now() - pullStateByEnv[envKey].lastTimestamp < PULL_COOLDOWN_MS)) {
      return;
    }

    pullStateByEnv[envKey].inProgress = true;

    try {
      assertEnvironmentDatabaseIsolation(isSandboxCtx, getCollectionName('products'));
      // Determine if Firestore has been initialized/populated already
      const metaRef = doc(firestore, getCollectionName('sync_metadata'), 'status');
    const metaDoc = await getDoc(metaRef);
    
    // Query local database sizes to see if we have actual user records locally to seed
    const localProductsCount = (db.prepare("SELECT COUNT(*) as count FROM products").get() as any)?.count || 0;
    const localSalesCount = (db.prepare("SELECT COUNT(*) as count FROM sales").get() as any)?.count || 0;
    const localClientsCount = (db.prepare("SELECT COUNT(*) as count FROM clients").get() as any)?.count || 0;
    const hasLocalUserData = localProductsCount > 0 || localSalesCount > 0 || localClientsCount > 0;

    // Check if Firestore actually contains any user data across main tables as a parallel safety check
    let hasAnyFirestoreDocuments = false;
    try {
      const safetySnaps = await Promise.all(
        ['products', 'sales', 'clients', 'users'].map(collName =>
          getDocs(query(collection(firestore, getCollectionName(collName)), limit(1))).catch(() => null)
        )
      );
      hasAnyFirestoreDocuments = safetySnaps.some(s => s && !s.empty);
    } catch (err: any) {
      handleSyncError(err, `[Sync] Safety check:`);
    }

    const isPopulated = hasAnyFirestoreDocuments || metaDoc.exists();

    if (!isPopulated) {
      if (hasLocalUserData) {
        console.warn("[Sync] Remote cloud database appears uninitialized while local has data. Skipping automatic bulk push; use manual admin sync if intended.");
        return;
      }
      return;
    }

    let updatedTableCount = 0;

    // Fetch all Firestore collections in parallel concurrently for ultra-fast load speed
    const collectionResults = await Promise.all(
      SYNC_TABLES.map(async (table) => {
        try {
          let snapshot;
          if (table === 'firestore_transaction_ledger') {
            try {
              snapshot = await getDocs(query(collection(firestore, getCollectionName(table)), orderBy('_tx_timestamp', 'desc'), limit(250)));
            } catch (_) {
              snapshot = await getDocs(query(collection(firestore, getCollectionName(table)), limit(200)));
            }
          } else if (table === 'system_audit_logs') {
            try {
              snapshot = await getDocs(query(collection(firestore, getCollectionName(table)), orderBy('id', 'desc'), limit(250)));
            } catch (_) {
              snapshot = await getDocs(query(collection(firestore, getCollectionName(table)), limit(200)));
            }
          } else {
            snapshot = await getDocs(collection(firestore, getCollectionName(table)));
          }
          return { table, snapshot, error: null };
        } catch (tableErr: any) {
          handleSyncError(tableErr, `[Sync Warning] Table "${table}":`);
          return { table, snapshot: null, error: tableErr };
        }
      })
    );

    const remediatedInThisPull = {
      products: new Set<number>(),
      sellers: new Set<number>()
    };

    const readRemediatedSalesLedger = (): {
      sales: Record<string, { remediatedAt: string; netStock: Record<string, number>; netCash: Record<string, number> }>;
      products: Record<string, string>;
      sellers: Record<string, string>;
    } => {
      try {
        const ledgerRow = db.prepare("SELECT value FROM settings WHERE key = 'incident_399_remediated_sales_ledger'").get() as any;
        if (ledgerRow && ledgerRow.value) {
          const parsed = JSON.parse(String(ledgerRow.value));
          if (parsed && typeof parsed === 'object') {
            return {
              sales: parsed.sales || {},
              products: parsed.products || {},
              sellers: parsed.sellers || {}
            };
          }
        }
      } catch (_) {}
      return { sales: {}, products: {}, sellers: {} };
    };

    const hydrateRemediationStateFromRawJson = (rawJsonStr: string) => {
      try {
        const remState = JSON.parse(rawJsonStr);
        const nowIso = getBoliviaISOString();

        // Strictly passive tombstone & idempotency hydration ONLY:
        // Never mutate products.stock, never mutate cash_accounts, and never fabricate 'admin' audit logs.
        db.transaction(() => {
          const insDel = db.prepare("INSERT OR IGNORE INTO deleted_records (table_name, record_id, deleted_at) VALUES (?, ?, ?)");
          if (Array.isArray(remState.deleted_records)) {
            for (const d of remState.deleted_records) {
              if (d && d.table_name && d.record_id !== undefined) {
                insDel.run(d.table_name, String(d.record_id), d.deleted_at || nowIso);
              }
            }
          }
          if (Array.isArray(remState.processed_operations)) {
            const insOp = db.prepare(`
              INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(client_operation_id) DO UPDATE SET
                operation_type = COALESCE(excluded.operation_type, processed_operations.operation_type),
                payload_hash = COALESCE(excluded.payload_hash, processed_operations.payload_hash),
                response_body = COALESCE(excluded.response_body, processed_operations.response_body),
                status = COALESCE(excluded.status, processed_operations.status)
            `);
            for (const op of remState.processed_operations) {
              if (op && op.client_operation_id) {
                insOp.run(
                  op.client_operation_id,
                  op.operation_type || 'sale',
                  op.payload_hash || null,
                  op.response_body,
                  op.status || 'completed'
                );
              }
            }
          }
          ensureSafeAutoincrementSequence(db);
        })();
      } catch (_) {}
    };

    // Extract remediation payload from incoming settings snapshot or local settings
    let remediationJsonPayload: string | null = null;
    try {
      const settingsSnapObj = collectionResults.find(r => r.table === 'settings' && r.snapshot && !r.error);
      if (settingsSnapObj && settingsSnapObj.snapshot) {
        for (const docSnap of settingsSnapObj.snapshot.docs) {
          const d = docSnap.data();
          const k = d.key || docSnap.id;
          if (k === 'incident_399_remediation_state' && d.value) {
            remediationJsonPayload = String(d.value);
            break;
          }
        }
      }
      if (!remediationJsonPayload) {
        const localRemRow = db.prepare("SELECT value FROM settings WHERE key = 'incident_399_remediation_state'").get() as any;
        if (localRemRow && localRemRow.value) {
          remediationJsonPayload = String(localRemRow.value);
        }
      }
    } catch (_) {}

    // Hydrate tombstones and remediate local contaminated sales (if any) BEFORE globalSyncTx
    // so deleted_records tombstones and remediated product stocks/cash balances are active during replica import (Z07 & Y07)
    try {
      if (remediationJsonPayload) {
        hydrateRemediationStateFromRawJson(remediationJsonPayload);
      }
      const deletedSnap = await getDocs(collection(firestore, getCollectionName('deleted_records'))).catch(() => null);
      if (deletedSnap && !deletedSnap.empty) {
        const insDelRemote = db.prepare("INSERT OR IGNORE INTO deleted_records (table_name, record_id, deleted_at) VALUES (?, ?, ?)");
        const purgeAllowedTables = new Set(['sales', 'sale_items', 'cash_movements', 'inventory_audit_logs', 'processed_operations']);
        const nowIso = getBoliviaISOString();
        db.transaction(() => {
          for (const dSnap of deletedSnap.docs) {
            const d = dSnap.data();
            if (d && d.table_name && d.record_id !== undefined) {
              const tName = String(d.table_name);
              const rId = String(d.record_id);
              insDelRemote.run(tName, rId, d.deleted_at || nowIso);
              if (purgeAllowedTables.has(tName)) {
                try {
                  db.prepare(`DELETE FROM ${tName} WHERE CAST(id AS TEXT) = ?`).run(rId);
                } catch (_) {}
              }
            }
          }
        })();
      }
    } catch (_) {}

    // Pull each collection and upsert data into SQLite using per-table transactions with event-loop yielding
    // so HTTP requests (GET /, /api/*) respond in <5ms without blocking on a monolithic 26-table transaction
    const activeLedger = readRemediatedSalesLedger();

    // Preserve internal remediation ledger across forceOverwrite on settings
    const preservedRemediationLedgerRow = db.prepare("SELECT key, value, updated_at FROM settings WHERE key = 'incident_399_remediated_sales_ledger'").get() as any;

    for (const { table, snapshot, error } of collectionResults) {
      if (error || !snapshot) continue;
      await new Promise<void>((resolve) => setImmediate(resolve));

      const runTableSyncTx = db.transaction(() => {
        try {
          if (snapshot.empty) {
            let localCount = 0;
            try {
              const countRow = db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as any;
              localCount = countRow?.c || 0;
            } catch (_) {}

            if (localCount > 0 && ['products', 'sales', 'sale_items', 'users', 'clients', 'stock_arrivals', 'departments'].includes(table)) {
              console.log(`[Anti-Truncation Shield] Remote collection "${table}" is empty, but local has ${localCount} verified records. Retaining local data.`);
            } else if (metaDoc.exists() && localCount === 0) {
              try {
                db.prepare(`DELETE FROM ${table}`).run();
              } catch (e: any) {}
            }
            return;
          }

          // Anti-Truncation Circuit Breaker:
          // If remote collection returned significantly fewer records than local healthy data (e.g. < 30% of local),
          // reject destructive overwrites and keep local verified data.
          let localRowCount = 0;
          try {
            const countRow = db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as any;
            localRowCount = countRow?.c || 0;
          } catch (_) {}

          if (['products', 'sales', 'sale_items', 'stock_arrivals'].includes(table)) {
            if (localRowCount >= 50 && snapshot.docs.length < Math.floor(localRowCount * 0.3)) {
              console.warn(`[Anti-Truncation Shield] Remote collection "${table}" returned only ${snapshot.docs.length} docs, but local has ${localRowCount}. Rejecting truncation to protect data integrity.`);
              return;
            }
          }

          let allowedColumns: Set<string>;
          try {
            const info = db.pragma(`table_info(${table})`) as any[];
            allowedColumns = new Set(info.map(col => col.name));
          } catch (colErr: any) {
            allowedColumns = new Set();
          }

          // Fetch locally deleted record IDs for this table
          let deletedIdsSet = new Set<string>();
          try {
            const deletedRows = db.prepare("SELECT record_id FROM deleted_records WHERE table_name = ?").all(table) as any[];
            deletedIdsSet = new Set(deletedRows.map(r => String(r.record_id)));
          } catch (e) {}

          // Pre-capture local verified product rows and updated_at map to implement the ANTI-OVERWRITE PRODUCT & STOCK SHIELD
          const localProductStocksMap = new Map<number, number>();
          const localProductUpdatedMap = new Map<number, string>();
          const localProductsFullMap = new Map<number, any>();
          if (table === 'products') {
            try {
              const currentProds = db.prepare('SELECT * FROM products').all() as any[];
              for (const p of currentProds) {
                if (p.id !== undefined) {
                  const pid = Number(p.id);
                  localProductsFullMap.set(pid, p);
                  if (p.stock !== null && p.stock !== undefined) {
                    localProductStocksMap.set(pid, Number(p.stock));
                  }
                  if (p.updated_at) {
                    localProductUpdatedMap.set(pid, String(p.updated_at));
                  }
                }
              }
            } catch (_) {}
          }

          // Z07: Pre-capture local verified cash_accounts balance, last_settlement_at and updated_at map so stale remote replicas cannot overwrite remediated or settled drawer balances
          const localCashBalancesMap = new Map<number, number>();
          const localCashUpdatedMap = new Map<number, string>();
          const localCashLastSettlementMap = new Map<number, string>();
          if (table === 'cash_accounts' || table === 'cash_movements') {
            try {
              const currentCash = db.prepare('SELECT seller_id, current_balance, last_settlement_at, updated_at FROM cash_accounts').all() as any[];
              for (const ca of currentCash) {
                if (ca.seller_id !== undefined) {
                  const sid = Number(ca.seller_id);
                  if (ca.current_balance !== null && ca.current_balance !== undefined) {
                    localCashBalancesMap.set(sid, Number(ca.current_balance));
                  }
                  if (ca.updated_at) {
                    localCashUpdatedMap.set(sid, String(ca.updated_at));
                  }
                  if (ca.last_settlement_at) {
                    localCashLastSettlementMap.set(sid, String(ca.last_settlement_at));
                  }
                }
              }
            } catch (_) {}
          }

          // Pre-capture local verified clients / pending_sales / accounts_receivable rows so monotonic guard protects newer local records even under forceOverwrite
          const localGenericRowsMap = new Map<string, any>();
          if (['clients', 'accounts_receivable', 'pending_sales'].includes(table)) {
            try {
              const currRows = db.prepare(`SELECT * FROM ${table}`).all() as any[];
              for (const r of currRows) {
                if (r.id !== undefined) {
                  localGenericRowsMap.set(String(r.id), r);
                }
              }
            } catch (_) {}
          }

          // Pre-capture locally settled cash_movements and settled sale_ids so a remote 'pendiente' status never resurrects an already-settled movement
          const localSettledMovementIds = new Set<number>();
          const localSettledSaleIds = new Set<number>();
          if (table === 'cash_movements') {
            try {
              const settledMovs = db.prepare("SELECT id, sale_id FROM cash_movements WHERE status = 'liquidado'").all() as any[];
              for (const m of settledMovs) {
                if (m.id !== undefined) localSettledMovementIds.add(Number(m.id));
                if (m.sale_id !== undefined && m.sale_id !== null) localSettledSaleIds.add(Number(m.sale_id));
              }
              const settlementsRows = db.prepare("SELECT sale_ids FROM cash_settlements WHERE sale_ids IS NOT NULL").all() as any[];
              for (const sr of settlementsRows) {
                try {
                  const parsedIds = JSON.parse(sr.sale_ids);
                  if (Array.isArray(parsedIds)) {
                    for (const sid of parsedIds) {
                      if (sid !== null && sid !== undefined) localSettledSaleIds.add(Number(sid));
                    }
                  }
                } catch (_) {}
              }
            } catch (_) {}
          }

          const remoteDocs = snapshot.docs;
          const remoteIds = new Set<string>();

          if (forceOverwrite && table !== 'system_audit_logs' && table !== 'inventory_audit_logs' && table !== 'firestore_transaction_ledger' && table !== 'deleted_records') {
            db.prepare(`DELETE FROM ${table}`).run();
            // Y07: Never wipe deleted_records tombstones or inventory_audit_logs on forceOverwrite so purged/quarantined records cannot resurrect and historical Kárdex is preserved
            if (table === 'settings' && preservedRemediationLedgerRow) {
              db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(
                preservedRemediationLedgerRow.key,
                preservedRemediationLedgerRow.value,
                preservedRemediationLedgerRow.updated_at
              );
            }
          }

          for (const docSnap of remoteDocs) {
            const data = docSnap.data();
            if (table === 'settings' && !data.key) {
              data.key = docSnap.id;
            }
            const docId = String(table === 'settings' ? (data.key || docSnap.id) : (data.id !== undefined ? data.id : docSnap.id));
            if (table === 'settings' && SENSITIVE_SETTINGS_KEYS.has(docId)) {
              continue;
            }
            remoteIds.add(docId);

            // Y07: Never re-insert records that have been legitimately deleted in deleted_records (even on forceOverwrite)
            if (deletedIdsSet.has(docId)) {
              continue;
            }

            // Never import invalidated automatic CONCILIACION_LIBRO_MAYOR entries from post-Nov-3 incident
            if (table === 'inventory_audit_logs' && data.reference === 'CONCILIACION_LIBRO_MAYOR' && String(data.created_at || '') >= '2026-11-03') {
              continue;
            }

            // Also check parent sale deletion for child tables (sale_items, cash_movements, accounts_receivable, sale_returns)
            if ((table === 'sale_items' || table === 'cash_movements' || table === 'accounts_receivable' || table === 'sale_returns') && data.sale_id !== undefined && data.sale_id !== null) {
              if (isRecordDeleted('sales', data.sale_id)) {
                continue;
              }
            }

            // ANTI-GHOST RECORD VALIDATION: Verify incoming Firestore document structure
            if (!validateRemoteFirestoreDocument(table, data, docId)) {
              continue;
            }

            if (table === 'departments' && data && data.name && ['Storage', 'Micro SDs', 'USBs', 'Electronics', 'Micro SD'].includes(data.name)) {
              const prodCount = db.prepare("SELECT COUNT(*) as count FROM products WHERE category = ?").get(data.name) as any;
              if (!prodCount || prodCount.count === 0) {
                continue;
              }
            }

            if (table === 'products' && data.id !== undefined) {
              try {
                const prodIdNum = Number(data.id);
                const localProd = localProductsFullMap.get(prodIdNum);
                const localStock = localProductStocksMap.get(prodIdNum);
                const localUpdatedStr = localProductUpdatedMap.get(prodIdNum);
                const remoteStock = Number(data.stock);

                const localUpdated = parseNormalizedTimestampMs(localUpdatedStr);
                const remoteUpdated = parseNormalizedTimestampMs(data.updated_at);

                // Strict monotonic timestamp resolution:
                // - Keep local product & stock whenever local updated_at >= remote updated_at (or remote has no timestamp)
                // - Adopt newer remote product & stock when remote updated_at > local updated_at and remoteStock is valid (>= 0)
                if (localProd && (remoteUpdated === 0 || (localUpdated > 0 && localUpdated >= remoteUpdated))) {
                  data.name = localProd.name;
                  data.category = localProd.category;
                  data.sku = localProd.sku;
                  data.stock = Number(localProd.stock ?? 0);
                  data.price_unit = Number(localProd.price_unit ?? data.price_unit ?? 0);
                  data.price_bulk = Number(localProd.price_bulk ?? data.price_bulk ?? 0);
                  data.price_cost = Number(localProd.price_cost ?? data.price_cost ?? 0);
                  data.stock_alarm = Number(localProd.stock_alarm ?? data.stock_alarm ?? 5);
                  if (localProd.image !== undefined) data.image = localProd.image;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                } else if (!isNaN(remoteStock) && remoteStock >= 0) {
                  data.stock = remoteStock;
                } else if (localStock !== undefined) {
                  data.stock = localStock;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                }
              } catch (e: any) {
                console.warn('[Sync Stock] Error preserving product stock:', e.message);
              }
            }

            if (['clients', 'accounts_receivable', 'pending_sales'].includes(table) && data.id !== undefined) {
              try {
                const localRow = localGenericRowsMap.get(String(data.id));
                if (localRow) {
                  const localTs = parseNormalizedTimestampMs(localRow.updated_at || localRow.created_at);
                  const remoteTs = parseNormalizedTimestampMs(data.updated_at || data.created_at);
                  if (localTs > 0 && (remoteTs === 0 || localTs > remoteTs)) {
                    for (const [lk, lv] of Object.entries(localRow)) {
                      if (lv !== undefined) (data as any)[lk] = lv;
                    }
                  }
                }
              } catch (_) {}
            }

            if (table === 'cash_accounts' && data.seller_id !== undefined) {
              try {
                const sellerIdNum = Number(data.seller_id);
                const localBal = localCashBalancesMap.get(sellerIdNum);
                const localUpdatedStr = localCashUpdatedMap.get(sellerIdNum);
                const localLastSettleStr = localCashLastSettlementMap.get(sellerIdNum);
                const remoteBal = Number(data.current_balance);

                const localUpdated = parseNormalizedTimestampMs(localUpdatedStr);
                const remoteUpdated = parseNormalizedTimestampMs(data.updated_at);
                const localSettleMs = parseNormalizedTimestampMs(localLastSettleStr);
                const remoteSettleMs = parseNormalizedTimestampMs(data.last_settlement_at);
                const remediatedTsStr = activeLedger.sellers[String(sellerIdNum)];
                const remediatedTs = parseNormalizedTimestampMs(remediatedTsStr);
                const hasSaleSellerRemediation = Object.values(activeLedger.sales || {}).some(
                  (entry: any) => entry?.netCash && entry.netCash[String(sellerIdNum)] !== undefined
                );

                // Strict monotonic timestamp & settlement resolution for cash drawers
                if (localSettleMs > remoteSettleMs && localBal !== undefined && !isNaN(localBal)) {
                  data.current_balance = localBal;
                  if (localLastSettleStr) data.last_settlement_at = localLastSettleStr;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                } else if (remoteSettleMs > localSettleMs && !isNaN(remoteBal)) {
                  data.current_balance = remoteBal;
                } else if (remediatedInThisPull.sellers.has(sellerIdNum) && localBal !== undefined && !isNaN(localBal)) {
                  data.current_balance = localBal;
                  if (localLastSettleStr) data.last_settlement_at = localLastSettleStr;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                } else if ((remediatedTs > 0 || hasSaleSellerRemediation) && remediatedTs >= remoteUpdated && localBal !== undefined && !isNaN(localBal)) {
                  data.current_balance = localBal;
                  if (localLastSettleStr) data.last_settlement_at = localLastSettleStr;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                } else if (localBal !== undefined && !isNaN(localBal) && (remoteUpdated === 0 || (localUpdated > 0 && localUpdated >= remoteUpdated))) {
                  data.current_balance = localBal;
                  if (localLastSettleStr) data.last_settlement_at = localLastSettleStr;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                } else if (!isNaN(remoteBal)) {
                  data.current_balance = remoteBal;
                } else if (localBal !== undefined) {
                  data.current_balance = localBal;
                  if (localUpdatedStr) data.updated_at = localUpdatedStr;
                }
              } catch (e: any) {
                console.warn('[Sync Cash] Error preserving cash balance:', e.message);
              }
            }

            if (table === 'cash_movements' && data.id !== undefined) {
              try {
                const movIdNum = Number(data.id);
                const saleIdNum = data.sale_id !== undefined && data.sale_id !== null ? Number(data.sale_id) : null;
                const sellerIdNum = data.seller_id !== undefined ? Number(data.seller_id) : null;
                const localSettleStr = sellerIdNum !== null ? localCashLastSettlementMap.get(sellerIdNum) : undefined;
                const localSettleMs = parseNormalizedTimestampMs(localSettleStr);
                const movCreatedMs = parseNormalizedTimestampMs(data.created_at);

                // Once a movement is settled ('liquidado') locally or belongs to a settled sale or predates the seller's last_settlement_at, never revert it to 'pendiente'
                if (
                  localSettledMovementIds.has(movIdNum) ||
                  (saleIdNum !== null && localSettledSaleIds.has(saleIdNum)) ||
                  (localSettleMs > 0 && movCreatedMs > 0 && movCreatedMs <= localSettleMs)
                ) {
                  data.status = 'liquidado';
                }
              } catch (e: any) {
                console.warn('[Sync Cash Movements] Error preserving movement settlement status:', e.message);
              }
            }

            if (table === 'inventory_counts') {
              try {
                const localCount = db.prepare("SELECT status, applied_at FROM inventory_counts WHERE id = ?").get(docId) as any;
                if (localCount && (['cancelado', 'aprobado', 'cerrado', 'finalizado'].includes(localCount.status) || localCount.applied_at)) {
                  if (['en_progreso', 'pausado', 'completado'].includes(data.status)) {
                    console.log(`[Sync Count Shield] Retaining local resolved status "${localCount.status}" for count #${docId} over stale remote "${data.status}".`);
                    continue;
                  }
                }
                if (localCount && localCount.applied_at && !data.applied_at) {
                  data.applied_at = localCount.applied_at;
                }
              } catch (_) {}
            }

            if (table === 'settings' && docId === 'exchange_rate') {
              try {
                const localRateRow = db.prepare("SELECT value, updated_at FROM settings WHERE key = 'exchange_rate'").get() as any;
                const lastAudit = db.prepare("SELECT changed_at, new_rate FROM exchange_rate_audit ORDER BY id DESC LIMIT 1").get() as any;
                
                const remoteVal = parseFloat(data.value);
                const auditRate = (lastAudit && lastAudit.new_rate && !isNaN(parseFloat(lastAudit.new_rate))) ? parseFloat(lastAudit.new_rate) : null;
                const settingsRate = (localRateRow && localRateRow.value && !isNaN(parseFloat(localRateRow.value))) ? parseFloat(localRateRow.value) : null;
                const localVal = (auditRate && auditRate > 0 && auditRate !== 6.96) ? auditRate : (settingsRate || 6.96);

                // Shield 1: If incoming remote rate is 6.96 or invalid, but local has a valid custom rate,
                // NEVER let the remote default 6.96 stomp on the user's custom rate (and never auto-write to cloud)
                if (!isNaN(remoteVal) && remoteVal === 6.96 && !isNaN(localVal) && localVal > 0 && localVal !== 6.96) {
                  console.log(`[Sync ExchangeRate Shield] Retaining local custom exchange rate of ${localVal} Bs. over remote default 6.96.`);
                  continue;
                }

                // Shield 2: If local rate was set by user audit and is newer or identical, retain local
                const localTimestamp = (lastAudit && lastAudit.changed_at) 
                  ? lastAudit.changed_at 
                  : (localRateRow ? localRateRow.updated_at : null);
                const remoteTimestamp = data.updated_at || null; // don't use _tx_timestamp because background sync bumps it

                if (localTimestamp && remoteTimestamp) {
                  const localTime = new Date(localTimestamp).getTime();
                  const remoteTime = new Date(remoteTimestamp).getTime();
                  if (!isNaN(localTime) && !isNaN(remoteTime) && localTime >= remoteTime) {
                    console.log(`[Sync ExchangeRate Shield] Local rate timestamp (${localTimestamp}) is newer or equal to remote (${remoteTimestamp}). Keeping local.`);
                    continue;
                  }
                }
              } catch (e: any) {
                console.warn('[Sync ExchangeRate Shield] Warning checking rate timestamps:', e.message);
              }
            }

            // S04: Guard against SKU collision deleting existing primary key
            if (table === 'products' && data.sku) {
              try {
                const existingProduct = db.prepare("SELECT id FROM products WHERE sku = ?").get(data.sku) as any;
                if (existingProduct && data.id !== undefined && Number(existingProduct.id) !== Number(data.id)) {
                  console.warn(`[Sync SKU Shield] Product SKU collision detected for '${data.sku}': preserving local primary key #${existingProduct.id} over incoming #${data.id}. Skipping remote row to protect local inventory.`);
                  continue;
                }
              } catch (_) {}
            }

            let keys = Object.keys(data);
            if (keys.length === 0) continue;

            if (allowedColumns.size > 0) {
              keys = keys.filter(k => allowedColumns.has(k));
            }
            if (keys.length === 0) continue;

            const placeholders = keys.map(() => '?').join(', ');
            const values = keys.map(k => data[k]);

            const isImmutableAppendOnly = table === 'system_audit_logs' || table === 'inventory_audit_logs' || table === 'firestore_transaction_ledger';
            const insertVerb = isImmutableAppendOnly ? 'INSERT OR IGNORE' : 'INSERT OR REPLACE';
            const insertSql = `${insertVerb} INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`;
            db.prepare(insertSql).run(...values);

            // Record pulled payload digest so next push cycle will not re-upload identical data
            try {
              const localSubset: Record<string, any> = {};
              for (const k of keys) {
                localSubset[k] = data[k];
              }
              const pulledDigest = computeCanonicalRecordDigest(table, localSubset);
              lastSyncedDigestCache.set(`${getCollectionName(table)}:${docId}`, pulledDigest);
            } catch (_) {}
          }

          updatedTableCount++;
        } catch (tableErr: any) {
          handleSyncError(tableErr, `[Sync Warning] Table "${table}":`);
        }
      });

      runTableSyncTx();
    }

    // Hydrate incident_399_remediation_state from settings table if present (protects against container disk resets and remote-only replicas)
    try {
      const remRow = db.prepare("SELECT value FROM settings WHERE key = 'incident_399_remediation_state'").get() as any;
      const finalRemJson = (remRow && remRow.value) ? String(remRow.value) : remediationJsonPayload;
      if (finalRemJson) {
        hydrateRemediationStateFromRawJson(finalRemJson);
      }
      ensureSafeAutoincrementSequence(db);
    } catch (_) {}

      pullStateByEnv[envKey].lastTimestamp = Date.now();
      if (!isSandboxCtx) {
        isCloudHydrated = true;
      }
      
      for (const key of Object.keys(lastSyncedMaxIdCache)) {
        if (isSandboxCtx ? key.startsWith('sandbox_') : !key.startsWith('sandbox_')) {
          delete lastSyncedMaxIdCache[key];
        }
      }

      // Automatic stock reconciliation during pull is permanently disabled to protect physical inventory integrity.
      
      if (forceOverwrite) {
        console.log(`[Sync] Master database pull (${envKey}) completed successfully (${updatedTableCount} tables synced).`);
      }
    } catch (error: any) {
      // Standalone fallback
    } finally {
      pullStateByEnv[envKey].inProgress = false;
    }
  });
}

const pendingCoalescedSyncMap = new Map<string, { fullTable: boolean; ids: Set<string>; timer: NodeJS.Timeout | null }>();

function scheduleCoalescedTableSync(table: string, ids?: any | any[], isSandbox: boolean = false) {
  const queueKey = `${isSandbox ? 'sandbox' : 'prod'}:${table}`;
  let entry = pendingCoalescedSyncMap.get(queueKey);
  if (!entry) {
    entry = { fullTable: false, ids: new Set<string>(), timer: null };
    pendingCoalescedSyncMap.set(queueKey, entry);
  } else {
    syncDeduplicationStats.coalescedWriteTriggers++;
  }

  if (ids === undefined || ids === null) {
    entry.fullTable = true;
  } else {
    const arr = Array.isArray(ids) ? ids : [ids];
    if (arr.length === 0) return;
    for (const id of arr) {
      if (id !== undefined && id !== null) {
        entry.ids.add(String(id));
      }
    }
  }

  if (entry.timer) {
    clearTimeout(entry.timer);
  }

  entry.timer = setTimeout(() => {
    const finalized = pendingCoalescedSyncMap.get(queueKey);
    pendingCoalescedSyncMap.delete(queueKey);
    if (!finalized) return;

    const targetIds = finalized.fullTable ? undefined : Array.from(finalized.ids);
    if (!finalized.fullTable && (!targetIds || targetIds.length === 0)) return;

    enqueueSyncTask(() =>
      dbAsyncLocalStorage.run({ isSandbox }, () =>
        pushLocalToFirestore(table, targetIds).catch(err => {
          console.warn(`[Sync Offline Mode] Coalesced sync postponed for table "${table}":`, err.message);
        })
      )
    );
  }, 120);

  if (typeof entry.timer.unref === 'function') {
    entry.timer.unref();
  }
}

/**
 * Convenient helper to trigger a non-blocking asynchronous sync of one or more tables to Firestore after a local write.
 * Supports mapping table names to exact primary key values to execute a targeted push with 120ms coalescing and mutex serialization.
 */
export function syncAfterWrite(tableOrMap: string | string[] | Record<string, any | any[]>, idOrIds?: any | any[]) {
  const isSandbox = isCurrentContextSandbox();
  if (typeof tableOrMap === 'object' && !Array.isArray(tableOrMap)) {
    for (const [table, ids] of Object.entries(tableOrMap)) {
      if (Array.isArray(ids) && ids.length === 0) continue;
      scheduleCoalescedTableSync(table, ids, isSandbox);
    }
  } else {
    const tables = Array.isArray(tableOrMap) ? tableOrMap : [tableOrMap];
    for (const table of tables) {
      const targetIds = (tables.length === 1 || tables[0] === table) ? idOrIds : undefined;
      scheduleCoalescedTableSync(table, targetIds, isSandbox);
    }
  }
}

/**
 * Completely purges all data from Google Cloud Firestore and local SQLite,
 * leaving a clean zeroed database with baseline seed admin users and default settings.
 */
export async function clearAllFirestoreAndLocalData(): Promise<void> {
  console.log("[Sync Reset] Starting complete database purge (Local SQLite & Cloud Firestore)...");

  // 1. Clear Google Cloud Firestore collections in parallel
  if (firestore) {
    try {
      await ensureServerAuth();
      const collectionsToClear = [...SYNC_TABLES, 'processed_operations', 'deleted_records'];
      
      await Promise.all(collectionsToClear.map(async (tableName) => {
        try {
          let hasMore = true;
          let totalDeleted = 0;
          while (hasMore) {
            const colRef = collection(firestore, getCollectionName(tableName));
            const q = query(colRef, limit(200));
            const snapshot = await getDocs(q);
            if (snapshot.empty) {
              hasMore = false;
              break;
            }
            const batch = writeBatch(firestore);
            for (const docSnap of snapshot.docs) {
              batch.delete(docSnap.ref);
            }
            await batch.commit();
            totalDeleted += snapshot.size;
            if (snapshot.size < 200) {
              hasMore = false;
            }
          }
          if (totalDeleted > 0) {
            console.log(`[Sync Reset] Cleared ${totalDeleted} records from Firestore collection "${tableName}".`);
          }
        } catch (colErr: any) {
          console.warn(`[Sync Reset Warning] Error clearing Firestore collection "${tableName}":`, colErr.message);
        }
      }));

      // Mark sync_metadata status as initialized so empty collections are treated as intentionally zeroed
      const metaRef = doc(firestore, getCollectionName('sync_metadata'), 'status');
      await setDoc(metaRef, { 
        initialized: true, 
        resetAt: new Date().toISOString(),
        _tx_hash: 'sync_metadata_reset',
        _tx_timestamp: new Date().toISOString()
      });
    } catch (fsErr: any) {
      console.warn("[Sync Reset Warning] Failed to authenticate or access Firestore during reset:", fsErr.message);
    }
  }

  // 2. Clear local SQLite database tables
  const tablesToClear = [
    'products',
    'clients',
    'sales',
    'sale_items',
    'shifts',
    'caja_cierres',
    'departments',
    'stock_arrivals',
    'pending_sales',
    'pending_sale_items',
    'accounts_receivable',
    'credit_payments',
    'pending_sale_payments',
    'cash_accounts',
    'cash_movements',
    'cash_settlements',
    'inventory_audit_logs',
    'system_audit_logs',
    'inventory_counts',
    'inventory_count_items',
    'exchange_rate_audit',
    'offline_pending_sales',
    'firestore_transaction_ledger',
    'processed_operations',
    'deleted_records'
  ];

  try {
    db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_delete;`);
    db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_update;`);
    db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_delete;`);
    db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_update;`);
  } catch (e) {}

  for (const table of tablesToClear) {
    try {
      db.prepare(`DELETE FROM ${table}`).run();
    } catch (e: any) {
      console.warn(`[Local Reset Warning] Error deleting local table "${table}":`, e.message);
    }
  }

  // Remove non-seed users and reset sequence
  try {
    db.prepare("DELETE FROM users WHERE username NOT IN ('admin', 'roby')").run();
  } catch (e: any) {}

  // Reset auto-increment sequence counters so ticket and product IDs start fresh at #1
  try {
    db.prepare(`DELETE FROM sqlite_sequence WHERE name NOT IN ('users')`).run();
  } catch (e: any) {}

  // Re-enable immutable triggers for system_audit_logs and firestore_transaction_ledger
  try {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_update
      BEFORE UPDATE ON system_audit_logs
      BEGIN
        SELECT RAISE(FAIL, 'system_audit_logs are immutable and cannot be updated');
      END;
      CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_delete
      BEFORE DELETE ON system_audit_logs
      BEGIN
        SELECT RAISE(FAIL, 'system_audit_logs are immutable and cannot be deleted');
      END;
      CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_update
      BEFORE UPDATE ON firestore_transaction_ledger
      WHEN OLD.tx_hash != NEW.tx_hash
        OR OLD.table_name != NEW.table_name
        OR OLD.record_id != NEW.record_id
        OR OLD.operation != NEW.operation
        OR COALESCE(OLD.payload_checksum, '') != COALESCE(NEW.payload_checksum, '')
        OR OLD.status NOT IN ('PENDING_CLOUD_CONFIRMATION', 'PENDING')
      BEGIN
        SELECT RAISE(FAIL, 'firestore_transaction_ledger entries are immutable and cannot be modified');
      END;
      CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_delete
      BEFORE DELETE ON firestore_transaction_ledger
      BEGIN
        SELECT RAISE(FAIL, 'firestore_transaction_ledger entries are immutable and cannot be deleted');
      END;
    `);
  } catch (e) {}

  // Re-seed default settings and seed users in SQLite (preserving existing custom exchange rate)
  try {
    const existingRate = db.prepare('SELECT value FROM settings WHERE key = ?').get('exchange_rate') as any;
    const rateToPreserve = (existingRate && existingRate.value && !isNaN(parseFloat(existingRate.value)) && parseFloat(existingRate.value) > 0)
      ? String(existingRate.value)
      : '6.96';
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('exchange_rate', rateToPreserve);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('seeded_products', 'true');
  } catch (e) {}

  // Reset in-memory cache
  for (const key of Object.keys(lastSyncedMaxIdCache)) {
    delete lastSyncedMaxIdCache[key];
  }

  // 3. Re-push seed users and settings to Firestore
  try {
    await pushLocalToFirestore('users');
    await pushLocalToFirestore('settings');
  } catch (e) {}

  console.log("[Sync Reset] Complete database reset finished successfully. Database is now at clean zero state.");
}

/**
 * Automatic catalog stock reconciliation is permanently disabled.
 * No background daemon or sync cycle is permitted to overwrite `products.stock`
 * or insert automatic `CONCILIACION_LIBRO_MAYOR` adjustments.
 */
export function reconcileCatalogStockWithLedger(): { audited: number; corrected: number; corrections: any[] } {
  console.log("[Ledger Auto-Reconciler] Disabled: automatic stock mutations are permanently blocked to protect production inventory.");
  return { audited: 0, corrected: 0, corrections: [] };
}

let ledgerReconciliationTimer: NodeJS.Timeout | null = null;

/**
 * Periodic ledger reconciliation is permanently neutralized to prevent catalog stock zeroing.
 */
export function startPeriodicLedgerReconciliation(_intervalMs: number = 60000) {
  if (ledgerReconciliationTimer) {
    clearInterval(ledgerReconciliationTimer);
    ledgerReconciliationTimer = null;
  }
  console.log("[Ledger Reconciler] Destructive stock overwrites are permanently disabled to protect catalog integrity.");
}

// Export alias pushFirestoreToLocal for seamless drop-in compatibility
export const pushFirestoreToLocal = pullFirestoreToLocal;
