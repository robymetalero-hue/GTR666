import {
  db,
  allocatePreparedSystemAuditLogs,
  insertCommittedSystemAuditLogs,
} from "./database.ts";
import {
  runWithCloudWriteLock,
  ensureCloudReadyForAtomicWrite,
  commitAtomicFirestoreSyncMap,
  lastSyncedMaxIdCache,
  getCollectionName,
} from "./firebaseSync.ts";
import type { UserContext } from "./firestoreIntegrityMiddleware.ts";

export interface SnapshotWatchSpec {
  products?: number[] | "all";
  clients?: number[];
  cashAccounts?: number[] | "all";
  accountsReceivable?: number[];
  accountsReceivableBySaleId?: number[];
  pendingSales?: number[];
  pendingSaleItems?: number[];
  pendingSaleItemsByOrder?: number[];
  inventoryCounts?: number[] | "all";
  inventoryCountItems?: number[];
  inventoryCountItemsByCount?: number[];
  inventoryCountItemsActive?: boolean;
  cashMovementsPendingBySeller?: number[];
  offlinePendingSalesByOpId?: string[];
  settingsKeys?: string[];
  users?: number[];
  departments?: number[];
  sales?: number[];
}

export interface AtomicLocalOutcome<T> {
  isDuplicate?: boolean;
  response: T;
  syncMap: Record<string, (string | number)[]>;
  deleteMap?: Record<string, (string | number)[]>;
  sysAuditLogs?: any[];
  deletedRecordsRollback?: Array<{ table_name: string; record_id: string }>;
  afterCommit?: () => void;
}

export interface AtomicOperationOptions<T> {
  userContext?: UserContext;
  clientOperationId?: string | null;
  watchSnapshots?: SnapshotWatchSpec;
  executeLocal: () => AtomicLocalOutcome<T>;
}

const TRACKED_MAX_ID_TABLES = [
  "sale_items",
  "cash_movements",
  "cash_settlements",
  "credit_payments",
  "accounts_receivable",
  "pending_sale_items",
  "pending_sale_payments",
  "pending_sales",
  "stock_arrivals",
  "sale_returns",
  "inventory_audit_logs",
  "inventory_count_items",
  "inventory_counts",
  "sales",
  "products",
  "clients",
  "cash_accounts",
  "caja_cierres",
  "shifts",
  "departments",
  "users",
  "exchange_rate_audit",
];

// Child tables deleted BEFORE parent tables on rollback
const ROLLBACK_DELETE_ORDER = [
  "sale_items",
  "cash_movements",
  "cash_settlements",
  "credit_payments",
  "accounts_receivable",
  "pending_sale_items",
  "pending_sale_payments",
  "pending_sales",
  "stock_arrivals",
  "sale_returns",
  "inventory_audit_logs",
  "inventory_count_items",
  "inventory_counts",
  "sales",
  "products",
  "clients",
  "cash_accounts",
  "caja_cierres",
  "shifts",
  "departments",
  "users",
  "exchange_rate_audit",
];

// Parent tables restored BEFORE child tables on rollback
const ROLLBACK_RESTORE_ORDER = [
  "settings",
  "users",
  "departments",
  "products",
  "clients",
  "cash_accounts",
  "sales",
  "accounts_receivable",
  "pending_sales",
  "pending_sale_items",
  "inventory_counts",
  "inventory_count_items",
  "cash_movements",
  "offline_pending_sales",
];

function uniqueNumericIds(arr?: number[]): number[] {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  return Array.from(
    new Set(arr.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))
  );
}

function captureWatchSnapshots(spec?: SnapshotWatchSpec): Record<string, any[]> {
  const snapshots: Record<string, any[]> = {};
  if (!spec) return snapshots;

  const queryByIds = (table: string, ids: number[]) => {
    if (ids.length === 0) return [];
    const ph = ids.map(() => "?").join(", ");
    return db.prepare(`SELECT * FROM ${table} WHERE id IN (${ph})`).all(...ids) as any[];
  };

  if (spec.products === "all") {
    snapshots.products = db.prepare("SELECT * FROM products").all() as any[];
  } else if (Array.isArray(spec.products)) {
    const ids = uniqueNumericIds(spec.products);
    if (ids.length > 0) snapshots.products = queryByIds("products", ids);
  }

  if (Array.isArray(spec.clients)) {
    const ids = uniqueNumericIds(spec.clients);
    if (ids.length > 0) snapshots.clients = queryByIds("clients", ids);
  }

  if (spec.cashAccounts === "all") {
    snapshots.cash_accounts = db.prepare("SELECT * FROM cash_accounts").all() as any[];
  } else if (Array.isArray(spec.cashAccounts)) {
    const ids = uniqueNumericIds(spec.cashAccounts);
    if (ids.length > 0) snapshots.cash_accounts = queryByIds("cash_accounts", ids);
  }

  {
    const arMap = new Map<number, any>();
    const arIds = uniqueNumericIds(spec.accountsReceivable);
    if (arIds.length > 0) {
      for (const r of queryByIds("accounts_receivable", arIds)) arMap.set(Number(r.id), r);
    }
    const saleIds = uniqueNumericIds(spec.accountsReceivableBySaleId);
    if (saleIds.length > 0) {
      const ph = saleIds.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM accounts_receivable WHERE sale_id IN (${ph})`)
        .all(...saleIds) as any[];
      for (const r of rows) arMap.set(Number(r.id), r);
    }
    if (arMap.size > 0) snapshots.accounts_receivable = Array.from(arMap.values());
  }

  if (Array.isArray(spec.pendingSales)) {
    const ids = uniqueNumericIds(spec.pendingSales);
    if (ids.length > 0) snapshots.pending_sales = queryByIds("pending_sales", ids);
  }

  {
    const psiMap = new Map<number, any>();
    const itemIds = uniqueNumericIds(spec.pendingSaleItems);
    if (itemIds.length > 0) {
      for (const r of queryByIds("pending_sale_items", itemIds)) psiMap.set(Number(r.id), r);
    }
    const orderIds = uniqueNumericIds(spec.pendingSaleItemsByOrder);
    if (orderIds.length > 0) {
      const ph = orderIds.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM pending_sale_items WHERE pending_sale_id IN (${ph})`)
        .all(...orderIds) as any[];
      for (const r of rows) psiMap.set(Number(r.id), r);
    }
    if (psiMap.size > 0) snapshots.pending_sale_items = Array.from(psiMap.values());
  }

  if (spec.inventoryCounts === "all") {
    snapshots.inventory_counts = db.prepare("SELECT * FROM inventory_counts").all() as any[];
  } else if (Array.isArray(spec.inventoryCounts)) {
    const ids = uniqueNumericIds(spec.inventoryCounts);
    if (ids.length > 0) snapshots.inventory_counts = queryByIds("inventory_counts", ids);
  }

  {
    const iciMap = new Map<number, any>();
    const itemIds = uniqueNumericIds(spec.inventoryCountItems);
    if (itemIds.length > 0) {
      for (const r of queryByIds("inventory_count_items", itemIds)) iciMap.set(Number(r.id), r);
    }
    const countIds = uniqueNumericIds(spec.inventoryCountItemsByCount);
    if (countIds.length > 0) {
      const ph = countIds.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM inventory_count_items WHERE inventory_count_id IN (${ph})`)
        .all(...countIds) as any[];
      for (const r of rows) iciMap.set(Number(r.id), r);
    }
    if (spec.inventoryCountItemsActive) {
      const rows = db
        .prepare(
          `SELECT * FROM inventory_count_items WHERE inventory_count_id IN (SELECT id FROM inventory_counts WHERE status = 'en_progreso')`
        )
        .all() as any[];
      for (const r of rows) iciMap.set(Number(r.id), r);
    }
    if (iciMap.size > 0) snapshots.inventory_count_items = Array.from(iciMap.values());
  }

  if (Array.isArray(spec.cashMovementsPendingBySeller)) {
    const sellerIds = uniqueNumericIds(spec.cashMovementsPendingBySeller);
    if (sellerIds.length > 0) {
      const ph = sellerIds.map(() => "?").join(", ");
      snapshots.cash_movements = db
        .prepare(`SELECT * FROM cash_movements WHERE seller_id IN (${ph}) AND status = 'pendiente'`)
        .all(...sellerIds) as any[];
    }
  }

  if (Array.isArray(spec.offlinePendingSalesByOpId) && spec.offlinePendingSalesByOpId.length > 0) {
    const cleanOps = spec.offlinePendingSalesByOpId.filter(Boolean).map(String);
    if (cleanOps.length > 0) {
      const ph = cleanOps.map(() => "?").join(", ");
      snapshots.offline_pending_sales = db
        .prepare(
          `SELECT * FROM offline_pending_sales WHERE client_operation_id IN (${ph}) OR id IN (${ph})`
        )
        .all(...cleanOps, ...cleanOps) as any[];
    }
  }

  if (Array.isArray(spec.users)) {
    const ids = uniqueNumericIds(spec.users);
    if (ids.length > 0) snapshots.users = queryByIds("users", ids);
  }

  if (Array.isArray(spec.departments)) {
    const ids = uniqueNumericIds(spec.departments);
    if (ids.length > 0) snapshots.departments = queryByIds("departments", ids);
  }

  if (Array.isArray(spec.sales)) {
    const ids = uniqueNumericIds(spec.sales);
    if (ids.length > 0) snapshots.sales = queryByIds("sales", ids);
  }

  if (Array.isArray(spec.settingsKeys) && spec.settingsKeys.length > 0) {
    const cleanKeys = Array.from(new Set(spec.settingsKeys.filter(Boolean).map(String)));
    if (cleanKeys.length > 0) {
      const ph = cleanKeys.map(() => "?").join(", ");
      const existingRows = db
        .prepare(`SELECT * FROM settings WHERE key IN (${ph})`)
        .all(...cleanKeys) as any[];
      snapshots.settings = existingRows;
      const existingKeySet = new Set(existingRows.map((r) => String(r.key)));
      (snapshots as any).__missingSettingsKeys = cleanKeys.filter((k) => !existingKeySet.has(k));
    }
  }

  return snapshots;
}

function capturePrevMaxIds(): Record<string, number> {
  const prev: Record<string, number> = {};
  for (const table of TRACKED_MAX_ID_TABLES) {
    try {
      const row = db.prepare(`SELECT COALESCE(MAX(id), 0) as maxId FROM ${table}`).get() as any;
      prev[table] = Number(row?.maxId || 0);
    } catch {
      prev[table] = 0;
    }
  }
  return prev;
}

function rollbackLocalState(params: {
  prevMaxIds: Record<string, number>;
  snapshots: Record<string, any[]>;
  deletedRecordsRollback?: Array<{ table_name: string; record_id: string }>;
  clientOperationId?: string | null;
  hadExistingOp: boolean;
}) {
  const { prevMaxIds, snapshots, deletedRecordsRollback, clientOperationId, hadExistingOp } = params;

  const tx = db.transaction(() => {
    // 1. Remove any deletion tombstones inserted during the failed op BEFORE restoring rows
    if (Array.isArray(deletedRecordsRollback) && deletedRecordsRollback.length > 0) {
      const delTombstone = db.prepare(
        "DELETE FROM deleted_records WHERE table_name = ? AND record_id = ?"
      );
      for (const entry of deletedRecordsRollback) {
        if (entry && entry.table_name && entry.record_id !== undefined) {
          delTombstone.run(entry.table_name, String(entry.record_id));
        }
      }
    }

    // 2. Delete newly created rows (child tables first)
    for (const table of ROLLBACK_DELETE_ORDER) {
      const prevMax = Number(prevMaxIds[table] ?? 0);
      try {
        db.prepare(`DELETE FROM ${table} WHERE id > ?`).run(prevMax);
      } catch (_) {}
    }

    // 3. Remove newly inserted idempotency record if it did not exist beforehand
    if (!hadExistingOp && clientOperationId) {
      try {
        db.prepare("DELETE FROM processed_operations WHERE client_operation_id = ?").run(
          String(clientOperationId)
        );
      } catch (_) {}
    }

    // 4. Delete newly created watched settings keys that did not exist beforehand
    const missingSettingsKeys: string[] = (snapshots as any).__missingSettingsKeys || [];
    if (Array.isArray(missingSettingsKeys) && missingSettingsKeys.length > 0) {
      const delSetting = db.prepare("DELETE FROM settings WHERE key = ?");
      for (const k of missingSettingsKeys) {
        delSetting.run(k);
      }
    }

    // 5. Restore pre-existing modified/deleted rows (parent tables first)
    for (const table of ROLLBACK_RESTORE_ORDER) {
      const rows = snapshots[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      for (const row of rows) {
        const keys = Object.keys(row).filter((k) => row[k] !== undefined);
        if (keys.length === 0) continue;
        const colsSql = keys.map((k) => `"${k}"`).join(", ");
        const phSql = keys.map(() => "?").join(", ");
        const vals = keys.map((k) => row[k]);
        db.prepare(`INSERT OR REPLACE INTO ${table} (${colsSql}) VALUES (${phSql})`).run(...vals);
      }
    }

    // 5. Re-align sqlite_sequence cleanly
    for (const table of ROLLBACK_DELETE_ORDER) {
      try {
        const seqRow = db
          .prepare("SELECT seq FROM sqlite_sequence WHERE name = ?")
          .get(table) as any;
        if (seqRow) {
          const maxRow = db
            .prepare(`SELECT COALESCE(MAX(id), 0) as maxId FROM ${table}`)
            .get() as any;
          db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(
            Number(maxRow?.maxId || 0),
            table
          );
        }
      } catch (_) {}
    }
  });

  tx();

  // Clear stale lastSyncedMaxIdCache entries for tracked tables in active env
  for (const table of ROLLBACK_DELETE_ORDER) {
    try {
      delete lastSyncedMaxIdCache[getCollectionName(table)];
    } catch (_) {}
  }
}

/**
 * Executes a critical POS/Inventory mutation synchronously with strict all-or-nothing cloud semantics:
 * 1. Serializes with Cloud Firestore writes/pulls via per-env lock.
 * 2. Verifies active authenticated Cloud Firestore connection BEFORE mutating SQLite (throws 503 if offline).
 * 3. Pre-captures exact SQLite snapshots and max IDs.
 * 4. Executes local SQLite transaction.
 * 5. Commits all modified/inserted/deleted documents AND staged system_audit_logs in one atomic Firestore batch.
 * 6. On Firestore success: persists system_audit_logs locally and triggers afterCommit side effects.
 * 7. On Firestore failure: deterministically rolls back SQLite and rethrows 503 so local and cloud stay 100% identical.
 */
export async function runAtomicCloudOperation<T>(
  options: AtomicOperationOptions<T>
): Promise<{ response: T; isDuplicate: boolean }> {
  return runWithCloudWriteLock(async () => {
    await ensureCloudReadyForAtomicWrite();

    const cleanOpId = options.clientOperationId ? String(options.clientOperationId).trim() : null;
    let hadExistingOp = false;
    if (cleanOpId) {
      try {
        const ex = db
          .prepare("SELECT 1 as found FROM processed_operations WHERE client_operation_id = ?")
          .get(cleanOpId) as any;
        hadExistingOp = Boolean(ex?.found);
      } catch (_) {}
    }

    const prevMaxIds = capturePrevMaxIds();
    const snapshots = captureWatchSnapshots(options.watchSnapshots);

    // Execute caller's SQLite mutation
    const localOutcome = options.executeLocal();

    if (localOutcome.isDuplicate) {
      return {
        response: localOutcome.response,
        isDuplicate: true,
      };
    }

    const stagedSysRows = allocatePreparedSystemAuditLogs(localOutcome.sysAuditLogs || []);

    try {
      await commitAtomicFirestoreSyncMap(localOutcome.syncMap || {}, {
        userContext: options.userContext,
        deleteMap: localOutcome.deleteMap,
        inlineDocs:
          stagedSysRows.length > 0 ? { system_audit_logs: stagedSysRows } : undefined,
      });

      if (stagedSysRows.length > 0) {
        insertCommittedSystemAuditLogs(stagedSysRows);
      }

      if (typeof localOutcome.afterCommit === "function") {
        try {
          localOutcome.afterCommit();
        } catch (cbErr: any) {
          console.warn("[Atomic Op afterCommit warning]:", cbErr?.message || String(cbErr));
        }
      }

      return {
        response: localOutcome.response,
        isDuplicate: false,
      };
    } catch (cloudErr: any) {
      try {
        rollbackLocalState({
          prevMaxIds,
          snapshots,
          deletedRecordsRollback: localOutcome.deletedRecordsRollback,
          clientOperationId: cleanOpId,
          hadExistingOp,
        });
      } catch (rbErr: any) {
        console.error("[CRITICAL ATOMIC ROLLBACK ERROR]:", rbErr?.message || String(rbErr));
      }
      throw cloudErr;
    }
  });
}
