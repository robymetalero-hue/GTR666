process.env.TZ = 'America/La_Paz';

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { hashPassword, isPasswordHashed } from './authSecurity.ts';

// Helper to get current Bolivia time as ISO 8601 with offset
export function getBoliviaISOString(): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/La_Paz',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    const parts = formatter.formatToParts(new Date());
    const partMap = Object.fromEntries(parts.map(p => [p.type, p.value]));
    let hour = partMap.hour;
    if (hour === '24') hour = '00';
    return `${partMap.year}-${partMap.month}-${partMap.day}T${hour}:${partMap.minute}:${partMap.second}-04:00`;
  } catch (err) {
    const d = new Date();
    const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
    const boliviaTime = new Date(utc - (4 * 3600000));
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${boliviaTime.getFullYear()}-${pad(boliviaTime.getMonth() + 1)}-${pad(boliviaTime.getDate())}T${pad(boliviaTime.getHours())}:${pad(boliviaTime.getMinutes())}:${pad(boliviaTime.getSeconds())}-04:00`;
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';

export interface DbContext {
  isSandbox: boolean;
}

export const dbAsyncLocalStorage = new AsyncLocalStorage<DbContext>();

export function isCurrentContextSandbox(): boolean {
  const store = dbAsyncLocalStorage.getStore();
  if (store !== undefined) {
    return store.isSandbox;
  }
  const appEnv = String(process.env.APP_ENV || '').toLowerCase().trim();
  const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase().trim();
  if (appEnv === 'production') {
    return false;
  }
  if (
    appEnv === 'test' ||
    appEnv === 'sandbox' ||
    nodeEnv === 'test'
  ) {
    return true;
  }
  return false;
}

export const prodDbPath = path.resolve(process.cwd(), 'gtr_pos.db');
export const sandboxDbPath = path.resolve(process.cwd(), 'gtr_pos_sandbox.db');

export function getActiveDbPath(): string {
  return isCurrentContextSandbox() ? sandboxDbPath : prodDbPath;
}

export function ensureProdDbExists(): void {
  // T14: Do NOT automatically replace a valid production database with sandbox based on file size
  if (!fs.existsSync(prodDbPath)) {
    const backupPath = path.resolve(process.cwd(), 'gtr_pos.db.bak');
    if (fs.existsSync(backupPath)) {
      try {
        const tempCheckDb = new Database(backupPath, { readonly: true });
        const integrity = tempCheckDb.pragma('integrity_check(1)') as any[];
        tempCheckDb.close();
        const isOk = Array.isArray(integrity) && integrity[0]?.integrity_check === 'ok';
        if (!isOk) {
          console.warn('[Database Integrity Guard] Backup gtr_pos.db.bak failed integrity_check. Skipping automatic restore.');
          return;
        }
        fs.copyFileSync(backupPath, prodDbPath);
        console.log('[Database Integrity Guard] Restored production gtr_pos.db from verified backup copy.');
      } catch (err: any) {
        console.warn('[Database Integrity Guard] Failed to restore from backup:', err.message);
      }
    } else {
      console.log('[Database Integrity Guard] gtr_pos.db does not exist yet. Will be initialized fresh.');
    }
  }
}

function setupDbPragmas(databaseInstance: Database.Database) {
  databaseInstance.pragma('journal_mode = WAL');
  databaseInstance.pragma('synchronous = NORMAL');
  databaseInstance.pragma('temp_store = MEMORY');
  databaseInstance.pragma('cache_size = -16000'); // 16MB cache allocation
  databaseInstance.pragma('wal_autocheckpoint = 1000');
  try {
    databaseInstance.pragma('wal_checkpoint(PASSIVE)');
  } catch (chkErr: any) {
    console.warn('[SQLite Maintenance] Initial WAL checkpoint note:', chkErr.message);
  }
}


let prodDbInstance: Database.Database | null = null;
let sandboxDbInstance: Database.Database | null = null;

export function runDatabaseMigrations(targetDb: Database.Database) {
  try {
    const tableInfo = targetDb.prepare("PRAGMA table_info(processed_operations)").all() as any[];
    const hasClientOpId = tableInfo.some(c => c.name === 'client_operation_id');
    if (tableInfo.length > 0 && !hasClientOpId) {
      const legacyColNames = new Set(tableInfo.map((c: any) => c.name));
      const idExpr = legacyColNames.has('id') ? 'CAST(id AS TEXT)' : "hex(randomblob(8))";
      const typeExpr = legacyColNames.has('type') ? "COALESCE(type, 'legacy')" : (legacyColNames.has('operation_type') ? "COALESCE(operation_type, 'legacy')" : "'legacy'");
      const respExpr = legacyColNames.has('result') ? 'result' : (legacyColNames.has('response_body') ? 'response_body' : 'NULL');
      const hashExpr = legacyColNames.has('payload_hash') ? 'payload_hash' : 'NULL';
      const statusExpr = legacyColNames.has('status') ? "COALESCE(status, 'completed')" : "'completed'";
      const createdExpr = legacyColNames.has('created_at') ? "COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))" : "strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')";

      targetDb.exec(`
        ALTER TABLE processed_operations RENAME TO _legacy_processed_operations_mig;
        CREATE TABLE IF NOT EXISTS processed_operations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          client_operation_id TEXT UNIQUE NOT NULL,
          operation_type TEXT NOT NULL,
          payload_hash TEXT,
          response_body TEXT,
          status TEXT DEFAULT 'completed',
          created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
        );
        INSERT OR IGNORE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
        SELECT ${idExpr}, ${typeExpr}, ${hashExpr}, ${respExpr}, ${statusExpr}, ${createdExpr}
        FROM _legacy_processed_operations_mig
        WHERE ${idExpr} IS NOT NULL AND ${idExpr} != '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_processed_operations_op_id ON processed_operations (client_operation_id);
        CREATE INDEX IF NOT EXISTS idx_processed_operations_type ON processed_operations (operation_type);
        DROP TABLE IF EXISTS _legacy_processed_operations_mig;
      `);
      console.log("[Database Migration] Migrated processed_operations to canonical schema preserving legacy rows.");
    } else {
      targetDb.exec(`
        CREATE TABLE IF NOT EXISTS processed_operations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          client_operation_id TEXT UNIQUE NOT NULL,
          operation_type TEXT NOT NULL,
          payload_hash TEXT,
          response_body TEXT,
          status TEXT DEFAULT 'completed',
          created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_processed_operations_op_id ON processed_operations (client_operation_id);
        CREATE INDEX IF NOT EXISTS idx_processed_operations_type ON processed_operations (operation_type);
      `);
    }
  } catch (e: any) {
    console.warn("Migration warning (processed_operations):", e.message);
  }

  try {
    const offlineCols = targetDb.prepare("PRAGMA table_info(offline_pending_sales)").all() as any[];
    if (offlineCols.length > 0 && !offlineCols.some(c => c.name === 'initial_abono')) {
      targetDb.exec("ALTER TABLE offline_pending_sales ADD COLUMN initial_abono REAL DEFAULT 0.0;");
      console.log("[Database Migration] Added initial_abono column to offline_pending_sales.");
    }
  } catch (e: any) {}
}

export function ensureSafeAutoincrementSequence(
  targetDb: Database.Database = db,
  tables: string[] = [
    'sales',
    'sale_items',
    'cash_movements',
    'pending_sales',
    'pending_sale_items',
    'pending_sale_payments',
    'accounts_receivable',
    'credit_payments',
    'sale_returns'
  ]
): void {
  try {
    for (const table of tables) {
      const maxTableRow = targetDb.prepare(`SELECT COALESCE(MAX(id), 0) as max_id FROM ${table}`).get() as any;
      const maxDeletedRow = targetDb.prepare(`
        SELECT COALESCE(MAX(CAST(record_id AS INTEGER)), 0) as max_del_id
        FROM deleted_records
        WHERE table_name = ? AND record_id GLOB '[0-9]*' AND NOT (record_id GLOB '*[^0-9]*')
      `).get(table) as any;
      const seqRow = targetDb.prepare(`SELECT seq FROM sqlite_sequence WHERE name = ?`).get(table) as any;

      const maxId = Number(maxTableRow?.max_id || 0);
      const maxDelId = Number(maxDeletedRow?.max_del_id || 0);
      const currentSeq = Number(seqRow?.seq || 0);
      const targetSeq = Math.max(maxId, maxDelId, currentSeq);

      if (targetSeq > 0) {
        if (seqRow) {
          if (targetSeq > currentSeq) {
            targetDb.prepare(`UPDATE sqlite_sequence SET seq = ? WHERE name = ?`).run(targetSeq, table);
          }
        } else if (maxDelId > maxId) {
          targetDb.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`).run(table, targetSeq);
        }
      }
    }
  } catch (_) {}
}


export function ensureAllTablesAndMigrations(targetDb: Database.Database) {
targetDb.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT,
    role TEXT,
    permissions TEXT
  );

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    category TEXT,
    sku TEXT UNIQUE,
    stock INTEGER,
    price_unit REAL,
    price_bulk REAL,
    price_cost REAL,
    stock_alarm INTEGER,
    image TEXT,
    updated_at DATETIME DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    phone TEXT
  );

  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    total REAL,
    discount REAL,
    payment_method TEXT,
    user_id INTEGER,
    client_id INTEGER,
    exchange_rate REAL DEFAULT 6.96,
    currency TEXT DEFAULT 'BOB',
    cierre_id INTEGER DEFAULT NULL,
    notes TEXT DEFAULT NULL,
    client_operation_id TEXT DEFAULT NULL,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER,
    product_id INTEGER,
    product_name_snapshot TEXT,
    product_sku_snapshot TEXT,
    quantity INTEGER,
    price REAL,
    cost REAL DEFAULT NULL,
    price_type TEXT,
    discount_minor REAL,
    subtotal_minor REAL
  );

  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    closed_by INTEGER,
    total_sales REAL,
    closed_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS exchange_rate_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    username TEXT,
    old_rate REAL,
    new_rate REAL,
    changed_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS caja_cierres (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    username TEXT,
    admin_id INTEGER,
    admin_username TEXT,
    amount REAL,
    closed_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    observation TEXT,
    sales_count INTEGER
  );

  CREATE TABLE IF NOT EXISTS departments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS stock_arrivals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER,
    quantity INTEGER,
    arrival_price REAL,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS accounts_receivable (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER,
    client_id INTEGER,
    total_amount REAL,
    paid_amount REAL,
    remaining_amount REAL,
    status TEXT,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    due_date DATETIME DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS credit_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_receivable_id INTEGER,
    amount REAL,
    currency TEXT DEFAULT 'BOB',
    exchange_rate REAL DEFAULT 6.96,
    debt_reduction REAL DEFAULT NULL,
    payment_method TEXT,
    user_id INTEGER,
    registered_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS pending_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_name TEXT,
    destination TEXT,
    client_phone TEXT,
    transport_company TEXT DEFAULT NULL,
    total REAL DEFAULT 0.0,
    discount REAL DEFAULT 0.0,
    exchange_rate REAL DEFAULT 6.96,
    currency TEXT DEFAULT 'BOB',
    status TEXT DEFAULT 'pendiente', -- 'pendiente', 'completada', 'cancelada'
    paid_amount REAL DEFAULT 0.0,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS pending_sale_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pending_sale_id INTEGER,
    amount REAL,
    payment_method TEXT,
    user_id INTEGER,
    registered_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS pending_sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pending_sale_id INTEGER,
    product_id INTEGER,
    quantity INTEGER,
    price REAL
  );

  CREATE TABLE IF NOT EXISTS inventory_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER,
    product_name TEXT,
    product_sku TEXT,
    type TEXT, -- 'ingreso_compra', 'ingreso_devolucion', 'salida_venta', 'ajuste_incremento', 'ajuste_decremento'
    quantity INTEGER,
    price REAL,
    user_id INTEGER,
    username TEXT,
    reference TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS deleted_records (
    table_name TEXT,
    record_id TEXT,
    deleted_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    PRIMARY KEY (table_name, record_id)
  );

  CREATE TABLE IF NOT EXISTS incident_quarantine_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL,
    table_name TEXT NOT NULL,
    record_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    quarantined_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS offline_pending_sales (
    id TEXT PRIMARY KEY,
    client_operation_id TEXT UNIQUE,
    user_id INTEGER,
    user_name TEXT,
    client_id INTEGER,
    client_name TEXT,
    client_phone TEXT,
    total REAL,
    discount REAL,
    payment_method TEXT,
    initial_abono REAL DEFAULT 0.0,
    exchange_rate REAL,
    currency TEXT,
    notes TEXT,
    items_json TEXT,
    status TEXT DEFAULT 'pending',
    rejection_reason TEXT,
    approved_by INTEGER,
    approved_at DATETIME,
    resolved_sale_id INTEGER,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS cash_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id INTEGER UNIQUE,
    seller_username TEXT,
    current_balance REAL DEFAULT 0.0,
    last_settlement_at DATETIME DEFAULT NULL,
    updated_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS cash_movements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id INTEGER,
    sale_id INTEGER,
    type TEXT, -- 'venta', 'devolucion', 'ajuste', 'ingreso_manual', 'retiro_manual'
    amount REAL,
    currency TEXT DEFAULT 'BOB',
    payment_method TEXT,
    status TEXT DEFAULT 'pendiente', -- 'pendiente', 'liquidado'
    notes TEXT,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  CREATE TABLE IF NOT EXISTS cash_settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id INTEGER,
    seller_username TEXT,
    admin_id INTEGER,
    admin_username TEXT,
    period_start DATETIME,
    period_end DATETIME,
    calculated_amount REAL,
    delivered_amount REAL,
    difference REAL,
    notes TEXT,
    sale_ids TEXT, -- JSON array of sale IDs
    status TEXT, -- 'confirmada', 'con_diferencia', 'anulada_admin'
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );

  -- High-Performance Database Indexes
  CREATE INDEX IF NOT EXISTS idx_cash_accounts_seller_id ON cash_accounts (seller_id);
  CREATE INDEX IF NOT EXISTS idx_cash_movements_seller_id ON cash_movements (seller_id);
  CREATE INDEX IF NOT EXISTS idx_cash_movements_sale_id ON cash_movements (sale_id);
  CREATE INDEX IF NOT EXISTS idx_cash_settlements_seller_id ON cash_settlements (seller_id);
  CREATE INDEX IF NOT EXISTS idx_offline_pending_sales_status ON offline_pending_sales (status);
  CREATE INDEX IF NOT EXISTS idx_offline_pending_sales_op_id ON offline_pending_sales (client_operation_id);
  CREATE INDEX IF NOT EXISTS idx_deleted_records_lookup ON deleted_records (table_name, record_id);
  CREATE INDEX IF NOT EXISTS idx_sales_user_id ON sales (user_id);
  CREATE INDEX IF NOT EXISTS idx_sales_client_id ON sales (client_id);
  CREATE INDEX IF NOT EXISTS idx_sales_cierre_id ON sales (cierre_id);
  CREATE INDEX IF NOT EXISTS idx_sales_created_at ON sales (created_at);
  CREATE INDEX IF NOT EXISTS idx_sales_client_op_id ON sales (client_operation_id);

  CREATE INDEX IF NOT EXISTS idx_products_sku ON products (sku);
  CREATE INDEX IF NOT EXISTS idx_products_category ON products (category);
  CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products (updated_at);

  CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items (sale_id);
  CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id);

  CREATE INDEX IF NOT EXISTS idx_stock_arrivals_product_id ON stock_arrivals (product_id);
  CREATE INDEX IF NOT EXISTS idx_inventory_audit_logs_product_id ON inventory_audit_logs (product_id);
  CREATE INDEX IF NOT EXISTS idx_inventory_audit_logs_created_at ON inventory_audit_logs (created_at);

  CREATE INDEX IF NOT EXISTS idx_accounts_receivable_sale_id ON accounts_receivable (sale_id);
  CREATE INDEX IF NOT EXISTS idx_accounts_receivable_client_id ON accounts_receivable (client_id);
  CREATE INDEX IF NOT EXISTS idx_accounts_receivable_status ON accounts_receivable (status);

  CREATE INDEX IF NOT EXISTS idx_credit_payments_ar_id ON credit_payments (account_receivable_id);

  CREATE INDEX IF NOT EXISTS idx_pending_sales_status ON pending_sales (status);
  CREATE INDEX IF NOT EXISTS idx_pending_sale_items_sale_id ON pending_sale_items (pending_sale_id);
  CREATE INDEX IF NOT EXISTS idx_pending_sale_items_prod_id ON pending_sale_items (product_id);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    user_role TEXT NOT NULL,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT DEFAULT NULL,
    created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours')),
    updated_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
  );
  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions (user_id);
`);

// Seed default departments if they haven't been seeded yet
try {
  const seededRow = targetDb.prepare("SELECT value FROM settings WHERE key = 'departments_seeded'").get() as any;
  if (!seededRow) {
    const count = targetDb.prepare('SELECT COUNT(*) as count FROM departments').get() as any;
    if (!count || count.count === 0) {
      const defaults = ['Storage', 'Micro SDs', 'USBs', 'Electronics'];
      const stmt = targetDb.prepare('INSERT OR IGNORE INTO departments (name) VALUES (?)');
      for (const name of defaults) {
        stmt.run(name);
      }
      console.log("[Database] Successfully seeded default departments:", defaults);
    }
    targetDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('departments_seeded', 'true')").run();
  }
} catch (e: any) {
  console.error("Failed to seed default departments:", e.message);
}

// Clean up ghost default departments if no products are using them (one-time migration)
try {
  const cleanedRow = targetDb.prepare("SELECT value FROM settings WHERE key = 'migration_clean_ghost_departments'").get() as any;
  if (!cleanedRow) {
    const defaultsToDelete = ['Storage', 'Micro SDs', 'USBs', 'Electronics', 'Micro SD'];
    for (const name of defaultsToDelete) {
      const productUsing = targetDb.prepare("SELECT COUNT(*) as count FROM products WHERE category = ?").get(name) as any;
      if (!productUsing || productUsing.count === 0) {
        targetDb.prepare("DELETE FROM departments WHERE name = ?").run(name);
        console.log(`[Database Migration] Cleaned up unused default department: ${name}`);
      }
    }
    targetDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_clean_ghost_departments', 'true')").run();
  }
} catch (e: any) {
  console.error("Failed to run clean ghost departments migration:", e.message);
}

// Gracefully migrate existing databases
try {
  targetDb.exec("ALTER TABLE products ADD COLUMN price_cost REAL DEFAULT 0.0");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sales ADD COLUMN exchange_rate REAL DEFAULT 6.96");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sales ADD COLUMN currency TEXT DEFAULT 'BOB'");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sales ADD COLUMN cierre_id INTEGER DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE settings ADD COLUMN updated_at TEXT;");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE products ADD COLUMN image TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE products ADD COLUMN updated_at DATETIME DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE clients ADD COLUMN points INTEGER DEFAULT 0");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE users ADD COLUMN email TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN cost REAL DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN product_name_snapshot TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN product_sku_snapshot TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN price_type TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN discount_minor REAL DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_items ADD COLUMN subtotal_minor REAL DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sales ADD COLUMN notes TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sales ADD COLUMN client_operation_id TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN paid_amount REAL DEFAULT 0.0");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN transport_company TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN order_type TEXT DEFAULT 'envio'");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN valid_until DATETIME DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN reserve_stock INTEGER DEFAULT 1");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE pending_sales ADD COLUMN notes TEXT DEFAULT NULL");
} catch (e: any) {}

try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS product_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT NULL,
      color TEXT DEFAULT 'indigo',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
} catch (e: any) {
  console.error("Error creating product_groups:", e.message);
}

try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS product_group_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(group_id, product_id)
    );
  `);
} catch (e: any) {
  console.error("Error creating product_group_items:", e.message);
}

try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS inventory_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT,
      auditor_name TEXT DEFAULT NULL,
      store_name TEXT DEFAULT 'Almacén Principal',
      status TEXT DEFAULT 'en_progreso', -- 'en_progreso', 'pausado', 'finalizado', 'revisado_admin', 'cerrado', 'cancelado'
      mode TEXT DEFAULT 'BLIND', -- 'BLIND', 'STANDARD'
      override_segregation INTEGER DEFAULT 0,
      override_reason TEXT DEFAULT NULL,
      exclude_zero_stock INTEGER DEFAULT 1,
      sort_order TEXT DEFAULT 'category_name',
      notes TEXT,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME DEFAULT NULL,
      approved_at DATETIME DEFAULT NULL,
      approved_by_username TEXT DEFAULT NULL,
      total_products INTEGER DEFAULT 0,
      reviewed_products INTEGER DEFAULT 0,
      correct_products INTEGER DEFAULT 0,
      difference_products INTEGER DEFAULT 0,
      category_filter TEXT DEFAULT NULL
    );
  `);
} catch (e: any) {
  console.error("Error creating inventory_counts:", e.message);
}

try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN created_at DATETIME DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("UPDATE inventory_counts SET created_at = started_at WHERE created_at IS NULL AND started_at IS NOT NULL");
} catch (e: any) {}

try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS inventory_count_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_count_id INTEGER,
      product_id INTEGER,
      product_name TEXT,
      product_sku TEXT,
      expected_quantity INTEGER DEFAULT 0,
      expected_quantity_snapshot INTEGER DEFAULT 0,
      physical_quantity INTEGER DEFAULT 0,
      difference INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pendiente', -- 'pendiente', 'correcto', 'diferencia', 'no_encontrado', 'requiere_revision'
      movements_during_count INTEGER DEFAULT 0,
      had_movements_during_count INTEGER DEFAULT 0,
      recount_requested INTEGER DEFAULT 0,
      notes TEXT,
      reviewed_at DATETIME DEFAULT NULL
    );
  `);
} catch (e: any) {
  console.error("Error creating inventory_count_items:", e.message);
}

// Ensure columns exist on legacy tables
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN category_filter TEXT DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN mode TEXT DEFAULT 'BLIND'");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN auditor_name TEXT DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN store_name TEXT DEFAULT 'Almacén Principal'");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN override_segregation INTEGER DEFAULT 0");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN override_reason TEXT DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN exclude_zero_stock INTEGER DEFAULT 1");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN sort_order TEXT DEFAULT 'category_name'");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN approved_at DATETIME DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN approved_by_username TEXT DEFAULT NULL");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_count_items ADD COLUMN expected_quantity_snapshot INTEGER DEFAULT 0");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_count_items ADD COLUMN movements_during_count INTEGER DEFAULT 0");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE inventory_count_items ADD COLUMN recount_requested INTEGER DEFAULT 0");
} catch (e: any) {}

// FASE 4: Dedicated table for sale returns (auditoría sin alterar el comprobante original)
try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS sale_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      sale_item_id INTEGER,
      product_id INTEGER NOT NULL,
      product_name TEXT,
      product_sku TEXT,
      quantity INTEGER NOT NULL,
      refund_amount REAL NOT NULL,
      unit_price REAL NOT NULL,
      reason TEXT,
      user_id INTEGER,
      username TEXT,
      cashier_id INTEGER,
      cashier_username TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
} catch (e: any) {
  console.error("Error creating sale_returns table:", e.message);
}

// Create System Audit Logs table for advanced immutable auditing
try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS system_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT,
      category TEXT,
      module TEXT,
      action TEXT,
      severity TEXT,
      entity_type TEXT,
      entity_id TEXT,
      entity_name TEXT,
      user_id INTEGER,
      user_name TEXT,
      user_role TEXT,
      affected_user_id INTEGER,
      affected_user_name TEXT,
      before_data TEXT,
      after_data TEXT,
      changed_fields TEXT,
      quantity_before INTEGER,
      quantity_changed INTEGER,
      quantity_after INTEGER,
      price_before REAL,
      price_after REAL,
      currency TEXT,
      exchange_rate REAL,
      reason TEXT,
      result TEXT,
      status TEXT,
      related_sale_id INTEGER,
      related_ticket TEXT,
      related_product_id INTEGER,
      related_cash_id INTEGER,
      related_inventory_movement_id INTEGER,
      related_session_id TEXT,
      source_module TEXT,
      device_info TEXT,
      user_agent TEXT,
      ip_address TEXT,
      error_code TEXT,
      error_message TEXT,
      metadata TEXT,
      correlation_id TEXT,
      transaction_id TEXT,
      created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
    );

    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_created_at ON system_audit_logs (created_at);
    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_category ON system_audit_logs (category);
    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_user_name ON system_audit_logs (user_name);
    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_related_product_id ON system_audit_logs (related_product_id);
    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_related_ticket ON system_audit_logs (related_ticket);
    CREATE INDEX IF NOT EXISTS idx_system_audit_logs_event_type ON system_audit_logs (event_type);
  `);
} catch (e: any) {
  console.error("Error creating system_audit_logs:", e.message);
}

// Ensure additional columns are present on the database
try {
  targetDb.exec(`ALTER TABLE system_audit_logs ADD COLUMN correlation_id TEXT;`);
} catch (e) {}
try {
  targetDb.exec(`ALTER TABLE system_audit_logs ADD COLUMN transaction_id TEXT;`);
} catch (e) {}

// Database triggers to enforce database-level immutability
try {
  targetDb.exec(`
    CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_update
    BEFORE UPDATE ON system_audit_logs
    BEGIN
      SELECT RAISE(FAIL, 'system_audit_logs are immutable and cannot be updated');
    END;
  `);
} catch (e) {}
try {
  targetDb.exec(`
    CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_delete
    BEFORE DELETE ON system_audit_logs
    BEGIN
      SELECT RAISE(FAIL, 'system_audit_logs are immutable and cannot be deleted');
    END;
  `);
} catch (e) {}

// Create firestore_transaction_ledger table for strict transaction hash validation and audit
try {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS firestore_transaction_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tx_hash TEXT UNIQUE NOT NULL,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      user_id INTEGER,
      user_name TEXT,
      user_role TEXT,
      payload_checksum TEXT,
      status TEXT NOT NULL,
      created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%S-04:00', 'now', '-4 hours'))
    );

    CREATE INDEX IF NOT EXISTS idx_firestore_tx_hash ON firestore_transaction_ledger (tx_hash);
    CREATE INDEX IF NOT EXISTS idx_firestore_tx_table_record ON firestore_transaction_ledger (table_name, record_id);
    CREATE INDEX IF NOT EXISTS idx_firestore_tx_user ON firestore_transaction_ledger (user_name);
    CREATE INDEX IF NOT EXISTS idx_firestore_tx_created_at ON firestore_transaction_ledger (created_at);
  `);
} catch (e: any) {
  console.error("Error creating firestore_transaction_ledger:", e.message);
}

try {
  targetDb.exec(`
    DROP TRIGGER IF EXISTS prevent_firestore_ledger_update;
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
  `);
} catch (e) {}
try {
  targetDb.exec(`
    CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_delete
    BEFORE DELETE ON firestore_transaction_ledger
    BEGIN
      SELECT RAISE(FAIL, 'firestore_transaction_ledger entries are immutable and cannot be deleted');
    END;
  `);
} catch (e) {}

// Zero-Defect Layer 1: Engine-level Anti-Ghost & Financial Invariant Triggers
try {
  targetDb.exec(`
    DROP TRIGGER IF EXISTS trg_block_ghost_sales;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_sales
    BEFORE INSERT ON sales
    WHEN (NEW.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM deleted_records WHERE table_name = 'sales' AND record_id = CAST(NEW.id AS TEXT)
    ))
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_block_ghost_sale_items;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_sale_items
    BEFORE INSERT ON sale_items
    WHEN (
      (NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'sale_items' AND record_id = CAST(NEW.id AS TEXT)))
      OR (NEW.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'sales' AND record_id = CAST(NEW.sale_id AS TEXT)))
    )
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: sale_item or parent sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_block_ghost_cash_movements;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_cash_movements
    BEFORE INSERT ON cash_movements
    WHEN (
      (NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'cash_movements' AND record_id = CAST(NEW.id AS TEXT)))
      OR (NEW.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'sales' AND record_id = CAST(NEW.sale_id AS TEXT)))
    )
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: cash_movement or parent sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_block_ghost_pending_sales;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_pending_sales
    BEFORE INSERT ON pending_sales
    WHEN (NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'pending_sales' AND record_id = CAST(NEW.id AS TEXT)))
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: pending_sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_block_ghost_pending_sale_items;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_pending_sale_items
    BEFORE INSERT ON pending_sale_items
    WHEN (
      (NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'pending_sale_items' AND record_id = CAST(NEW.id AS TEXT)))
      OR (NEW.pending_sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'pending_sales' AND record_id = CAST(NEW.pending_sale_id AS TEXT)))
    )
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: pending_sale_item or parent pending_sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_block_ghost_accounts_receivable;
    CREATE TRIGGER IF NOT EXISTS trg_block_ghost_accounts_receivable
    BEFORE INSERT ON accounts_receivable
    WHEN (
      (NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'accounts_receivable' AND record_id = CAST(NEW.id AS TEXT)))
      OR (NEW.sale_id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_records WHERE table_name = 'sales' AND record_id = CAST(NEW.sale_id AS TEXT)))
    )
    BEGIN
      SELECT RAISE(ABORT, 'GHOST_RECORD_BLOCKED: accounts_receivable or parent sale is in deleted_records');
    END;

    DROP TRIGGER IF EXISTS trg_invariant_product_stock;
    CREATE TRIGGER IF NOT EXISTS trg_invariant_product_stock
    BEFORE UPDATE OF stock ON products
    WHEN NEW.stock < 0
    BEGIN
      SELECT RAISE(ABORT, 'NEGATIVE_STOCK_FORBIDDEN: product stock cannot be negative');
    END;

    DROP TRIGGER IF EXISTS trg_invariant_ar_bounds;
    CREATE TRIGGER IF NOT EXISTS trg_invariant_ar_bounds
    BEFORE UPDATE ON accounts_receivable
    WHEN NEW.remaining_amount < -0.01 OR NEW.remaining_amount > NEW.total_amount + 0.01
    BEGIN
      SELECT RAISE(ABORT, 'AR_BALANCE_OUT_OF_BOUNDS: remaining_amount must be between 0 and total_amount');
    END;

    DROP TRIGGER IF EXISTS trg_invariant_ar_insert_bounds;
    CREATE TRIGGER IF NOT EXISTS trg_invariant_ar_insert_bounds
    BEFORE INSERT ON accounts_receivable
    WHEN NEW.remaining_amount < -0.01 OR NEW.remaining_amount > NEW.total_amount + 0.01
    BEGIN
      SELECT RAISE(ABORT, 'AR_BALANCE_OUT_OF_BOUNDS: remaining_amount must be between 0 and total_amount');
    END;

    DROP TRIGGER IF EXISTS trg_invariant_client_points;
    CREATE TRIGGER IF NOT EXISTS trg_invariant_client_points
    BEFORE UPDATE OF points ON clients
    WHEN NEW.points < 0
    BEGIN
      SELECT RAISE(ABORT, 'NEGATIVE_POINTS_FORBIDDEN: client points cannot be negative');
    END;
  `);
} catch (e: any) {
  console.warn("Error installing zero-defect triggers:", e.message);
}

  runDatabaseMigrations(targetDb);
  ensureSafeAutoincrementSequence(targetDb);
// Additive and safe unique indexes with pre-deduplication check
try {
  const dupSales = targetDb.prepare(`
    SELECT client_operation_id, COUNT(*) as c 
    FROM sales 
    WHERE client_operation_id IS NOT NULL AND client_operation_id != '' 
    GROUP BY client_operation_id 
    HAVING c > 1
  `).all() as any[];
  for (const d of dupSales) {
    const rows = targetDb.prepare('SELECT id FROM sales WHERE client_operation_id = ? ORDER BY id ASC').all(d.client_operation_id) as any[];
    for (let i = 1; i < rows.length; i++) {
      targetDb.prepare("UPDATE sales SET client_operation_id = client_operation_id || '-dup-' || id WHERE id = ?").run(rows[i].id);
    }
  }
  targetDb.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_unique_client_op_id ON sales (client_operation_id) WHERE client_operation_id IS NOT NULL AND client_operation_id != '';");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE sale_returns ADD COLUMN client_operation_id TEXT DEFAULT NULL;");
} catch (e: any) {}
try {
  targetDb.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sale_returns_client_op_id ON sale_returns (client_operation_id) WHERE client_operation_id IS NOT NULL AND client_operation_id != '';");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE credit_payments ADD COLUMN client_operation_id TEXT DEFAULT NULL;");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE credit_payments ADD COLUMN currency TEXT DEFAULT 'BOB';");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE credit_payments ADD COLUMN exchange_rate REAL DEFAULT 6.96;");
} catch (e: any) {}
try {
  targetDb.exec("ALTER TABLE credit_payments ADD COLUMN debt_reduction REAL DEFAULT NULL;");
} catch (e: any) {}
try {
  targetDb.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_payments_op_id ON credit_payments (client_operation_id) WHERE client_operation_id IS NOT NULL AND client_operation_id != '';");
} catch (e: any) {}

try {
  targetDb.exec("ALTER TABLE inventory_counts ADD COLUMN applied_at DATETIME DEFAULT NULL;");
} catch (e: any) {}

// Seed exchange rate default
try {
  const hasRate = targetDb.prepare('SELECT value FROM settings WHERE key = ?').get('exchange_rate') as any;
  if (!hasRate || !hasRate.value) {
    const latestAudit = targetDb.prepare('SELECT new_rate FROM exchange_rate_audit ORDER BY id DESC LIMIT 1').get() as any;
    const initialRate = (latestAudit && latestAudit.new_rate && !isNaN(parseFloat(latestAudit.new_rate)))
      ? String(latestAudit.new_rate)
      : '6.96';
    targetDb.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('exchange_rate', initialRate, getBoliviaISOString());
  }
} catch (e) {}

// Seed Admin Users
const seedUser = (username: string, email: string, pass: string) => {
  const exists = targetDb.prepare('SELECT id, password FROM users WHERE username = ?').get(username) as any;
  const permissions = JSON.stringify({
    create_sales: true,
    add_to_cart: true,
    remove_from_cart: true,
    change_quantities: true,
    clear_cart: true,
    apply_discounts: true,
    modify_prices: true,
    select_price_unit: true,
    select_price_bulk: true,
    sell_below_price: true,
    sell_below_cost: true,
    cancel_before_confirm: true,
    void_confirmed_sale: true,
    edit_sale: true,
    make_refunds: true,
    reprint_tickets: true,
    view_past_sales: true,
    view_own_sales_only: false,
    view_other_sales: true,
    create_pending_sales: true,
    edit_pending_sales: true,
    delete_pending_sales: true,
    complete_pending_sales: true,
    view_inventory: true,
    view_stock_available: true,
    view_sale_prices: true,
    view_wholesale_prices: true,
    view_purchase_prices: true,
    view_costs: true,
    view_profits: true,
    add_products: true,
    edit_products: true,
    delete_products: true,
    increase_stock: true,
    decrease_stock: true,
    inventory_adjustments: true,
    view_stock_movements: true,
    physical_control_checklist: true,
    confirm_stock_differences: true,
    correct_stock_differences: true,
    view_own_cash_accumulated: true,
    view_own_sales_detail: true,
    view_own_tickets: true,
    view_other_cash: true,
    reset_own_cash: true,
    reset_other_cash: true,
    view_reset_history: true,
    register_withdrawals: true,
    register_manual_incomes: true,
    modify_cash_movements: true,
    view_dashboard: true,
    view_total_sales: true,
    view_revenues: true,
    view_costs_admin: true,
    view_profits_admin: true,
    view_utility_percentages: true,
    view_exchange_rate: true,
    modify_exchange_rate: true,
    view_general_reports: true,
    export_info: true,
    admin_users: true,
    admin_permissions: true,
    view_audit: true,
    view_reports: true // legacy
  });
  const securePass = isPasswordHashed(pass) ? pass : hashPassword(pass);
  if (!exists) {
    const totalUserCount = (targetDb.prepare('SELECT count(*) as count FROM users').get() as any)?.count || 0;
    if (totalUserCount === 0) {
      targetDb.prepare('INSERT INTO users (username, password, role, permissions, email) VALUES (?, ?, ?, ?, ?)')
        .run(username, securePass, 'admin', permissions, email);
    }
  } else {
    // CRITICAL: NEVER overwrite existing custom password!
    // Only upgrade plaintext password to scrypt if legacy unhashed password exists
    const currentPass = exists.password;
    if (currentPass && !isPasswordHashed(currentPass)) {
      const finalPass = hashPassword(currentPass);
      targetDb.prepare('UPDATE users SET password = ? WHERE username = ?').run(finalPass, username);
    }
  }
};

try {
  seedUser('admin', 'robymetalero@gmail.com', '1234');
  seedUser('roby', 'robymetalero@gmail.com', '1234');

  // Automatic Migration: Upgrade all existing user records with plaintext passwords to scrypt hashes
  const allUsers = targetDb.prepare('SELECT id, username, password FROM users').all() as any[];
  for (const u of allUsers) {
    if (u.password && !isPasswordHashed(u.password)) {
      const hashed = hashPassword(u.password);
      targetDb.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashed, u.id);
      console.log(`[Database Migration] Migrated password for user '${u.username}' to secure scrypt hash.`);
    }
  }
} catch (e: any) {
  console.error("Error seeding users or migrating passwords:", e.message);
}

// Seed Demo Products
try {
  targetDb.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('seeded_products', 'true');
} catch (e) {}

}

export function getProdDb(): Database.Database {
  if (process.env.APP_ENV === 'test') {
    throw new Error("[Security Guard] Access to production database (gtr_pos.db) is strictly forbidden when APP_ENV=test.");
  }
  if (!prodDbInstance) {
    ensureProdDbExists();
    prodDbInstance = new Database(prodDbPath, { timeout: 10000 });
    setupDbPragmas(prodDbInstance);
    ensureAllTablesAndMigrations(prodDbInstance);
  }
  return prodDbInstance;
}

export function getSandboxDb(): Database.Database {
  if (!sandboxDbInstance) {
    ensureProdDbExists();
    const minValidBytes = 200 * 1024;
    let needsClone = !fs.existsSync(sandboxDbPath);
    if (!needsClone) {
      try {
        if (fs.statSync(sandboxDbPath).size < minValidBytes && fs.existsSync(prodDbPath) && fs.statSync(prodDbPath).size >= minValidBytes) {
          needsClone = true;
        }
      } catch {}
    }
    if (needsClone && fs.existsSync(prodDbPath)) {
      try {
        fs.copyFileSync(prodDbPath, sandboxDbPath);
        console.log("[Sandbox Isolation] Cloned initial gtr_pos.db snapshot to gtr_pos_sandbox.db");
      } catch (err: any) {
        console.warn("[Sandbox Isolation] Failed to clone initial database:", err.message);
      }
    }
    sandboxDbInstance = new Database(sandboxDbPath, { timeout: 10000 });
    setupDbPragmas(sandboxDbInstance);
    ensureAllTablesAndMigrations(sandboxDbInstance);
  }
  return sandboxDbInstance;
}

export function getActiveDb(): Database.Database {
  return isCurrentContextSandbox() ? getSandboxDb() : getProdDb();
}

export const db = new Proxy({} as Database.Database, {
  get(target, prop, receiver) {
    const activeDb = getActiveDb();
    const val = (activeDb as any)[prop];
    if (typeof val === "function") {
      return val.bind(activeDb);
    }
    return val;
  }
});

const walMaintenanceInterval = setInterval(() => {
  try {
    if (prodDbInstance) prodDbInstance.pragma("wal_checkpoint(PASSIVE)");
    if (sandboxDbInstance) sandboxDbInstance.pragma("wal_checkpoint(PASSIVE)");
  } catch (err: any) {
    console.warn("[SQLite Maintenance] Periodic wal_checkpoint error:", err.message);
  }
}, 10 * 60 * 1000);

if (typeof walMaintenanceInterval.unref === "function") {
  walMaintenanceInterval.unref();
}

export function cloneProductionToSandbox() {
  if (!fs.existsSync(prodDbPath)) {
    throw new Error("La base de datos de producción gtr_pos.db no existe.");
  }
  try {
    getProdDb().pragma("wal_checkpoint(PASSIVE)");
  } catch (_) {}
  if (sandboxDbInstance) {
    try {
      sandboxDbInstance.close();
    } catch (_) {}
    sandboxDbInstance = null;
  }
  try {
    if (fs.existsSync(sandboxDbPath)) fs.unlinkSync(sandboxDbPath);
    if (fs.existsSync(sandboxDbPath + "-wal")) fs.unlinkSync(sandboxDbPath + "-wal");
    if (fs.existsSync(sandboxDbPath + "-shm")) fs.unlinkSync(sandboxDbPath + "-shm");
  } catch (_) {}
  fs.copyFileSync(prodDbPath, sandboxDbPath);
  const sDb = getSandboxDb();
  const count = (sDb.prepare("SELECT count(*) as count FROM products").get() as any)?.count || 0;
  console.log("[Sandbox Isolation] Cloned fresh production database to sandbox with " + count + " products.");
  return {
    success: true,
    message: "Base de datos de pruebas (Sandbox) sincronizada con éxito (" + count + " productos reales).",
    productsCount: count
  };
}

try {
  ensureAllTablesAndMigrations(getProdDb());
} catch (e: any) {
  console.warn("Error running prod table setup:", e.message);
}
try {
  ensureAllTablesAndMigrations(getSandboxDb());
} catch (e: any) {
  console.warn("Error running sandbox table setup:", e.message);
}

const SENSITIVE_FIELDS = [
  "password",
  "passwordhash",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "apikey",
  "cookie",
  "contrasena",
  "clave",
  "pwd",
  "pin"
];

function sanitizeAuditData(data: any): any {
  if (data === undefined || data === null) return null;
  if (typeof data === 'string') {
    const lower = data.toLowerCase();
    if (SENSITIVE_FIELDS.some(f => lower.includes(f))) {
      try {
        const parsed = JSON.parse(data);
        if (typeof parsed === 'object' && parsed !== null) {
          return JSON.stringify(sanitizeAuditData(parsed));
        }
      } catch (e) {}
      return "[REDACTED/CENSURADO]";
    }
    return data;
  }
  if (Array.isArray(data)) {
    return data.map(item => sanitizeAuditData(item));
  }
  if (typeof data === 'object') {
    const copy = { ...data };
    for (const key of Object.keys(copy)) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_FIELDS.some(f => lowerKey.includes(f))) {
        copy[key] = "[REDACTED/CENSURADO]";
      } else {
        copy[key] = sanitizeAuditData(copy[key]);
      }
    }
    return copy;
  }
  return data;
}

export function buildSystemAuditLogRow(log: any) {
  const rawBefore = log.beforeData !== undefined ? log.beforeData : log.before_data;
  const rawAfter = log.afterData !== undefined ? log.afterData : log.after_data;
  const rawChanged = log.changedFields !== undefined ? log.changedFields : log.changed_fields;
  const rawMetadata = log.metadata;

  const sanitizedBeforeObj = sanitizeAuditData(rawBefore);
  const sanitizedAfterObj = sanitizeAuditData(rawAfter);
  const sanitizedChangedObj = sanitizeAuditData(rawChanged);
  const sanitizedMetadataObj = sanitizeAuditData(rawMetadata);

  const beforeStr = sanitizedBeforeObj ? (typeof sanitizedBeforeObj === 'object' ? JSON.stringify(sanitizedBeforeObj) : String(sanitizedBeforeObj)) : null;
  const afterStr = sanitizedAfterObj ? (typeof sanitizedAfterObj === 'object' ? JSON.stringify(sanitizedAfterObj) : String(sanitizedAfterObj)) : null;
  const changedStr = sanitizedChangedObj ? (typeof sanitizedChangedObj === 'object' ? JSON.stringify(sanitizedChangedObj) : String(sanitizedChangedObj)) : null;
  const metadataStr = sanitizedMetadataObj ? (typeof sanitizedMetadataObj === 'object' ? JSON.stringify(sanitizedMetadataObj) : String(sanitizedMetadataObj)) : null;

  const pickVal = (a: any, b: any, fallback: any = null) =>
    (a !== undefined && a !== null) ? a : ((b !== undefined && b !== null) ? b : fallback);

  const rawEntityId = pickVal(log.entityId, log.entity_id, null);

  return {
    event_type: log.eventType || log.event_type || null,
    category: log.category || null,
    module: log.module || null,
    action: log.action || null,
    severity: log.severity || 'info',
    entity_type: log.entityType || log.entity_type || null,
    entity_id: rawEntityId !== null ? String(rawEntityId) : null,
    entity_name: log.entityName || log.entity_name || null,
    user_id: pickVal(log.userId, log.user_id, null),
    user_name: log.userName || log.user_name || null,
    user_role: log.userRole || log.user_role || null,
    affected_user_id: pickVal(log.affectedUserId, log.affected_user_id, null),
    affected_user_name: log.affectedUserName || log.affected_user_name || null,
    before_data: beforeStr,
    after_data: afterStr,
    changed_fields: changedStr,
    quantity_before: pickVal(log.quantityBefore, log.quantity_before, null),
    quantity_changed: pickVal(log.quantityChanged, log.quantity_changed, null),
    quantity_after: pickVal(log.quantityAfter, log.quantity_after, null),
    price_before: pickVal(log.priceBefore, log.price_before, null),
    price_after: pickVal(log.priceAfter, log.price_after, null),
    currency: log.currency || null,
    exchange_rate: pickVal(log.exchangeRate, log.exchange_rate, null),
    reason: log.reason || null,
    result: log.result || null,
    status: log.status || 'success',
    related_sale_id: pickVal(log.relatedSaleId, log.related_sale_id, null),
    related_ticket: log.relatedTicket || log.related_ticket || null,
    related_product_id: pickVal(log.relatedProductId, log.related_product_id, null),
    related_cash_id: pickVal(log.relatedCashId, log.related_cash_id, null),
    related_inventory_movement_id: pickVal(log.relatedInventoryMovementId, log.related_inventory_movement_id, null),
    related_session_id: pickVal(log.relatedSessionId, log.related_session_id, null),
    source_module: log.sourceModule || log.source_module || null,
    device_info: log.deviceInfo || log.device_info || null,
    user_agent: log.userAgent || log.user_agent || null,
    ip_address: log.ipAddress || log.ip_address || null,
    error_code: log.errorCode || log.error_code || null,
    error_message: log.errorMessage || log.error_message || null,
    metadata: metadataStr,
    correlation_id: log.correlationId || log.correlation_id || null,
    transaction_id: log.transactionId || log.transaction_id || null,
    created_at: log.createdAt || log.created_at || getBoliviaISOString()
  };
}

export function allocatePreparedSystemAuditLogs(logs: any[]): any[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) as maxId FROM system_audit_logs').get() as any;
  let seqMax = 0;
  try {
    const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'system_audit_logs'").get() as any;
    seqMax = Number(seqRow?.seq || 0);
  } catch (_) {}
  let nextId = Math.max(Number(maxRow?.maxId || 0), seqMax) + 1;
  return logs.map((log) => ({
    id: nextId++,
    ...buildSystemAuditLogRow(log)
  }));
}

export function insertCommittedSystemAuditLogs(rows: any[]): number[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO system_audit_logs (
      id,
      event_type, category, module, action, severity,
      entity_type, entity_id, entity_name,
      user_id, user_name, user_role,
      affected_user_id, affected_user_name,
      before_data, after_data, changed_fields,
      quantity_before, quantity_changed, quantity_after,
      price_before, price_after, currency, exchange_rate,
      reason, result, status,
      related_sale_id, related_ticket, related_product_id,
      related_cash_id, related_inventory_movement_id, related_session_id,
      source_module, device_info, user_agent, ip_address,
      error_code, error_message, metadata, correlation_id, transaction_id, created_at
    ) VALUES (
      ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
  `);
  const insertedIds: number[] = [];
  const tx = db.transaction((items: any[]) => {
    for (const r of items) {
      stmt.run(
        r.id,
        r.event_type, r.category, r.module, r.action, r.severity,
        r.entity_type, r.entity_id, r.entity_name,
        r.user_id, r.user_name, r.user_role,
        r.affected_user_id, r.affected_user_name,
        r.before_data, r.after_data, r.changed_fields,
        r.quantity_before, r.quantity_changed, r.quantity_after,
        r.price_before, r.price_after, r.currency, r.exchange_rate,
        r.reason, r.result, r.status,
        r.related_sale_id, r.related_ticket, r.related_product_id,
        r.related_cash_id, r.related_inventory_movement_id, r.related_session_id,
        r.source_module, r.device_info, r.user_agent, r.ip_address,
        r.error_code, r.error_message, r.metadata, r.correlation_id, r.transaction_id, r.created_at
      );
      insertedIds.push(Number(r.id));
    }
    const maxInserted = Math.max(...insertedIds);
    try {
      const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'system_audit_logs'").get() as any;
      if (!seqRow || Number(seqRow.seq || 0) < maxInserted) {
        db.prepare("INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('system_audit_logs', ?)").run(maxInserted);
      }
    } catch (_) {}
  });
  tx(rows);
  return insertedIds;
}

export function insertSystemAuditLog(log: any) {
  try {
    const stmt = db.prepare(`
      INSERT INTO system_audit_logs (
        event_type, category, module, action, severity,
        entity_type, entity_id, entity_name,
        user_id, user_name, user_role,
        affected_user_id, affected_user_name,
        before_data, after_data, changed_fields,
        quantity_before, quantity_changed, quantity_after,
        price_before, price_after, currency, exchange_rate,
        reason, result, status,
        related_sale_id, related_ticket, related_product_id,
        related_cash_id, related_inventory_movement_id, related_session_id,
        source_module, device_info, user_agent, ip_address,
        error_code, error_message, metadata, correlation_id, transaction_id, created_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);

    const row = buildSystemAuditLogRow(log);
    const result = stmt.run(
      row.event_type,
      row.category,
      row.module,
      row.action,
      row.severity,
      row.entity_type,
      row.entity_id,
      row.entity_name,
      row.user_id,
      row.user_name,
      row.user_role,
      row.affected_user_id,
      row.affected_user_name,
      row.before_data,
      row.after_data,
      row.changed_fields,
      row.quantity_before,
      row.quantity_changed,
      row.quantity_after,
      row.price_before,
      row.price_after,
      row.currency,
      row.exchange_rate,
      row.reason,
      row.result,
      row.status,
      row.related_sale_id,
      row.related_ticket,
      row.related_product_id,
      row.related_cash_id,
      row.related_inventory_movement_id,
      row.related_session_id,
      row.source_module,
      row.device_info,
      row.user_agent,
      row.ip_address,
      row.error_code,
      row.error_message,
      row.metadata,
      row.correlation_id,
      row.transaction_id,
      row.created_at
    );
    return result.lastInsertRowid;
  } catch (err: any) {
    console.error("Failed to insert system audit log:", err.message);
    return null;
  }
}

export function backfillMissingLogs() {
  // Permanently disabled: Never run automatic modifications, synthetic adjustments, or artificial inserts into audit logs.
  return;
}

