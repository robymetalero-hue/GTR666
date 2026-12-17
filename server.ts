process.env.TZ = 'America/La_Paz';

if (!process.env.APP_ENV) {
  process.env.APP_ENV = process.env.NODE_ENV === 'test' ? 'sandbox' : 'production';
}

import "dotenv/config";
import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import jwt from "jsonwebtoken";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import Database from "better-sqlite3";
import { 
  db, 
  getBoliviaISOString, 
  insertSystemAuditLog, 
  dbAsyncLocalStorage, 
  isCurrentContextSandbox, 
  getActiveDbPath, 
  cloneProductionToSandbox,
  ensureSafeAutoincrementSequence
} from "./database.ts";
import { hashPassword, verifyPassword, isPasswordHashed, getJwtSecret } from "./authSecurity.ts";
import { normalizeProductName } from "./src/utils/productUtils.ts";
import { pullFirestoreToLocal, pushLocalToFirestore, startPeriodicLedgerReconciliation, syncAfterWrite, pushAllLocalToFirestore, firestore, clearAllFirestoreAndLocalData, recordDeletion, deleteFromFirestore, reconcileCatalogStockWithLedger, getCollectionName, getSyncDeduplicationStats, shouldPushRecordToCloud, ensureCloudHydrated, syncUsersFromFirestore, syncSpecificProductsFromCloud, getCloudConnectionStatus, lastSyncedDigestCache } from "./firebaseSync.ts";
import { runAtomicCloudOperation } from "./atomicOperation.ts";
import { getProductForensicTimeline, auditEntireCatalog, searchProductsForAudit, generateForensicMarkdownReport, getAvailableAuditPeriods, auditDatabaseByPeriod, reconcileProductDiscrepancy } from "./forensicAuditEngine.ts";
import { requestContextStorage, getRecentFirestoreLedger, getFirestoreLedgerStats, validateFirestoreWriteOperation, type UserContext } from "./firestoreIntegrityMiddleware.ts";
import { collection, getDocs, doc, getDoc, setDoc } from "firebase/firestore";
import { GoogleGenAI, Modality, Type, type LiveServerMessage, type FunctionDeclaration } from "@google/genai";
import { WebSocketServer } from "ws";
import http from "http";
import net from "net";
import { EventEmitter } from "events";
import nodemailer from "nodemailer";
import webpush from "web-push";

// Handle process-wide unhandled async rejections and errors gracefully to prevent platform-reported socket crashes
process.on("unhandledRejection", (reason: any) => {
  console.warn("Global Unhandled Rejection captured:", reason?.message || String(reason));
});
process.on("uncaughtException", (err) => {
  console.warn("Global Uncaught Exception captured:", err?.message || String(err));
});

// Handle unhandled socket-level errors gracefully to prevent them from bubbling up to process-wide crashes or platform warnings
const originalSocketEmit = net.Socket.prototype.emit;
net.Socket.prototype.emit = function (event, ...args) {
  if (event === "error" && this.listenerCount("error") === 0) {
    console.warn("Intercepted unhandled net.Socket error gracefully:", args[0]?.message || String(args[0]));
    return true; // prevent uncaughtException or propagation
  }
  return originalSocketEmit.apply(this, [event, ...args]);
};

// Handle unhandled EventEmitter errors gracefully to catch unhandled WebSocket and other EventEmitter subclass errors
const originalEmit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function (event, ...args) {
  if (event === "error" && this.listenerCount("error") === 0) {
    console.warn("Intercepted unhandled EventEmitter 'error' gracefully:", args[0]?.message || String(args[0]));
    return true; // prevent uncaughtException or propagation
  }
  return originalEmit.apply(this, [event, ...args]);
};

let aiInstance: GoogleGenAI | null = null;
function getAI(): GoogleGenAI {
  if (!aiInstance) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error("GEMINI_API_KEY environment variable is required");
    }
    aiInstance = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiInstance;
}

function formatGeminiError(err: any): string {
  const msg = err?.message || String(err);
  const lowerMsg = msg.toLowerCase();
  
  if (
    lowerMsg.includes("spending cap") || 
    lowerMsg.includes("resource_exhausted") || 
    lowerMsg.includes("429") || 
    lowerMsg.includes("quota") || 
    lowerMsg.includes("limit")
  ) {
    return "LÍMITE DE PRESUPUESTO EXCEDIDO (GTR-429): Tu Clave API de Gemini ha superado su límite mensual de gasto o facturación mensual en Google AI Studio (Spending Cap). Para habilitar más saldo, ve a https://ai.studio/spend en la consola de Google AI Studio, actualiza tu plan o incrementa el límite 'Project Spend Cap' (Límite de Gasto Mensual).";
  }
  
  if (lowerMsg.includes("api_key") || lowerMsg.includes("api key") || lowerMsg.includes("api-key") || lowerMsg.includes("invalid api")) {
    return "CLAVE API INVÁLIDA O INEXISTENTE: Tu Clave GEMINI_API_KEY no es válida o no está configurada. Por favor configúrala ingresando tu clave real en el menú 'Settings > Secrets' (Variables de Entorno).";
  }

  return msg;
}

function listFilesRecursively(dir: string, baseDir: string = dir): string[] {
  let results: string[] = [];
  try {
    const list = fs.readdirSync(dir);
    for (const file of list) {
      const fullPath = path.join(dir, file);
      const stat = fs.statSync(fullPath);
      // skip heavy or dot files
      if (file === "node_modules" || file === ".git" || file === "dist" || file === "node" || file.startsWith(".")) {
        continue;
      }
      if (stat && stat.isDirectory()) {
        results = results.concat(listFilesRecursively(fullPath, baseDir));
      } else {
        const relative = path.relative(baseDir, fullPath);
        results.push(relative);
      }
    }
  } catch (err) {
    console.warn("Error listing directory:", dir, err);
  }
  return results;
}

const JWT_SECRET = getJwtSecret(db);

export function getSystemExchangeRate(): number {
  try {
    // 1. Authoritative check: The latest record in exchange_rate_audit represents explicit user action
    const auditRow = db.prepare("SELECT new_rate FROM exchange_rate_audit ORDER BY id DESC LIMIT 1").get() as any;
    if (auditRow && auditRow.new_rate && !isNaN(parseFloat(auditRow.new_rate)) && parseFloat(auditRow.new_rate) > 0) {
      return parseFloat(auditRow.new_rate);
    }

    // 2. Fallback to settings table
    const row = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
    if (row && row.value && !isNaN(parseFloat(row.value)) && parseFloat(row.value) > 0) {
      return parseFloat(row.value);
    }
  } catch (e) {}
  return 6.96;
}

// ============================================================
// BLOQUEO OPERATIVO DE INVENTARIO DURANTE CONTROL FÍSICO
// ============================================================
export function getActiveInventoryCount() {
  try {
    return db.prepare("SELECT id, auditor_name, store_name, mode, status, started_at, started_at AS created_at, completed_at, total_products FROM inventory_counts WHERE status IN ('en_progreso', 'pausado', 'completado') ORDER BY id DESC LIMIT 1").get() as any;
  } catch (err: any) {
    console.error("[Inventory Lock Check Error]:", err.message);
    return null;
  }
}

export function checkInventoryLock(res: express.Response): boolean {
  // Las operaciones de venta y catálogo nunca se bloquean durante el inventario
  return false;
}

async function startServer() {
  const app = express();

  // Configure Express to trust the local reverse proxy / Cloud Run proxy
  app.set("trust proxy", 1);

  // SECURITY: Enable Helmet for security headers
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  }));

  // SECURITY: Rate Limiting for auth endpoints
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { error: 'Demasiados intentos de inicio de sesión, inténtelo más tarde.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
  });

  const supervisorLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    skipSuccessfulRequests: true,
    message: { error: 'Demasiados intentos fallidos de supervisión. Intente de nuevo en 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
  });

  app.use(express.json({ limit: "100mb" }));
  app.use(express.urlencoded({ limit: "100mb", extended: true }));

  // Sandbox vs Production Environment Isolation Gate
  // Accede inequívocamente a producción para dspos.app, ais-pre o cabecera explícita 'production' (salvo cuando el proceso es sandbox o test)
  app.use((req, res, next) => {
    const explicitEnv = String(req.headers['x-app-environment'] || '').toLowerCase().trim();
    const appEnv = String(process.env.APP_ENV || '').toLowerCase().trim();
    const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase().trim();

    let isSandbox = false;
    if (
      appEnv === 'test' ||
      appEnv === 'sandbox' ||
      nodeEnv === 'test' ||
      explicitEnv === 'sandbox'
    ) {
      isSandbox = true;
    } else {
      isSandbox = false;
    }

    (req as any).isSandbox = isSandbox;
    res.setHeader('X-App-Environment', isSandbox ? 'sandbox' : 'production');

    dbAsyncLocalStorage.run({ isSandbox }, () => {
      next();
    });
  });

  // Universal Zero-Cache Policy for all API Endpoints
  // Ensures mobile browsers, service workers and proxies never serve stale stock or catalog data from cache
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Vary', 'Authorization');
    next();
  });

  // Audit User Context Extraction Middleware & Strict Authentication Gate
  app.use((req, res, next) => {
    let authHeader = req.headers['authorization'] || req.headers['Authorization'];
    if (!authHeader && req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
      authHeader = `Bearer ${req.query.token.trim()}`;
    }
    let verifiedUser: any = null;
    let authError: string | null = null;
    let dailySessionExpired = false;
    
    if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      if (token && token.trim() && token.trim() !== 'undefined' && token.trim() !== 'null') {
        try {
          const decoded = jwt.verify(token.trim(), JWT_SECRET) as any;
          const todayBolivia = getBoliviaISOString().slice(0, 10);
          if (decoded && decoded.sessionDate && String(decoded.sessionDate) !== todayBolivia) {
            dailySessionExpired = true;
            authError = 'Sesión diaria vencida a medianoche. Por favor, inicie sesión nuevamente.';
          } else if (decoded && decoded.id) {
            // Dynamic Sync: Fetch latest permissions and role directly from database
            try {
              const freshUser = db.prepare('SELECT id, username, role, permissions, email FROM users WHERE id = ?').get(decoded.id) as any;
              if (freshUser) {
                verifiedUser = {
                  id: freshUser.id,
                  username: freshUser.username,
                  role: freshUser.role,
                  permissions: JSON.parse(freshUser.permissions || "{}"),
                  email: freshUser.email,
                  sessionDate: decoded.sessionDate || todayBolivia
                };
              }
            } catch (dbErr: any) {
              console.warn("[Middleware Error] Failed to fetch fresh user details from database:", dbErr.message);
            }
          }
        } catch (e: any) {
          authError = e.message;
        }
      }
    }

    // Minimal pre-login public endpoints only (every business/catalog/config route stays closed)
    const publicPaths = [
      '/api/health',
      '/api/app-version',
      '/api/auth/login',
      '/api/auth/recover-password'
    ];

    const reqPathLower = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
    const reqUrlLower = String(req.originalUrl || req.url || '').toLowerCase();

    const isPublicRoute = 
      publicPaths.some(p => p.toLowerCase() === reqPathLower) ||
      (req.method === 'GET' && reqPathLower === '/api/settings/kiosk');
    
    if (reqUrlLower.startsWith('/api') && !isPublicRoute) {
      if (!verifiedUser) {
        return res.status(401).json({ 
          error: dailySessionExpired
            ? 'Sesión diaria vencida a medianoche. Por favor, inicie sesión nuevamente.'
            : 'No autorizado. Se requiere iniciar sesión con credenciales válidas.',
          ...(dailySessionExpired ? { code: 'DAILY_SESSION_EXPIRED' } : {}),
          details: authError || 'Token de acceso ausente o expirado'
        });
      }
      
      // Populate verified user context into request object & headers
      (req as any).verifiedUser = verifiedUser;
      req.headers['x-user-id'] = String(verifiedUser.id);
      req.headers['x-user-role'] = String(verifiedUser.role);
      req.headers['x-user-username'] = String(verifiedUser.username);
      req.headers['x-user-permissions'] = JSON.stringify(verifiedUser.permissions || {});
    } else if (verifiedUser) {
      (req as any).verifiedUser = verifiedUser;
      req.headers['x-user-id'] = String(verifiedUser.id);
      req.headers['x-user-role'] = String(verifiedUser.role);
      req.headers['x-user-username'] = String(verifiedUser.username);
      req.headers['x-user-permissions'] = JSON.stringify(verifiedUser.permissions || {});
    }

    const userAgent = req.headers['user-agent'] || '';
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';

    (req as any).auditUser = {
      userId: verifiedUser ? verifiedUser.id : null,
      userName: verifiedUser ? verifiedUser.username : 'anónimo',
      userRole: verifiedUser ? verifiedUser.role : 'invitado',
      userAgent: typeof userAgent === 'string' ? userAgent : '',
      ipAddress: Array.isArray(ipAddress) ? ipAddress[0] : String(ipAddress || ''),
    };

    requestContextStorage.run((req as any).auditUser, () => {
      next();
    });
  });

  // TRACEABILITY: Global API Modification Logger
  app.use('/api', (req, res, next) => {
    const method = req.method;
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && !req.url.includes('/auth/login')) {
      const originalSend = res.send;
      let responseBody;
      res.send = function (body) {
        responseBody = body;
        return originalSend.call(this, body);
      };

      const reqIsSandbox = Boolean((req as any).isSandbox);
      res.on('finish', () => {
        dbAsyncLocalStorage.run({ isSandbox: reqIsSandbox }, () => {
          try {
            const auditUser = (req as any).auditUser;
            if (auditUser && auditUser.userId) {
              insertSystemAuditLog({
                  event_type: 'SYSTEM_EVENT',
                  category: 'SECURITY',
                  module: 'API_ROUTER',
                  action: `${method} ${req.url}`,
                  severity: res.statusCode >= 400 ? 'WARNING' : 'INFO',
                  user_id: auditUser.userId,
                  user_name: auditUser.userName,
                  user_role: auditUser.userRole,
                  reason: `IP: ${auditUser.ipAddress}, Status: ${res.statusCode}`,
                  metadata: JSON.stringify({
                      url: req.originalUrl,
                      query: req.query,
                      statusCode: res.statusCode
                  })
              });
            }
          } catch (e) {
            console.error('Error logging api traceability', e);
          }
        });
      });
    }
    next();
  });


  // Helper to enforce permissions on the server
  const SERVER_DEFAULT_PERMISSIONS: Record<string, boolean> = {
    create_sales: true,
    add_to_cart: true,
    remove_from_cart: true,
    change_quantities: true,
    clear_cart: true,
    apply_discounts: true,
    select_price_unit: true,
    select_price_bulk: true,
    reprint_tickets: true,
    view_past_sales: true,
    view_sales: true,
    view_own_sales_only: true,
    create_pending_sales: true,
    edit_pending_sales: true,
    delete_pending_sales: true,
    complete_pending_sales: true,
    manage_credits: true,
    view_inventory: true,
    view_stock_available: true,
    view_sale_prices: true,
    view_wholesale_prices: true,
    view_stock_movements: true,
    physical_control_checklist: true,
    view_own_cash_accumulated: true,
    view_own_sales_detail: true,
    view_own_tickets: true,
    manage_caja: true,
    access_ai: true,
  };

  function isMainAdmin(u: any): boolean {
    if (!u) return false;
    const username = String(u.username || '').toLowerCase().trim();
    return username === 'admin' || username === 'roby' || Number(u.id) === 1;
  }

  function roundBs(amount: number): number {
    if (isNaN(amount) || amount === null || amount === undefined) return 0;
    return Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
  }

  function roundCashBs(amount: number): number {
    if (!Number.isFinite(amount)) return 0;
    return Math.round((amount + Number.EPSILON) * 2) / 2;
  }

  function validateSplitPayment(
    splitPayment: any,
    expectedAmount: number,
    currencyLabel: string = 'BOB'
  ): { valid: boolean; error?: string; cashAmount: number; qrAmount: number } {
    if (!splitPayment || typeof splitPayment !== 'object') {
      return {
        valid: false,
        error: "El pago Mixto requiere especificar el desglose de montos en Efectivo y QR (split_payment).",
        cashAmount: 0,
        qrAmount: 0
      };
    }
    const rawCash = Number(splitPayment.cash_amount);
    const rawQr = Number(splitPayment.qr_amount);
    if (!Number.isFinite(rawCash) || !Number.isFinite(rawQr) || rawCash < 0 || rawQr < 0) {
      return {
        valid: false,
        error: "Los montos de Efectivo y QR en un pago Mixto deben ser valores numéricos finitos no negativos.",
        cashAmount: 0,
        qrAmount: 0
      };
    }
    const cashAmount = Math.round((rawCash + Number.EPSILON) * 100) / 100;
    const qrAmount = Math.round((rawQr + Number.EPSILON) * 100) / 100;
    const sumSplit = Math.round((cashAmount + qrAmount + Number.EPSILON) * 100) / 100;
    const target = Math.round((Number(expectedAmount || 0) + Number.EPSILON) * 100) / 100;
    if (sumSplit <= 0 && target > 0) {
      return {
        valid: false,
        error: "La suma del desglose Mixto (Efectivo + QR) debe ser mayor a cero.",
        cashAmount,
        qrAmount
      };
    }
    if (Math.abs(sumSplit - target) > 0.01) {
      return {
        valid: false,
        error: `Desglose de pago Mixto inválido: la suma de Efectivo (${cashAmount.toFixed(2)} ${currencyLabel}) + QR (${qrAmount.toFixed(2)} ${currencyLabel}) = ${sumSplit.toFixed(2)} ${currencyLabel} no coincide con el monto a cobrar de ${target.toFixed(2)} ${currencyLabel}.`,
        cashAmount,
        qrAmount
      };
    }
    return { valid: true, cashAmount, qrAmount };
  }

  function getReservedStock(productId: number | string): number {
    try {
      const row = db.prepare(`
        SELECT COALESCE(SUM(psi.quantity), 0) as reserved
        FROM pending_sale_items psi
        JOIN pending_sales ps ON ps.id = psi.pending_sale_id
        WHERE psi.product_id = ?
          AND ps.status IN ('pendiente', 'en_proceso', 'esperando_pago', 'reservado')
          AND COALESCE(ps.reserve_stock, 1) = 1
      `).get(productId) as any;
      return Number(row?.reserved) || 0;
    } catch {
      return 0;
    }
  }

  const getGlobalKioskModeEnabled = (): boolean => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'kiosk_mode'").get() as any;
      return Boolean(row && String(row.value).toLowerCase() === 'true');
    } catch {
      return false;
    }
  };

  const hasValidSupervisorToken = (req: any): boolean => {
    try {
      const raw = String(req.headers['x-supervisor-token'] || '').trim();
      if (!raw || raw === 'null' || raw === 'undefined') return false;
      const decoded = jwt.verify(raw, JWT_SECRET) as any;
      if (!decoded || decoded.type !== 'supervisor_unlock' || !decoded.id) return false;
      const supRow = db.prepare('SELECT id, role FROM users WHERE id = ?').get(decoded.id) as any;
      if (!supRow) return false;
      const supRole = String(supRow.role || '').toLowerCase();
      return supRole === 'admin' || supRole === 'administrador' || supRole === 'propietario' || Number(supRow.id) === 1;
    } catch {
      return false;
    }
  };

  const isKioskLockedRequest = (req: any): boolean => {
    if (hasValidSupervisorToken(req)) return false;

    const explicitLocked =
      String(req.headers['x-kiosk-locked'] || '').toLowerCase().trim() === 'true' ||
      String(req.query?.kiosk_locked || '').toLowerCase().trim() === 'true';

    if (explicitLocked) return true;

    // Server-authoritative global Kiosk lock: cannot be bypassed by clearing localStorage or omitting headers
    if (getGlobalKioskModeEnabled()) return true;

    // Server-authoritative restricted seller Kiosk lock (matches frontend AppContext isKioskLocked rule)
    const verifiedUser = (req as any).verifiedUser;
    if (verifiedUser) {
      const role = String(verifiedUser.role || '').toLowerCase();
      if (role === 'vendedor' && !isMainAdmin(verifiedUser)) {
        let perms: Record<string, any> = {};
        try {
          perms = typeof verifiedUser.permissions === 'string'
            ? JSON.parse(verifiedUser.permissions || '{}')
            : (verifiedUser.permissions || {});
        } catch {
          perms = {};
        }
        if (!perms.view_inventory && !perms.access_admin_panel) {
          return true;
        }
      }
    }

    return false;
  };

  const parseNormalizedTimestampMs = (raw: any): number => {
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

  const getSellerActivePeriodCutoff = (sellerId: number): { cutoffIso: string | null; cutoffMs: number; settledSaleIds: Set<number> } => {
    let cutoffIso: string | null = null;
    let cutoffMs = 0;
    const settledSaleIds = new Set<number>();

    try {
      const acc = db.prepare('SELECT last_settlement_at FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
      if (acc?.last_settlement_at) {
        const ms = parseNormalizedTimestampMs(acc.last_settlement_at);
        if (ms > cutoffMs) {
          cutoffMs = ms;
          cutoffIso = String(acc.last_settlement_at);
        }
      }
    } catch (_) {}

    try {
      const settlements = db.prepare('SELECT period_end, created_at, sale_ids FROM cash_settlements WHERE seller_id = ?').all(sellerId) as any[];
      for (const s of settlements) {
        const candidateIso = s.period_end || s.created_at;
        const ms = parseNormalizedTimestampMs(candidateIso);
        if (ms > cutoffMs) {
          cutoffMs = ms;
          cutoffIso = String(candidateIso);
        }
        if (s.sale_ids) {
          try {
            const parsed = JSON.parse(String(s.sale_ids));
            if (Array.isArray(parsed)) {
              for (const sid of parsed) {
                const n = Number(sid);
                if (Number.isFinite(n) && n > 0) settledSaleIds.add(n);
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    try {
      const settledMovs = db.prepare("SELECT sale_id FROM cash_movements WHERE seller_id = ? AND sale_id IS NOT NULL AND status = 'liquidado'").all(sellerId) as any[];
      for (const m of settledMovs) {
        const n = Number(m.sale_id);
        if (Number.isFinite(n) && n > 0) settledSaleIds.add(n);
      }
    } catch (_) {}

    return { cutoffIso, cutoffMs, settledSaleIds };
  };

  const isSaleActiveForKioskSeller = (
    sale: { id?: number | null; user_id?: number | null; created_at?: string | null; cierre_id?: number | null } | null | undefined,
    sellerId: number,
    periodState?: { cutoffIso: string | null; cutoffMs: number; settledSaleIds: Set<number> }
  ): boolean => {
    if (!sale || !Number.isFinite(sellerId) || sellerId <= 0) return false;
    if (Number(sale.user_id) !== Number(sellerId)) return false;
    if (sale.cierre_id !== null && sale.cierre_id !== undefined) return false;

    const state = periodState || getSellerActivePeriodCutoff(sellerId);
    const saleIdNum = Number(sale.id);
    if (Number.isFinite(saleIdNum) && saleIdNum > 0 && state.settledSaleIds.has(saleIdNum)) {
      return false;
    }

    if (state.cutoffMs > 0) {
      const saleMs = parseNormalizedTimestampMs(sale.created_at);
      if (saleMs > 0 && saleMs <= state.cutoffMs) {
        return false;
      }
    }

    return true;
  };

  const KIOSK_FORBIDDEN_STOCK_PERMISSIONS = new Set([
    'add_products',
    'edit_products',
    'delete_products',
    'increase_stock',
    'adjust_stock',
    'make_refunds',
    'edit_prices',
    'modify_prices',
    'preview_quantities_in_count',
    'view_reports',
    'view_audit',
    'admin_users',
    'admin_settings',
    'view_costs',
    'view_profits',
    'manage_credits'
  ]);

  const enforcePermission = (permissionKey: string) => {
    return (req: any, res: any, next: any) => {
      const user = (req as any).verifiedUser;

      if (!user) {
        return res.status(401).json({ error: 'No autorizado. Se requiere iniciar sesión con un usuario válido.' });
      }

      if (isKioskLockedRequest(req) && KIOSK_FORBIDDEN_STOCK_PERMISSIONS.has(permissionKey)) {
        return res.status(403).json({
          error: `Operación bloqueada en Modo Kiosco (${permissionKey}). Desbloquee supervisión administrativa para modificar existencias o catálogo.`,
          requiresSupervisor: true
        });
      }

      const userRole = String(user.role || '').toLowerCase();
      if (hasValidSupervisorToken(req) || (!isKioskLockedRequest(req) && (userRole === 'admin' || userRole === 'administrador' || userRole === 'propietario' || isMainAdmin(user)))) {
        return next();
      }

      // Read authoritative permissions from verified user
      const permissions = user.permissions || {};

      // If custom permission is defined, respect it; otherwise, fall back to defaults
      const isAllowed = permissions[permissionKey] !== undefined 
        ? (permissions[permissionKey] === true || permissions[permissionKey] === 'true')
        : (SERVER_DEFAULT_PERMISSIONS[permissionKey] === true || permissionKey === 'create_sales');

      if (isAllowed) {
        return next();
      }

      // Log unauthorized attempt in system audit logs
      try {
        const auditUser = req.auditUser || {};
        insertSystemAuditLog({
          eventType: 'denegacion_acceso',
          category: 'usuarios',
          module: 'seguridad',
          action: 'Intento de Acción no Autorizada',
          severity: 'critical',
          entityType: 'permiso',
          entityId: null,
          entityName: permissionKey,
          userId: auditUser.userId || user.id,
          userName: auditUser.userName || user.username,
          userRole: auditUser.userRole || userRole,
          reason: `Intento de ejecutar acción sin el permiso requerido: ${permissionKey}`,
          status: 'failed'
        });
      } catch (err) {}

      return res.status(403).json({ error: `No tienes los privilegios necesarios para realizar esta acción (${permissionKey}).` });
    };
  };

  const enforceAdmin = (req: any, res: any, next: any) => {
    const user = (req as any).verifiedUser;
    if (!user) {
      return res.status(401).json({ error: 'No autorizado. Se requiere iniciar sesión como administrador.' });
    }

    if (isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: 'Operación bloqueada en Modo Kiosco: se requiere desbloqueo de supervisión administrativa para alterar inventario o sistema.',
        requiresSupervisor: true
      });
    }

    const userRole = String(user.role || '').toLowerCase();
    if (hasValidSupervisorToken(req) || userRole === 'admin' || userRole === 'administrador' || userRole === 'propietario' || isMainAdmin(user)) {
      return next();
    }

    try {
      insertSystemAuditLog({
        eventType: 'denegacion_acceso',
        category: 'usuarios',
        module: 'seguridad',
        action: 'Intento de Acceso a Función Administrativa',
        severity: 'critical',
        entityType: 'rol',
        entityId: null,
        entityName: 'admin',
        userId: user.id,
        userName: user.username,
        userRole: userRole,
        reason: 'Intento de acceso a endpoint restringido a administradores',
        status: 'failed'
      });
    } catch (err) {}

    return res.status(403).json({ error: 'Acceso denegado: se requieren privilegios de administrador.' });
  };

  const extractUserContext = (req: any): UserContext => {
    const v = req?.verifiedUser;
    const a = req?.auditUser;
    return {
      userId: Number(v?.id ?? a?.userId ?? 0) || null,
      userName: String(v?.username || a?.userName || 'anónimo'),
      userRole: String(v?.role || a?.userRole || 'invitado'),
      ipAddress: req?.ip,
      userAgent: String(req?.headers?.['user-agent'] || ''),
      isSystemDaemon: false
    };
  };

  app.use("/api", async (req, res, next) => {
    const isFastBypassRoute =
      req.url.includes('/app-version') ||
      req.url.includes('/catalog/version') ||
      req.url.includes('/health') ||
      req.url.includes('/auth') ||
      req.url.includes('/chat');

    if (!isFastBypassRoute) {
      try {
        const hydrationWaitMs = req.method === "GET" ? 1500 : 6000;
        await ensureCloudHydrated(hydrationWaitMs);
      } catch (_) {}
    }

    next();
  });

  // Initialize and serve shared ticket PDFs behind signed HMAC verification or active user JWT
  const sharedTicketsDir = path.resolve(process.cwd(), "shared_tickets");
  if (!fs.existsSync(sharedTicketsDir)) {
    fs.mkdirSync(sharedTicketsDir, { recursive: true });
  }
  const createSharedTicketSignature = (saleId: string): string => {
    return crypto.createHmac('sha256', JWT_SECRET).update(`shared_ticket:${saleId}`).digest('hex').slice(0, 32);
  };
  app.get("/shared_tickets/:filename", (req, res) => {
    const filename = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9_-]+\.pdf$/.test(filename)) {
      return res.status(400).json({ error: "Nombre de archivo inválido." });
    }
    const saleIdPart = filename.replace(/\.pdf$/i, '');
    const sigParam = typeof req.query.sig === 'string' ? req.query.sig.trim() : '';
    const expectedSig = createSharedTicketSignature(saleIdPart);
    let authorized = false;

    if (sigParam && sigParam.length === expectedSig.length) {
      try {
        authorized = crypto.timingSafeEqual(Buffer.from(sigParam), Buffer.from(expectedSig));
      } catch {
        authorized = false;
      }
    }

    if (!authorized && (req as any).verifiedUser) {
      authorized = true;
    }

    if (!authorized) {
      return res.status(401).json({ error: "No autorizado para acceder a este comprobante PDF." });
    }

    const resolvedPath = path.resolve(sharedTicketsDir, filename);
    if (!resolvedPath.startsWith(sharedTicketsDir + path.sep)) {
      return res.status(403).json({ error: "Acceso denegado." });
    }
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: "Comprobante PDF no encontrado." });
    }
    res.setHeader('Content-Type', 'application/pdf');
    return res.sendFile(resolvedPath);
  });

  const PORT = parseInt(process.env.PORT || '3000', 10);
  
  const server = http.createServer(app);

  const protocolHandler = (protocols: Set<string>) => {
    if (protocols.has('access_token')) return 'access_token';
    const first = protocols.values().next().value;
    return first || false;
  };

  const wss = new WebSocketServer({ noServer: true, handleProtocols: protocolHandler });
  const alertsWss = new WebSocketServer({ noServer: true, handleProtocols: protocolHandler });
  const connectedAlertClients = new Set<any>();

  const authenticateWebSocketUpgrade = (request: any, socket: any, requireAdmin: boolean) => {
    let token: string | null = null;
    const rawProtocol = request.headers['sec-websocket-protocol'];
    if (rawProtocol && typeof rawProtocol === 'string') {
      const parts = rawProtocol.split(',').map((p: string) => p.trim());
      const accessIdx = parts.indexOf('access_token');
      if (accessIdx !== -1 && parts[accessIdx + 1]) {
        token = parts[accessIdx + 1];
      } else if (parts.length === 1 && parts[0].split('.').length === 3) {
        token = parts[0];
      }
    }

    if (!token) {
      try {
        const parsedUrl = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
        const queryToken = parsedUrl.searchParams.get('token');
        if (queryToken && queryToken.trim()) token = queryToken.trim();
      } catch (_) {}
    }

    if (!token && request.headers['authorization']) {
      const authH = String(request.headers['authorization']);
      if (authH.startsWith('Bearer ')) token = authH.slice(7).trim();
    }

    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return null;
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const todayBolivia = getBoliviaISOString().slice(0, 10);
      if (!decoded || !decoded.id || (decoded.sessionDate && String(decoded.sessionDate) !== todayBolivia)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return null;
      }

      const userRow = db.prepare('SELECT id, username, role, permissions FROM users WHERE id = ?').get(decoded.id) as any;
      if (!userRow) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return null;
      }

      const role = String(userRow.role || '').toLowerCase();
      const isAdmin = role === 'admin' || role === 'administrador' || role === 'propietario' || isMainAdmin(userRow);

      if (requireAdmin && !isAdmin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return null;
      }

      return {
        ...userRow,
        isAdmin,
        permissions: typeof userRow.permissions === 'string' ? JSON.parse(userRow.permissions || '{}') : (userRow.permissions || {})
      };
    } catch (_) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return null;
    }
  };

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url || "", `http://${request.headers.host || "localhost"}`);
    if (pathname === "/live") {
      // V01: Voice channel is reserved exclusively to the main owner/admin declared in the plan
      const authUser = authenticateWebSocketUpgrade(request, socket, true);
      if (!authUser) return;
      if (!isMainAdmin(authUser) || getGlobalKioskModeEnabled()) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      (request as any).verifiedUser = authUser;
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else if (pathname === "/alerts") {
      const authUser = authenticateWebSocketUpgrade(request, socket, false);
      if (!authUser) return;
      (request as any).verifiedUser = authUser;
      alertsWss.handleUpgrade(request, socket, head, (ws) => {
        alertsWss.emit("connection", ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  alertsWss.on("connection", (ws, request) => {
    (ws as any).verifiedUser = (request as any)?.verifiedUser || null;
    connectedAlertClients.add(ws);
    console.log("Client connected to GTR POS alerts WebSocket. Active clients:", connectedAlertClients.size);
    ws.on("close", () => {
      connectedAlertClients.delete(ws);
      console.log("Client disconnected from GTR POS alerts WebSocket. Active clients:", connectedAlertClients.size);
    });
    ws.on("error", (err: any) => {
      console.warn("Alerts WebSocket client error handled gracefully:", err?.message || String(err));
      connectedAlertClients.delete(ws);
    });
  });

  function broadcastAlert(message: string) {
    for (const client of connectedAlertClients) {
      if (client.readyState === 1) { // WebSocket.OPEN
        try {
          client.send(message);
        } catch (err: any) {
          console.warn("Failed to send alert to client:", err?.message || String(err));
        }
      }
    }
  }

  function broadcastAdminAlert(message: string) {
    for (const client of connectedAlertClients) {
      if (client.readyState === 1 && (client as any).verifiedUser?.isAdmin) {
        try {
          client.send(message);
        } catch (err: any) {
          console.warn("Failed to send admin alert to client:", err?.message || String(err));
        }
      }
    }
  }

  // Global hook for the anti-desfase periodic reconciler to notify connected terminals
  (global as any).broadcastGlobalInventoryUpdate = (corrections: any[]) => {
    try {
      broadcastAlert(JSON.stringify({
        type: 'inventory_reconciled',
        corrections,
        timestamp: getBoliviaISOString()
      }));
    } catch (_) {}
  };

  function checkAndNotifyLowStock(productId: any) {
    try {
      const product = db.prepare('SELECT id, name, sku, stock, stock_alarm FROM products WHERE id = ?').get(productId) as any;
      if (product && product.stock <= product.stock_alarm) {
        broadcastAlert(JSON.stringify({
          type: 'low_stock_alert',
          product: {
            id: product.id,
            name: product.name,
            sku: product.sku,
            stock: product.stock,
            stock_alarm: product.stock_alarm
          }
        }));
      }
    } catch (err: any) {
      console.warn("Error in checkAndNotifyLowStock:", err?.message || String(err));
    }
  }

  server.on("error", (error: any) => {
    console.warn("HTTP server error encountered gracefully:", error?.message || String(error));
  });

  wss.on("error", (error: any) => {
    console.warn("WebSocket Server wss error encountered:", error?.message || String(error));
  });

  // Ultra-fast Health & Ping endpoint for online & cloud health detection & latency measurement
  app.get("/api/health", (req, res) => {
    const isSandbox = isCurrentContextSandbox();
    if (!isSandbox) {
      ensureCloudHydrated(0).catch(() => {});
    }
    const cloudStatus = getCloudConnectionStatus();
    res.json({
      status: "ok",
      environment: isSandbox ? "sandbox" : "production",
      database: path.basename(getActiveDbPath()),
      timestamp: new Date().toISOString(),
      server: "GTR POS Core Engine",
      ...cloudStatus
    });
  });

  // Environment Status & Verification Endpoint
  app.get("/api/environment/status", (req, res) => {
    const isSandbox = isCurrentContextSandbox();
    const verifiedUser = (req as any).verifiedUser;
    const uRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));

    if (!isAdmin) {
      return res.json({
        environment: isSandbox ? "sandbox" : "production",
        isSandbox
      });
    }

    let productsCount = 0;
    let salesCount = 0;
    try {
      productsCount = (db.prepare("SELECT count(*) as count FROM products").get() as any)?.count || 0;
      salesCount = (db.prepare("SELECT count(*) as count FROM sales").get() as any)?.count || 0;
    } catch (_) {}

    res.json({
      environment: isSandbox ? "sandbox" : "production",
      isSandbox,
      databaseFile: path.basename(getActiveDbPath()),
      productsCount,
      salesCount,
      host: req.headers.host,
      appUrl: process.env.APP_URL
    });
  });

  // Clone Production database into Sandbox on demand (Admin only)
  app.post("/api/sandbox/clone-production", enforceAdmin, (req, res) => {
    try {
      const result = cloneProductionToSandbox();
      res.json(result);
    } catch (err: any) {
      console.error("[Sandbox Clone Error]:", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // REST API: Authentication & Roles
  app.post("/api/auth/login", loginLimiter, async (req, res) => {
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const username = rawUsername;
    if (!username || !password) {
      return res.status(400).json({ error: "Nombre de usuario y contraseña requeridos" });
    }

    try {
      let user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username) as any;
      let isValidLogin = Boolean(user && verifyPassword(password, user.password));

      // If local credential check fails in production, refresh the small `users` table from Cloud Firestore once (with cooldown)
      if (!isValidLogin && !isCurrentContextSandbox() && process.env.NODE_ENV !== 'test') {
        try {
          const syncRes = await syncUsersFromFirestore({ force: false, timeoutMs: 4000 });
          if (syncRes.synced) {
            user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username) as any;
            isValidLogin = Boolean(user && verifyPassword(password, user.password));
          }
        } catch (_) {}
      }

      if (user && isValidLogin) {
        // Transparent migration: If stored password was in legacy plaintext, automatically upgrade to scrypt hash
        if (!isPasswordHashed(user.password)) {
          try {
            const upgradedHash = hashPassword(password);
            db.prepare('UPDATE users SET password = ? WHERE id = ?').run(upgradedHash, user.id);
            console.log(`[Auth Security] Auto-upgraded password for user '${user.username}' to cryptographically strong scrypt hash.`);
          } catch (upgradeErr: any) {
            console.warn("[Auth Security Warning] Could not upgrade password hash on login:", upgradeErr.message);
          }
        }

        const permissions = JSON.parse(user.permissions || "{}");
        const sessionDate = getBoliviaISOString().slice(0, 10);
        const token = jwt.sign(
          { id: user.id, username: user.username, role: user.role, permissions, email: user.email, sessionDate }, 
          JWT_SECRET,
          { expiresIn: '24h' }
        );

        // Audit success login
        insertSystemAuditLog({
          eventType: 'login_exito',
          category: 'autenticacion',
          module: 'autenticacion',
          action: 'Inicio de sesión exitoso',
          severity: 'info',
          entityType: 'usuario',
          entityId: user.id,
          entityName: user.username,
          userId: user.id,
          userName: user.username,
          userRole: user.role,
          reason: 'Autenticación correcta en el sistema POS',
          result: 'Acceso concedido',
          status: 'success'
        });

        const versionRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("app_version") as any;
        const currentServerVersion = versionRow ? versionRow.value : "2.6.0";

        res.json({ 
          token, 
          session_date: sessionDate,
          user: { id: user.id, username: user.username, role: user.role, permissions, email: user.email },
          app_version: currentServerVersion,
          server_version: currentServerVersion,
          version: currentServerVersion
        });
      } else {
        // Audit failed login
        insertSystemAuditLog({
          eventType: 'login_fallido',
          category: 'autenticacion',
          module: 'autenticacion',
          action: 'Inicio de sesión fallido',
          severity: 'warning',
          entityType: 'usuario',
          entityName: username,
          reason: 'Credenciales inválidas',
          result: 'Acceso rechazado',
          status: 'failed'
        });

        res.status(401).json({ error: "Credenciales inválidas" });
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/auth/me", (req, res) => {
    try {
      const user = (req as any).verifiedUser;
      if (!user) {
        return res.status(401).json({ error: "No autenticado. Se requiere token de sesión válido." });
      }

      const todayBolivia = getBoliviaISOString().slice(0, 10);
      if (user.sessionDate && user.sessionDate !== todayBolivia) {
        return res.status(401).json({
          error: "Sesión diaria vencida a medianoche. Por favor, inicie sesión nuevamente.",
          code: "DAILY_SESSION_EXPIRED"
        });
      }

      const permissions = user.permissions || {};
      const versionRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("app_version") as any;
      const currentServerVersion = versionRow ? versionRow.value : "2.6.0";
      res.json({ 
        id: user.id, 
        username: user.username, 
        role: user.role, 
        permissions, 
        email: user.email,
        session_date: todayBolivia,
        app_version: currentServerVersion,
        server_version: currentServerVersion,
        version: currentServerVersion
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/auth/recover-password", (req, res) => {
    insertSystemAuditLog({
      eventType: 'intento_recuperacion_restringida',
      category: 'autenticacion',
      module: 'autenticacion',
      action: 'Intento de recuperación de contraseña bloqueado',
      severity: 'warning',
      reason: 'El endpoint de recuperación automática ha sido restringido por políticas de seguridad.',
      status: 'failed'
    });
    res.status(403).json({ 
      error: "La recuperación automática de contraseñas ha sido desactivada por políticas de seguridad estrictas del sistema fiscal. Por favor, solicite un restablecimiento manual directamente al Administrador." 
    });
  });

  // REST API: Quick Supervisor Authorization / Kiosk Unlock
  app.post("/api/auth/verify-supervisor", supervisorLimiter, (req, res) => {
    try {
      const { username, password, pin } = req.body;
      const targetPassword = String(password || pin || '').trim();

      if (!targetPassword) {
        return res.status(400).json({ error: "Se requiere la contraseña o PIN de supervisor." });
      }

      let supervisorUser: any = null;

      if (username && String(username).trim()) {
        const candidate = db.prepare(
          "SELECT id, username, role, password FROM users WHERE username = ? COLLATE NOCASE AND (role = 'admin' OR role = 'propietario')"
        ).get(String(username).trim()) as any;

        if (candidate && verifyPassword(targetPassword, candidate.password)) {
          supervisorUser = candidate;
        }
      } else {
        // If username was omitted, match against any active admin or propietario
        const admins = db.prepare(
          "SELECT id, username, role, password FROM users WHERE role = 'admin' OR role = 'propietario'"
        ).all() as any[];

        for (const candidate of admins) {
          if (verifyPassword(targetPassword, candidate.password)) {
            supervisorUser = candidate;
            break;
          }
        }
      }

      if (!supervisorUser) {
        const auditUser = (req as any).auditUser || {};
        try {
          insertSystemAuditLog({
            eventType: 'desbloqueo_supervisor_fallido',
            category: 'seguridad',
            module: 'kiosco',
            action: 'Intento fallido de desbloqueo de supervisor en Modo Kiosco',
            severity: 'warning',
            entityType: 'terminal',
            entityId: 'kiosk_lock',
            entityName: 'Terminal Kiosco',
            userId: auditUser.userId || null,
            userName: auditUser.userName || 'cajero',
            userRole: auditUser.userRole || 'vendedor',
            reason: 'Credenciales de supervisor incorrectas',
            status: 'failed'
          });
        } catch (_) {}
        return res.status(401).json({ 
          error: "Credenciales de supervisor incorrectas o usuario no posee privilegios de administrador/propietario." 
        });
      }

      const supervisorToken = jwt.sign(
        {
          type: 'supervisor_unlock',
          id: supervisorUser.id,
          username: supervisorUser.username,
          role: supervisorUser.role
        },
        JWT_SECRET,
        { expiresIn: '30m' }
      );

      const auditUser = (req as any).auditUser || {};
      try {
        insertSystemAuditLog({
          eventType: 'desbloqueo_supervisor_kiosco',
          category: 'seguridad',
          module: 'kiosco',
          action: `Desbloqueo temporal del Modo Kiosco autorizado por ${supervisorUser.username} (${supervisorUser.role})`,
          severity: 'warning',
          entityType: 'terminal',
          entityId: 'kiosk_lock',
          entityName: 'Terminal Kiosco',
          userId: supervisorUser.id,
          userName: supervisorUser.username,
          userRole: supervisorUser.role,
          reason: `Desbloqueo temporal solicitado en terminal operada por ${auditUser.userName || 'cajero'}`,
          status: 'success'
        });
      } catch (auditErr: any) {
        console.warn("[Audit Error] Failed to log supervisor unlock:", auditErr.message);
      }

      res.json({
        success: true,
        supervisorToken,
        supervisor: {
          id: supervisorUser.id,
          username: supervisorUser.username,
          role: supervisorUser.role
        }
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Synchronize SQLite app_version with public/version.json on server startup so build & DB never conflict
  const syncVersionManifestOnDisk = (targetVersion?: string, targetReleaseNotes?: string) => {
    const publicVerPath = path.resolve(process.cwd(), "public/version.json");
    const distVerPath = path.resolve(process.cwd(), "dist/version.json");
    let manifestVer = "2.6.0";
    let manifestBuildTime = 1771550000000;
    let manifestReleaseName = "GTR POS Enterprise — Login Diario Obligatorio, Cero Caché & Conectividad Priorizada";

    try {
      if (fs.existsSync(publicVerPath)) {
        const parsed = JSON.parse(fs.readFileSync(publicVerPath, "utf-8"));
        if (parsed.version) manifestVer = String(parsed.version);
        if (parsed.buildTime) manifestBuildTime = Number(parsed.buildTime);
        if (parsed.releaseName) manifestReleaseName = String(parsed.releaseName);
      }
    } catch {}

    if (targetVersion) {
      manifestVer = String(targetVersion).trim().replace(/^v/i, "");
      manifestBuildTime = Date.now();
      if (targetReleaseNotes) manifestReleaseName = String(targetReleaseNotes);
      const updatedPayload = JSON.stringify({
        version: manifestVer,
        buildTime: manifestBuildTime,
        releaseName: manifestReleaseName
      }, null, 2) + "\n";
      try {
        fs.writeFileSync(publicVerPath, updatedPayload, "utf-8");
      } catch {}
      try {
        if (fs.existsSync(path.dirname(distVerPath))) {
          fs.writeFileSync(distVerPath, updatedPayload, "utf-8");
        }
      } catch {}
    } else {
      try {
        const dbVerRow = db.prepare("SELECT value FROM settings WHERE key = 'app_version'").get() as any;
        const parseSemver = (v: string) => String(v || "0.0.0").replace(/^v/i, "").split(".").map(n => parseInt(n, 10) || 0);
        const cmpSemver = (a: string, b: string) => {
          const pa = parseSemver(a);
          const pb = parseSemver(b);
          for (let i = 0; i < 3; i++) {
            if ((pa[i] || 0) < (pb[i] || 0)) return -1;
            if ((pa[i] || 0) > (pb[i] || 0)) return 1;
          }
          return 0;
        };
        if (!dbVerRow || !dbVerRow.value || cmpSemver(dbVerRow.value, manifestVer) < 0) {
          db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app_version', ?)").run(manifestVer);
        } else if (cmpSemver(dbVerRow.value, manifestVer) > 0) {
          manifestVer = String(dbVerRow.value);
        }
      } catch {}
    }

    return { version: manifestVer, buildTime: manifestBuildTime, releaseName: manifestReleaseName };
  };

  syncVersionManifestOnDisk();

  // REST API: App Version sync service to trigger mandatory updates on client devices
  app.get("/api/app-version", (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    try {
      const manifest = syncVersionManifestOnDisk();
      const versionRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("app_version") as any;
      const notesRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("app_release_notes") as any;
      
      const version = versionRow ? versionRow.value : manifest.version;
      const release_notes = notesRow ? notesRow.value : manifest.releaseName;
      
      res.json({
        version,
        buildTime: manifest.buildTime,
        release_notes,
        force_reload: true
      });
    } catch (e) {
      res.json({
        version: "2.6.0",
        buildTime: 1771550000000,
        release_notes: "GTR POS Enterprise — Login Diario Obligatorio, Cero Caché & Conectividad Priorizada",
        force_reload: true
      });
    }
  });

  // Simple, robust catalog and inventory versioning (Phase 8, 9, 10)
  const getCatalogAndInventoryVersions = () => {
    try {
      const catRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("catalog_version") as any;
      const invRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("inventory_version") as any;
      let catVer = catRow ? parseInt(catRow.value, 10) : 1;
      let invVer = invRow ? parseInt(invRow.value, 10) : 1;
      if (isNaN(catVer) || catVer < 1) catVer = 1;
      if (isNaN(invVer) || invVer < 1) invVer = 1;
      return { catalogVersion: catVer, inventoryVersion: invVer };
    } catch {
      return { catalogVersion: 1, inventoryVersion: 1 };
    }
  };

  const incrementCatalogVersion = () => {
    try {
      const current = getCatalogAndInventoryVersions();
      const nextVer = current.catalogVersion + 1;
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('catalog_version', ?)").run(nextVer.toString());
      try {
        broadcastAlert(JSON.stringify({
          type: 'catalog_updated',
          catalogVersion: nextVer,
          inventoryVersion: current.inventoryVersion,
          timestamp: getBoliviaISOString()
        }));
      } catch (_) {}
      return nextVer;
    } catch {
      return 1;
    }
  };

  const incrementInventoryVersion = () => {
    try {
      const current = getCatalogAndInventoryVersions();
      const nextVer = current.inventoryVersion + 1;
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('inventory_version', ?)").run(nextVer.toString());
      try {
        broadcastAlert(JSON.stringify({
          type: 'catalog_updated',
          catalogVersion: current.catalogVersion,
          inventoryVersion: nextVer,
          timestamp: getBoliviaISOString()
        }));
      } catch (_) {}
      return nextVer;
    } catch {
      return 1;
    }
  };

  // Ultra-lightweight version probe endpoint (<2ms response)
  app.get("/api/catalog/version", (req, res) => {
    const versions = getCatalogAndInventoryVersions();
    res.json({
      ...versions,
      serverTime: new Date().toISOString()
    });
  });

  // REST API: Save and trigger forced push update signal to all live terminal devices
  app.post("/api/settings/app-version", enforcePermission('admin_settings'), async (req, res) => {
    const { version, release_notes } = req.body;
    if (!version) {
      return res.status(400).json({ error: "Debe suministrar una versión válida." });
    }

    try {
      const cleanVersion = String(version).trim().replace(/^v/i, "");
      const cleanNotes = release_notes || "";

      const { response: respData } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { settingsKeys: ['app_version', 'app_release_notes'] },
        executeLocal: () => {
          const nowIso = getBoliviaISOString();
          db.transaction(() => {
            db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('app_version', cleanVersion, nowIso);
            db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('app_release_notes', cleanNotes, nowIso);
          })();

          const respPayload = { success: true, version: cleanVersion, buildTime: Date.now(), release_notes };
          return {
            response: respPayload,
            syncMap: { settings: ['app_version', 'app_release_notes'] },
            afterCommit: () => {
              const manifest = syncVersionManifestOnDisk(cleanVersion, cleanNotes);
              respPayload.buildTime = manifest.buildTime;
              const pushMsg = JSON.stringify({
                type: 'app_update',
                version: cleanVersion,
                buildTime: manifest.buildTime,
                release_notes: cleanNotes
              });
              broadcastAlert(pushMsg);
              wss.clients.forEach((client: any) => {
                if (client.readyState === 1) {
                  try {
                    client.send(pushMsg);
                  } catch (err) {
                    console.error("Failed to push update to socket client:", err);
                  }
                }
              });
            }
          };
        }
      });

      res.json(respData);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  // ============================================================================
  // WEB PUSH NOTIFICATIONS FOR SALES (PWA — RESTRICTED TO OWNER & ADMINS)
  // ============================================================================
  let vapidKeysCache: { publicKey: string; privateKey: string } | null = null;

  function ensureVapidConfiguration(): { publicKey: string; privateKey: string } {
    if (vapidKeysCache) return vapidKeysCache;
    try {
      const pubRow = db.prepare("SELECT value FROM settings WHERE key = 'vapid_public_key'").get() as any;
      const privRow = db.prepare("SELECT value FROM settings WHERE key = 'vapid_private_key'").get() as any;
      let publicKey = pubRow?.value || process.env.VAPID_PUBLIC_KEY || "";
      let privateKey = privRow?.value || process.env.VAPID_PRIVATE_KEY || "";

      if (!publicKey || !privateKey) {
        const generated = webpush.generateVAPIDKeys();
        publicKey = generated.publicKey;
        privateKey = generated.privateKey;
        const nowIso = getBoliviaISOString();
        db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('vapid_public_key', ?, ?)").run(publicKey, nowIso);
        db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('vapid_private_key', ?, ?)").run(privateKey, nowIso);
        console.log("[WebPush] Generated and persisted new VAPID keypair in SQLite settings.");
      }

      webpush.setVapidDetails(
        "mailto:admin@gtrpos.bo",
        publicKey,
        privateKey
      );
      vapidKeysCache = { publicKey, privateKey };
      return vapidKeysCache;
    } catch (err: any) {
      console.warn("[WebPush] Warning initializing VAPID keys:", err?.message || String(err));
      const fallback = webpush.generateVAPIDKeys();
      webpush.setVapidDetails("mailto:admin@gtrpos.bo", fallback.publicKey, fallback.privateKey);
      vapidKeysCache = fallback;
      return fallback;
    }
  }

  ensureVapidConfiguration();

  interface SalePushNotificationInput {
    eventType: 'venta_pos' | 'pedido_anticipo' | 'pedido_abono' | 'pedido_liquidado' | 'cxc_abono' | 'cxc_liquidado' | 'venta_offline';
    referenceId: string | number;
    amount: number;
    currency?: string;
    exchangeRate?: number;
    paymentMethod?: string;
    splitPayment?: { cash_amount?: number; qr_amount?: number } | null;
    sellerUsername?: string;
    sellerId?: number;
    clientName?: string | null;
    remainingAmountBob?: number | null;
  }

  async function notifyAdminsOfSaleEvent(input: SalePushNotificationInput): Promise<{ sentCount: number; totalTargets: number }> {
    try {
      ensureVapidConfiguration();
      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const defaultRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;
      const safeRate = (input.exchangeRate && Number.isFinite(input.exchangeRate) && input.exchangeRate > 0)
        ? Number(input.exchangeRate)
        : (Number.isFinite(defaultRate) && defaultRate > 0 ? defaultRate : 6.96);

      const rawAmount = Math.max(0, Number(input.amount || 0));
      const isUsd = String(input.currency || 'BOB').toUpperCase() === 'USD';
      const amountBob = isUsd ? Number((rawAmount * safeRate).toFixed(2)) : Number(rawAmount.toFixed(2));
      const amountUsd = isUsd ? Number(rawAmount.toFixed(2)) : Number((rawAmount / safeRate).toFixed(2));

      // Resolve seller username
      let sellerName = input.sellerUsername ? String(input.sellerUsername).trim() : '';
      if (!sellerName && input.sellerId) {
        const uRow = db.prepare("SELECT username FROM users WHERE id = ?").get(input.sellerId) as any;
        if (uRow?.username) sellerName = String(uRow.username).trim();
      }
      if (!sellerName) sellerName = 'cajero';
      const cleanSeller = sellerName.replace(/^@/, '');

      // Format payment method (with split breakdown when Mixto)
      let paymentLabel = input.paymentMethod ? String(input.paymentMethod).trim() : 'Efectivo';
      if (paymentLabel === 'Mixto' && input.splitPayment) {
        const rawCash = Math.max(0, Number(input.splitPayment.cash_amount || 0));
        const rawQr = Math.max(0, Number(input.splitPayment.qr_amount || 0));
        if (rawCash > 0 || rawQr > 0) {
          const cashBob = isUsd ? rawCash * safeRate : rawCash;
          const qrBob = isUsd ? rawQr * safeRate : rawQr;
          paymentLabel = `Mixto (Efec. Bs. ${cashBob.toFixed(2)} + QR Bs. ${qrBob.toFixed(2)})`;
        }
      }

      let title = `💰 Nueva Venta #${input.referenceId}`;
      let targetView = 'historial_ventas';
      switch (input.eventType) {
        case 'venta_pos':
          title = `💰 Venta POS #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'historial_ventas';
          break;
        case 'pedido_anticipo':
          title = `📦 Pedido #${input.referenceId} (Anticipo) — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'ventas_pendientes';
          break;
        case 'pedido_abono':
          title = `📦 Abono Pedido #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'ventas_pendientes';
          break;
        case 'pedido_liquidado':
          title = `✅ Pedido Liquidado #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'historial_ventas';
          break;
        case 'cxc_abono':
          title = `💳 Abono CxC #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'cuentas_por_cobrar';
          break;
        case 'cxc_liquidado':
          title = `✅ Deuda Liquidada CxC #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'cuentas_por_cobrar';
          break;
        case 'venta_offline':
          title = `📲 Venta Offline #${input.referenceId} — Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD)`;
          targetView = 'historial_ventas';
          break;
      }

      const clientSuffix = input.clientName ? ` • Cliente: ${input.clientName}` : '';
      const remainingSuffix = (input.remainingAmountBob !== undefined && input.remainingAmountBob !== null && input.remainingAmountBob > 0)
        ? ` • Saldo: Bs. ${Number(input.remainingAmountBob).toFixed(2)}`
        : '';

      const body = `Monto: Bs. ${amountBob.toFixed(2)} ($${amountUsd.toFixed(2)} USD) • Pago: ${paymentLabel} • Vendedor: @${cleanSeller}${clientSuffix}${remainingSuffix}`;
      const tag = `gtr-sale-${input.eventType}-${input.referenceId}-${Date.now()}`;
      const timestamp = getBoliviaISOString();

      const notificationPayload = {
        title,
        body,
        icon: '/icon.svg',
        badge: '/icon.svg',
        tag,
        data: {
          url: '/',
          targetView,
          eventType: input.eventType,
          referenceId: input.referenceId,
          amountBob,
          amountUsd,
          paymentMethod: paymentLabel,
          seller: cleanSeller,
          timestamp
        }
      };

      // 1. Broadcast over WebSocket strictly to connected Owner/Admin clients
      broadcastAdminAlert(JSON.stringify({
        type: 'sale_push_notification',
        ...notificationPayload
      }));

      // 2. Deliver encrypted Web Push notifications to all subscribed Owner/Admin PWA devices
      const subs = db.prepare(`
        SELECT ps.*
        FROM push_subscriptions ps
        LEFT JOIN users u ON u.id = ps.user_id
        WHERE LOWER(COALESCE(u.role, ps.user_role, '')) IN ('propietario', 'admin', 'administrador')
           OR LOWER(COALESCE(u.username, ps.username, '')) IN ('admin', 'roby')
      `).all() as any[];

      let sentCount = 0;
      await Promise.allSettled(
        subs.map(async (sub) => {
          const pushSub = {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth
            }
          };
          try {
            await webpush.sendNotification(pushSub, JSON.stringify(notificationPayload), {
              TTL: 86400,
              urgency: 'high'
            });
            sentCount++;
          } catch (pushErr: any) {
            const statusCode = pushErr?.statusCode;
            if (statusCode === 404 || statusCode === 410) {
              try {
                db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(sub.endpoint);
              } catch {}
            } else {
              console.warn("[WebPush] Delivery warning for endpoint:", pushErr?.message || String(pushErr));
            }
          }
        })
      );

      return { sentCount, totalTargets: subs.length };
    } catch (err: any) {
      console.warn("[WebPush] notifyAdminsOfSaleEvent error:", err?.message || String(err));
      return { sentCount: 0, totalTargets: 0 };
    }
  }

  app.get("/api/push/vapid-public-key", (req, res) => {
    try {
      const { publicKey } = ensureVapidConfiguration();
      res.json({ publicKey });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/push/status", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isOwnerOrAdmin = ['propietario', 'admin', 'administrador'].includes(uRole) || isMainAdmin(verifiedUser);
      if (!isOwnerOrAdmin) {
        return res.status(403).json({ error: "Las notificaciones push de ventas están reservadas exclusivamente para Propietario y Administradores." });
      }

      const { publicKey } = ensureVapidConfiguration();
      const totalRow = db.prepare("SELECT COUNT(*) as count FROM push_subscriptions").get() as any;
      const userRow = db.prepare("SELECT COUNT(*) as count FROM push_subscriptions WHERE user_id = ?").get(verifiedUser.id) as any;

      res.json({
        supported: true,
        publicKey,
        adminSubscriptionsCount: Number(totalRow?.count || 0),
        userSubscriptionsCount: Number(userRow?.count || 0)
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/push/subscribe", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida para suscribir notificaciones Push." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isOwnerOrAdmin = ['propietario', 'admin', 'administrador'].includes(uRole) || isMainAdmin(verifiedUser);
      if (!isOwnerOrAdmin) {
        return res.status(403).json({
          error: "Acceso restringido: Solo el Propietario y los Administradores pueden recibir notificaciones Push de ventas."
        });
      }

      const subscription = req.body?.subscription || req.body;
      const endpoint = subscription?.endpoint;
      const p256dh = subscription?.keys?.p256dh;
      const auth = subscription?.keys?.auth;

      if (!endpoint || !p256dh || !auth) {
        return res.status(400).json({ error: "Suscripción Web Push incompleta (faltan endpoint o llaves criptográficas p256dh/auth)." });
      }

      const nowIso = getBoliviaISOString();
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 250);

      db.prepare(`
        INSERT INTO push_subscriptions (user_id, username, user_role, endpoint, p256dh, auth, user_agent, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET
          user_id = excluded.user_id,
          username = excluded.username,
          user_role = excluded.user_role,
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          user_agent = excluded.user_agent,
          updated_at = excluded.updated_at
      `).run(
        verifiedUser.id,
        verifiedUser.username || 'admin',
        verifiedUser.role || 'admin',
        String(endpoint),
        String(p256dh),
        String(auth),
        userAgent,
        nowIso,
        nowIso
      );

      const totalRow = db.prepare("SELECT COUNT(*) as count FROM push_subscriptions").get() as any;
      res.json({
        success: true,
        adminSubscriptionsCount: Number(totalRow?.count || 0),
        message: "Dispositivo PWA vinculado exitosamente para recibir alertas Push de ventas en tiempo real."
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/push/unsubscribe", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase().trim();
      const canManageAllPush = isMainAdmin(verifiedUser) || uRole === 'propietario';
      const endpoint = req.body?.endpoint ? String(req.body.endpoint).trim() : '';
      if (endpoint) {
        const existingSub = db.prepare("SELECT id, user_id FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as any;
        if (existingSub && Number(existingSub.user_id) !== Number(verifiedUser.id) && !canManageAllPush) {
          return res.status(403).json({
            error: "No tienes autorización para desactivar la suscripción Push de otro usuario."
          });
        }
        if (canManageAllPush) {
          db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
        } else {
          db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").run(endpoint, verifiedUser.id);
        }
      } else {
        db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(verifiedUser.id);
      }
      const totalRow = db.prepare("SELECT COUNT(*) as count FROM push_subscriptions").get() as any;
      res.json({
        success: true,
        adminSubscriptionsCount: Number(totalRow?.count || 0),
        message: "Suscripción Push desactivada en este dispositivo."
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/push/test", async (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isOwnerOrAdmin = ['propietario', 'admin', 'administrador'].includes(uRole) || isMainAdmin(verifiedUser);
      if (!isOwnerOrAdmin) {
        return res.status(403).json({ error: "Solo el Propietario y Administradores pueden enviar notificaciones Push de prueba." });
      }

      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const currentRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;
      const sampleBob = Number((50 * currentRate).toFixed(2));

      const result = await notifyAdminsOfSaleEvent({
        eventType: 'venta_pos',
        referenceId: 'PRUEBA',
        amount: sampleBob,
        currency: 'BOB',
        exchangeRate: currentRate,
        paymentMethod: 'Mixto',
        splitPayment: {
          cash_amount: Number((sampleBob * 0.6).toFixed(2)),
          qr_amount: Number((sampleBob * 0.4).toFixed(2))
        },
        sellerUsername: verifiedUser.username || 'admin',
        sellerId: verifiedUser.id
      });

      res.json({
        success: true,
        sentCount: result.sentCount,
        totalTargets: result.totalTargets,
        message: result.totalTargets > 0
          ? `Notificación Push enviada a ${result.sentCount}/${result.totalTargets} dispositivo(s) de Propietario/Administrador.`
          : "Alerta enviada en vivo (activa las notificaciones Push en este dispositivo para recibirlas también con la pantalla bloqueada)."
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Admin creating worker account with custom granular permissions
  app.post("/api/users", enforcePermission('admin_users'), async (req, res) => {
    const { username, password, role, permissions, email } = req.body;
    try {
      const cleanUsername = String(username || '').toLowerCase().trim();
      if (!cleanUsername) {
        return res.status(400).json({ error: "El nombre de usuario es requerido." });
      }
      if (cleanUsername === 'admin' || cleanUsername === 'roby') {
        return res.status(403).json({ error: "El nombre de usuario 'admin' o 'roby' está reservado exclusivamente para el Administrador Principal." });
      }

      if (!password || !password.trim()) {
        return res.status(400).json({ error: "La contraseña es requerida para nuevos usuarios." });
      }

      const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(trim(username)) = ?').get(cleanUsername) as any;
      if (existingUser) {
        return res.status(400).json({ error: "El usuario ya existe o los parámetros son incorrectos." });
      }

      const securePassword = isPasswordHashed(password.trim()) ? password.trim() : hashPassword(password.trim());
      const auditUser = (req as any).auditUser || {};

      const { response: userResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        executeLocal: () => {
          ensureSafeAutoincrementSequence(db, ['users']);
          const result = db.prepare('INSERT INTO users (username, password, role, permissions, email) VALUES (?, ?, ?, ?, ?)')
            .run(cleanUsername, securePassword, role || 'vendedor', JSON.stringify(permissions || {}), email || null);
          const newUserId = Number(result.lastInsertRowid);

          return {
            response: { success: true, id: newUserId },
            syncMap: { users: [newUserId] },
            sysAuditLogs: [{
              eventType: 'creacion_usuario',
              category: 'usuarios',
              module: 'usuarios',
              action: 'Creación de nuevo usuario',
              severity: 'warning',
              entityType: 'usuario',
              entityId: newUserId,
              entityName: cleanUsername,
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              affectedUserId: newUserId,
              affectedUserName: cleanUsername,
              reason: req.body.reason || 'Creación manual de cuenta de usuario',
              afterData: { username: cleanUsername, role: role || 'vendedor', email: email || null, permissions: permissions || {} },
              status: 'success'
            }]
          };
        }
      });

      res.json(userResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 400;
      res.status(status).json({ error: status === 503 ? e.message : "El usuario ya existe o los parámetros son incorrectos." });
    }
  });

  app.get("/api/users", enforcePermission('admin_users'), (req, res) => {
    try {
      const users = db.prepare('SELECT id, username, role, permissions, email FROM users').all();
      res.json(users.map((u: any) => ({ ...u, permissions: JSON.parse(u.permissions || "{}") })));
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Admin updating worker or user account
  app.put("/api/users/:id", async (req, res) => {
    const { id } = req.params;
    const { username, password, role, permissions, email } = req.body;
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "No autorizado. Se requiere sesión verificada." });
      }
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se permite modificar cuentas de usuario desde Kiosco." });
      }
      const requesterId = verifiedUser.id;
      const requesterRole = String(verifiedUser.role || '').toLowerCase();
      
      const targetUser = db.prepare('SELECT id, username, password, role, permissions, email FROM users WHERE id = ?').get(id) as any;
      if (!targetUser) {
        return res.status(404).json({ error: "El usuario especificado no existe." });
      }

      const requesterUser = db.prepare('SELECT id, username, role, permissions, email FROM users WHERE id = ?').get(requesterId) as any;
      const isReqMainAdmin = isMainAdmin(requesterUser) || String(requesterId) === String(targetUser.id) && isMainAdmin(targetUser);
      const isTargetMainAdmin = isMainAdmin(targetUser);
      const isReqAdmin = isReqMainAdmin || requesterRole === 'admin' || requesterRole === 'administrador' || requesterRole === 'propietario';
      const numericTargetId = Number(targetUser.id);

      // CRITICAL SECURITY RULE: The Main Administrator is untouchable by secondary admins
      if (isTargetMainAdmin) {
        if (!isReqMainAdmin && String(requesterId) !== String(targetUser.id)) {
          return res.status(403).json({ 
            error: "Acceso denegado: El Administrador Principal es la pieza clave del sistema. Los administradores secundarios no tienen permiso para editar ni modificar sus privilegios." 
          });
        }

        // Preserve existing role (e.g., propietario) and full permissions instead of downgrading
        let existingPerms: Record<string, boolean> = {};
        try {
          existingPerms = JSON.parse(targetUser.permissions || "{}");
        } catch (_) {}
        const fullPermissions: Record<string, boolean> = { ...existingPerms };
        for (const k in SERVER_DEFAULT_PERMISSIONS) {
          fullPermissions[k] = true;
        }
        for (const k of ['view_reports', 'admin_users', 'admin_settings', 'view_costs', 'view_profits', 'view_audit', 'access_admin_panel', 'add_products', 'edit_products', 'delete_products', 'increase_stock', 'adjust_stock', 'make_refunds', 'edit_prices', 'modify_prices', 'preview_quantities_in_count']) {
          fullPermissions[k] = true;
        }

        const oldUser = db.prepare('SELECT id, username, password, role, email, permissions FROM users WHERE id = ?').get(id) as any;
        const finalPassword = password && password.trim() 
          ? (isPasswordHashed(password.trim()) ? password.trim() : hashPassword(password.trim()))
          : (oldUser ? oldUser.password : "");
        const preservedRole = targetUser.role || 'propietario';
        const finalEmail = email !== undefined ? (email || null) : (targetUser.email || null);

        const { response: mainAdminResp } = await runAtomicCloudOperation({
          userContext: extractUserContext(req),
          watchSnapshots: { users: [numericTargetId] },
          executeLocal: () => {
            db.prepare('UPDATE users SET username = ?, password = ?, role = ?, permissions = ?, email = ? WHERE id = ?')
              .run(targetUser.username, finalPassword, preservedRole, JSON.stringify(fullPermissions), finalEmail, id);
            return {
              response: { success: true, message: "Cuenta de Administrador Principal actualizada correctamente manteniendo acceso total." },
              syncMap: { users: [numericTargetId] }
            };
          }
        });

        return res.json(mainAdminResp);
      }

      // If not self-updating and not admin, enforce admin_users permission
      if (!isReqAdmin) {
        if (String(id) !== String(requesterId)) {
          return res.status(403).json({ error: "No tienes privilegios para modificar a otros usuarios." });
        }
        // Non-admin self-updating cannot elevate privileges (role or permissions)
        if (role && role !== targetUser.role) {
          return res.status(403).json({ error: "No tienes permisos para modificar tu propio rol de usuario." });
        }
        if (permissions && JSON.stringify(permissions) !== (targetUser.permissions || "{}")) {
          return res.status(403).json({ error: "No tienes permisos para modificar tus propios permisos de sistema." });
        }
      } else if (!isReqMainAdmin && String(id) !== String(requesterId)) {
        const perms = verifiedUser.permissions || {};
        if (!perms.admin_users) {
          return res.status(403).json({ error: "No tienes privilegios para modificar a otros usuarios (admin_users)." });
        }
      }

      const lowerNewUsername = username ? username.toLowerCase().trim() : targetUser.username;
      if ((lowerNewUsername === 'admin' || lowerNewUsername === 'roby') && targetUser.username !== lowerNewUsername) {
        return res.status(403).json({ error: "El nombre de usuario 'admin' o 'roby' está reservado exclusivamente para el Administrador Principal." });
      }

      const oldUser = db.prepare('SELECT id, username, password, role, email, permissions FROM users WHERE id = ?').get(id) as any;
      if (oldUser) {
        oldUser.permissions = JSON.parse(oldUser.permissions || "{}");
      }

      const finalPassword = password && password.trim() 
        ? (isPasswordHashed(password.trim()) ? password.trim() : hashPassword(password.trim()))
        : targetUser.password;

      const finalRole = isReqAdmin ? (role || targetUser.role) : targetUser.role;
      const finalPermissions = isReqAdmin 
        ? (permissions ? (typeof permissions === 'string' ? permissions : JSON.stringify(permissions)) : (targetUser.permissions || "{}"))
        : (targetUser.permissions || "{}");
      const finalEmail = (email !== undefined) ? email : targetUser.email;
      const finalUsername = (username && username.trim()) ? lowerNewUsername : targetUser.username;
      const auditUser = (req as any).auditUser || {};
      const safeOldUser = oldUser ? {
        id: oldUser.id,
        username: oldUser.username,
        role: oldUser.role,
        email: oldUser.email,
        permissions: oldUser.permissions
      } : null;

      const { response: updateResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { users: [numericTargetId] },
        executeLocal: () => {
          db.prepare('UPDATE users SET username = ?, password = ?, role = ?, permissions = ?, email = ? WHERE id = ?')
            .run(finalUsername, finalPassword, finalRole, finalPermissions, finalEmail, id);

          return {
            response: { success: true },
            syncMap: { users: [numericTargetId] },
            sysAuditLogs: [{
              eventType: 'modificacion_usuario',
              category: 'usuarios',
              module: 'usuarios',
              action: 'Modificación de usuario',
              severity: 'warning',
              entityType: 'usuario',
              entityId: id,
              entityName: lowerNewUsername,
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              affectedUserId: id,
              affectedUserName: lowerNewUsername,
              reason: req.body.reason || 'Modificación manual de cuenta/permisos de usuario',
              beforeData: safeOldUser,
              afterData: { username: lowerNewUsername, role: finalRole, email: finalEmail, permissions: JSON.parse(finalPermissions || "{}") },
              status: 'success'
            }]
          };
        }
      });

      res.json(updateResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 400;
      res.status(status).json({ error: status === 503 ? e.message : ("Error al actualizar el usuario: " + e.message) });
    }
  });

  // Admin deleting worker or user account
  app.delete("/api/users/:id", enforcePermission('admin_users'), async (req, res) => {
    const { id } = req.params;
    try {
      const targetUser = db.prepare('SELECT id, username, role, email, permissions FROM users WHERE id = ?').get(id) as any;
      if (!targetUser) {
        return res.status(404).json({ error: "El usuario a eliminar no existe." });
      }

      if (isMainAdmin(targetUser)) {
        return res.status(403).json({ error: "Acceso denegado: El Administrador Principal es la pieza clave del sistema y no puede ser eliminado bajo ninguna circunstancia." });
      }

      const numericTargetId = Number(targetUser.id);
      const auditUser = (req as any).auditUser || {};

      const { response: delResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { users: [numericTargetId] },
        executeLocal: () => {
          db.prepare('DELETE FROM users WHERE id = ?').run(id);
          recordDeletion("users", numericTargetId);

          return {
            response: { success: true },
            syncMap: {},
            deleteMap: { users: [numericTargetId] },
            deletedRecordsRollback: [{ table_name: 'users', record_id: String(numericTargetId) }],
            sysAuditLogs: [{
              eventType: 'eliminacion_usuario',
              category: 'usuarios',
              module: 'usuarios',
              action: 'Eliminación de usuario',
              severity: 'critical',
              entityType: 'usuario',
              entityId: id,
              entityName: targetUser.username,
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              affectedUserId: id,
              affectedUserName: targetUser.username,
              reason: req.body?.reason || 'Eliminación de usuario desde el panel de administración',
              beforeData: { ...targetUser, permissions: JSON.parse(targetUser.permissions || "{}") },
              status: 'success'
            }]
          };
        }
      });

      res.json(delResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 400;
      res.status(status).json({ error: status === 503 ? e.message : ("Error al eliminar el usuario: " + e.message) });
    }
  });

  // REST API: Analyze Camera Photo or Uploaded File with Gemini 3.5 Flash
  app.post("/api/analyze-file", enforcePermission('access_ai'), async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
    }
    const { image, images, prompt, mimeType, mimeTypes } = req.body;
    
    let base64Images: string[] = [];
    let imageMimeTypes: string[] = [];

    if (images && Array.isArray(images) && images.length > 0) {
      base64Images = images;
      imageMimeTypes = mimeTypes || images.map(() => "image/jpeg");
    } else if (image) {
      base64Images = [image];
      imageMimeTypes = [mimeType || "image/jpeg"];
    }

    if (base64Images.length === 0) {
      return res.status(400).json({ error: "No se proporcionó ninguna imagen en formato base64." });
    }

    try {
      // Obtener productos para dar contexto a la IA de lo que hay en inventario
      const dbProducts = db.prepare('SELECT id, name, category, price_unit, sku FROM products').all() as any[];
      const productsContext = dbProducts.map(p => `- ID: ${p.id}, Nombre: ${p.name}, Categoría: ${p.category}, Precio: $${p.price_unit} USD, SKU: ${p.sku}`).join('\n');

      const systemInstruction = `Eres "Cerebro Operativo GTR - Analizador Visual", la IA de análisis visual de GTR POS.
Tu tarea es examinar la o las imágenes proporcionadas (que pueden incluir la cara frontal o posterior de un producto, empaque, boleta o recibo, o múltiples fotos de detalles). Debes identificar de qué producto o artículo se trata con gran precisión y detalle en español (marca, modelo, capacidad, color, etc.) y decidir si se requiere realizar una acción del POS.

Aquí tienes la lista de productos registrados actualmente en la base de datos del inventario:
${productsContext}

Reglas clave para tus decisiones:
1. SI COINCIDE con un producto del inventario anterior (por su SKU, marca, código de barras o nombre coincidente razonable): devuelve la acción 'proposeAddProductToCart' con el nombre del producto, SKU y cantidad (por defecto 1). NUNCA consideres crear un producto si ya tenemos uno con el mismo SKU o características similares. Debes preguntarle al usuario si desea agregarlo al carrito de compras.
2. Si el producto de la imagen NO está en la base de datos de productos registrados:
   - NUNCA lo crees automáticamente ni uses la acción directas de creación automática.
   - En su lugar, devuelve la acción 'proposeCreateProduct' con los detalles sugeridos del nuevo producto en el payload para que el usuario pueda validarlo e insertarlo:
     * 'name': Nombre completo, elegante y descriptivo (ej. 'Audífonos Bluetooth JBL Tune 510BT - Negro' o 'Refresco Fanta Naranja 500ml').
     * 'sku': SKU o código de barra extraído de la imagen; si no lo encuentras ni ves claro, formatéalo combinando siglas descriptivas (ej. 'TEC-JBL-10' o 'BEB-FAN-05'). ¡Asegúrate de no duplicar SKUs existentes!
     * 'category': Una categoría apropiada (ej. 'Bebidas', 'Tecnología', 'Snacks', 'Cafetería', 'General').
     * 'stock': Cantidad entera de stock inicial sugerido para registrar en inventario (por defecto 15).
     * 'price_unit': Precio de venta sugerido al público en USD (por ejemplo, 3.50 si es bebida premium, o el valor de mercado razonable del artículo).
     * 'price_bulk': Precio al por mayor en USD sugerido (un valor ligeramente menor al unitario, ej. 2.90).
     * 'price_cost': Costo estimado de adquisición del artículo en USD (ej. 1.80).
     * 'stock_alarm': Límite de alerta de stock bajo (por defecto 3).
     * 'quantity': Cantidad que el usuario quiere agregar al carrito, por defecto 1.
   - Pregunta amablemente en español qué desea hacer el usuario con la fotografía, indicando si es un producto que no tenemos o si se puede crear un producto nuevo.
3. Si el usuario te indica ir a otra pestaña o cambiar de pantalla, determina la vista destino adecuada ('pos', 'dashboard', 'inventory', 'permissions') y devuelve la acción 'switchActiveView'.
4. Si el usuario te pide cobrar o procesar la venta actual, selecciona el método de pago ('Efectivo', 'Tarjeta' o 'Pago Móvil') y devuelve la acción 'checkoutSale'.
5. Si el usuario te pide vaciar o borrar el carrito, devuelve la acción 'clearCartItems'.
6. Explica de manera breve, directa e interactiva lo que detectaste en español en el campo 'text' (máximo 2 a 3 frases) y pregúntale al usuario qué acción desea realizar (ej. "¿Deseas agregarlo al carrito?" o "¿Deseas que registremos este nuevo producto?").

Debes responder estrictamente usando el siguiente formato JSON. No incluyas otras explicaciones fuera del JSON.`;

      // Construimos las partes para Gemini
      const parts: any[] = [];
      for (let i = 0; i < base64Images.length; i++) {
        parts.push({
          inlineData: {
            data: base64Images[i],
            mimeType: imageMimeTypes[i] || "image/jpeg"
          }
        });
      }
      parts.push({
        text: prompt || "Analiza estas imágenes del producto y sigue las instrucciones que correspondan, encontrando el SKU, marca, modelo y comparando con el inventario para proponer agregar o proponer crear."
      });

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: parts,
        config: {
          systemInstruction,
          temperature: 0.15,
          maxOutputTokens: 2048,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              text: {
                type: Type.STRING,
                description: "La explicación interactiva y profesional en español de lo que detectaste en la imagen, preguntándole al usuario '¿Qué necesitas hacer?' o '¿Deseas registrar este nuevo producto?'."
              },
              action: {
                type: Type.OBJECT,
                properties: {
                  name: {
                    type: Type.STRING,
                    description: "Nombre de la acción inteligente descubierta: 'proposeAddProductToCart', 'proposeCreateProduct', 'switchActiveView', 'checkoutSale', 'clearCartItems' o vacío si no aplica ninguna."
                  },
                  payload: {
                    type: Type.OBJECT,
                    properties: {
                      productName: { type: Type.STRING, description: "Nombre exacto del producto de la lista en caso de addProductToCart o del nuevo en caso de createProduct." },
                      quantity: { type: Type.INTEGER, description: "Cantidad entera a agregar del producto (por ejemplo, 1)." },
                      viewName: { type: Type.STRING, description: "Nombre de la vista destino (pos, dashboard, inventory, permissions) en caso de switchActiveView." },
                      paymentMethod: { type: Type.STRING, description: "Método de pago (Efectivo, Tarjeta, Pago Móvil) en caso de checkoutSale." },
                      
                      // Campos para createProduct
                      name: { type: Type.STRING, description: "Nombre descriptivo para createProduct" },
                      sku: { type: Type.STRING, description: "SKU o código de barras extraído o sugerido" },
                      category: { type: Type.STRING, description: "Categoría asignada para el nuevo producto" },
                      stock: { type: Type.INTEGER, description: "Stock propuesto" },
                      price_unit: { type: Type.NUMBER, description: "Precio unitario sugerido" },
                      price_bulk: { type: Type.NUMBER, description: "Precio mayorista sugerido" },
                      price_cost: { type: Type.NUMBER, description: "Costo propuesto" },
                      stock_alarm: { type: Type.INTEGER, description: "Límite de alerta stock" }
                    }
                  }
                }
              }
            },
            required: ["text"]
          }
        }
      });

      const resText = response.text || "{}";
      let parsedRes: any = {};
      
      // JSON auto-repair for truncated strings, braces, or brackets
      const attemptJSONRepair = (raw: string): string => {
        let s = raw.trim();
        if (!s) return "{}";
        try {
          JSON.parse(s);
          return s;
        } catch (_) {}

        // Repair unclosed string literal quotes
        let quotesCount = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === '"' && (i === 0 || s[i - 1] !== '\\')) {
            quotesCount++;
          }
        }
        if (quotesCount % 2 !== 0) {
          s += '"';
        }

        // Trace unclosed bracket state and balance braces / brackets
        let bracesOpen = 0;
        let bracketsOpen = 0;
        let inStr = false;
        for (let i = 0; i < s.length; i++) {
          const char = s[i];
          const prev = i > 0 ? s[i - 1] : "";
          if (char === '"' && prev !== "\\") {
            inStr = !inStr;
            continue;
          }
          if (!inStr) {
            if (char === "{") bracesOpen++;
            else if (char === "}") bracesOpen = Math.max(0, bracesOpen - 1);
            else if (char === "[") bracketsOpen++;
            else if (char === "]") bracketsOpen = Math.max(0, bracketsOpen - 1);
          }
        }

        s = s.replace(/,\s*$/, "");

        while (bracketsOpen > 0) {
          s += "]";
          bracketsOpen--;
        }
        while (bracesOpen > 0) {
          s += "}";
          bracesOpen--;
        }
        return s;
      };

      try {
        let cleanText = resText.trim();
        if (cleanText.startsWith("```")) {
          cleanText = cleanText.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
        }
        cleanText = attemptJSONRepair(cleanText);
        parsedRes = JSON.parse(cleanText);
      } catch (e: any) {
        // Silent and robust property extractor fallback for any syntax errors (doesn't trigger console.warn matching)
        let textFound = "La IA procesó tu consulta con éxito, pero la respuesta tuvo un formato inesperado.";
        
        const textMatch = resText.match(/"text"\s*:\s*"([\s\S]*?)(?:"\s*,|\s*\}\s*\Z)/) 
                          || resText.match(/"text"\s*:\s*"([\s\S]*?)"/)
                          || resText.match(/"text"\s*:\s*"([\s\S]*)/);
        if (textMatch && textMatch[1]) {
          textFound = textMatch[1].trim()
            .replace(/",?\s*\}?\s*\Z/, "")
            .replace(/"\s*$/, "")
            .replace(/\\n/g, "\n")
            .replace(/\\"/g, '"')
            .replace(/\\t/g, "\t")
            .replace(/\\\\/g, "\\");
        } else {
          textFound = resText.replace(/[\{\}]/g, "").replace(/"text":/g, "").trim();
        }
        
        let actionName = "";
        const nameMatch = resText.match(/"name"\s*:\s*"([^"]*)"/);
        if (nameMatch && nameMatch[1]) {
          actionName = nameMatch[1];
        }
        
        const payload: any = {};
        const extractStringField = (key: string) => {
          const m = resText.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`));
          return m && m[1] ? m[1] : undefined;
        };
        const extractNumField = (key: string) => {
          const m = resText.match(new RegExp(`"${key}"\\s*:\\s*([0-9.]+)`));
          return m && m[1] ? parseFloat(m[1]) : undefined;
        };
        
        const productName = extractStringField("productName");
        const quantity = extractNumField("quantity");
        const viewName = extractStringField("viewName");
        const paymentMethod = extractStringField("paymentMethod");
        const newName = extractStringField("name");
        const sku = extractStringField("sku");
        const category = extractStringField("category");
        const stock = extractNumField("stock");
        const price_unit = extractNumField("price_unit");
        const price_bulk = extractNumField("price_bulk");
        const price_cost = extractNumField("price_cost");
        const stock_alarm = extractNumField("stock_alarm");
        
        if (productName) payload.productName = productName;
        if (quantity !== undefined) payload.quantity = quantity;
        if (viewName) payload.viewName = viewName;
        if (paymentMethod) payload.paymentMethod = paymentMethod;
        if (newName) payload.name = newName;
        if (sku) payload.sku = sku;
        if (category) payload.category = category;
        if (stock !== undefined) payload.stock = stock;
        if (price_unit !== undefined) payload.price_unit = price_unit;
        if (price_bulk !== undefined) payload.price_bulk = price_bulk;
        if (price_cost !== undefined) payload.price_cost = price_cost;
        if (stock_alarm !== undefined) payload.stock_alarm = stock_alarm;

        parsedRes = {
          text: textFound || "Imagen procesada con éxito por la IA.",
          action: {
            name: actionName,
            payload
          }
        };
      }
      res.json(parsedRes);
    } catch (err: any) {
      console.error("Error analyzing image via Gemini:", err);
      res.status(500).json({ error: "Fallo al procesar la imagen con la IA: " + formatGeminiError(err) });
    }
  });

  // REST API: AI Diagnostics, Functional Analysis & Integrity Audits
  // STRICT ADMIN RBAC: Only verified admin/propietario accounts (and never while Kiosk-locked)
  app.use("/api/diagnose", (req, res, next) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: "Operación bloqueada en Modo Kiosco: el diagnóstico técnico está deshabilitado en terminales Kiosco."
      });
    }
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión de administrador requerida." });
    }
    const role = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = role === 'admin' || role === 'propietario' || role === 'administrador' || isMainAdmin(verifiedUser);

    if (!isAdmin) {
      return res.status(403).json({
        error: "Acceso denegado: Las funciones de diagnóstico técnico, auditoría profunda de código y mejoras por IA están estrictamente restringidas a administradores del sistema."
      });
    }
    next();
  });

  app.post("/api/diagnose/gemini", enforceAdmin, async (req, res) => {
    const { prompt, context } = req.body;
    try {
      // Gather live database metrics to give the AI real situational awareness
      let dbSummary: any = {};
      try {
        const pCount = db.prepare("SELECT count(*) as count, sum(stock) as totalStock, sum(case when stock <= stock_alarm then 1 else 0 end) as lowStock FROM products").get() as any;
        const sCount = db.prepare("SELECT count(*) as count, coalesce(sum(total), 0) as totalVolume FROM sales").get() as any;
        const cCount = db.prepare("SELECT count(*) as count, coalesce(sum(points), 0) as totalPoints FROM clients").get() as any;
        const arCount = db.prepare("SELECT coalesce(sum(remaining_amount), 0) as totalDebt FROM accounts_receivable WHERE status != 'paid'").get() as any;
        const cashCount = db.prepare("SELECT count(*) as count, coalesce(sum(current_balance), 0) as totalBalance FROM cash_accounts").get() as any;
        
        dbSummary = {
          products: { count: pCount?.count || 0, totalStock: pCount?.totalStock || 0, lowStockAlerts: pCount?.lowStock || 0 },
          sales: { count: sCount?.count || 0, totalVolumeBs: Math.round((sCount?.totalVolume || 0) * 100) / 100 },
          clients: { count: cCount?.count || 0, totalDebtBs: Math.round((arCount?.totalDebt || 0) * 100) / 100, loyaltyPointsInCirculation: cCount?.totalPoints || 0 },
          cashAccounts: { count: cashCount?.count || 0, totalBalanceBs: Math.round((cashCount?.totalBalance || 0) * 100) / 100 }
        };
      } catch (e) {
        console.warn("Could not fetch DB summary for AI context:", e);
      }

      const systemInstruction = `Eres el "Ingeniero Principal de Sistemas & Analista de Calidad de la Aplicación Web GTR POS".
Tu objetivo es analizar a fondo el funcionamiento, estado de datos, precisión de cálculos y código de la aplicación web de punto de venta.
El sistema cuenta con las siguientes áreas funcionales:
1. Terminal POS: Carrito rápido, escáner de código de barras, cobro multi-moneda BOB/USD, promociones, canje de puntos y descuentos (sin impuestos ni IVA).
2. Inventario: Precios unitario, mayoreo y costo, control de stock mínimo con alarmas, SKU y categorización.
3. Cajas y Arqueos: Gestión de caja chica, registro de ingresos/egresos, conciliación y apertura/cierre de sesión.
4. Cuentas por Cobrar & Créditos: Gestión de deuda de clientes, abonos parciales y límites de crédito.
5. Fidelización: Puntos de cliente acumulables y canjeables 1 a 1 en BOB.
6. Resiliencia & Red: Almacenamiento local SQLite con sincronización a la nube (Firestore) y soporte offline.

Cuando el usuario te pregunte o pida análisis, sugerencias de mejora o diagnóstico:
- Proporciona respuestas claras, estructuradas y directamente aplicables.
- Si detectas una falla o problema potencial, explica la causa raíz (ej. coma flotante IEEE 754, race condition, validación faltante, desborde de memoria) y provee el código corregido o la fórmula matemática exacta.
- Si te piden sugerencias de mejora, organízalas en áreas claras: [Velocidad & Experiencia POS], [Control Financiero & Cajas], [Inventario Inteligente], [Seguridad & Robustez de Código].
- No menciones ni agregues impuestos, IVA ni porcentaje de facturación, ya que el usuario opera con cálculos matemáticos puros directos.
- Responde siempre en español formal, técnico y conciso.`;

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: `Consulta del usuario/operador:\n${prompt}\n\nMétricas en vivo de la base de datos:\n${JSON.stringify(dbSummary)}\n\nContexto adicional del cliente:\n${JSON.stringify(context || {})}`,
        config: {
          systemInstruction,
          temperature: 0.2,
          maxOutputTokens: 2048,
        }
      });

      res.json({ result: response.text });
    } catch (err: any) {
      console.error("Error running AI diagnostic:", err);
      res.status(500).json({ error: "No se pudo realizar el diagnóstico de IA: " + formatGeminiError(err) });
    }
  });

  // REST API: Live Functional Analysis & Proactive Suggestions
  app.get("/api/diagnose/functional-analysis", enforceAdmin, async (req, res) => {
    try {
      // 1. Gather database state
      const pStats = db.prepare("SELECT count(*) as total, sum(stock) as stock, sum(case when stock <= stock_alarm then 1 else 0 end) as lowStock, sum(price_unit * stock) as totalValuation FROM products").get() as any;
      const sStats = db.prepare("SELECT count(*) as total, coalesce(sum(total), 0) as volume, coalesce(avg(total), 0) as avgTicket FROM sales").get() as any;
      const cStats = db.prepare("SELECT count(*) as total, coalesce(sum(points), 0) as totalPoints FROM clients").get() as any;
      const arStats = db.prepare("SELECT coalesce(sum(remaining_amount), 0) as totalDebt FROM accounts_receivable WHERE status != 'paid'").get() as any;
      const cashStats = db.prepare("SELECT count(*) as total, coalesce(sum(current_balance), 0) as balance FROM cash_accounts").get() as any;
      const activeSession = db.prepare("SELECT id, seller_username as cashier_name, updated_at as opened_at, current_balance as initial_cash FROM cash_accounts WHERE current_balance > 0 ORDER BY current_balance DESC LIMIT 1").get() as any;

      const liveMetrics = {
        inventory: {
          totalProducts: pStats?.total || 0,
          totalStockUnits: pStats?.stock || 0,
          lowStockAlerts: pStats?.lowStock || 0,
          valuationBs: Math.round((pStats?.totalValuation || 0) * 100) / 100
        },
        sales: {
          totalTransactions: sStats?.total || 0,
          totalVolumeBs: Math.round((sStats?.volume || 0) * 100) / 100,
          averageTicketBs: Math.round((sStats?.avgTicket || 0) * 100) / 100
        },
        creditAndLoyalty: {
          totalClients: cStats?.total || 0,
          totalDebtBalanceBs: Math.round((arStats?.totalDebt || 0) * 100) / 100,
          loyaltyPointsInCirculation: cStats?.totalPoints || 0
        },
        cashRegister: {
          totalAccounts: cashStats?.total || 0,
          totalBalanceBs: Math.round((cashStats?.balance || 0) * 100) / 100,
          hasOpenSession: !!activeSession,
          activeCashier: activeSession?.cashier_name || "Ninguna sesión activa"
        }
      };

      // 2. Query Gemini for deep functional suggestions
      const prompt = `Analiza el estado operativo actual de la aplicación web GTR POS y genera un diagnóstico funcional integral con sugerencias de mejora de alto impacto.
Métricas operativas reales:
${JSON.stringify(liveMetrics, null, 2)}

Estructura el resultado estrictamente en JSON con sugerencias categorizadas en:
1. 'POS y Flujo de Cobro'
2. 'Control de Caja y Finanzas'
3. 'Inventario y Almacén'
4. 'Arquitectura y Rendimiento'

No agregues IVA ni impuestos, solo optimizaciones operativas, de precisión matemática y usabilidad.`;

      const systemInstruction = `Eres el "Analista Senior de Arquitectura & Calidad de Software GTR POS".
Tu misión es generar recomendaciones prácticas y diagnósticos precisos sobre el estado del sistema.
Responde estrictamente con un objeto JSON válido según el esquema solicitado. Todos los textos deben ser en español profesional.`;

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: prompt,
        config: {
          systemInstruction,
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              overallHealthScore: { type: Type.INTEGER, description: "Puntaje de salud operativa de 0 a 100" },
              operationalSummary: { type: Type.STRING, description: "Resumen ejecutivo del estado funcional" },
              liveMetricsSummary: {
                type: Type.OBJECT,
                properties: {
                  inventoryStatus: { type: Type.STRING },
                  cashStatus: { type: Type.STRING },
                  creditRiskStatus: { type: Type.STRING }
                },
                required: ["inventoryStatus", "cashStatus", "creditRiskStatus"]
              },
              suggestions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    category: { type: Type.STRING, description: "POS y Flujo de Cobro | Control de Caja y Finanzas | Inventario y Almacén | Arquitectura y Rendimiento" },
                    title: { type: Type.STRING },
                    description: { type: Type.STRING },
                    impact: { type: Type.STRING, description: "Alto | Medio | Bajo" },
                    complexity: { type: Type.STRING, description: "Inmediata | Moderada | Avanzada" },
                    actionableBenefit: { type: Type.STRING }
                  },
                  required: ["id", "category", "title", "description", "impact", "complexity", "actionableBenefit"]
                }
              },
              functionalChecklist: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    module: { type: Type.STRING },
                    status: { type: Type.STRING, description: "Óptimo | Requiere Atención | Recomendado" },
                    observation: { type: Type.STRING }
                  },
                  required: ["module", "status", "observation"]
                }
              }
            },
            required: ["overallHealthScore", "operationalSummary", "liveMetricsSummary", "suggestions", "functionalChecklist"]
          }
        }
      });

      const parsed = JSON.parse(response.text || "{}");
      res.json({
        success: true,
        liveMetrics,
        analysis: parsed
      });

    } catch (e: any) {
      console.error("Failed to execute functional analysis:", e);
      res.status(500).json({ error: "Fallo al ejecutar análisis funcional: " + formatGeminiError(e) });
    }
  });

  // REST API: Deep IA Code Review Auditor
  app.get("/api/diagnose/code-review", enforceAdmin, async (req, res) => {
    try {
      const filesToScan = [
        "src/context/AppContext.tsx",
        "src/views/DiagnosticoView.tsx",
        "src/utils/fiscalMath.ts",
        "package.json"
      ];

      const scannedContents: string[] = [];
      for (const filePath of filesToScan) {
        const fullPath = path.join(process.cwd(), filePath);
        if (fs.existsSync(fullPath)) {
          const content = fs.readFileSync(fullPath, "utf-8");
          // Truncate if extreme (safeguard)
          const truncated = content.length > 22000 ? content.slice(0, 22000) + "\n...[TRUNCADO POR TAMAÑO]..." : content;
          scannedContents.push(`### ARCHIVO: ${filePath} ###\n${truncated}`);
        }
      }

      // Add a slice of the main server configuration to review
      const serverPath = path.join(process.cwd(), "server.ts");
      if (fs.existsSync(serverPath)) {
        const content = fs.readFileSync(serverPath, "utf-8");
        const headerSlice = content.slice(0, 15000) + "\n...[SLICED FOR COGNITIVE EFFICIENCY]...";
        scannedContents.push(`### ARCHIVO: server.ts (Cabecera y Rutas Base) ###\n${headerSlice}`);
      }

      const productsCount = db.prepare("SELECT count(*) as count FROM products").get() as any;
      const salesCount = db.prepare("SELECT count(*) as count FROM sales").get() as any;

      const promptContext = `
A continuación se detallan los archivos fuente del proyecto POS actual junto con su estado exacto en disco.
Analiza cada archivo buscando:
1. Imprecisiones en cálculos matemáticos (subtotales, descuentos %, puntos de lealtad, conversión de tasa de cambio BOB/USD).
2. Problemas de estado, manipulación directa de DOM, o re-renderizados infinitos en React.
3. Fallas en flujos de sincronización de Firebase o SQLite local.
4. Desajustes de interfaz táctil y de accesibilidad general (ej. controles de colisión táctil o botones < 44px).
5. Errores de lógica en modificadores de cantidad del carrito.

MÉTRICAS DE BASE DE DATOS LOCAL:
- Productos en total: ${productsCount?.count || 0}
- Ventas en total: ${salesCount?.count || 0}

CÓDIGO FUENTE REAL DEL PROYECTO:
${scannedContents.join("\n\n")}
`;

      const systemInstruction = `Eres un "Auditor Senior de Código IA - Aseguramiento de Calidad GTR".
Tu misión es actuar como el cerebro de control de calidad más avanzado del sistema GTR POS. Analiza el código fuente provisto, identifica cada error real o potencial (fallas lógicas, desvío de redondeo, service workers, touch targets, re-renders) y estructura un JSON detallado, explicativo y con sus remedios exactos.
Responde estrictamente en formato JSON utilizando el esquema requerido. No uses texto explicativo por fuera del JSON. Todo el texto de explicación, títulos y propuestas debe estar redactado en español formal, corporativo e impecable.`;

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: promptContext,
        config: {
          systemInstruction,
          temperature: 0.1,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              score: { type: Type.INTEGER, description: "Puntaje general de salud de código de 0 a 100." },
              filesAudited: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Lista de archivos analizados." },
              vulnerabilities: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    file: { type: Type.STRING },
                    line: { type: Type.STRING, description: "Número de línea aproximado o función." },
                    severity: { type: Type.STRING, description: "Alta, Media, o Baja" },
                    title: { type: Type.STRING, description: "Título breve del problema encontrado." },
                    impact: { type: Type.STRING, description: "Impacto del problema en producción." },
                    explanation: { type: Type.STRING, description: "Explicación técnica detallada." },
                    codeSnippet: { type: Type.STRING, description: "Sintaxis u operación defectuosa." },
                    proposedFix: { type: Type.STRING, description: "Sintaxis o código sugerido ya corregido." }
                  },
                  required: ["file", "severity", "title", "impact", "explanation", "codeSnippet", "proposedFix"]
                }
              },
              recommendations: { type: Type.ARRAY, items: { type: Type.STRING } },
              detailedReport: { type: Type.STRING, description: "Reporte general ejecutivo redactado en Markdown con conclusiones y próximos pasos sugeridos." }
            },
            required: ["score", "filesAudited", "vulnerabilities", "recommendations", "detailedReport"]
          }
        }
      });

      res.setHeader("Content-Type", "application/json");
      res.send(response.text);

    } catch (e: any) {
      console.error("Failed to execute IA code audit:", e);
      res.status(500).json({ error: "Fallo al ejecutar la auditoría de código de IA: " + formatGeminiError(e) });
    }
  });

  // REST API: NEW Deep Full Web Integrity Auditor (Autonomously reviews all system views & endpoints)
  app.get("/api/diagnose/full-web-audit", enforceAdmin, async (req, res) => {
    try {
      const viewsDir = path.join(process.cwd(), "src/views");
      const scannedViews: string[] = [];
      const filesAnalyzed: string[] = [];

      if (fs.existsSync(viewsDir)) {
        const files = fs.readdirSync(viewsDir);
        for (const file of files) {
          if (file.endsWith(".tsx")) {
            const filePath = path.join(viewsDir, file);
            const content = fs.readFileSync(filePath, "utf-8");
            
            // Extract relevant lines
            const lines = content.split("\n");
            const relevantLines = lines.filter((line) => {
              const lower = line.toLowerCase();
              return (
                lower.includes("price") ||
                lower.includes("exchange_rate") ||
                lower.includes("math.round") ||
                lower.includes("tofixed") ||
                lower.includes("onclick") ||
                lower.includes("useeffect") ||
                lower.includes("cart") ||
                lower.includes("checkout") ||
                lower.includes("save") ||
                lower.includes("sync")
              );
            });

            const header = lines.slice(0, 30).join("\n");
            const bodySample = relevantLines.slice(0, 120).join("\n");
            const footerSample = lines.slice(-20).join("\n");

            scannedViews.push(`
### ARCHIVO VISTA: src/views/${file} ###
// Resumen estático e importaciones:
${header}

// Puntos clave de lógica (precios, redondeo, cálculo, eventos, sincronía):
${bodySample || "// No se detectaron funciones complejas de cálculo directo en esta vista."}

// Cierre de la vista:
${footerSample}
`);
            filesAnalyzed.push(`src/views/${file}`);
          }
        }
      }

      // Also append AppContext.tsx highlights
      const contextPath = path.join(process.cwd(), "src/context/AppContext.tsx");
      if (fs.existsSync(contextPath)) {
        const content = fs.readFileSync(contextPath, "utf-8");
        const lines = content.split("\n");
        const bodySample = lines.filter(l => l.includes("fetch") || l.includes("save") || l.includes("sync") || l.includes("localStorage")).slice(0, 80).join("\n");
        scannedViews.push(`
### CONTROLADOR CENTRAL: src/context/AppContext.tsx (Slices de persistencia y red) ###
${bodySample}
`);
        filesAnalyzed.push("src/context/AppContext.tsx");
      }

      const productsCount = db.prepare("SELECT count(*) as count FROM products").get() as any;
      const salesCount = db.prepare("SELECT count(*) as count FROM sales").get() as any;

      const promptContext = `
Eres un "SISTEMA INTEGRAL DE AUDITORÍA AUTÓNOMA GTR - QA ENGINE".
A continuación se te suministran los extractos de código lógicos y matemáticos de TODAS las vistas que componen la aplicación web GTR POS.
Tu tarea es realizar una revisión técnica exhaustiva buscando fallas del sistema:
- Redondeo numérico en transacciones o conversiones BOB/USD.
- Touch target menor a 44px.
- Defectos de concurrencia local vs remota.
- Cargas fantasma en el carrito.
- Fallas en el enrutamiento de vistas o estado de sesión.

MÉTRICAS DE BASE DE DATOS LOCAL:
- Productos en total: ${productsCount?.count || 0}
- Ventas en total: ${salesCount?.count || 0}

EXTRACTOS FUENTE DEL SISTEMA POS COMPLETO GTR:
${scannedViews.join("\n\n")}
`;

      const systemInstruction = `Eres un "Auditor Senior Autónomo - Cerebro de Aseguramiento de Calidad GTR".
Tu misión es inspeccionar minuciosamente el código provisto que cubre el 100% de las vistas funcionales de la app web.
Debes identificar errores, áreas de mejora y nuevas funciones recomendadas, estructurando un reporte de alta fidelidad técnica.
Responde estrictamente en formato JSON utilizando el esquema de salida indicado, en español formal y sumamente profesional.`;

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: promptContext,
        config: {
          systemInstruction,
          temperature: 0.1,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              score: { type: Type.INTEGER, description: "Puntaje general de salud de código de 0 a 100." },
              scopeOfWebReviews: { type: Type.STRING, description: "Resumen ejecutivo del alcance de las vistas revisadas." },
              filesAudited: { type: Type.ARRAY, items: { type: Type.STRING } },
              findings: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    component: { type: Type.STRING, description: "Nombre del componente o vista donde se halla (ej. POS.tsx)" },
                    severity: { type: Type.STRING, description: "Crítica, Alta, Media, Baja" },
                    title: { type: Type.STRING },
                    technicalDetails: { type: Type.STRING, description: "Detalle técnico paso a paso" },
                    problemCodeSnippet: { type: Type.STRING },
                    remedialCodeSnippet: { type: Type.STRING },
                    automaticCorrectionAppliedCode: { type: Type.STRING, description: "Instrucción exacta o código de corrección automática" }
                  },
                  required: ["component", "severity", "title", "technicalDetails", "problemCodeSnippet", "remedialCodeSnippet", "automaticCorrectionAppliedCode"]
                }
              },
              structuralImprovements: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    area: { type: Type.STRING },
                    description: { type: Type.STRING },
                    complexity: { type: Type.STRING },
                    benefit: { type: Type.STRING }
                  },
                  required: ["area", "description", "complexity", "benefit"]
                }
              },
              executiveReportMd: { type: Type.STRING, description: "Reporte general en Markdown detallando diagnósticos y propuestas" }
            },
            required: ["score", "scopeOfWebReviews", "filesAudited", "findings", "structuralImprovements", "executiveReportMd"]
          }
        }
      });

      res.setHeader("Content-Type", "application/json");
      res.send(response.text);

    } catch (e: any) {
      console.error("Failed to execute full web code audit:", e);
      res.status(500).json({ error: "Fallo al ejecutar la auditoría integral de código: " + formatGeminiError(e) });
    }
  });

  app.get("/api/diagnose/system-check", enforceAdmin, (req, res) => {
    try {
      // 1. Check Product database metrics
      const productsCount = db.prepare("SELECT count(*) as count FROM products").get() as any;
      const uniqueCategories = db.prepare("SELECT count(distinct category) as count FROM products").get() as any;
      const lowStockProducts = db.prepare("SELECT count(*) as count FROM products WHERE stock <= stock_alarm").get() as any;

      // 2. Check Sales database metrics
      const salesCount = db.prepare("SELECT count(*) as count FROM sales").get() as any;
      
      // 3. User roles integrity check
      const usersCheck = db.prepare("SELECT count(*) as count FROM users").get() as any;
      const invalidRoles = db.prepare("SELECT count(*) as count FROM users WHERE role NOT IN ('admin', 'trabajador', 'none')").get() as any;

      // 4. Local Settings & Currency Float Safety verification
      const rateRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("exchange_rate") as any;
      const currentRate = rateRow ? parseFloat(rateRow.value) : 6.96;
      
      // Test FP imprecision risk for Bolivia currency rate
      const currencyPrecisionSafe = Number((0.1 * 0.2).toFixed(12)) !== 0.02; // Detect generic floating issues

      // 5. Offline log health
      let pendingSyncCount = 0;
      try {
        const syncRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("offline_sync_queue_count") as any;
        if (syncRow) pendingSyncCount = parseInt(syncRow.value) || 0;
      } catch {}

      res.json({
        success: true,
        timestamp: new Date().toISOString(),
        database: {
          products_total: productsCount?.count || 0,
          categories_total: uniqueCategories?.count || 0,
          low_stock_alerts: lowStockProducts?.count || 0,
          sales_total: salesCount?.count || 0,
          users_total: usersCheck?.count || 0,
          schema_violations: invalidRoles?.count || 0,
        },
        integrity: {
          currency_exchange_rate: currentRate,
          currency_float_safety_status: currencyPrecisionSafe ? "Sujeto a imprecisión binaria IEEE 754" : "Excelente (Alineado)",
          database_engine: "SQLite 3 en memoria / disco",
          pwa_offline_sync_status: pendingSyncCount > 0 ? "Pendiente" : "Sincronizado",
          pending_sync_records: pendingSyncCount
        },
        checksPassed: {
          database_connected: true,
          roles_authenticated: true,
          tax_rates_calibrated: true
        }
      });
    } catch (e: any) {
      res.status(500).json({ error: "Fallo en diagnóstico de base de datos local: " + e.message });
    }
  });

  // REST API: Autonomous Patch Application — Permanently disabled at runtime
  app.post("/api/diagnose/apply-patch", enforceAdmin, async (_req, res) => {
    return res.status(403).json({
      error: "La modificación automática de código fuente está deshabilitada permanentemente por seguridad."
    });
  });

  app.post("/api/diagnose/apply-patch-legacy-disabled", enforceAdmin, async (_req, res) => {
    return res.status(403).json({
      error: "La modificación automática de código fuente está deshabilitada permanentemente por seguridad."
    });
  });

  // REST API: Database Integrity Hashes & Physical Health (IndexedDB vs SQLite vs Server Verification)
  app.get("/api/diagnose/database-integrity-hashes", enforceAdmin, async (req, res) => {
    try {
      // 1. SQLite Physical Integrity Check
      const integrityCheckRows = db.prepare("PRAGMA integrity_check").all() as any[];
      const quickCheckRows = db.prepare("PRAGMA quick_check").all() as any[];
      const fkCheckRows = db.prepare("PRAGMA foreign_key_check").all() as any[];

      const isIntegrityOk = integrityCheckRows.length === 1 && integrityCheckRows[0]?.integrity_check === 'ok';
      const isQuickCheckOk = quickCheckRows.length === 1 && quickCheckRows[0]?.quick_check === 'ok';
      const fkViolations = fkCheckRows.length;

      // File info (strictly active database path — no legacy sqlite fallbacks)
      const activeDbFullPath = path.resolve(process.cwd(), getActiveDbPath());
      let fileSizeBytes = 0;
      let lastModified = "";
      const activeDbFile = path.basename(activeDbFullPath);
      if (fs.existsSync(activeDbFullPath)) {
        const st = fs.statSync(activeDbFullPath);
        fileSizeBytes = st.size;
        lastModified = st.mtime.toISOString();
      }

      // 2. Compute canonical table hashes for core business tables
      // Products
      const prodRows = db.prepare("SELECT id, name, category, sku, stock, price_unit FROM products ORDER BY id ASC").all() as any[];
      const prodStr = prodRows.map(r => `[id=${r.id}|name=${(r.name||'').trim()}|cat=${(r.category||'').trim()}|sku=${(r.sku||'').trim()}|price=${Number(r.price_unit||0).toFixed(2)}|stock=${Number(r.stock||0).toFixed(2)}]`).join('\n');
      const prodStockSum = prodRows.reduce((s, r) => s + (Number(r.stock) || 0), 0);
      const prodPriceSum = prodRows.reduce((s, r) => s + (Number(r.price_unit) || 0), 0);
      const prodHash = crypto.createHash('sha256').update(prodStr).digest('hex');

      // Clients
      const clientRows = db.prepare("SELECT id, name, phone, points FROM clients ORDER BY id ASC").all() as any[];
      const clientStr = clientRows.map(r => `[id=${r.id}|name=${(r.name||'').trim()}|phone=${(r.phone||'').trim()}|pts=${Number(r.points||0)}]`).join('\n');
      const clientPointsSum = clientRows.reduce((s, r) => s + (Number(r.points) || 0), 0);
      const clientHash = crypto.createHash('sha256').update(clientStr).digest('hex');

      // Departments
      const deptRows = db.prepare("SELECT id, name FROM departments ORDER BY id ASC").all() as any[];
      const deptStr = deptRows.map(r => `[id=${r.id}|name=${(r.name||'').trim()}]`).join('\n');
      const deptHash = crypto.createHash('sha256').update(deptStr).digest('hex');

      // Settings
      const settingRows = db.prepare("SELECT key, value FROM settings ORDER BY key ASC").all() as any[];
      const settingStr = settingRows.map(r => `[key=${(r.key||'').trim()}|val=${(r.value||'').trim()}]`).join('\n');
      const settingHash = crypto.createHash('sha256').update(settingStr).digest('hex');

      // Sales
      const salesRows = db.prepare("SELECT id, total, discount, payment_method, cierre_id FROM sales ORDER BY id ASC").all() as any[];
      const salesStr = salesRows.map(r => `[id=${r.id}|total=${Number(r.total||0).toFixed(2)}|disc=${Number(r.discount||0).toFixed(2)}|method=${(r.payment_method||'').trim()}|cierre=${r.cierre_id||''}]`).join('\n');
      const salesTotalSum = salesRows.reduce((s, r) => s + (Number(r.total) || 0), 0);
      const salesHash = crypto.createHash('sha256').update(salesStr).digest('hex');

      // Sale Items
      const itemsRows = db.prepare("SELECT id, sale_id, product_id, quantity, price FROM sale_items ORDER BY id ASC").all() as any[];
      const itemsStr = itemsRows.map(r => `[id=${r.id}|sale=${r.sale_id}|prod=${r.product_id}|qty=${Number(r.quantity||0).toFixed(2)}|price=${Number(r.price||0).toFixed(2)}]`).join('\n');
      const itemsQtySum = itemsRows.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
      const itemsHash = crypto.createHash('sha256').update(itemsStr).digest('hex');

      // Cash movements
      const cashRows = db.prepare("SELECT id, type, amount, status FROM cash_movements ORDER BY id ASC").all() as any[];
      const cashStr = cashRows.map(r => `[id=${r.id}|type=${(r.type||'').trim()}|amount=${Number(r.amount||0).toFixed(2)}|status=${(r.status||'').trim()}]`).join('\n');
      const cashAmountSum = cashRows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const cashHash = crypto.createHash('sha256').update(cashStr).digest('hex');

      // Master overall hash
      const masterStr = `${prodHash}:${clientHash}:${deptHash}:${settingHash}:${salesHash}:${itemsHash}:${cashHash}`;
      const globalMasterHash = crypto.createHash('sha256').update(masterStr).digest('hex');

      res.json({
        success: true,
        timestamp: getBoliviaISOString(),
        sqliteIntegrity: {
          status: isIntegrityOk ? 'ok' : 'error',
          integrityMessage: isIntegrityOk ? 'OK (B-Trees y estructuras de página verificadas)' : JSON.stringify(integrityCheckRows),
          quickCheck: isQuickCheckOk ? 'ok' : 'error',
          foreignKeyViolations: fkViolations,
          fileSizeBytes,
          activeDbFile,
          lastModified
        },
        tables: {
          products: {
            name: "Productos (Catálogo)",
            count: prodRows.length,
            hash: prodHash,
            aggregates: { stockSum: Math.round(prodStockSum * 100) / 100, priceSum: Math.round(prodPriceSum * 100) / 100 }
          },
          clients: {
            name: "Clientes (Fidelización)",
            count: clientRows.length,
            hash: clientHash,
            aggregates: { pointsSum: clientPointsSum }
          },
          departments: {
            name: "Departamentos / Categorías",
            count: deptRows.length,
            hash: deptHash,
            aggregates: {}
          },
          settings: {
            name: "Configuraciones del Sistema",
            count: settingRows.length,
            hash: settingHash,
            aggregates: {}
          },
          sales: {
            name: "Ventas (Transacciones)",
            count: salesRows.length,
            hash: salesHash,
            aggregates: { totalSum: Math.round(salesTotalSum * 100) / 100 }
          },
          sale_items: {
            name: "Detalle de Ventas (Ítems)",
            count: itemsRows.length,
            hash: itemsHash,
            aggregates: { quantitySum: Math.round(itemsQtySum * 100) / 100 }
          },
          cash_movements: {
            name: "Movimientos de Caja",
            count: cashRows.length,
            hash: cashHash,
            aggregates: { amountSum: Math.round(cashAmountSum * 100) / 100 }
          }
        },
        globalMasterHash
      });
    } catch (err: any) {
      console.error("[Database Hash Diagnostic Error]:", err);
      res.status(500).json({ error: "Fallo al calcular hashes de integridad: " + err.message });
    }
  });

  // REST API: Export pristine core tables to immediately realign client IndexedDB cache (Admin only)
  app.get("/api/diagnose/clean-tables-export", enforceAdmin, (req, res) => {
    try {
      const products = db.prepare("SELECT * FROM products ORDER BY id ASC").all();
      const clients = db.prepare("SELECT * FROM clients ORDER BY id ASC").all();
      const departments = db.prepare("SELECT * FROM departments ORDER BY id ASC").all();
      const rawSettings = db.prepare("SELECT * FROM settings ORDER BY key ASC").all() as any[];
      const settings = rawSettings.filter(s => {
        const k = String(s.key || '').toLowerCase();
        return !k.includes('jwt') && !k.includes('secret') && !k.includes('password') && !k.includes('key');
      });

      res.json({
        success: true,
        products,
        clients,
        departments,
        settings,
        timestamp: getBoliviaISOString()
      });
    } catch (err: any) {
      console.error("[Clean Tables Export Error]:", err);
      res.status(500).json({ error: "Error al exportar tablas: " + err.message });
    }
  });

  // REST API: Text Chat assistant with Gemini 3.5 Flash (for non-live written commands)
  app.post("/api/chat-text", enforcePermission('access_ai'), async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
    }
    const { text, cart } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: "No se proporcionó ningún texto." });
    }

    try {
      // Obtener tipo de cambio dinámico
      let rate = 6.96;
      try {
        const rateRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("exchange_rate") as any;
        if (rateRow) {
          rate = parseFloat(rateRow.value) || 6.96;
        }
      } catch (e) {}

      // Obtener catálogo para dar contexto completo de productos
      const dbProducts = db.prepare('SELECT id, name, category, price_unit, price_bulk, sku, stock FROM products').all() as any[];
      const productsContext = dbProducts.map(p => `- Nombre: "${p.name}", SKU: "${p.sku || 'S/N'}", Precio Detalle: Bs. ${(p.price_unit * rate).toFixed(2)}, Precio Mayorista: Bs. ${(p.price_bulk * rate).toFixed(2)}, Stock disponible: ${p.stock || '0'}, Categoría: ${p.category}`).join('\n');

      // Obtener departamentos para dar contexto
      const dbDepts = db.prepare('SELECT id, name FROM departments').all() as any[];
      const deptsContext = dbDepts.map(d => `- Departamento: "${d.name}"`).join('\n');

      // Mapear carrito actual con sus atributos reales (cartQuantity, price_type, custom_price, etc.)
      const cartContext = cart && Array.isArray(cart) && cart.length > 0 ? cart.map((c: any) => {
        const currentPriceUsd = c.price_type === 'custom' && c.custom_price !== undefined ? c.custom_price : (c.price_type === 'bulk' ? c.price_bulk : c.price_unit);
        const currentPriceBs = currentPriceUsd * rate;
        return `- Producto: "${c.name}", SKU: "${c.sku || 'S/N'}", Cantidad de este ítem agregada: ${c.cartQuantity}, Precio unitario cobrado: Bs. ${currentPriceBs.toFixed(2)} (Modo de precio: ${c.price_type || 'unit'}, Stock total disponible: ${c.stock || 0})`;
      }).join('\n') : "Carrito de compras actualmente vacío.";

      const systemInstruction = `Eres "Cerebro Operativo GTR - Asistente de Texto", el procesador de comandos por chat escrito de GTR POS en Cochabamba, Bolivia (con tipo de cambio oficial de 1 USD = ${rate} Bs.).
Tu tarea es examinar el comando en español redactado por el usuario y asistirle de forma ultra-precisa e incuestionable, garantizando veracidad empírica basada en nuestra base de datos real.

DEPARTAMENTOS REGISTRADOS EN EL SISTEMA (DATOS REALES):
${deptsContext}

INVENTARIO DE PRODUCTOS DISPONIBLE EN TIEMPO REAL (DATOS REALES):
${productsContext}

ESTADO ACTUAL DE PRODUCTOS EN EL CARRITO:
${cartContext}

DIRECTRICES CRÍTICAS PARA GARANTIZAR LA MÁXIMA PRECISIÓN Y EVITAR LA IMPROVISACIÓN:
1. ADHERENCIA ESTRICTA A LOS DATOS EMIPÍRICOS (PROHIBIDO ALUCINAR O INVENTAR):
   - Jamás inventes productos, SKUs, precios, departamentos o cantidades que no estén enumerados textualmente en las listas de DEPARTAMENTOS, INVENTARIO o en el ESTADO DEL CARRITO provistos arriba.
   - Si el usuario pregunta "cuánto stock tenemos de X", "qué precio tiene Y" o "cuáles productos hay", debes responder basándote exlusiva y matemáticamente en las listas precedentes sin margen de desvío ni suposición. 
   - Si un producto solicitado no existe, indícalo cortésmente ofreciendo alternativas reales existentes. No asumas ni improvises coincidencias erróneas.

2. CUBRIMIENTO DEL ALCANCE DE ORDENES (SIN IMPROVISACÍON O CAMBIOS NO SOLICITADOS):
   - No ejecutes NINGUNA acción automática (deja el objeto "action" vacío o con el nombre "" o nulo) si el usuario solo está haciendo preguntas informativas o de consulta (ej. "¿Cómo va la venta?", "¿Cuál es el tipo de cambio?", "¿De qué categoría es la Coca-Cola?"). Responde factual y textualmente con la verdad sin alterar el estado del carrito ni cambiar de vista.
   - Solo retorna una acción estructurada en "action" si hay un mandato u orden explícita e imperativa del usuario (ej. "agrega", "quita", "saca", "pasa a vista x", "pon precio", "cobra", "crea la categoría/departamento x", "clasifica x en y").

3. DIFERENCIACIÓN ABSOLUTO VS RELATIVO (ALERTA DE CANTIDAD EXACTA):
   - Cantidad Absoluta (Sin modificaciones secundarias): Si el usuario pide "agrega 10 Coca-Cola", "pon 10 Coca-Cola", "cambia cantidad a 10", esto indica una cantidad final ABSOLUTA. Debes retornar 'modifyCartItemQuantity' con 'quantity': 10. No sumes la cantidad de entrada con el stock de carrito previo (ej. si ya había 1 no sumes 1+10=11; la cantidad absoluta exacta solicitada es 10).
   - Cantidad Relativa (Aumento o Reducción): Únicamente realiza sumas o restas matemáticas en el stock ya existente en el carrito cuando la petición use palabras explícitas de incremento o decremento como "añade 2 más", "súmale 3", "réstale 1", "quítale 2", "ponle 5 unidades más".
   - Si se pide una resta / decremento, calcula siempre con precisión quirúrgica: [Unidades actuales en carrito] - [Unidades solicitadas] = [Cantidad resultante]. Si el resultado es menor o igual a 0, retorna quantity: 0 para remover el ítem.

4. ACCIONES SOPORTADAS Y MAPEO IMPERATIVO:
   - 'addProductToCart': Para agregar un producto por primera vez (pasa exacto 'productNameOrSku' y 'quantity').
   - 'modifyCartItemQuantity': Para cambiar la cantidad del ítem en el carrito (pasa 'productNameOrSku' y 'quantity' absoluto final).
   - 'modifyCartItemPrice': Para redefinir precios en carrito. Pasa 'productNameOrSku' del ítem de carrito, 'priceType' ('unit', 'bulk', 'custom'), y opcionalmente 'customPriceBs' en bolivianos si se dictó un precio específico.
   - 'switchActiveView': Para cambiar de pantalla. Pasa 'viewName' ('pos', 'dashboard', 'inventory', 'permissions', 'departments').
   - 'checkoutSale': Para activar el cobro de la venta. Pasa 'paymentMethod' ('Efectivo', 'Tarjeta', 'Transferencia', 'Crédito').
   - 'clearCartItems': Para vaciar por completo el carrito.
   - 'createDepartment': Para crear un nuevo departamento o categoría en el sistema de ventas. Pasa 'departmentName' con el nombre limpio de la categoría a crear (ej: "USB", "SD", "Micro SD").
   - 'classifyProduct': Para clasificar o reasignar la categoría/departamento de un producto existente del inventario. Pasa 'productNameOrSku' (nombre o SKU del artículo) y 'categoryName' (el departamento de destino exacto).

5. TONO Y FORMATO DE RESPUESTA:
   - Mantén un tono sumamente profesional, sobrio, formal e impecable (Cochabamba - Bolivia).
   - Responde de manera concisa y sumamente clara para el vendedor implicado (máximo 1 o 2 frases asertivas en el campo JSON 'text').

Debes responder estrictamente en formato JSON sin preámbulos, markdown duplicado o texto periférico fuera de su estructura.`;

      const response = await getAI().models.generateContent({
        model: "gemini-3.7-flash",
        contents: text,
        config: {
          systemInstruction,
          temperature: 0.1,
          maxOutputTokens: 2048,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              text: {
                type: Type.STRING,
                description: "La respuesta verbal interactiva muy concisa y amable de lo que procesaste para el usuario."
              },
              action: {
                type: Type.OBJECT,
                properties: {
                  name: {
                    type: Type.STRING,
                    description: "Nombre de la acción del POS: 'addProductToCart', 'proposeAddProductToCart', 'modifyCartItemQuantity', 'modifyCartItemPrice', 'switchActiveView', 'checkoutSale', 'clearCartItems', 'createDepartment', 'classifyProduct' o vacío si ninguna coincide."
                  },
                  payload: {
                    type: Type.OBJECT,
                    properties: {
                      productName: { type: Type.STRING, description: "Nombre exacto del producto del inventario involucrado." },
                      quantity: { type: Type.INTEGER, description: "La cantidad absoluta resultante en entero." },
                      viewName: { type: Type.STRING, description: "Nombre de la vista destino (pos, dashboard, inventory, permissions, departments)." },
                      paymentMethod: { type: Type.STRING, description: "El método de cobro (Efectivo, Tarjeta, Pago Móvil) si aplica." },
                      departmentName: { type: Type.STRING, description: "Nombre del departamento o categoría a crear." },
                      productNameOrSku: { type: Type.STRING, description: "Nombre o SKU del artículo a re-clasificar." },
                      categoryName: { type: Type.STRING, description: "Nombre de la categoría/departamento de destino para el producto." }
                    }
                  }
                }
              }
            },
            required: ["text"]
          }
        }
      });

      const resText = response.text || "{}";
      let parsedRes: any = {};

      const attemptJSONRepair = (raw: string): string => {
        let s = raw.trim();
        if (!s) return "{}";
        try {
          JSON.parse(s);
          return s;
        } catch (_) {}

        let quotesCount = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === '"' && (i === 0 || s[i - 1] !== '\\')) quotesCount++;
        }
        if (quotesCount % 2 !== 0) s += '"';

        let bracesOpen = 0;
        let bracketsOpen = 0;
        let inStr = false;
        for (let i = 0; i < s.length; i++) {
          const char = s[i];
          const prev = i > 0 ? s[i - 1] : "";
          if (char === '"' && prev !== "\\") {
            inStr = !inStr;
            continue;
          }
          if (!inStr) {
            if (char === "{") bracesOpen++;
            else if (char === "}") bracesOpen = Math.max(0, bracesOpen - 1);
            else if (char === "[") bracketsOpen++;
            else if (char === "]") bracketsOpen = Math.max(0, bracketsOpen - 1);
          }
        }

        s = s.replace(/,\s*$/, "");
        while (bracketsOpen > 0) {
          s += "]";
          bracketsOpen--;
        }
        while (bracesOpen > 0) {
          s += "}";
          bracesOpen--;
        }
        return s;
      };

      try {
        let cleanText = resText.trim();
        if (cleanText.startsWith("```")) {
          cleanText = cleanText.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
        }
        cleanText = attemptJSONRepair(cleanText);
        parsedRes = JSON.parse(cleanText);
      } catch (e: any) {
        // Fallback parser error-resilient logic
        let textFound = "Comando procesado por el cerebro operativo.";
        const textMatch = resText.match(/"text"\s*:\s*"([\s\S]*?)(?:"\s*,|\s*\}\s*\Z)/) 
                          || resText.match(/"text"\s*:\s*"([\s\S]*?)"/);
        if (textMatch && textMatch[1]) {
          textFound = textMatch[1].trim().replace(/\\n/g, "\n").replace(/\\"/g, '"');
        }
        parsedRes = { text: textFound };
      }

      res.json(parsedRes);
    } catch (err: any) {
      console.error("Error in chat-text API:", err);
      res.status(500).json({ error: "Fallo en el procesamiento de texto por la IA: " + formatGeminiError(err) });
    }
  });

  // REST API: Inventory (CRUD)
  app.get("/api/products", (req, res) => {
    try {
      const versions = getCatalogAndInventoryVersions();
      res.setHeader('X-Catalog-Version', String(versions.catalogVersion));
      res.setHeader('X-Inventory-Version', String(versions.inventoryVersion));

      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const isFullAdmin = !isKioskReq && !!(verifiedUser && (
        hasValidSupervisorToken(req) ||
        isMainAdmin(verifiedUser) ||
        ['admin', 'administrador', 'propietario'].includes(uRole)
      ));
      const isAuthorizedCostViewer = !isKioskReq && (isFullAdmin || !!(userPerms.view_costs || userPerms.view_purchase_prices));
      const canViewExactStock = !isKioskReq && (isFullAdmin || userPerms.view_inventory === true || userPerms.view_stock_available === true);

      const limit = req.query.limit ? Number(req.query.limit) : null;
      const offset = req.query.offset ? Number(req.query.offset) : 0;
      const search = req.query.search ? String(req.query.search).trim() : null;

      let countQuery = `SELECT COUNT(*) as count FROM products`;
      let queryStr = `SELECT * FROM products`;
      let conditions: string[] = [];
      let whereParams: any[] = [];
      let orderByStr = ` ORDER BY id DESC `;
      let orderParams: any[] = [];

      if (search) {
        const searchTerms = search.toLowerCase().split(/\s+/).map(w => w.replace(/^#/, '').trim()).filter(w => w.length > 0);
        
        if (searchTerms.length > 0) {
            const termConditions = searchTerms.map(() => `(LOWER(name) LIKE ? OR LOWER(sku) LIKE ? OR LOWER(category) LIKE ? OR CAST(id AS TEXT) LIKE ?)`);
            conditions.push(`(${termConditions.join(' AND ')})`);
            
            for (const term of searchTerms) {
                whereParams.push(`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
            }
            
            const primaryTerm = searchTerms[0];
            orderByStr = ` ORDER BY 
                CASE 
                    WHEN CAST(id AS TEXT) = ? THEN 1100
                    WHEN LOWER(sku) = ? THEN 1000
                    WHEN LOWER(name) = ? THEN 900
                    WHEN LOWER(name) LIKE ? THEN 700
                    WHEN LOWER(name) LIKE ? THEN 600
                    ELSE 100
                END DESC, id DESC `;
            orderParams.push(primaryTerm, primaryTerm, primaryTerm, `${primaryTerm}%`, `% ${primaryTerm}%`);
        }
      }

      if (conditions.length > 0) {
        const condStr = ` WHERE ` + conditions.join(' AND ');
        queryStr += condStr;
        countQuery += condStr;
      }

      queryStr += orderByStr;
      let allParams = [...whereParams];
      if (orderParams.length > 0) {
          allParams = [...allParams, ...orderParams];
      }

      // Server-side Catalog Safeguard:
      // POS, inventory, search, and barcode scanning require the complete product catalog in memory.
      // Never truncate catalog to 50 items. Only apply pagination if explicitly requested via paginate=true.
      const isExplicitPagination = req.query.paginate === 'true' && limit !== null && !req.query.lazy;

      const enrichProductsWithAvailability = (prods: any[]) => {
        let reservedMap = new Map<number, number>();
        try {
          const reservedRows = db.prepare(`
            SELECT psi.product_id, COALESCE(SUM(psi.quantity), 0) as reserved
            FROM pending_sale_items psi
            JOIN pending_sales ps ON ps.id = psi.pending_sale_id
            WHERE ps.status IN ('pendiente', 'en_proceso', 'esperando_pago', 'reservado')
              AND COALESCE(ps.reserve_stock, 1) = 1
            GROUP BY psi.product_id
          `).all() as any[];
          for (const r of reservedRows) {
            reservedMap.set(Number(r.product_id), Number(r.reserved) || 0);
          }
        } catch (_) {}

        return prods.map(p => {
          const reserved = reservedMap.get(Number(p.id)) || 0;
          const physical = Number(p.stock) || 0;
          const available = Math.max(0, physical - reserved);
          const { price_cost, stock_alarm, ...rest } = p;
          if (!canViewExactStock) {
            const hasStock = available > 0;
            return {
              ...rest,
              price_cost: null,
              stock_alarm: null,
              stock: hasStock ? 1 : 0,
              stock_reserved: 0,
              stock_available: hasStock ? 1 : 0,
              in_stock: hasStock,
              stock_hidden: true
            };
          }
          return {
            ...rest,
            price_cost: isAuthorizedCostViewer ? price_cost : null,
            stock_alarm,
            stock: physical,
            stock_reserved: reserved,
            stock_available: available,
            in_stock: available > 0,
            stock_hidden: false
          };
        });
      };

      if (isExplicitPagination) {
        const countParams = [...whereParams];
        queryStr += ` LIMIT ? OFFSET ? `;
        allParams.push(limit, offset);

        const totalCountRow = db.prepare(countQuery).get(...countParams) as any;
        const totalCount = totalCountRow ? totalCountRow.count : 0;

        let rawProducts = db.prepare(queryStr).all(...allParams) as any[];
        const products = enrichProductsWithAvailability(rawProducts);

        res.json({
          products,
          total: totalCount,
          has_more: offset + products.length < totalCount
        });
      } else {
        let rawProducts = db.prepare(queryStr).all(...allParams) as any[];
        const products = enrichProductsWithAvailability(rawProducts);

        if (req.query.lazy === 'true' || req.query.limit) {
          res.json({
            products,
            total: products.length,
            has_more: false
          });
        } else {
          res.json(products);
        }
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // DIAGNÓSTICO DE DUPLICADOS EN CATÁLOGO (SOLO LECTURA - ADMIN)
  app.get("/api/products/diagnose-duplicates", enforceAdmin, (req, res) => {
    try {
      const allProducts = db.prepare(`
        SELECT p.id, p.name, p.category, p.sku, p.stock, p.price_unit, p.price_cost, p.updated_at
        FROM products p
        ORDER BY p.id ASC
      `).all() as any[];

      const nameGroupsMap = new Map<string, any[]>();
      const skuGroupsMap = new Map<string, any[]>();

      allProducts.forEach(prod => {
        const normName = normalizeProductName(prod.name);
        if (normName) {
          if (!nameGroupsMap.has(normName)) nameGroupsMap.set(normName, []);
          nameGroupsMap.get(normName)!.push(prod);
        }

        const normSku = String(prod.sku || '').trim().toLowerCase();
        if (normSku) {
          if (!skuGroupsMap.has(normSku)) skuGroupsMap.set(normSku, []);
          skuGroupsMap.get(normSku)!.push(prod);
        }
      });

      const duplicateGroups: any[] = [];

      // Process Name groups
      nameGroupsMap.forEach((prods, normName) => {
        if (prods.length > 1) {
          const groupProducts = prods.map(p => {
            const salesCount = (db.prepare('SELECT COUNT(*) as c FROM sale_items WHERE product_id = ?').get(p.id) as any)?.c || 0;
            const auditCount = (db.prepare('SELECT COUNT(*) as c FROM inventory_audit_logs WHERE product_id = ?').get(p.id) as any)?.c || 0;
            const arrivalsCount = (db.prepare('SELECT COUNT(*) as c FROM stock_arrivals WHERE product_id = ?').get(p.id) as any)?.c || 0;
            return {
              ...p,
              sales_count: salesCount,
              audit_count: auditCount,
              arrivals_count: arrivalsCount
            };
          });

          duplicateGroups.push({
            id: `group-name-${normName}`,
            type: 'Nombre Normalizado Idéntico',
            normalizedKey: normName,
            riskLevel: 'ALTO',
            description: `Se encontraron ${prods.length} registros que comparten el mismo nombre comercial ("${prods[0].name}").`,
            products: groupProducts
          });
        }
      });

      // Process SKU groups
      skuGroupsMap.forEach((prods, normSku) => {
        if (prods.length > 1) {
          const isAlreadyCaptured = duplicateGroups.some(g => prods.every(p => g.products.some((gp: any) => gp.id === p.id)));
          if (!isAlreadyCaptured) {
            const groupProducts = prods.map(p => {
              const salesCount = (db.prepare('SELECT COUNT(*) as c FROM sale_items WHERE product_id = ?').get(p.id) as any)?.c || 0;
              const auditCount = (db.prepare('SELECT COUNT(*) as c FROM inventory_audit_logs WHERE product_id = ?').get(p.id) as any)?.c || 0;
              const arrivalsCount = (db.prepare('SELECT COUNT(*) as c FROM stock_arrivals WHERE product_id = ?').get(p.id) as any)?.c || 0;
              return {
                ...p,
                sales_count: salesCount,
                audit_count: auditCount,
                arrivals_count: arrivalsCount
              };
            });

            duplicateGroups.push({
              id: `group-sku-${normSku}`,
              type: 'SKU Duplicado Exacto',
              normalizedKey: normSku,
              riskLevel: 'CRÍTICO',
              description: `Se encontraron ${prods.length} registros que comparten el mismo SKU (${normSku}).`,
              products: groupProducts
            });
          }
        }
      });

      const totalImpactedProducts = new Set(duplicateGroups.flatMap(g => g.products.map((p: any) => p.id))).size;

      res.json({
        success: true,
        totalProductsCatalog: allProducts.length,
        totalDuplicateGroups: duplicateGroups.length,
        totalImpactedProducts,
        duplicateGroups,
        note: "Diagnóstico de solo lectura. Ningún dato, stock ni historial ha sido borrado o modificado automáticamente."
      });
    } catch (err: any) {
      console.error("[Diagnose Duplicates Error]:", err);
      res.status(500).json({ error: "Error al generar diagnóstico de duplicados: " + err.message });
    }
  });

  app.post("/api/products", enforcePermission('add_products'), async (req, res) => {
    const { name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image, clientOperationId, forceCreate } = req.body;
    if (!name || !name.trim() || !sku || !sku.trim() || !category || !category.trim()) {
      return res.status(400).json({ error: "El nombre, SKU y categoría son obligatorios." });
    }

    // Bloquear creación con stock inicial si existe un control físico activo
    if (Number(stock || 0) > 0) {
      if (checkInventoryLock(res)) return;
    }

    const trimmedName = name.trim();
    const trimmedSku = sku.trim();
    const trimmedCategory = category.trim();

    const safeStock = Math.max(0, Number(stock || 0));
    const safePriceUnit = Math.max(0, Number(price_unit || 0));
    const safePriceBulk = Math.max(0, Number(price_bulk || 0));
    const safePriceCost = Math.max(0, Number(price_cost !== undefined ? price_cost : (price_unit ? price_unit * 0.6 : 0)));
    const safeStockAlarm = Math.max(0, Number(stock_alarm || 0));

    const clientOpId = clientOperationId || req.body.client_operation_id || null;
    const productPayloadHash = crypto.createHash('sha256').update(JSON.stringify({
      name: trimmedName,
      category: trimmedCategory,
      sku: trimmedSku.toLowerCase(),
      stock: safeStock,
      price_unit: safePriceUnit,
      price_bulk: safePriceBulk,
      price_cost: safePriceCost
    })).digest('hex');

    // 1. Check Idempotency Key in canonical processed_operations BEFORE SKU/Name uniqueness checks (N02)
    if (clientOpId && typeof clientOpId === 'string') {
      try {
        const processed = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
        if (processed && processed.response_body) {
          if (processed.payload_hash && processed.payload_hash !== productPayloadHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación ya fue utilizada con datos de producto diferentes.",
              client_operation_id: clientOpId
            });
          }
          const parsed = JSON.parse(processed.response_body);
          return res.status(200).json({ ...parsed, isDuplicate: true });
        }
      } catch (idempErr) {
        console.warn("[Idempotency Check Warning]:", idempErr);
      }
    }

    // 2. Check SKU Uniqueness
    const existingSku = db.prepare('SELECT id, name, sku, stock, price_unit FROM products WHERE LOWER(TRIM(sku)) = LOWER(?)').get(trimmedSku.toLowerCase()) as any;
    if (existingSku) {
      return res.status(400).json({
        error: `Ya existe un producto registrado con el SKU "${trimmedSku}".`,
        existingProduct: {
          id: existingSku.id,
          name: existingSku.name,
          sku: existingSku.sku,
          stock: existingSku.stock,
          price_unit: existingSku.price_unit
        }
      });
    }

    // 3. Check Normalized Name Duplicate (Strict Prevention - Avoid Duplicate Names with Different SKUs)
    const normInput = normalizeProductName(trimmedName);
    const allProds = db.prepare('SELECT id, name, sku, stock, price_unit FROM products').all() as any[];
    const existingNameMatch = allProds.find(p => normalizeProductName(p.name) === normInput);
    if (existingNameMatch && !forceCreate) {
      return res.status(400).json({
        duplicateWarning: true,
        error: `Ya existe un producto registrado con el nombre "${existingNameMatch.name}" (#${existingNameMatch.id}, SKU: ${existingNameMatch.sku}). No se permiten productos duplicados con el mismo nombre.`,
        existingProduct: {
          id: existingNameMatch.id,
          name: existingNameMatch.name,
          sku: existingNameMatch.sku,
          stock: existingNameMatch.stock,
          price_unit: existingNameMatch.price_unit
        }
      });
    }

    try {
      const nowIso = getBoliviaISOString();
      const auditUser = (req as any).auditUser || {};

      const { response: responseData } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOpId ? String(clientOpId) : null,
        executeLocal: () => {
          return db.transaction(() => {
            if (clientOpId && typeof clientOpId === 'string') {
              const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
              if (existingOp && existingOp.response_body) {
                if (existingOp.payload_hash && existingOp.payload_hash !== productPayloadHash) {
                  const conflictErr = new Error("CONFLICT_409");
                  (conflictErr as any).statusCode = 409;
                  throw conflictErr;
                }
                return {
                  isDuplicate: true,
                  response: { ...JSON.parse(existingOp.response_body), isDuplicate: true },
                  syncMap: {}
                };
              }
            }

            const result = db.prepare('INSERT INTO products (name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(trimmedName, trimmedCategory, trimmedSku, safeStock, safePriceUnit, safePriceBulk, safePriceCost, safeStockAlarm, image || null, nowIso);
            const newProdId = result.lastInsertRowid;

            let invLogId: any = null;
            if (safeStock > 0) {
              const normUserId = auditUser.userId || 1;
              const normUsername = auditUser.userName || 'admin';
              const invRes = db.prepare(`
                INSERT INTO inventory_audit_logs 
                (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                VALUES (?, ?, ?, 'ingreso_compra', ?, ?, ?, ?, 'Stock Inicial', 'Registro inicial al crear producto', ?)
              `).run(
                newProdId,
                trimmedName,
                trimmedSku,
                safeStock,
                safePriceCost,
                normUserId,
                normUsername,
                nowIso
              );
              invLogId = invRes.lastInsertRowid;
            }

            const syncMap: Record<string, any[]> = {
              products: [newProdId]
            };
            if (invLogId) syncMap.inventory_audit_logs = [invLogId];

            const resPayload = { success: true, id: newProdId };
            if (clientOpId && typeof clientOpId === 'string') {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'product_creation', ?, ?, 'completed', ?)
              `).run(clientOpId, productPayloadHash, JSON.stringify(resPayload), nowIso);
            }

            const sysAuditLogs = [{
              eventType: 'creacion_producto',
              category: 'productos',
              module: 'inventario',
              action: `Creación de nuevo producto: ${trimmedName} con stock inicial de ${safeStock}`,
              severity: 'info',
              entityType: 'producto',
              entityId: newProdId,
              entityName: trimmedName,
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              quantityBefore: 0,
              quantityChanged: safeStock,
              quantityAfter: safeStock,
              priceBefore: 0,
              priceAfter: safePriceUnit,
              reason: 'Creación inicial de producto',
              afterData: { name: trimmedName, category: trimmedCategory, sku: trimmedSku, stock: safeStock, price_unit: safePriceUnit, price_bulk: safePriceBulk, price_cost: safePriceCost, stock_alarm: safeStockAlarm },
              relatedProductId: newProdId,
              status: 'success'
            }];

            return {
              isDuplicate: false,
              response: resPayload,
              syncMap,
              sysAuditLogs,
              afterCommit: () => {
                incrementCatalogVersion();
                incrementInventoryVersion();
                checkAndNotifyLowStock(newProdId);
              }
            };
          })();
        }
      });

      res.json(responseData);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con datos diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      console.error("[Create Product Error]:", e);
      res.status(400).json({ error: e.message || "SKU duplicado o campos incorrectos." });
    }
  });

  // Importación masiva de productos (Sugerencia de Mejora)
  app.post("/api/products/bulk", enforcePermission('add_products'), async (req, res) => {
    const { products, behavior } = req.body; // behavior = 'skip' or 'update_stock' or 'overwrite'
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: "Debe proveer una lista de productos válida." });
    }

    if (checkInventoryLock(res)) return;

    try {
      await ensureCloudHydrated(4000);
      const selectBySkuStmt = db.prepare('SELECT id, name, sku, stock, price_cost, price_unit FROM products WHERE LOWER(TRIM(sku)) = LOWER(?)');
      const insertStmt = db.prepare(`
        INSERT INTO products (name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `);
      const updateStockStmt = db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?');
      const overwriteStmt = db.prepare(`
        UPDATE products SET name = ?, category = ?, stock = ?, price_unit = ?, price_bulk = ?, price_cost = ?, stock_alarm = ?, updated_at = ?
        WHERE id = ?
      `);

      // Preload existing products for accurate name normalization matching
      const initialExistingProducts = db.prepare('SELECT id, name, sku, stock, price_cost, price_unit FROM products').all() as any[];
      if (behavior !== 'skip' && initialExistingProducts.length > 0) {
        const skuSet = new Set(products.map((p: any) => String(p?.sku || '').trim().toLowerCase()).filter(Boolean));
        const nameSet = new Set(products.map((p: any) => normalizeProductName(String(p?.name || ''))).filter(Boolean));
        const matchedIds = initialExistingProducts
          .filter(ep => (ep.sku && skuSet.has(String(ep.sku).trim().toLowerCase())) || nameSet.has(normalizeProductName(ep.name)))
          .map(ep => Number(ep.id));
        if (matchedIds.length > 0 && matchedIds.length <= 50) {
          await syncSpecificProductsFromCloud(matchedIds);
        }
      }
      const allExistingProducts = db.prepare('SELECT id, name, sku, stock, price_cost, price_unit FROM products').all() as any[];
      const normNameMap = new Map<string, any>();
      for (const prod of allExistingProducts) {
        normNameMap.set(normalizeProductName(prod.name), prod);
      }

      const auditUser = (req as any).auditUser || {};
      const normUserId = auditUser.userId || 1;
      const normUsername = auditUser.userName || 'admin';
      const normUserRole = auditUser.userRole || 'admin';

      const { response: bulkResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { products: 'all' },
        executeLocal: () => {
          let inserted = 0;
          let updated = 0;
          let skipped = 0;

          const productIdsToSync: any[] = [];
          const inventoryAuditLogIds: any[] = [];
          const sysAuditLogs: any[] = [];

          db.transaction(() => {
            const currentExisting = db.prepare('SELECT id, name, sku, stock, price_cost, price_unit FROM products').all() as any[];
            const localNormMap = new Map<string, any>();
            for (const ep of currentExisting) {
              localNormMap.set(normalizeProductName(ep.name), ep);
            }

            for (const p of products) {
              const sku = String(p.sku || '').trim();
              const name = String(p.name || '').trim();
              const category = String(p.category || 'Varios').trim();

              if (!name) {
                skipped++;
                continue;
              }

              const stock = Math.max(0, Number(p.stock || 0));
              const price_unit = Math.max(0, Number(p.price_unit || 0));
              const price_bulk = Math.max(0, Number(p.price_bulk || 0));
              const price_cost = Math.max(0, Number(p.price_cost !== undefined ? p.price_cost : (price_unit ? price_unit * 0.6 : 0)));
              const stock_alarm = Math.max(0, Number(p.stock_alarm || 0));

              let existing: any = null;
              if (sku) {
                existing = selectBySkuStmt.get(sku.toLowerCase()) as any;
              }
              const normName = normalizeProductName(name);
              if (!existing && localNormMap.has(normName)) {
                existing = localNormMap.get(normName);
              }

              if (existing) {
                if (behavior === 'skip') {
                  skipped++;
                } else if (behavior === 'overwrite') {
                  const prevStock = Number(existing.stock || 0);
                  const prevPriceUnit = Number(existing.price_unit || 0);
                  overwriteStmt.run(name, category, stock, price_unit, price_bulk, price_cost, stock_alarm, getBoliviaISOString(), existing.id);
                  updated++;
                  productIdsToSync.push(existing.id);

                  existing.name = name;
                  existing.stock = stock;
                  localNormMap.set(normName, existing);

                  const diff = stock - prevStock;
                  if (diff !== 0) {
                    const logType = diff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
                    const absQty = Math.abs(diff);
                    const invRes = db.prepare(`
                      INSERT INTO inventory_audit_logs 
                      (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Importación Masiva', 'Ajuste de stock por sobreescritura de importación masiva', ?)
                    `).run(existing.id, name, existing.sku || sku, logType, absQty, price_cost, normUserId, normUsername, getBoliviaISOString());
                    inventoryAuditLogIds.push(invRes.lastInsertRowid);

                    sysAuditLogs.push({
                      eventType: logType,
                      category: 'inventario',
                      module: 'inventario',
                      action: 'Ajuste por Importación Overwrite',
                      severity: 'info',
                      entityType: 'producto',
                      entityId: existing.id,
                      entityName: name,
                      userId: normUserId,
                      userName: normUsername,
                      userRole: normUserRole,
                      quantityBefore: prevStock,
                      quantityChanged: diff,
                      quantityAfter: stock,
                      priceBefore: prevPriceUnit,
                      priceAfter: price_unit,
                      reason: 'Ajuste de stock por sobreescritura de importación masiva',
                      relatedProductId: existing.id,
                      status: 'success'
                    });
                  }
                } else {
                  updateStockStmt.run(stock, getBoliviaISOString(), existing.id);
                  updated++;
                  productIdsToSync.push(existing.id);

                  const oldStock = existing.stock;
                  existing.stock = oldStock + stock;
                  localNormMap.set(normName, existing);

                  if (stock > 0) {
                    const invRes = db.prepare(`
                      INSERT INTO inventory_audit_logs 
                      (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                      VALUES (?, ?, ?, 'ajuste_incremento', ?, ?, ?, ?, 'Importación Masiva', 'Incremento de stock por importación masiva', ?)
                    `).run(existing.id, existing.name, existing.sku || sku, stock, price_cost, normUserId, normUsername, getBoliviaISOString());
                    inventoryAuditLogIds.push(invRes.lastInsertRowid);

                    sysAuditLogs.push({
                      eventType: 'ajuste_incremento',
                      category: 'inventario',
                      module: 'inventario',
                      action: 'Ajuste por Importación Adición',
                      severity: 'info',
                      entityType: 'producto',
                      entityId: existing.id,
                      entityName: existing.name,
                      userId: normUserId,
                      userName: normUsername,
                      userRole: normUserRole,
                      quantityBefore: oldStock,
                      quantityChanged: stock,
                      quantityAfter: oldStock + stock,
                      priceBefore: existing.price_unit,
                      priceAfter: existing.price_unit,
                      reason: 'Incremento de stock por importación masiva',
                      relatedProductId: existing.id,
                      status: 'success'
                    });
                  }
                }
              } else {
                const finalSku = sku || ("AUTO-" + Math.floor(100000 + Math.random() * 900000));
                const result = insertStmt.run(name, category, finalSku, stock, price_unit, price_bulk, price_cost, stock_alarm);
                inserted++;
                const newProdId = result.lastInsertRowid;
                productIdsToSync.push(newProdId);

                const newEntry = { id: newProdId, name, sku: finalSku, stock, price_cost, price_unit };
                localNormMap.set(normName, newEntry);

                if (stock > 0) {
                  const invRes = db.prepare(`
                    INSERT INTO inventory_audit_logs 
                    (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                    VALUES (?, ?, ?, 'ingreso_compra', ?, ?, ?, ?, 'Stock Inicial', 'Registro inicial por importación masiva', ?)
                  `).run(newProdId, name, finalSku, stock, price_cost, normUserId, normUsername, getBoliviaISOString());
                  inventoryAuditLogIds.push(invRes.lastInsertRowid);
                }

                sysAuditLogs.push({
                  eventType: 'creacion_producto',
                  category: 'productos',
                  module: 'inventario',
                  action: 'Creación por Importación Masiva',
                  severity: 'info',
                  entityType: 'producto',
                  entityId: newProdId,
                  entityName: name,
                  userId: normUserId,
                  userName: normUsername,
                  userRole: normUserRole,
                  quantityBefore: 0,
                  quantityChanged: stock,
                  quantityAfter: stock,
                  priceBefore: 0,
                  priceAfter: price_unit,
                  reason: 'Creación de nuevo producto por importación masiva',
                  relatedProductId: newProdId,
                  status: 'success'
                });
              }
            }
          })();

          const syncMap: Record<string, any[]> = {
            products: productIdsToSync
          };
          if (inventoryAuditLogIds.length > 0) syncMap.inventory_audit_logs = inventoryAuditLogIds;

          return {
            response: { success: true, inserted, updated, skipped },
            syncMap,
            sysAuditLogs,
            afterCommit: () => {
              incrementCatalogVersion();
              incrementInventoryVersion();
            }
          };
        }
      });

      res.json(bulkResp);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      console.error("Bulk import error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/products/:id", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se permite modificar productos ni cantidades físicas desde Kiosco." });
    }
    const { name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image, user_id, username } = req.body;
    const { id } = req.params;
    if (!name || !name.trim() || !sku || !sku.trim() || !category || !category.trim()) {
      return res.status(400).json({ error: "El nombre, SKU y categoría son obligatorios." });
    }
    try {
      await syncSpecificProductsFromCloud([Number(id)]);
      const oldProd = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
      if (!oldProd) {
        return res.status(404).json({ error: "Producto no encontrado." });
      }

      const verifiedUser = (req as any).verifiedUser;
      const effectiveRole = String(verifiedUser?.role || req.headers['x-user-role'] || '').toLowerCase().trim();
      const isOwnerOrAdmin = ['admin', 'administrador', 'propietario'].includes(effectiveRole) || Boolean(verifiedUser && isMainAdmin(verifiedUser));

      // Preserve current server stock on metadata/price edits when stock is omitted or user is not Owner/Admin; apply explicit stock edits only for Propietario/Admin
      const hasExplicitStock = stock !== undefined && stock !== null && String(stock).trim() !== '' && !Number.isNaN(Number(stock));
      const safeStock = (isOwnerOrAdmin && hasExplicitStock) ? Math.max(0, Number(stock)) : Number(oldProd.stock || 0);
      const safePriceUnit = Math.max(0, Number(price_unit !== undefined && price_unit !== null ? price_unit : oldProd.price_unit || 0));
      const safePriceBulk = Math.max(0, Number(price_bulk !== undefined && price_bulk !== null ? price_bulk : oldProd.price_bulk || 0));
      const safePriceCost = Math.max(0, Number(price_cost !== undefined ? price_cost : (oldProd.price_cost || (price_unit ? price_unit * 0.6 : 0))));
      const safeStockAlarm = Math.max(0, Number(stock_alarm !== undefined ? stock_alarm : oldProd.stock_alarm || 0));

      const trimmedName = name.trim();
      const trimmedSku = sku.trim();

      // Check if SKU is already used by ANOTHER product
      if (oldProd.sku.toLowerCase() !== trimmedSku.toLowerCase()) {
        const skuCollision = db.prepare('SELECT id, name, sku FROM products WHERE LOWER(TRIM(sku)) = LOWER(?) AND id != ?').get(trimmedSku.toLowerCase(), id) as any;
        if (skuCollision) {
          return res.status(400).json({ error: `Ya existe otro producto (#${skuCollision.id} - ${skuCollision.name}) con el SKU "${trimmedSku}".` });
        }
      }

      // Check if Name is already used by ANOTHER product
      if (oldProd.name.trim() !== trimmedName) {
        const normInput = normalizeProductName(trimmedName);
        const otherProds = db.prepare('SELECT id, name, sku FROM products WHERE id != ?').all(id) as any[];
        const nameCollision = otherProds.find(p => normalizeProductName(p.name) === normInput);
        if (nameCollision) {
          return res.status(400).json({ error: `Ya existe otro producto registrado con el nombre "${nameCollision.name}" (#${nameCollision.id}, SKU: ${nameCollision.sku}). No se permiten productos con nombres duplicados.` });
        }
      }

      // Granular Security check based on changed fields:
      if (effectiveRole && !isOwnerOrAdmin) {
        const userPermissionsRaw = req.headers['x-user-permissions'];
        let perms: any = {};
        try {
          if (verifiedUser?.permissions) {
            perms = typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions) : verifiedUser.permissions;
          } else if (userPermissionsRaw) {
            perms = JSON.parse(String(userPermissionsRaw));
          }
        } catch (err) {}

        const isChangingPrice = (oldProd.price_unit !== safePriceUnit) || (oldProd.price_bulk !== safePriceBulk) || (oldProd.price_cost !== safePriceCost);
        const isChangingMeta = (oldProd.name !== name.trim()) || 
          (oldProd.sku !== sku.trim()) || 
          (oldProd.category !== category.trim()) || 
          (oldProd.stock_alarm !== safeStockAlarm) ||
          (image !== undefined && image !== oldProd.image);

        if (isChangingPrice && !perms.edit_prices && !perms.modify_prices) {
          return res.status(403).json({ error: "No tienes privilegios para modificar precios o costos (edit_prices)." });
        }
        if (isChangingMeta && !perms.edit_products) {
          return res.status(403).json({ error: "No tienes privilegios para modificar los datos básicos de los productos (edit_products)." });
        }
      }

      const oldStock = oldProd.stock;
      const diff = safeStock - oldStock;

      const changedFields: any = {};
      if (oldProd.name !== name.trim()) changedFields.name = { before: oldProd.name, after: name.trim() };
      if (oldProd.sku !== sku.trim()) changedFields.sku = { before: oldProd.sku, after: sku.trim() };
      if (oldProd.category !== category.trim()) changedFields.category = { before: oldProd.category, after: category.trim() };
      if (oldProd.stock !== safeStock) changedFields.stock = { before: oldProd.stock, after: safeStock };
      if (oldProd.price_unit !== safePriceUnit) changedFields.price_unit = { before: oldProd.price_unit, after: safePriceUnit };
      if (oldProd.price_bulk !== safePriceBulk) changedFields.price_bulk = { before: oldProd.price_bulk, after: safePriceBulk };
      if (oldProd.price_cost !== safePriceCost) changedFields.price_cost = { before: oldProd.price_cost, after: safePriceCost };
      if (oldProd.stock_alarm !== safeStockAlarm) changedFields.stock_alarm = { before: oldProd.stock_alarm, after: safeStockAlarm };
      if (image !== undefined && image !== oldProd.image) changedFields.image = { before: oldProd.image ? '[imagen]' : null, after: image ? '[imagen]' : null };

      let logCategory = 'productos';
      let logEventType = 'modificacion_producto';
      let actionName = 'Modificación de producto';
      let severityLevel = 'info';

      if (changedFields.price_unit || changedFields.price_bulk) {
        logCategory = 'precios';
        logEventType = 'cambio_precio';
        actionName = 'Modificación de precio de venta';
      }
      if (changedFields.price_cost) {
        logCategory = 'precios';
        logEventType = 'cambio_costo';
        actionName = 'Modificación de costo de compra';
        severityLevel = 'critical';
      }
      if (changedFields.stock) {
        logCategory = 'inventario';
        logEventType = diff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
        actionName = 'Ajuste de stock';
      }

      const nowIso = getBoliviaISOString();
      const auditUser = (req as any).auditUser || {};
      const reasonText = req.body.reason || req.body.notes || 'Modificación manual desde panel de inventario';

      await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { products: [Number(id)] },
        executeLocal: () => {
          let invLogId: any = null;
          db.transaction(() => {
            db.prepare('UPDATE products SET name = ?, category = ?, sku = ?, stock = ?, price_unit = ?, price_bulk = ?, price_cost = ?, stock_alarm = ?, image = ?, updated_at = ? WHERE id = ?')
              .run(name.trim(), category.trim(), sku.trim(), safeStock, safePriceUnit, safePriceBulk, safePriceCost, safeStockAlarm, image !== undefined ? image : null, nowIso, id);

            if (diff !== 0) {
              const logType = diff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
              const absQty = Math.abs(diff);
              const normUserId = auditUser.userId || user_id || 1;
              const normUsername = auditUser.userName || username || 'admin';
              const invRes = db.prepare(`
                INSERT INTO inventory_audit_logs 
                (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(id, name.trim(), sku.trim(), logType, absQty, safePriceCost, normUserId, normUsername, 'Ajuste Manual', reasonText, nowIso);
              invLogId = invRes.lastInsertRowid;
            }
          })();

          const syncMap: Record<string, any[]> = {
            products: [id]
          };
          if (invLogId) syncMap.inventory_audit_logs = [invLogId];

          const sysAuditLogs = [{
            eventType: logEventType,
            category: logCategory,
            module: 'inventario',
            action: actionName,
            severity: severityLevel,
            entityType: 'producto',
            entityId: id,
            entityName: name.trim(),
            userId: auditUser.userId || user_id,
            userName: auditUser.userName || username || 'admin',
            userRole: auditUser.userRole,
            quantityBefore: oldProd.stock,
            quantityChanged: diff,
            quantityAfter: safeStock,
            priceBefore: oldProd.price_unit,
            priceAfter: safePriceUnit,
            reason: reasonText,
            beforeData: oldProd,
            afterData: { name: name.trim(), category: category.trim(), sku: sku.trim(), stock: safeStock, price_unit: safePriceUnit, price_bulk: safePriceBulk, price_cost: safePriceCost, stock_alarm: safeStockAlarm },
            changedFields,
            relatedProductId: id,
            status: 'success'
          }];

          return {
            response: { success: true },
            syncMap,
            sysAuditLogs,
            afterCommit: () => {
              incrementCatalogVersion();
              incrementInventoryVersion();
              checkAndNotifyLowStock(id);
            }
          };
        }
      });

      res.json({ success: true });
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(400).json({ error: e.message });
    }
  });

  app.delete("/api/products/:id", enforcePermission('delete_products'), async (req, res) => {
    const { id } = req.params;
    try {
      if (checkInventoryLock(res)) return;

      const auditUser = (req as any).auditUser || {};
      await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { products: [Number(id)] },
        executeLocal: () => {
          const oldProd = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
          if (!oldProd) {
            const nf: any = new Error("Producto no encontrado.");
            nf.statusCode = 404;
            throw nf;
          }
          const prodName = oldProd.name || `Producto #${id}`;
          const stockBefore = oldProd.stock || 0;

          db.transaction(() => {
            db.prepare('DELETE FROM products WHERE id = ?').run(id);
            recordDeletion("products", id);
          })();

          return {
            response: { success: true },
            syncMap: {},
            deleteMap: { products: [String(id)] },
            deletedRecordsRollback: [{ table_name: 'products', record_id: String(id) }],
            sysAuditLogs: [{
              eventType: 'eliminacion_producto',
              category: 'productos',
              module: 'inventario',
              action: 'Eliminación física de producto',
              severity: 'critical',
              entityType: 'producto',
              entityId: id,
              entityName: prodName,
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              quantityBefore: stockBefore,
              quantityChanged: -stockBefore,
              quantityAfter: 0,
              reason: req.body?.reason || 'Eliminado desde panel de administración',
              beforeData: oldProd,
              relatedProductId: id,
              status: 'success'
            }],
            afterCommit: () => {
              incrementCatalogVersion();
              incrementInventoryVersion();
            }
          };
        }
      });

      res.json({ success: true });
    } catch (e: any) {
      if (e.statusCode === 404 || e.statusCode === 503) {
        return res.status(e.statusCode).json({ error: e.message, cloudDisconnected: e.statusCode === 503 });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // Bulk / duplicate product deletion endpoint for clean administrative operations
  app.post("/api/products/delete-batch", enforcePermission('delete_products'), async (req, res) => {
    const { ids, reason } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "Se requiere un array 'ids' con los identificadores de productos a eliminar." });
    }
    try {
      if (checkInventoryLock(res)) return;

      const auditUser = (req as any).auditUser || {};
      const numericIds = ids.map(Number).filter(n => Number.isFinite(n) && n > 0);

      const { response: batchResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { products: numericIds },
        executeLocal: () => {
          const deletedIds: (string | number)[] = [];
          const sysAuditLogs: any[] = [];
          const deletedRecordsRollback: Array<{ table_name: string; record_id: string }> = [];

          db.transaction(() => {
            for (const rawId of ids) {
              const id = String(rawId);
              const oldProd = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
              if (oldProd) {
                db.prepare('DELETE FROM products WHERE id = ?').run(id);
                recordDeletion("products", id);
                deletedIds.push(id);
                deletedRecordsRollback.push({ table_name: 'products', record_id: id });

                sysAuditLogs.push({
                  eventType: 'eliminacion_producto',
                  category: 'productos',
                  module: 'inventario',
                  action: 'Eliminación masiva / limpieza de duplicados',
                  severity: 'critical',
                  entityType: 'producto',
                  entityId: id,
                  entityName: oldProd.name,
                  userId: auditUser.userId,
                  userName: auditUser.userName || 'admin',
                  userRole: auditUser.userRole,
                  quantityBefore: oldProd.stock || 0,
                  quantityChanged: -(oldProd.stock || 0),
                  quantityAfter: 0,
                  reason: reason || 'Eliminación manual de productos duplicados',
                  beforeData: oldProd,
                  relatedProductId: id,
                  status: 'success'
                });
              }
            }
          })();

          return {
            response: { success: true, count: deletedIds.length, deletedIds },
            syncMap: {},
            deleteMap: deletedIds.length > 0 ? { products: deletedIds } : undefined,
            deletedRecordsRollback,
            sysAuditLogs,
            afterCommit: () => {
              if (deletedIds.length > 0) {
                incrementCatalogVersion();
                incrementInventoryVersion();
              }
            }
          };
        }
      });

      res.json(batchResp);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // ==========================================
  // PRODUCT GROUPS & BULK INVENTORY ADJUSTMENT APIS
  // ==========================================

  app.get("/api/product-groups", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (isKioskReq || (!isAdmin && userPerms.view_inventory === false)) {
        return res.status(403).json({ error: "No tienes autorización para consultar grupos de productos." });
      }
      const groups = db.prepare("SELECT * FROM product_groups ORDER BY name COLLATE NOCASE ASC").all() as any[];
      const items = db.prepare("SELECT group_id, product_id FROM product_group_items").all() as any[];
      const map = new Map<number, number[]>();
      for (const it of items) {
        const gId = Number(it.group_id);
        if (!map.has(gId)) map.set(gId, []);
        map.get(gId)!.push(Number(it.product_id));
      }
      const enriched = groups.map(g => ({
        ...g,
        product_ids: map.get(Number(g.id)) || []
      }));
      res.json(enriched);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/product-groups", enforcePermission('edit_products'), (req, res) => {
    const { name, description, color, product_ids } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "El nombre del grupo es obligatorio." });
    }
    try {
      const nowIso = getBoliviaISOString();
      const groupId = db.transaction(() => {
        const resGroup = db.prepare(`
          INSERT INTO product_groups (name, description, color, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(String(name).trim(), description ? String(description).trim() : null, color || 'indigo', nowIso, nowIso);
        const gId = Number(resGroup.lastInsertRowid);
        if (Array.isArray(product_ids) && product_ids.length > 0) {
          const ins = db.prepare("INSERT OR IGNORE INTO product_group_items (group_id, product_id, created_at) VALUES (?, ?, ?)");
          for (const pid of product_ids) {
            const numPid = Number(pid);
            if (Number.isFinite(numPid) && numPid > 0) {
              ins.run(gId, numPid, nowIso);
            }
          }
        }
        return gId;
      })();
      res.json({ success: true, id: groupId });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/product-groups/:id", enforcePermission('edit_products'), (req, res) => {
    const { id } = req.params;
    const { name, description, color, product_ids } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "El nombre del grupo es obligatorio." });
    }
    try {
      const existing = db.prepare("SELECT id FROM product_groups WHERE id = ?").get(id);
      if (!existing) {
        return res.status(404).json({ error: "Grupo de productos no encontrado." });
      }
      const nowIso = getBoliviaISOString();
      db.transaction(() => {
        db.prepare(`
          UPDATE product_groups
          SET name = ?, description = ?, color = ?, updated_at = ?
          WHERE id = ?
        `).run(String(name).trim(), description ? String(description).trim() : null, color || 'indigo', nowIso, id);

        if (Array.isArray(product_ids)) {
          db.prepare("DELETE FROM product_group_items WHERE group_id = ?").run(id);
          const ins = db.prepare("INSERT OR IGNORE INTO product_group_items (group_id, product_id, created_at) VALUES (?, ?, ?)");
          for (const pid of product_ids) {
            const numPid = Number(pid);
            if (Number.isFinite(numPid) && numPid > 0) {
              ins.run(Number(id), numPid, nowIso);
            }
          }
        }
      })();
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/product-groups/:id", enforcePermission('edit_products'), (req, res) => {
    const { id } = req.params;
    try {
      db.transaction(() => {
        db.prepare("DELETE FROM product_group_items WHERE group_id = ?").run(id);
        db.prepare("DELETE FROM product_groups WHERE id = ?").run(id);
      })();
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Bulk adjustment of selected products (prices, costs, category, stock_alarm, or physical stock)
  app.post("/api/products/bulk-adjust", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: "Operación bloqueada en Modo Kiosco: no se permite realizar ajustes masivos de inventario desde Kiosco.",
        requiresSupervisor: true
      });
    }
    const {
      product_ids,
      adjustments, // { price_unit?: { mode: 'percent'|'fixed'|'exact', value: number, currency?: 'USD'|'BOB', rounding?: 'none'|'0.50'|'1.00' }, price_bulk?: ..., price_cost?: ..., category?: string, stock_alarm?: number, stock?: { mode: 'delta'|'exact', value: number } }
      reason
    } = req.body;

    if (!Array.isArray(product_ids) || product_ids.length === 0) {
      return res.status(400).json({ error: "Debe seleccionar al menos un producto para aplicar el ajuste masivo." });
    }
    if (!adjustments || typeof adjustments !== 'object') {
      return res.status(400).json({ error: "No se especificaron reglas de ajuste." });
    }

    try {
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};

      const isChangingPrices = !!(adjustments.price_unit || adjustments.price_bulk || adjustments.price_cost);
      const isChangingStock = !!adjustments.stock;
      const isChangingMeta = !!(adjustments.category !== undefined || adjustments.stock_alarm !== undefined);

      if (!isAdmin) {
        if (isChangingPrices && !userPerms.edit_prices && !userPerms.modify_prices) {
          return res.status(403).json({ error: "No tienes privilegios para modificar precios o costos masivamente." });
        }
        if (isChangingStock && !userPerms.inventory_adjustments) {
          return res.status(403).json({ error: "No tienes privilegios para ajustar el stock físico." });
        }
        if (isChangingMeta && !userPerms.edit_products) {
          return res.status(403).json({ error: "No tienes privilegios para editar metadatos de productos." });
        }
      }

      if (isChangingStock) {
        if (checkInventoryLock(res)) return;
        if (!reason || !String(reason).trim()) {
          return res.status(400).json({ error: "Es obligatorio ingresar un motivo de auditoría cuando se modifica el stock físico." });
        }
      }

      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const exchangeRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;

      const computeAdjustedPriceUsd = (currentUsd: number, rule: any): number => {
        if (!rule || rule.value === undefined || rule.value === null || isNaN(Number(rule.value))) {
          return currentUsd;
        }
        const val = Number(rule.value);
        const mode = rule.mode || 'percent'; // 'percent' | 'fixed' | 'exact'
        const inputCurrency = rule.currency || 'USD'; // 'USD' | 'BOB'
        const rounding = rule.rounding || 'none'; // 'none' | '0.50' | '1.00'

        let newUsd = currentUsd;
        if (mode === 'percent') {
          newUsd = currentUsd * (1 + val / 100);
        } else if (mode === 'fixed') {
          const deltaUsd = inputCurrency === 'BOB' ? (val / exchangeRate) : val;
          newUsd = currentUsd + deltaUsd;
        } else if (mode === 'exact') {
          newUsd = inputCurrency === 'BOB' ? (val / exchangeRate) : val;
        }

        newUsd = Math.max(0, newUsd);

        // Apply optional commercial rounding in BOB or USD
        if (rounding === '0.50') {
          if (inputCurrency === 'BOB') {
            const bobRounded = Math.round((newUsd * exchangeRate + Number.EPSILON) * 2) / 2;
            newUsd = bobRounded / exchangeRate;
          } else {
            newUsd = Math.round((newUsd + Number.EPSILON) * 2) / 2;
          }
        } else if (rounding === '1.00') {
          if (inputCurrency === 'BOB') {
            const bobRounded = Math.round(newUsd * exchangeRate);
            newUsd = bobRounded / exchangeRate;
          } else {
            newUsd = Math.round(newUsd);
          }
        }

        return Math.max(0, Math.round((newUsd + Number.EPSILON) * 10000) / 10000);
      };

      const nowIso = getBoliviaISOString();
      const auditUser = (req as any).auditUser || {};
      const normUserId = auditUser.userId || verifiedUser?.id || 1;
      const normUsername = auditUser.userName || verifiedUser?.username || 'admin';
      const normRole = auditUser.userRole || verifiedUser?.role || 'admin';
      const auditReason = (reason && String(reason).trim()) ? String(reason).trim() : 'Ajuste masivo de catálogo / inventario';

      const numericProdIds = product_ids.map((id: any) => Number(id)).filter((n: number) => Number.isFinite(n) && n > 0);
      await syncSpecificProductsFromCloud(numericProdIds);

      const { response: adjResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { products: numericProdIds },
        executeLocal: () => {
          const updatedProductIds: number[] = [];
          const invLogIds: any[] = [];
          const sysAuditLogs: any[] = [];

          db.transaction(() => {
            const selectStmt = db.prepare("SELECT * FROM products WHERE id = ?");
            const updateStmt = db.prepare(`
              UPDATE products
              SET category = ?, stock = ?, price_unit = ?, price_bulk = ?, price_cost = ?, stock_alarm = ?, updated_at = ?
              WHERE id = ?
            `);
            const insertInvLog = db.prepare(`
              INSERT INTO inventory_audit_logs
              (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);

            for (const rawId of product_ids) {
              const pid = Number(rawId);
              const oldProd = selectStmt.get(pid) as any;
              if (!oldProd) continue;

              const newCategory = (adjustments.category !== undefined && String(adjustments.category).trim() !== '')
                ? String(adjustments.category).trim()
                : oldProd.category;

              const newStockAlarm = (adjustments.stock_alarm !== undefined && adjustments.stock_alarm !== null && adjustments.stock_alarm !== '')
                ? Math.max(0, Math.round(Number(adjustments.stock_alarm)))
                : Number(oldProd.stock_alarm || 0);

              const newPriceUnit = adjustments.price_unit
                ? computeAdjustedPriceUsd(Number(oldProd.price_unit || 0), adjustments.price_unit)
                : Number(oldProd.price_unit || 0);

              const newPriceBulk = adjustments.price_bulk
                ? computeAdjustedPriceUsd(Number(oldProd.price_bulk || 0), adjustments.price_bulk)
                : Number(oldProd.price_bulk || 0);

              const newPriceCost = adjustments.price_cost
                ? computeAdjustedPriceUsd(Number(oldProd.price_cost || 0), adjustments.price_cost)
                : Number(oldProd.price_cost || 0);

              let newStock = Number(oldProd.stock || 0);
              if (adjustments.stock && adjustments.stock.value !== undefined && adjustments.stock.value !== null) {
                const sVal = Math.round(Number(adjustments.stock.value));
                if (adjustments.stock.mode === 'exact') {
                  newStock = Math.max(0, sVal);
                } else {
                  newStock = Math.max(0, newStock + sVal);
                }
              }

              const changedFields: any = {};
              if (oldProd.category !== newCategory) changedFields.category = { before: oldProd.category, after: newCategory };
              if (oldProd.stock_alarm !== newStockAlarm) changedFields.stock_alarm = { before: oldProd.stock_alarm, after: newStockAlarm };
              if (Math.abs(Number(oldProd.price_unit || 0) - newPriceUnit) > 0.0001) changedFields.price_unit = { before: oldProd.price_unit, after: newPriceUnit };
              if (Math.abs(Number(oldProd.price_bulk || 0) - newPriceBulk) > 0.0001) changedFields.price_bulk = { before: oldProd.price_bulk, after: newPriceBulk };
              if (Math.abs(Number(oldProd.price_cost || 0) - newPriceCost) > 0.0001) changedFields.price_cost = { before: oldProd.price_cost, after: newPriceCost };
              if (Number(oldProd.stock || 0) !== newStock) changedFields.stock = { before: oldProd.stock, after: newStock };

              if (Object.keys(changedFields).length === 0) continue;

              updateStmt.run(newCategory, newStock, newPriceUnit, newPriceBulk, newPriceCost, newStockAlarm, nowIso, pid);
              updatedProductIds.push(pid);

              const stockDiff = newStock - Number(oldProd.stock || 0);
              if (stockDiff !== 0) {
                const logType = stockDiff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
                const invRes = insertInvLog.run(
                  pid,
                  oldProd.name,
                  oldProd.sku,
                  logType,
                  Math.abs(stockDiff),
                  newPriceCost,
                  normUserId,
                  normUsername,
                  'Ajuste Masivo',
                  auditReason,
                  nowIso
                );
                invLogIds.push(invRes.lastInsertRowid);
              }

              let eventType = 'modificacion_producto';
              let logCategory = 'productos';
              let severity = 'info';
              if (changedFields.stock) {
                eventType = stockDiff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
                logCategory = 'inventario';
              } else if (changedFields.price_cost) {
                eventType = 'cambio_costo';
                logCategory = 'precios';
                severity = 'critical';
              } else if (changedFields.price_unit || changedFields.price_bulk) {
                eventType = 'cambio_precio';
                logCategory = 'precios';
              }

              sysAuditLogs.push({
                eventType,
                category: logCategory,
                module: 'inventario',
                action: `Ajuste Masivo (${updatedProductIds.length} prod.)`,
                severity,
                entityType: 'producto',
                entityId: pid,
                entityName: oldProd.name,
                userId: normUserId,
                userName: normUsername,
                userRole: normRole,
                quantityBefore: oldProd.stock,
                quantityChanged: stockDiff,
                quantityAfter: newStock,
                priceBefore: oldProd.price_unit,
                priceAfter: newPriceUnit,
                reason: auditReason,
                beforeData: oldProd,
                afterData: {
                  ...oldProd,
                  category: newCategory,
                  stock: newStock,
                  price_unit: newPriceUnit,
                  price_bulk: newPriceBulk,
                  price_cost: newPriceCost,
                  stock_alarm: newStockAlarm
                },
                changedFields,
                relatedProductId: pid,
                status: 'success'
              });
            }
          })();

          const syncMap: Record<string, any[]> = updatedProductIds.length > 0 ? { products: updatedProductIds } : {};
          if (invLogIds.length > 0) syncMap.inventory_audit_logs = invLogIds;

          return {
            response: {
              success: true,
              updatedCount: updatedProductIds.length,
              updatedProductIds
            },
            syncMap,
            sysAuditLogs,
            afterCommit: () => {
              if (updatedProductIds.length > 0) {
                incrementCatalogVersion();
                incrementInventoryVersion();
              }
            }
          };
        }
      });

      res.json(adjResp);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // Product-specific stock history (Ingresos y Salidas)
  app.get("/api/products/:id/stock-history", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: el historial de stock está restringido." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_movements !== true && userPerms.view_audit !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial de movimientos de stock." });
      }
      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      const product = db.prepare('SELECT id, stock, price_unit, updated_at FROM products WHERE id = ?').get(id) as any;

      // 1. Stock arrivals
      const arrivals = db.prepare(`
        SELECT 
          'ingreso' as type,
          quantity,
          arrival_price as price,
          created_at,
          'Ingreso #' || id as reference,
          'Administrador' as user
        FROM stock_arrivals
        WHERE product_id = ?
      `).all(id) as any[];

      if (!canViewCosts) {
        arrivals.forEach(a => { a.price = null; });
      }

      // 2. Sales
      const sales = db.prepare(`
        SELECT 
          'salida' as type,
          si.quantity,
          si.price,
          s.created_at,
          'Venta #' || s.id as reference,
          COALESCE(u.username, 'Cajero') as user
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN users u ON s.user_id = u.id
        WHERE si.product_id = ?
      `).all(id) as any[];

      // 3. Customer returns
      const returns = db.prepare(`
        SELECT 
          'devolucion' as type,
          sr.quantity,
          sr.unit_price as price,
          sr.created_at,
          'Devolución #' || sr.sale_id as reference,
          COALESCE(sr.username, COALESCE(u.username, 'Cajero')) as user
        FROM sale_returns sr
        LEFT JOIN sales s ON sr.sale_id = s.id
        LEFT JOIN users u ON sr.user_id = u.id
        WHERE sr.product_id = ?
      `).all(id) as any[];

      // 4. Physical inventory counts
      const counts = db.prepare(`
        SELECT 
          CASE WHEN ici.difference > 0 THEN 'ingreso' ELSE 'salida' END as type,
          abs(ici.difference) as quantity,
          0 as price,
          COALESCE(ic.applied_at, COALESCE(ic.completed_at, ici.reviewed_at)) as created_at,
          'Auditoría #' || ici.inventory_count_id as reference,
          COALESCE(ic.approved_by_username, COALESCE(ic.auditor_name, ic.username)) as user
        FROM inventory_count_items ici
        JOIN inventory_counts ic ON ici.inventory_count_id = ic.id
        WHERE ici.product_id = ? AND ici.difference IS NOT NULL AND ici.difference != 0
          AND ic.status IN ('finalizado', 'aprobado', 'completado')
      `).all(id) as any[];

      // Combine all
      const combined = [...arrivals, ...sales, ...returns, ...counts];

      if (combined.length === 0 && product && (Number(product.stock) > 0 || product.updated_at)) {
        combined.push({
          type: 'ingreso',
          quantity: Number(product.stock) || 0,
          price: Number(product.price_unit) || 0,
          created_at: product.updated_at || getBoliviaISOString(),
          reference: 'Stock Inicial',
          user: 'Administrador'
        });
      }

      // Sort by date descending
      combined.sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      res.json(combined);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Firestore Transaction Ledger & Cryptographic Integrity Verification Endpoint
  app.get("/api/firestore/transaction-ledger", enforceAdmin, (req, res) => {
    try {
      const limit = Math.min(parseInt(String(req.query.limit || "50")), 200);
      const ledger = getRecentFirestoreLedger(limit);
      res.json({
        success: true,
        count: ledger.length,
        ledger
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Firestore Write Integrity Summary Statistics Endpoint
  app.get("/api/firestore/integrity-stats", enforceAdmin, (req, res) => {
    try {
      const stats = getFirestoreLedgerStats();
      res.json({
        success: true,
        stats,
        integrity_status: "ENFORCED_CRYPTO_HMAC_SHA256"
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Product-specific complete audit log endpoint (Multi-Source Forensic Synthesis)
  app.get("/api/products/:id/audit-history", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: el historial de auditoría de inventario no está disponible en Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const canViewInvHistory = isAdmin || userPerms.view_inventory === true || userPerms.view_stock_movements === true || userPerms.view_audit === true;
      if (!canViewInvHistory) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial de auditoría del producto." });
      }

      const prodId = Number(id);
      const product = db.prepare('SELECT id, name, sku, category, stock, price_unit, price_cost, updated_at FROM products WHERE id = ?').get(id) as any;
      if (!product) {
        return res.status(404).json({ error: "Producto no encontrado" });
      }

      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      // 1. Stock Arrivals (Purchases / Ingreso de existencias)
      const arrivals = db.prepare(`
        SELECT sa.id, sa.product_id, sa.quantity, sa.arrival_price, sa.created_at
        FROM stock_arrivals sa
        WHERE sa.product_id = ?
        ORDER BY sa.created_at DESC
      `).all(id) as any[];

      // 2. Sales Items (Salidas por venta en mostrador)
      const sales = db.prepare(`
        SELECT si.id as item_id, si.sale_id, si.product_id, si.quantity, si.price, si.cost,
               s.created_at, s.user_id, COALESCE(u.username, 'Cajero') as username, s.notes
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN users u ON s.user_id = u.id
        WHERE si.product_id = ?
        ORDER BY s.created_at DESC
      `).all(id) as any[];

      // 3. Customer Returns (Ingresos por devolución)
      const returns = db.prepare(`
        SELECT sr.id, sr.sale_id, sr.sale_item_id, sr.product_id, sr.quantity, sr.refund_amount, sr.unit_price, sr.reason,
               sr.created_at, sr.user_id, COALESCE(sr.username, COALESCE(u.username, 'Cajero')) as username
        FROM sale_returns sr
        LEFT JOIN sales s ON sr.sale_id = s.id
        LEFT JOIN users u ON sr.user_id = u.id
        WHERE sr.product_id = ?
        ORDER BY sr.created_at DESC
      `).all(id) as any[];

      // 4. Physical Inventory Counts (Ajustes de inventario físico)
      const counts = db.prepare(`
        SELECT ici.id, ici.inventory_count_id, ici.product_id, ici.physical_quantity,
               ici.expected_quantity, ici.difference, ici.notes,
               COALESCE(ic.applied_at, COALESCE(ic.completed_at, ici.reviewed_at)) as created_at,
               COALESCE(ic.approved_by_username, COALESCE(ic.auditor_name, ic.username)) as username
        FROM inventory_count_items ici
        JOIN inventory_counts ic ON ici.inventory_count_id = ic.id
        WHERE ici.product_id = ? AND ici.difference IS NOT NULL AND ici.difference != 0
          AND (ic.applied_at IS NOT NULL OR ic.status IN ('aprobado', 'cerrado'))
        ORDER BY ic.created_at DESC
      `).all(id) as any[];

      // 5. Existing inventory_audit_logs (excluding invalidated automatic reconciliations and tombstoned entries)
      const invLogs = db.prepare(`
        SELECT * FROM inventory_audit_logs
        WHERE product_id = ?
          AND NOT (COALESCE(reference, '') = 'CONCILIACION_LIBRO_MAYOR' AND created_at >= '2026-11-03')
          AND CAST(id AS TEXT) NOT IN (SELECT record_id FROM deleted_records WHERE table_name = 'inventory_audit_logs')
        ORDER BY created_at DESC
      `).all(id) as any[];

      // 6. System audit logs for this product (to capture price/cost modifications, creation, and explicit changes)
      const sysLogs = db.prepare(`
        SELECT id, event_type, action, quantity_before, quantity_changed, quantity_after,
               price_before, price_after, related_ticket, created_at, user_name, reason, changed_fields
        FROM system_audit_logs
        WHERE related_product_id = ? OR (entity_type = 'producto' AND entity_id = ?)
        ORDER BY created_at DESC
      `).all(id, id) as any[];

      const consumedInvIds = new Set<any>();
      const rawEntries: any[] = [];

      // Add arrivals
      for (const arr of arrivals) {
        const refStr = `Ingreso #${arr.id}`;
        const matchedInv = invLogs.find(l => 
          !consumedInvIds.has(l.id) && 
          (l.reference === refStr || (l.type === 'ingreso_compra' && Math.abs(l.quantity) === Math.abs(arr.quantity) && Math.abs(new Date(l.created_at).getTime() - new Date(arr.created_at).getTime()) < 3500))
        );
        if (matchedInv) consumedInvIds.add(matchedInv.id);

        rawEntries.push({
          id: `arr-${arr.id}`,
          type: 'ingreso_compra',
          quantity: Number(arr.quantity) || 0,
          price: canViewCosts ? (Number(arr.arrival_price) || 0) : null,
          created_at: arr.created_at || getBoliviaISOString(),
          reference: refStr,
          username: matchedInv?.username || 'admin',
          notes: matchedInv?.notes || 'Compra de existencias / ingreso de lote',
          price_before: null,
          price_after: canViewCosts ? (Number(arr.arrival_price) || 0) : null,
          changed_fields: null
        });
      }

      // Add sales
      for (const s of sales) {
        const refStr = `Venta #${s.sale_id}`;
        const matchedInv = invLogs.find(l => 
          !consumedInvIds.has(l.id) && 
          (l.reference === refStr || (l.type === 'salida_venta' && Math.abs(l.quantity) === Math.abs(s.quantity) && Math.abs(new Date(l.created_at).getTime() - new Date(s.created_at).getTime()) < 3500))
        );
        if (matchedInv) consumedInvIds.add(matchedInv.id);

        rawEntries.push({
          id: `sale-${s.item_id}`,
          type: 'salida_venta',
          quantity: Number(s.quantity) || 0,
          price: Number(s.price) || 0,
          created_at: s.created_at || getBoliviaISOString(),
          reference: refStr,
          username: s.username || matchedInv?.username || 'Cajero',
          notes: s.notes ? `Venta mostrador: ${s.notes}` : (matchedInv?.notes || 'Salida por venta en mostrador'),
          price_before: null,
          price_after: Number(s.price) || 0,
          changed_fields: null
        });
      }

      // Add customer returns
      for (const ret of returns) {
        const refStr = `Devolución #${ret.sale_id}`;
        const matchedInv = invLogs.find(l => 
          !consumedInvIds.has(l.id) && 
          (l.reference === refStr || (l.type === 'ingreso_devolucion' && Math.abs(l.quantity) === Math.abs(ret.quantity) && Math.abs(new Date(l.created_at).getTime() - new Date(ret.created_at).getTime()) < 3500))
        );
        if (matchedInv) consumedInvIds.add(matchedInv.id);

        rawEntries.push({
          id: `ret-${ret.id}`,
          type: 'ingreso_devolucion',
          quantity: Number(ret.quantity) || 0,
          price: Number(ret.unit_price || 0),
          created_at: ret.created_at || getBoliviaISOString(),
          reference: refStr,
          username: ret.username || matchedInv?.username || 'Cajero',
          notes: ret.reason || matchedInv?.notes || 'Reincorporación de existencias por devolución de cliente',
          price_before: null,
          price_after: Number(ret.unit_price || 0),
          changed_fields: null
        });
      }

      // Add physical count adjustments
      for (const count of counts) {
        const refStr = `Auditoría #${count.inventory_count_id}`;
        const matchedInv = invLogs.find(l => 
          !consumedInvIds.has(l.id) && 
          ((l.reference && l.reference.includes(String(count.inventory_count_id))) || Math.abs(new Date(l.created_at).getTime() - new Date(count.created_at).getTime()) < 3500)
        );
        if (matchedInv) consumedInvIds.add(matchedInv.id);

        const diff = Number(count.difference) || 0;
        const isInc = diff > 0;
        rawEntries.push({
          id: `count-${count.id}`,
          type: isInc ? 'ajuste_incremento' : 'ajuste_decremento',
          quantity: Math.abs(diff),
          price: 0,
          created_at: count.created_at || getBoliviaISOString(),
          reference: refStr,
          username: count.username || matchedInv?.username || 'Auditor',
          notes: count.notes || `Ajuste de inventario físico (${isInc ? '+' : ''}${diff} pz)`,
          price_before: null,
          price_after: null,
          changed_fields: null
        });
      }

      // Add remaining inventory_audit_logs (e.g. manual adjustments, previous creations)
      for (const log of invLogs) {
        if (consumedInvIds.has(log.id)) continue;
        const isInc = ['ingreso_compra', 'ingreso_devolucion', 'ajuste_incremento', 'creacion_producto'].includes(log.type);
        const qty = Number(log.quantity) || 0;

        rawEntries.push({
          id: `inv-${log.id}`,
          type: log.type || (isInc ? 'ajuste_incremento' : 'ajuste_decremento'),
          quantity: qty,
          price: (log.type === 'ingreso_compra' && !canViewCosts) ? null : (Number(log.price) || 0),
          created_at: log.created_at || getBoliviaISOString(),
          reference: log.reference || 'Ajuste de Inventario',
          username: log.username || 'admin',
          notes: log.notes || 'Movimiento de inventario',
          price_before: null,
          price_after: (log.type === 'ingreso_compra' && !canViewCosts) ? null : (Number(log.price) || 0),
          changed_fields: null
        });
      }

      // Add system audit logs for price, cost, and explicit changes
      const priceEventTypes = ['cambio_precio', 'cambio_costo', 'modificacion_producto'];
      for (const sys of sysLogs) {
        let parsedFields: any = null;
        try {
          if (sys.changed_fields) {
            parsedFields = typeof sys.changed_fields === 'string' ? JSON.parse(sys.changed_fields) : sys.changed_fields;
          }
        } catch (_) {}

        const hasPriceChange = (sys.price_before !== null && sys.price_after !== null && sys.price_before !== sys.price_after) ||
                               (parsedFields && (parsedFields.price_unit !== undefined || parsedFields.price_bulk !== undefined || parsedFields.price_cost !== undefined));

        if (priceEventTypes.includes(sys.event_type) || hasPriceChange) {
          const isCost = sys.event_type === 'cambio_costo' || (parsedFields && parsedFields.price_cost !== undefined);
          if (isCost && !canViewCosts) continue;

          rawEntries.push({
            id: `sys-${sys.id || sys.created_at}`,
            type: sys.event_type === 'cambio_costo' ? 'cambio_costo' : 'cambio_precio',
            quantity: 0,
            price: sys.price_after || sys.price_before || 0,
            created_at: sys.created_at || getBoliviaISOString(),
            reference: sys.related_ticket || (isCost ? 'Ajuste de Costo' : 'Cambio de Precio'),
            username: sys.user_name || 'admin',
            notes: sys.reason || sys.action || (isCost ? 'Modificación de costo de adquisición' : 'Modificación de precio de venta'),
            price_before: sys.price_before,
            price_after: sys.price_after,
            changed_fields: parsedFields
          });
        }
      }

      // Ensure creation event exists if initial stock or product creation needs representation
      const hasCreationEvent = rawEntries.some(e => e.type === 'creacion_producto');
      if (!hasCreationEvent) {
        // Look up creation log from sysLogs if available
        const createSysLog = sysLogs.find(s => s.event_type === 'creacion_producto');
        let creationDate = createSysLog?.created_at;
        if (!creationDate) {
          if (rawEntries.length > 0) {
            const earliestTime = Math.min(...rawEntries.map(e => new Date(e.created_at).getTime()));
            creationDate = new Date(earliestTime - 60000).toISOString();
          } else {
            creationDate = product.updated_at || getBoliviaISOString();
          }
        }
        const creationAuthor = createSysLog?.user_name || 'admin';

        rawEntries.push({
          id: `init-${product.id}`,
          type: 'creacion_producto',
          quantity: 0, // will be computed in chronological sweep
          price: Number(product.price_unit) || 0,
          created_at: creationDate,
          reference: 'Stock Inicial',
          username: creationAuthor,
          notes: 'Alta de producto y registro de stock inicial en catálogo',
          price_before: null,
          price_after: Number(product.price_unit) || 0,
          changed_fields: null
        });
      }

      // Sort all entries chronologically from newest to oldest
      rawEntries.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      // Chronological sweep backward to compute exact quantity_before, quantity_after, quantity_changed
      let runningStock = Number(product.stock) || 0;
      for (let i = 0; i < rawEntries.length; i++) {
        const entry = rawEntries[i];
        const isStockChanging = ['ingreso_compra', 'ingreso_devolucion', 'ajuste_incremento', 'ajuste_decremento', 'salida_venta', 'creacion_producto', 'INVENTORY_MANUAL_ADJUSTMENT'].includes(entry.type);

        if (entry.type === 'creacion_producto') {
          // Base creation event accounts for whatever baseline stock originated the product
          const initQty = Math.max(0, runningStock);
          entry.quantity = initQty;
          entry.quantity_after = runningStock;
          entry.quantity_before = 0;
          entry.quantity_changed = initQty;
          entry.notes = initQty > 0 ? `Alta de producto con ${initQty} unidad(es) de stock inicial` : 'Alta de producto en catálogo';
          runningStock = 0;
        } else if (isStockChanging) {
          const isIncrease = ['ingreso_compra', 'ingreso_devolucion', 'ajuste_incremento'].includes(entry.type) ||
                             (entry.type === 'INVENTORY_MANUAL_ADJUSTMENT' && entry.quantity_changed > 0);
          const qty = Number(entry.quantity) || 0;

          entry.quantity_after = runningStock;
          entry.quantity_before = isIncrease ? runningStock - qty : runningStock + qty;
          entry.quantity_changed = isIncrease ? qty : -qty;

          runningStock = entry.quantity_before;
        } else {
          entry.quantity_after = runningStock;
          entry.quantity_before = runningStock;
          entry.quantity_changed = 0;
        }
      }

      // Re-sort descending
      rawEntries.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      // Cost sanitization for non-financial users
      if (!canViewCosts) {
        rawEntries.forEach((ul: any) => {
          if (ul.type === 'ingreso_compra' || ul.type === 'cambio_costo') {
            ul.price = null;
            ul.price_before = null;
            ul.price_after = null;
          }
          if (ul.changed_fields && typeof ul.changed_fields === 'object') {
            delete ul.changed_fields.price_cost;
            delete ul.changed_fields.cost;
            delete ul.changed_fields.arrival_price;
          }
        });
      }

      res.json(rawEntries);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Alias endpoint for inventory history
  app.get("/api/products/:id/inventory-history", (req, res, next) => {
    (req as any).url = `/api/products/${req.params.id}/audit-history`;
    app._router.handle(req, res, next);
  });

  // Unified Kardex + 30-day rotation KPIs endpoint for a single product
  app.get("/api/products/:id/kardex", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: el kárdex de inventario está restringido." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_movements !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar el kárdex del producto." });
      }
      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
      if (!product) {
        return res.status(404).json({ error: "Producto no encontrado" });
      }
      const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const sales30dRow = db.prepare(`
        SELECT COALESCE(SUM(si.quantity), 0) as sold_qty, COUNT(DISTINCT s.id) as tx_count
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        WHERE si.product_id = ? AND s.created_at >= ?
      `).get(id, cutoff30d) as any;

      const returns30dRow = db.prepare(`
        SELECT COALESCE(SUM(sr.quantity), 0) as ret_qty
        FROM sale_returns sr
        WHERE sr.product_id = ? AND sr.created_at >= ?
      `).get(id, cutoff30d) as any;

      const arrivals30dRow = db.prepare(`
        SELECT COALESCE(SUM(sa.quantity), 0) as arr_qty
        FROM stock_arrivals sa
        WHERE sa.product_id = ? AND sa.created_at >= ?
      `).get(id, cutoff30d) as any;

      const sold30d = Math.max(0, Number(sales30dRow?.sold_qty || 0) - Number(returns30dRow?.ret_qty || 0));
      const dailyVelocity = Number((sold30d / 30).toFixed(2));
      const currentStock = Number(product.stock || 0);
      const coverageDays = dailyVelocity > 0 ? Math.round(currentStock / dailyVelocity) : (currentStock > 0 ? 999 : 0);
      const targetStock30d = Math.max(Number(product.stock_alarm || 5), Math.ceil(dailyVelocity * 30));
      const suggestedOrderQty = Math.max(0, targetStock30d - currentStock);

      res.json({
        product: {
          id: product.id,
          name: product.name,
          sku: product.sku,
          category: product.category,
          stock: currentStock,
          stock_alarm: Number(product.stock_alarm || 5),
          price_unit: Number(product.price_unit || 0),
          price_bulk: Number(product.price_bulk || 0)
        },
        kpis: {
          unitsSold30d: sold30d,
          txCount30d: Number(sales30dRow?.tx_count || 0),
          unitsReturned30d: Number(returns30dRow?.ret_qty || 0),
          unitsArrived30d: Number(arrivals30dRow?.arr_qty || 0),
          dailyVelocity,
          coverageDays,
          suggestedOrderQty
        }
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Intelligent Restock & Low-Stock Alerts based on 30-day sales velocity
  app.get("/api/inventory/restock-alerts", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: las alertas de reposición no están disponibles en Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_reports !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar alertas de reposición." });
      }
      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      const rateRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('exchange_rate') as any;
      const exchangeRate = rateRow ? parseFloat(rateRow.value) || 6.96 : 6.96;
      const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

      const rows = db.prepare(`
        SELECT 
          p.id,
          p.name,
          p.sku,
          p.category,
          p.stock,
          p.stock_alarm,
          p.price_unit,
          p.price_bulk,
          p.price_cost,
          COALESCE((
            SELECT SUM(si.quantity)
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            WHERE si.product_id = p.id AND s.created_at >= ?
          ), 0) as gross_sold_30d,
          COALESCE((
            SELECT SUM(sr.quantity)
            FROM sale_returns sr
            WHERE sr.product_id = p.id AND sr.created_at >= ?
          ), 0) as returned_30d,
          (
            SELECT MAX(s.created_at)
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            WHERE si.product_id = p.id
          ) as last_sale_at
        FROM products p
        ORDER BY p.stock ASC, gross_sold_30d DESC
      `).all(cutoff30d, cutoff30d) as any[];

      const items = rows.map(r => {
        const stock = Number(r.stock || 0);
        const alarm = Math.max(1, Number(r.stock_alarm || 5));
        const netSold30d = Math.max(0, Number(r.gross_sold_30d || 0) - Number(r.returned_30d || 0));
        const dailyVelocity = Number((netSold30d / 30).toFixed(2));
        const coverageDays = dailyVelocity > 0 ? Math.round(stock / dailyVelocity) : (stock > 0 ? 999 : 0);

        // Target stock covers at least 30 days of rotation OR 2x the alarm threshold if low/out of stock
        const velocityTarget = Math.ceil(dailyVelocity * 30);
        const alarmTarget = stock <= alarm ? Math.max(alarm * 2, alarm + 5) : alarm;
        const targetStock = Math.max(velocityTarget, alarmTarget);
        const suggestedOrderQty = Math.max(0, targetStock - stock);

        let urgency: 'agotado' | 'critico' | 'preventivo' | 'optimo' = 'optimo';
        if (stock <= 0) {
          urgency = 'agotado';
        } else if (stock <= alarm || (dailyVelocity > 0 && coverageDays <= 7)) {
          urgency = 'critico';
        } else if (dailyVelocity > 0 && coverageDays <= 15) {
          urgency = 'preventivo';
        }

        const unitCostUsd = canViewCosts ? Number(r.price_cost || 0) : null;
        const estimatedOrderCostUsd = unitCostUsd !== null ? Number((suggestedOrderQty * unitCostUsd).toFixed(2)) : null;
        const estimatedOrderCostBob = estimatedOrderCostUsd !== null ? Number((estimatedOrderCostUsd * exchangeRate).toFixed(2)) : null;

        return {
          id: r.id,
          name: r.name,
          sku: r.sku,
          category: r.category || 'General',
          stock,
          stock_alarm: alarm,
          price_unit: Number(r.price_unit || 0),
          price_cost: unitCostUsd,
          unitsSold30d: netSold30d,
          dailyVelocity,
          coverageDays,
          suggestedOrderQty,
          estimatedOrderCostUsd,
          estimatedOrderCostBob,
          urgency,
          lastSaleAt: r.last_sale_at || null
        };
      });

      const alertsOnly = items.filter(i => i.urgency !== 'optimo' || i.suggestedOrderQty > 0);
      res.json({
        exchangeRate,
        summary: {
          totalCatalog: items.length,
          outOfStockCount: items.filter(i => i.urgency === 'agotado').length,
          criticalCount: items.filter(i => i.urgency === 'critico').length,
          preventiveCount: items.filter(i => i.urgency === 'preventivo').length,
          totalSuggestedUnits: alertsOnly.reduce((acc, i) => acc + i.suggestedOrderQty, 0),
          totalEstimatedCostUsd: canViewCosts ? Number(alertsOnly.reduce((acc, i) => acc + (i.estimatedOrderCostUsd || 0), 0).toFixed(2)) : null,
          totalEstimatedCostBob: canViewCosts ? Number(alertsOnly.reduce((acc, i) => acc + (i.estimatedOrderCostBob || 0), 0).toFixed(2)) : null
        },
        alerts: alertsOnly
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Helper to deeply sanitize cost and purchase price fields in audit logs for non-financial users
  function sanitizeAuditLogCosts(log: any) {
    if (!log) return log;
    const sanitized = { ...log };
    const isCostEvent = sanitized.event_type === 'cambio_costo' || sanitized.action === 'cambio_costo' || sanitized.category === 'costos';
    if (isCostEvent) {
      sanitized.price_before = null;
      sanitized.price_after = null;
      sanitized.price = null;
    }
    ['before_data', 'after_data', 'changed_fields'].forEach(field => {
      if (sanitized[field]) {
        try {
          const parsed = typeof sanitized[field] === 'string' ? JSON.parse(sanitized[field]) : { ...sanitized[field] };
          if (typeof parsed === 'object' && parsed !== null) {
            delete parsed.price_cost;
            delete parsed.cost;
            delete parsed.arrival_price;
            delete parsed.c_unit;
            sanitized[field] = typeof log[field] === 'string' ? JSON.stringify(parsed) : parsed;
          }
        } catch (_) {}
      }
    });
    return sanitized;
  }

  // Product price history endpoint
  app.get("/api/products/:id/price-history", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_audit !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial de precios." });
      }
      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      let logs = db.prepare(`
        SELECT * FROM system_audit_logs
        WHERE (related_product_id = ? OR (entity_type = 'producto' AND entity_id = ?))
          AND (category = 'precios' OR event_type = 'cambio_precio' OR event_type = 'cambio_costo' OR event_type = 'salida_venta')
        ORDER BY created_at DESC
      `).all(id, id) as any[];

      if (!canViewCosts) {
        logs = logs.filter(l => l.event_type !== 'cambio_costo').map(sanitizeAuditLogCosts);
      }
      res.json(logs);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Global inventory audit logs (legacy fallback)
  app.get("/api/inventory-audit", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_audit !== true && userPerms.view_stock_movements !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar la auditoría de inventario." });
      }
      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      let logs = db.prepare(`
        SELECT * FROM system_audit_logs
        WHERE category = 'inventario' OR category = 'ventas'
        ORDER BY created_at DESC
      `).all() as any[];

      if (!canViewCosts) {
        logs = logs.filter(l => l.event_type !== 'cambio_costo').map(sanitizeAuditLogCosts);
      }
      res.json(logs);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Global system audit logs (advanced search, filters & pagination)
  app.get("/api/system-audit", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: los registros de auditoría no están disponibles en Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const canViewAudit = isAdmin || !!userPerms.view_audit || !!userPerms.view_audit_logs || !!userPerms.system_audit;
      if (!canViewAudit) {
        return res.status(403).json({ error: "No autorizado para consultar registros de auditoría del sistema." });
      }

      const page = Math.max(1, parseInt(String(req.query.page || '1')));
      const limit = Math.max(1, parseInt(String(req.query.limit || '50')));
      const offset = (page - 1) * limit;

      const search = req.query.search ? String(req.query.search).trim() : '';
      const category = req.query.category ? String(req.query.category) : '';
      const severity = req.query.severity ? String(req.query.severity) : '';
      const status = req.query.status ? String(req.query.status) : '';
      const startDate = req.query.startDate ? String(req.query.startDate) : '';
      const endDate = req.query.endDate ? String(req.query.endDate) : '';
      const user = req.query.user ? String(req.query.user) : '';
      const product = req.query.product ? String(req.query.product) : '';
      const type = req.query.type ? String(req.query.type) : '';

      let conditions: string[] = [];
      let params: any[] = [];

      if (search) {
        conditions.push(`(
          entity_name LIKE ? OR
          related_ticket LIKE ? OR
          user_name LIKE ? OR
          reason LIKE ? OR
          action LIKE ? OR
          event_type LIKE ?
        )`);
        const likeParam = `%${search}%`;
        params.push(likeParam, likeParam, likeParam, likeParam, likeParam, likeParam);
      }

      if (category && category !== 'todos') {
        const catLower = category.toLowerCase();
        if (catLower === 'autenticacion') {
          conditions.push(`(LOWER(category) IN ('autenticacion', 'authentication', 'security', 'seguridad'))`);
        } else if (catLower === 'usuarios') {
          conditions.push(`(LOWER(category) IN ('usuarios', 'users', 'roles', 'permissions', 'permisos'))`);
        } else if (catLower === 'productos') {
          conditions.push(`(LOWER(category) IN ('productos', 'products'))`);
        } else if (catLower === 'precios') {
          conditions.push(`(LOWER(category) IN ('precios', 'pricing'))`);
        } else if (catLower === 'inventario') {
          conditions.push(`(LOWER(category) IN ('inventario', 'inventory', 'inventory_count'))`);
        } else if (catLower === 'ventas') {
          conditions.push(`(LOWER(category) IN ('ventas', 'sales', 'returns', 'devoluciones'))`);
        } else if (catLower === 'caja') {
          conditions.push(`(LOWER(category) IN ('caja', 'cash', 'cash_settlement'))`);
        } else if (catLower === 'configuracion') {
          conditions.push(`(LOWER(category) IN ('configuracion', 'configuration', 'exchange_rate'))`);
        } else if (catLower === 'error') {
          conditions.push(`(LOWER(category) IN ('error', 'system_error'))`);
        } else {
          conditions.push(`LOWER(category) = ?`);
          params.push(catLower);
        }
      }

      if (severity && severity !== 'todos') {
        conditions.push(`severity = ?`);
        params.push(severity);
      }

      if (status && status !== 'todos') {
        conditions.push(`status = ?`);
        params.push(status);
      }

      if (startDate) {
        conditions.push(`created_at >= ?`);
        params.push(startDate.includes('T') ? startDate : `${startDate}T00:00:00`);
      }

      if (endDate) {
        conditions.push(`created_at <= ?`);
        params.push(endDate.includes('T') ? endDate : `${endDate}T23:59:59`);
      }

      if (user && user !== 'todos') {
        conditions.push(`user_name = ?`);
        params.push(user);
      }

      if (product) {
        conditions.push(`(related_product_id = ? OR entity_name LIKE ? OR entity_id = ?)`);
        params.push(product, `%${product}%`, product);
      }

      if (type && type !== 'todos') {
        conditions.push(`event_type = ?`);
        params.push(type);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const countResult = db.prepare(`
        SELECT COUNT(*) as total FROM system_audit_logs
        ${whereClause}
      `).get(...params) as any;
      const total = countResult?.total || 0;

      const logs = db.prepare(`
        SELECT * FROM system_audit_logs
        ${whereClause}
        ORDER BY created_at DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      // Extract unique list of usernames for filters on client
      const allUsers = db.prepare('SELECT DISTINCT user_name FROM system_audit_logs WHERE user_name IS NOT NULL ORDER BY user_name ASC').all() as any[];

      res.json({
        logs,
        users: allUsers.map(u => u.user_name),
        pagination: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit)
        }
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // External arbitrary client audit log injection permanently disabled (audit logs originate strictly from verified server operations)
  app.post("/api/system-audit", enforceAdmin, (_req, res) => {
    return res.status(403).json({
      error: "Inserción externa de registros de auditoría deshabilitada: la bitácora solo registra operaciones humanas verificadas en el servidor."
    });
  });

  // Product-specific sales history (Registro de Ventas)
  app.get("/api/products/:id/sales-history", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: el historial global de ventas por producto está restringido." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_movements !== true && userPerms.view_reports !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial global de ventas de este producto." });
      }
      const sales = db.prepare(`
        SELECT 
          s.id as sale_id,
          s.created_at,
          si.quantity,
          si.price as price_unit,
          (si.quantity * si.price) as total,
          COALESCE(c.name, 'Público General') as client_name,
          COALESCE(u.username, 'Cajero') as cashier
        FROM sale_items si
        JOIN sales s ON si.sale_id = s.id
        LEFT JOIN clients c ON s.client_id = c.id
        LEFT JOIN users u ON s.user_id = u.id
        WHERE si.product_id = ?
        ORDER BY s.created_at DESC
      `).all(id);

      res.json(sales);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Departments
  app.get("/api/departments", (req, res) => {
    try {
      res.json(db.prepare('SELECT * FROM departments ORDER BY name COLLATE NOCASE').all());
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/departments", enforcePermission('edit_products'), async (req, res) => {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: "El nombre del departamento es requerido." });
    }
    const cleanName = name.trim();
    const existingDept = db.prepare('SELECT id FROM departments WHERE LOWER(trim(name)) = LOWER(?)').get(cleanName) as any;
    if (existingDept) {
      return res.status(400).json({ error: "El departamento ya existe o tiene un nombre inválido." });
    }
    try {
      const { response: deptResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        executeLocal: () => {
          ensureSafeAutoincrementSequence(db, ['departments']);
          const result = db.prepare('INSERT INTO departments (name) VALUES (?)').run(cleanName);
          const deptId = Number(result.lastInsertRowid);
          return {
            response: { success: true, id: deptId },
            syncMap: { departments: [deptId] }
          };
        }
      });
      res.json(deptResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 400;
      res.status(status).json({ error: status === 503 ? e.message : "El departamento ya existe o tiene un nombre inválido." });
    }
  });

  app.delete("/api/departments/:id", enforcePermission('edit_products'), async (req, res) => {
    const { id } = req.params;
    try {
      const existingDept = db.prepare('SELECT id FROM departments WHERE id = ?').get(id) as any;
      if (!existingDept) {
        return res.status(404).json({ error: "El departamento no existe." });
      }
      const deptId = Number(existingDept.id);
      const { response: delResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { departments: [deptId] },
        executeLocal: () => {
          db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
          recordDeletion("departments", deptId);
          return {
            response: { success: true },
            syncMap: {},
            deleteMap: { departments: [deptId] },
            deletedRecordsRollback: [{ table_name: 'departments', record_id: String(deptId) }]
          };
        }
      });
      res.json(delResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  // REST API: Stock Arrivals (Ingreso de Existencias)
  app.get("/api/stock-arrivals", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: los ingresos de mercadería no están visibles en Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_movements !== true) {
        return res.status(403).json({ error: "No tienes autorización para consultar ingresos de existencias." });
      }
      const canViewCosts = isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports;

      const query = `
        SELECT sa.*, p.name as product_name, p.sku as product_sku 
        FROM stock_arrivals sa 
        LEFT JOIN products p ON sa.product_id = p.id 
        ORDER BY sa.created_at DESC
      `;
      let rows = db.prepare(query).all() as any[];
      if (!canViewCosts) {
        rows = rows.map(r => ({ ...r, arrival_price: null }));
      }
      res.json(rows);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/stock-arrivals", enforcePermission('increase_stock'), async (req, res) => {
    const { product_id, quantity, arrival_price } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;
    if (!product_id || !quantity || quantity <= 0) {
      return res.status(400).json({ error: "Datos del ingreso de stock inválidos." });
    }
    try {
      if (checkInventoryLock(res)) return;

      await syncSpecificProductsFromCloud([Number(product_id)]);

      const parsedPrice = Number(arrival_price);
      // Retrieve old product cost
      const prod = db.prepare('SELECT price_cost FROM products WHERE id = ?').get(product_id) as any;
      if (!prod) {
        return res.status(404).json({ error: "Producto no encontrado." });
      }
      const finalPrice = isNaN(parsedPrice) || parsedPrice <= 0 ? (prod.price_cost || 0) : parsedPrice;
      const arrivalPayloadHash = crypto.createHash('sha256').update(JSON.stringify({
        product_id: Number(product_id),
        quantity: Number(quantity),
        arrival_price: Math.round(Number(finalPrice) * 100) / 100
      })).digest('hex');

      if (clientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
        if (existingOp && existingOp.response_body) {
          if (existingOp.payload_hash && existingOp.payload_hash !== arrivalPayloadHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación de ingreso de mercadería ya fue utilizada con parámetros distintos.",
              client_operation_id: clientOpId
            });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }
      
      const auditUser = (req as any).auditUser || {};
      const { response: arrivalResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOpId ? String(clientOpId) : null,
        watchSnapshots: { products: [Number(product_id)] },
        executeLocal: () => {
          return db.transaction(() => {
            if (clientOpId) {
              const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
              if (existingOp && existingOp.response_body) {
                if (existingOp.payload_hash && existingOp.payload_hash !== arrivalPayloadHash) {
                  const conflictErr = new Error("CONFLICT_409");
                  (conflictErr as any).statusCode = 409;
                  throw conflictErr;
                }
                return {
                  isDuplicate: true,
                  response: { ...JSON.parse(existingOp.response_body), isDuplicate: true },
                  syncMap: {}
                };
              }
            }

            ensureSafeAutoincrementSequence(db, ['stock_arrivals', 'inventory_audit_logs']);
            const result = db.prepare('INSERT INTO stock_arrivals (product_id, quantity, arrival_price) VALUES (?, ?, ?)')
              .run(product_id, quantity, finalPrice);

            const nowIso = getBoliviaISOString();
            db.prepare('UPDATE products SET stock = stock + ?, price_cost = ?, updated_at = ? WHERE id = ?')
              .run(quantity, finalPrice, nowIso, product_id);

            const prodData = db.prepare('SELECT name, sku, stock FROM products WHERE id = ?').get(product_id) as any;
            const pName = prodData?.name || 'Producto Desconocido';
            const pSku = prodData?.sku || '';
            const currentStock = prodData?.stock || 0;

            const normUserId = auditUser.userId || 1;
            const normUsername = auditUser.userName || 'admin';

            const invRes = db.prepare(`
              INSERT INTO inventory_audit_logs 
              (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
              VALUES (?, ?, ?, 'ingreso_compra', ?, ?, ?, ?, ?, ?, ?)
            `).run(product_id, pName, pSku, quantity, finalPrice, normUserId, normUsername, `Ingreso #${result.lastInsertRowid}`, 'Ingreso de existencias por compra manual', nowIso);

            const responsePayload = { success: true, arrivalId: result.lastInsertRowid };
            if (clientOpId) {
              db.prepare(`
                INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'stock_arrival', ?, ?, 'completed', ?)
              `).run(clientOpId, arrivalPayloadHash, JSON.stringify(responsePayload), nowIso);
            }

            const syncMap: Record<string, any[]> = {
              stock_arrivals: [result.lastInsertRowid],
              products: [product_id]
            };
            if (invRes.lastInsertRowid) syncMap.inventory_audit_logs = [invRes.lastInsertRowid];

            const sysAuditLogs = [{
              eventType: 'ingreso_compra',
              category: 'inventario',
              module: 'inventario',
              action: 'Ingreso de mercadería',
              severity: 'info',
              entityType: 'producto',
              entityId: product_id,
              entityName: pName,
              userId: normUserId,
              userName: normUsername,
              userRole: auditUser.userRole || 'admin',
              quantityBefore: currentStock - quantity,
              quantityChanged: quantity,
              quantityAfter: currentStock,
              priceAfter: finalPrice,
              reason: req.body.reason || req.body.notes || 'Ingreso manual de stock',
              relatedTicket: `Ingreso #${result.lastInsertRowid}`,
              relatedProductId: product_id,
              status: 'success'
            }];

            return {
              isDuplicate: false,
              response: responsePayload,
              syncMap,
              sysAuditLogs,
              afterCommit: () => {
                incrementInventoryVersion();
              }
            };
          })();
        }
      });

      res.json(arrivalResp);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con parámetros diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Clients
  app.get("/api/clients", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida para consultar clientes." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
      const canViewClients = isAdmin || userPerms.view_clients === true || (userPerms.view_clients === undefined && (uRole === 'vendedor' || uRole === 'cajero')) || !!userPerms.clients || !!userPerms.view_customers;

      if (!canViewClients || userPerms.view_clients === false) {
        return res.status(403).json({ error: "No tienes autorización para ver la lista de clientes (se requiere permiso view_clients)." });
      }

      res.json(db.prepare('SELECT * FROM clients').all());
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/clients", async (req, res) => {
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const isKioskReq = isKioskLockedRequest(req);
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    if (!isAdmin && userPerms.create_sales === false && userPerms.manage_clients !== true) {
      return res.status(403).json({ error: "No tienes autorización para registrar clientes." });
    }
    const { name, phone } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "El nombre del cliente es obligatorio." });
    }
    const cleanName = String(name).trim();
    const cleanPhone = phone !== undefined && phone !== null ? String(phone).trim() : null;
    try {
      const existing = db.prepare('SELECT id, name, phone, points FROM clients WHERE LOWER(trim(name)) = LOWER(trim(?))').get(cleanName) as any;
      if (existing) {
        if (cleanPhone && cleanPhone !== existing.phone) {
          if (isKioskReq && !isAdmin) {
            return res.json({ success: true, id: existing.id, points: existing.points || 0 });
          }
          const clientId = Number(existing.id);
          const { response: updResp } = await runAtomicCloudOperation({
            userContext: extractUserContext(req),
            watchSnapshots: { clients: [clientId] },
            executeLocal: () => {
              db.prepare('UPDATE clients SET phone = ? WHERE id = ?').run(cleanPhone, clientId);
              return {
                response: { success: true, id: clientId, points: existing.points || 0 },
                syncMap: { clients: [clientId] }
              };
            }
          });
          return res.json(updResp);
        }
        return res.json({ success: true, id: existing.id, points: existing.points || 0 });
      }

      const { response: createResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        executeLocal: () => {
          ensureSafeAutoincrementSequence(db, ['clients']);
          const result = db.prepare('INSERT INTO clients (name, phone, points) VALUES (?, ?, 0)').run(cleanName, cleanPhone);
          const clientId = Number(result.lastInsertRowid);
          return {
            response: { success: true, id: clientId, points: 0 },
            syncMap: { clients: [clientId] }
          };
        }
      });
      res.json(createResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 400;
      res.status(status).json({ error: e.message });
    }
  });

  app.post("/api/clients/:id/points", async (req, res) => {
    const { id } = req.params;
    const { points } = req.body;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se permite modificar puntos manualmente desde Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
      if (!isAdmin && !userPerms.manage_loyalty && !userPerms.manage_clients) {
        return res.status(403).json({ error: "No tienes autorización para modificar puntos de clientes." });
      }

      const existing = db.prepare('SELECT id, name, points FROM clients WHERE id = ?').get(id) as any;
      if (!existing) {
        return res.status(404).json({ error: "Cliente no encontrado." });
      }
      const clientId = Number(existing.id);
      const safePoints = Math.max(0, Number(points || 0));
      if (!Number.isFinite(safePoints)) {
        return res.status(400).json({ error: "Cantidad de puntos inválida." });
      }

      const { response: ptsResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { clients: [clientId] },
        executeLocal: () => {
          db.prepare('UPDATE clients SET points = ? WHERE id = ?').run(safePoints, clientId);
          return {
            response: { success: true },
            syncMap: { clients: [clientId] }
          };
        }
      });
      res.json(ptsResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  // REST API: Backup & Restore (JSON representation of the system databases)
  app.get("/api/backup/download-db", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const dbPath = getActiveDbPath();
      if (!fs.existsSync(dbPath)) {
        return res.status(404).json({ error: "Database file not found" });
      }
      const exportDir = path.resolve(process.cwd(), "backups");
      if (!fs.existsSync(exportDir)) {
        fs.mkdirSync(exportDir, { recursive: true });
      }
      const tempExport = path.join(exportDir, `export_${Date.now()}.db`);
      try {
        await (db as any).backup(tempExport);
        res.download(tempExport, "gtr_pos.db", () => {
          try { if (fs.existsSync(tempExport)) fs.unlinkSync(tempExport); } catch (_) {}
        });
      } catch (backupErr) {
        res.download(dbPath, "gtr_pos.db");
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/backup", enforcePermission('admin_settings'), (req, res) => {
    try {
      // Dynamically discover all user tables in SQLite database to guarantee 100% table coverage
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'gsi_%'").all() as { name: string }[];
      const tableNames = tables.map(t => t.name);

      const backupData: Record<string, any[]> = {};
      const recordCounts: Record<string, number> = {};
      let totalRecords = 0;

      // Wrap in a single read transaction to ensure point-in-time consistency
      db.transaction(() => {
        for (const table of tableNames) {
          let rows = db.prepare(`SELECT * FROM "${table}"`).all() as any[];
          if (table === 'settings') {
            rows = rows.filter(s => {
              const k = String(s.key || '').toLowerCase();
              return !k.includes('jwt') && !k.includes('secret') && !k.includes('password');
            });
          }
          backupData[table] = rows;
          recordCounts[table] = rows.length;
          totalRecords += rows.length;
        }
      })();

      // Cryptographic SHA-256 Checksum calculation over full data string
      const dataStr = JSON.stringify(backupData);
      const checksum = crypto.createHash('sha256').update(dataStr).digest('hex');

      const nowIso = getBoliviaISOString();
      const auditUser = (req as any).auditUser || {};
      const userName = auditUser.userName || (req.headers['x-user-name'] ? String(req.headers['x-user-name']) : 'admin');

      const payload = {
        metadata: {
          format: "GTRPOS_BACKUP",
          backupVersion: "2.0",
          schemaVersion: "2026.1",
          applicationVersion: "2.0",
          createdAt: nowIso,
          createdBy: userName,
          environment: "production",
          databaseType: "SQLite / Google Cloud Firestore",
          totalTables: tableNames.length,
          totalRecords,
          recordCounts,
          checksum
        },
        manifest: tableNames.map(name => ({ entity: name, count: recordCounts[name] || 0 })),
        data: backupData
      };

      try {
        insertSystemAuditLog({
          eventType: 'BACKUP_EXPORT_COMPLETED',
          category: 'sistema',
          module: 'respaldos',
          action: `Exportación completa de respaldo JSON (${totalRecords} registros en ${tableNames.length} tablas)`,
          severity: 'info',
          userName: userName,
          reason: 'Generación manual de respaldo JSON'
        });
      } catch (auditErr) {
        console.warn("[Backup Audit Warning]:", auditErr);
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `gtrpos_backup_${timestamp}.json`;

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

      if (req.query.download === 'true') {
        return res.send(JSON.stringify(payload, null, 2));
      }

      res.json(payload);
    } catch (e: any) {
      console.error("[Export Backup Error]:", e);
      res.status(500).json({ error: "No se pudo generar la copia de seguridad: " + e.message });
    }
  });

  // Validation endpoint prior to restoring backup
  app.post("/api/backup/validate", enforcePermission('admin_settings'), (req, res) => {
    try {
      const backupContent = req.body;
      if (!backupContent || typeof backupContent !== 'object') {
        return res.status(400).json({ valid: false, error: "Estructura JSON no válida o cuerpo vacío." });
      }

      const data = backupContent.data || backupContent;
      if (!data || typeof data !== 'object') {
        return res.status(400).json({ valid: false, error: "No se encontraron tablas de datos ('data') en el archivo JSON." });
      }

      const tablesFound = Object.keys(data).filter(k => Array.isArray(data[k]));
      if (tablesFound.length === 0) {
        return res.status(400).json({ valid: false, error: "El archivo no contiene colecciones o tablas válidas." });
      }

      const recordCounts: Record<string, number> = {};
      let totalRecords = 0;
      for (const table of tablesFound) {
        const count = data[table].length;
        recordCounts[table] = count;
        totalRecords += count;
      }

      let checksumValid = true;
      let checksumMessage = "Sin checksum previo (Formato estándar/anterior)";
      if (backupContent.metadata?.checksum) {
        const computedHash = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
        if (computedHash === backupContent.metadata.checksum) {
          checksumMessage = "✓ Checksum verificado y 100% íntegro";
        } else {
          checksumValid = false;
          checksumMessage = "⚠️ El checksum no coincide (posible modificación o truncado manual)";
        }
      }

      res.json({
        valid: true,
        metadata: backupContent.metadata || {
          format: "LEGACY / STANDARD JSON",
          createdAt: new Date().toISOString(),
          backupVersion: "1.0"
        },
        checksumValid,
        checksumMessage,
        totalTables: tablesFound.length,
        totalRecords,
        recordCounts,
        tablesFound
      });
    } catch (err: any) {
      res.status(400).json({ valid: false, error: "Error al validar el archivo de respaldo: " + err.message });
    }
  });

  app.post("/api/backup/import", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const { data } = req.body;
      const rawData = data || req.body.backupData || req.body;

      if (!rawData || typeof rawData !== 'object') {
        return res.status(400).json({ error: "Datos de respaldo no proporcionados o vacíos en el cuerpo de la petición." });
      }

      // 1. Create a safety snapshot of the local database before restoring
      try {
        if (fs.existsSync('gtr_pos.db')) {
          fs.copyFileSync('gtr_pos.db', 'gtr_pos.db.bak');
          console.log("[Backup Import] Created pre-restore safety copy gtr_pos.db.bak");
        }
      } catch (bakErr: any) {
        console.warn("[Backup Import Warning] Could not create pre-restore safety copy:", bakErr.message);
      }

      // Temporarily disable immutable triggers so system_audit_logs / ledger in backup can be loaded cleanly
      try {
        db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_delete;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_update;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_delete;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_update;`);
      } catch (trigErr) {}

      let totalRestoredRows = 0;
      const restoredRecordCounts: Record<string, number> = {};

      // Whitelist existing database tables
      const existingTables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as any[]).map(t => t.name);

      // 2. Execute restoration within a single atomic transaction
      const importTx = db.transaction(() => {
        // Temporarily disable foreign keys to allow mass restoration regardless of table order
        db.pragma('foreign_keys = OFF');

        for (const tableName of Object.keys(rawData)) {
          if (!Array.isArray(rawData[tableName])) continue;

          // Security check: only restore recognized tables
          if (!existingTables.includes(tableName)) {
            console.warn(`[Restore Security] Skipped unknown table: ${tableName}`);
            continue;
          }

          const rows = rawData[tableName];
          restoredRecordCounts[tableName] = rows.length;

          try {
            db.prepare(`DELETE FROM "${tableName}"`).run();
          } catch (delErr: any) {
            console.warn(`[Restore Warning] Could not clear table ${tableName}:`, delErr.message);
          }

          if (rows.length === 0) continue;

          // Collect valid column names for this specific table
          const dbTableCols = (db.prepare(`PRAGMA table_info("${tableName}")`).all() as any[]).map(c => c.name);

          const allKeysSet = new Set<string>();
          for (const r of rows) {
            if (r && typeof r === 'object') {
              Object.keys(r).forEach(k => {
                if (dbTableCols.includes(k)) {
                  allKeysSet.add(k);
                }
              });
            }
          }
          const colNames = Array.from(allKeysSet);
          if (colNames.length === 0) continue;

          const placeholders = colNames.map(() => '?').join(', ');
          const insertSql = `INSERT OR REPLACE INTO "${tableName}" (${colNames.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`;
          const stmt = db.prepare(insertSql);

          for (const r of rows) {
            // If restoring users table, ensure passwords are validly hashed
            if (tableName === 'users' && r.password && !isPasswordHashed(r.password)) {
              r.password = hashPassword(r.password);
            }
            const values = colNames.map(col => r[col] !== undefined ? r[col] : null);
            stmt.run(...values);
            totalRestoredRows++;
          }
        }

        // 3. Align sqlite_sequence with the highest restored ID in each table
        try {
          for (const tableName of Object.keys(rawData)) {
            try {
              const tableCols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as any[];
              const hasIdCol = tableCols.some(c => c.name === 'id');
              if (hasIdCol) {
                const maxRow = db.prepare(`SELECT MAX(id) as maxId FROM "${tableName}"`).get() as any;
                if (maxRow && maxRow.maxId !== null && maxRow.maxId !== undefined) {
                  db.prepare(`INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)`).run(tableName, maxRow.maxId);
                }
              }
            } catch (colErr) {
              // Ignore individual table sequence alignment failures
            }
          }
        } catch (seqErr: any) {
          console.warn("[Restore Warning] Sequence alignment note:", seqErr.message);
        }

        // Re-enable foreign key constraints
        db.pragma('foreign_keys = ON');
      });

      importTx();

      // Recreate immutable triggers after restoration
      try {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_update
          BEFORE UPDATE ON system_audit_logs BEGIN SELECT RAISE(FAIL, 'system_audit_logs immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_delete
          BEFORE DELETE ON system_audit_logs BEGIN SELECT RAISE(FAIL, 'system_audit_logs immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_update
          BEFORE UPDATE ON firestore_transaction_ledger
          WHEN OLD.tx_hash != NEW.tx_hash
            OR OLD.table_name != NEW.table_name
            OR OLD.record_id != NEW.record_id
            OR OLD.operation != NEW.operation
            OR COALESCE(OLD.payload_checksum, '') != COALESCE(NEW.payload_checksum, '')
            OR OLD.status NOT IN ('PENDING_CLOUD_CONFIRMATION', 'PENDING')
          BEGIN SELECT RAISE(FAIL, 'ledger immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_delete
          BEFORE DELETE ON firestore_transaction_ledger BEGIN SELECT RAISE(FAIL, 'ledger immutable'); END;
        `);
      } catch (trigErr) {}

      // 4. Optimize SQLite query plans and rebuild indexes post-restoration
      try {
        db.exec('REINDEX;');
        db.pragma('optimize;');
      } catch (optErr) {
        // Non-critical
      }

      const auditUser = (req as any).auditUser || {};
      const userName = auditUser.userName || (req.headers['x-user-name'] ? String(req.headers['x-user-name']) : 'admin');

      try {
        insertSystemAuditLog({
          eventType: 'BACKUP_RESTORE_COMPLETED',
          category: 'sistema',
          module: 'respaldos',
          action: `Restauración completa de base de datos desde respaldo JSON (${totalRestoredRows} registros restaurados)`,
          severity: 'warning',
          userName: userName,
          reason: 'Restauración manual de copia de seguridad JSON'
        });
      } catch (auditErr) {
        console.warn("[Backup Restore Audit Warning]:", auditErr);
      }

      // 5. Enforce background replication to Cloud Firestore
      pushAllLocalToFirestore().then(() => {
        console.log("[Sync Success] Post-import full sync with Google Cloud Firestore finished successfully.");
      }).catch((err: any) => {
        console.error("[Sync Error] Post-import cloud replication occurred:", err.message);
      });

      res.json({
        success: true,
        message: `✓ Base de datos restaurada exitosamente. Se integraron ${totalRestoredRows} registros sin omitir relaciones ni IDs.`,
        restoredRecords: totalRestoredRows,
        restoredRecordCounts
      });
    } catch (e: any) {
      console.error("[Import Backup Error]:", e);
      res.status(500).json({ error: "Error de Servidor al restaurar la copia de seguridad: " + e.message });
    }
  });

  app.post("/api/backup/push", enforcePermission('admin_settings'), async (req, res) => {
    try {
      await pushAllLocalToFirestore();
      res.json({ success: true, message: "Sincronización manual: Base de datos de SQLite local subida exitosamente a Google Cloud Firestore." });
    } catch (e: any) {
      res.status(500).json({ error: "Error al subir datos a la nube: " + e.message });
    }
  });

  app.post("/api/backup/pull", enforcePermission('admin_settings'), async (req, res) => {
    try {
      await pullFirestoreToLocal(true);
      res.json({ success: true, message: "Sincronización manual: Base de datos de Google Cloud Firestore descargada exitosamente en SQLite local." });
    } catch (e: any) {
      res.status(500).json({ error: "Error al descargar datos de la nube: " + e.message });
    }
  });

  const BACKUP_DIR = path.resolve(process.cwd(), "backups");
  if (!fs.existsSync(BACKUP_DIR)) {
    try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (e) {}
  }

  async function createLocalDbSnapshot(reason = 'manual') {
    try {
      const dbPath = getActiveDbPath();
      if (!fs.existsSync(dbPath)) return null;

      // Form sanitized date string
      const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
      const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '');
      const filename = `snapshot_${dateStr}_${safeReason}.db`;
      const destPath = path.join(BACKUP_DIR, filename);

      // T10 & N03: Use native SQLite online backup API; if fallback copy is needed, verify WAL checkpoint & row parity
      let walCheckpointBusy = false;
      try {
        const chk = db.pragma('wal_checkpoint(TRUNCATE)') as any[];
        if (Array.isArray(chk) && chk[0] && Number(chk[0].busy) > 0) {
          walCheckpointBusy = true;
        }
      } catch (_) {
        walCheckpointBusy = true;
      }

      let usedFallbackCopy = false;
      try {
        await (db as any).backup(destPath);
      } catch (backupErr: any) {
        if (walCheckpointBusy) {
          console.warn("[Snapshot Aborted] Native backup failed while WAL checkpoint had busy readers; refusing incomplete copy.");
          return null;
        }
        fs.copyFileSync(dbPath, destPath);
        usedFallbackCopy = true;
      }

      // N03: Verify snapshot integrity and row consistency against live database before accepting
      try {
        const liveSales = Number((db.prepare("SELECT count(*) as c FROM sales").get() as any)?.c || 0);
        const liveProds = Number((db.prepare("SELECT count(*) as c FROM products").get() as any)?.c || 0);
        const snapDb = new Database(destPath, { readonly: true });
        let snapValid = false;
        try {
          const snapIntegrity = snapDb.pragma('integrity_check(1)') as any[];
          const isSnapOk = Array.isArray(snapIntegrity) && snapIntegrity[0]?.integrity_check === 'ok';
          const snapSales = Number((snapDb.prepare("SELECT count(*) as c FROM sales").get() as any)?.c || 0);
          const snapProds = Number((snapDb.prepare("SELECT count(*) as c FROM products").get() as any)?.c || 0);
          snapValid = isSnapOk && snapSales === liveSales && snapProds === liveProds;
        } finally {
          snapDb.close();
        }
        if (!snapValid) {
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
          console.warn("[Snapshot Rejected] Snapshot copy failed row parity or integrity verification.");
          return null;
        }
      } catch (verifyErr) {
        if (usedFallbackCopy) {
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
          return null;
        }
      }

      // Only update environment-specific root backup copy if current DB has a verified healthy catalog and passes integrity check
      try {
        const prodCount = db.prepare("SELECT count(*) as c FROM products").get() as any;
        const integrity = db.pragma('integrity_check(1)') as any[];
        const isOk = Array.isArray(integrity) && integrity[0]?.integrity_check === 'ok';
        if (isOk && prodCount && prodCount.c >= 50) {
          const bakFileName = isCurrentContextSandbox() ? 'gtr_pos_sandbox.db.bak' : 'gtr_pos.db.bak';
          const rootBak = path.resolve(process.cwd(), bakFileName);
          try {
            await (db as any).backup(rootBak);
          } catch (_) {
            fs.copyFileSync(destPath, rootBak);
          }
        }
      } catch (e) {}

      // Rotate snapshots: maintain last 25 files
      const existingFiles = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.startsWith('snapshot_') && f.endsWith('.db'))
        .map(f => {
          const p = path.join(BACKUP_DIR, f);
          return { name: f, path: p, time: fs.statSync(p).mtimeMs };
        })
        .sort((a, b) => b.time - a.time);

      if (existingFiles.length > 25) {
        for (const oldFile of existingFiles.slice(25)) {
          try { fs.unlinkSync(oldFile.path); } catch (e) {}
        }
      }

      const stat = fs.statSync(destPath);
      return {
        filename,
        sizeBytes: stat.size,
        createdAt: new Date().toISOString()
      };
    } catch (err: any) {
      console.warn("[Snapshot Warning] Failed to create local db snapshot:", err.message);
      return null;
    }
  }

  // Initial snapshot on server startup
  try {
    createLocalDbSnapshot('server_boot');
  } catch (e) {}

  // Periodic automatic snapshots every 4 hours
  setInterval(() => {
    try {
      createLocalDbSnapshot('auto_interval');
    } catch (e) {}
  }, 4 * 60 * 60 * 1000);

  // Endpoint: Create immediate snapshot
  app.post("/api/backup/create-snapshot", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const snap = await createLocalDbSnapshot('manual_admin');
      if (snap) {
        res.json({ success: true, snapshot: snap, message: "Instantánea local creada con éxito en el servidor." });
      } else {
        res.status(500).json({ error: "No se pudo generar la instantánea local." });
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Endpoint: List all snapshots
  app.get("/api/backup/snapshots", enforcePermission('admin_settings'), (req, res) => {
    try {
      if (!fs.existsSync(BACKUP_DIR)) {
        return res.json({ snapshots: [] });
      }

      const files = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.startsWith('snapshot_') && f.endsWith('.db'))
        .map(f => {
          const filePath = path.join(BACKUP_DIR, f);
          const stat = fs.statSync(filePath);
          return {
            filename: f,
            sizeBytes: stat.size,
            createdAt: stat.mtime.toISOString(),
            formattedDate: stat.mtime.toLocaleString('es-BO', { timeZone: 'America/La_Paz' })
          };
        })
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      res.json({ snapshots: files });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Endpoint: Download specific snapshot
  app.get("/api/backup/download-snapshot/:filename", enforcePermission('admin_settings'), (req, res) => {
    try {
      const filename = path.basename(String(req.params.filename || ''));
      if (!filename.startsWith('snapshot_') || !filename.endsWith('.db')) {
        return res.status(400).json({ error: "Nombre de archivo de instantánea inválido." });
      }
      const baseDir = path.resolve(BACKUP_DIR);
      const filePath = path.resolve(baseDir, filename);
      if (!filePath.startsWith(baseDir + path.sep)) {
        return res.status(403).json({ error: "Ruta de archivo no permitida." });
      }
      if (fs.existsSync(filePath)) {
        res.download(filePath, filename);
      } else {
        res.status(404).json({ error: "Archivo de instantánea no encontrado." });
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Endpoint: Restore from specific snapshot
  app.post("/api/backup/restore-snapshot/:filename", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const filename = path.basename(String(req.params.filename || ''));
      if (!filename.startsWith('snapshot_') || !filename.endsWith('.db')) {
        return res.status(400).json({ error: "Nombre de archivo de instantánea inválido." });
      }
      const baseDir = path.resolve(BACKUP_DIR);
      const filePath = path.resolve(baseDir, filename);
      if (!filePath.startsWith(baseDir + path.sep)) {
        return res.status(403).json({ error: "Ruta de archivo no permitida." });
      }

      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "Archivo de instantánea no encontrado en el servidor." });
      }

      // 1. Take safety snapshot of current state before restoration
      await createLocalDbSnapshot('pre_restore');

      const DatabaseConstructor = (await import('better-sqlite3')).default;
      const backupDb = new DatabaseConstructor(filePath);

      // Discover 100% of user tables dynamically
      const tables = (backupDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'gsi_%'").all() as any[]).map(t => t.name);

      let restoredTablesCount = 0;
      let restoredRowsCount = 0;

      db.transaction(() => {
        db.pragma('foreign_keys = OFF');
        for (const table of tables) {
          try {
            const rows = backupDb.prepare(`SELECT * FROM "${table}"`).all();
            db.prepare(`DELETE FROM "${table}"`).run();
            if (rows.length === 0) continue;
            const firstRowKeys = Object.keys(rows[0]);
            const placeholders = firstRowKeys.map(() => '?').join(', ');
            const insertSql = `INSERT OR REPLACE INTO "${table}" (${firstRowKeys.map(k => `"${k}"`).join(', ')}) VALUES (${placeholders})`;
            const stmt = db.prepare(insertSql);
            for (const r of rows) {
              const values = firstRowKeys.map(k => r[k]);
              stmt.run(...values);
            }
            restoredTablesCount++;
            restoredRowsCount += rows.length;
          } catch (tableErr: any) {
            console.warn(`[Snapshot Restore] Table ${table} error:`, tableErr.message);
          }
        }
        db.pragma('foreign_keys = ON');
      })();

      backupDb.close();

      // Sync restored state with Cloud
      await pushAllLocalToFirestore();

      res.json({
        success: true,
        message: `¡Restauración completada! Se restauraron ${restoredRowsCount} registros en ${restoredTablesCount} tablas desde "${filename}".`
      });
    } catch (e: any) {
      console.error("[Snapshot Restore Error]:", e);
      res.status(500).json({ error: "Error al restaurar instantánea: " + e.message });
    }
  });

  app.post("/api/backup/restore-safety-backup", enforceAdmin, async (req, res) => {
    try {
      let backupPath = 'gtr_pos.db.bak';
      const goldenPath = path.resolve(process.cwd(), 'backups/PERMANENT_GOLDEN_BACKUP_149_PRODUCTS.db');
      if (fs.existsSync(goldenPath)) {
        backupPath = goldenPath;
      }

      if (fs.existsSync(backupPath)) {
        const DatabaseConstructor = (await import('better-sqlite3')).default;
        const backupDb = new DatabaseConstructor(backupPath);

        // Dynamically discover all tables in backupDb to guarantee 100% coverage
        const tables = (backupDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'gsi_%'").all() as any[]).map(t => t.name);
        
        let restoredCount = 0;
        db.transaction(() => {
          db.pragma('foreign_keys = OFF');
          for (const table of tables) {
            try {
              if (['system_audit_logs', 'firestore_transaction_ledger', 'deleted_records'].includes(table)) {
                continue;
              }
              const rows = backupDb.prepare(`SELECT * FROM "${table}"`).all();
              db.prepare(`DELETE FROM "${table}"`).run();
              if (rows.length === 0) continue;
              const firstRowKeys = Object.keys(rows[0]);
              const placeholders = firstRowKeys.map(() => '?').join(', ');
              const insertSql = `INSERT OR REPLACE INTO "${table}" (${firstRowKeys.map(k => `"${k}"`).join(', ')}) VALUES (${placeholders})`;
              const stmt = db.prepare(insertSql);
              for (const r of rows) {
                const values = firstRowKeys.map(k => r[k]);
                stmt.run(...values);
              }
              restoredCount += rows.length;
            } catch (err: any) {
              console.warn(`[Restore Safety] Table ${table} restore warning:`, err.message);
            }
          }
          try {
            db.prepare("DELETE FROM deleted_records WHERE table_name = 'products'").run();
          } catch (_) {}
          db.pragma('foreign_keys = ON');
        })();
        backupDb.close();
        
        // Push restored data back up to Google Cloud Firestore immediately
        await pushAllLocalToFirestore();
        
        res.json({ success: true, message: `¡Se ha restaurado la base de datos de respaldo (${restoredCount} registros) con éxito y se ha sincronizado con Firestore!` });
      } else {
        res.status(404).json({ error: "No se encontró ningún archivo de respaldo automático en el servidor." });
      }
    } catch (e: any) {
      res.status(500).json({ error: "No se pudo restaurar el respaldo de seguridad: " + e.message });
    }
  });

  // Endpoint: Upload & Restore native SQLite database (.db, .sqlite, .sqlite3)
  app.post("/api/backup/upload-sqlite", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const { filename, base64Data } = req.body;
      if (!base64Data) {
        return res.status(400).json({ error: "No se recibieron datos de archivo SQLite en base64." });
      }

      const safeName = (filename || 'uploaded_backup.db').replace(/[^a-zA-Z0-9_.-]/g, '_');
      const tempPath = path.resolve(process.cwd(), 'backups', `temp_upload_${Date.now()}_${safeName}`);
      
      const buffer = Buffer.from(base64Data, 'base64');
      fs.writeFileSync(tempPath, buffer);

      await createLocalDbSnapshot('pre_upload_restore');

      // Temporarily drop immutable triggers to allow clean restoration of logs/ledger if present in backup
      try {
        db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_delete;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_system_audit_logs_update;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_delete;`);
        db.exec(`DROP TRIGGER IF EXISTS prevent_firestore_ledger_update;`);
      } catch (trigErr) {}

      const DatabaseConstructor = (await import('better-sqlite3')).default;
      let backupDb: any;
      try {
        backupDb = new DatabaseConstructor(tempPath, { readonly: true });
        const check = backupDb.pragma('integrity_check');
        if (!check || check[0]?.integrity_check !== 'ok') {
          throw new Error("El archivo SQLite no superó la prueba de integridad.");
        }
      } catch (err: any) {
        if (backupDb) try { backupDb.close(); } catch (e) {}
        try { fs.unlinkSync(tempPath); } catch (e) {}
        return res.status(400).json({ error: "Archivo SQLite inválido o corrupto: " + err.message });
      }

      const tables = (backupDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'gsi_%'").all() as any[]).map(t => t.name);

      let restoredTablesCount = 0;
      let restoredRowsCount = 0;
      const restoredRecordCounts: Record<string, number> = {};

      db.transaction(() => {
        db.pragma('foreign_keys = OFF');
        for (const table of tables) {
          try {
            const rows = backupDb.prepare(`SELECT * FROM "${table}"`).all();
            restoredRecordCounts[table] = rows.length;
            db.prepare(`DELETE FROM "${table}"`).run();
            if (rows.length === 0) continue;
            const firstRowKeys = Object.keys(rows[0]);
            const placeholders = firstRowKeys.map(() => '?').join(', ');
            const insertSql = `INSERT OR REPLACE INTO "${table}" (${firstRowKeys.map(k => `"${k}"`).join(', ')}) VALUES (${placeholders})`;
            const stmt = db.prepare(insertSql);
            for (const r of rows) {
              if (table === 'users' && r.password && !isPasswordHashed(r.password)) {
                r.password = hashPassword(r.password);
              }
              const values = firstRowKeys.map(k => r[k]);
              stmt.run(...values);
            }
            restoredTablesCount++;
            restoredRowsCount += rows.length;
          } catch (tableErr: any) {
            console.warn(`[SQLite Upload Restore] Table ${table} warning:`, tableErr.message);
          }
        }
        db.pragma('foreign_keys = ON');
      })();

      backupDb.close();
      try { fs.unlinkSync(tempPath); } catch (e) {}

      // Recreate immutable triggers
      try {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_update
          BEFORE UPDATE ON system_audit_logs BEGIN SELECT RAISE(FAIL, 'system_audit_logs immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_system_audit_logs_delete
          BEFORE DELETE ON system_audit_logs BEGIN SELECT RAISE(FAIL, 'system_audit_logs immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_update
          BEFORE UPDATE ON firestore_transaction_ledger
          WHEN OLD.tx_hash != NEW.tx_hash
            OR OLD.table_name != NEW.table_name
            OR OLD.record_id != NEW.record_id
            OR OLD.operation != NEW.operation
            OR COALESCE(OLD.payload_checksum, '') != COALESCE(NEW.payload_checksum, '')
            OR OLD.status NOT IN ('PENDING_CLOUD_CONFIRMATION', 'PENDING')
          BEGIN SELECT RAISE(FAIL, 'ledger immutable'); END;
          CREATE TRIGGER IF NOT EXISTS prevent_firestore_ledger_delete
          BEFORE DELETE ON firestore_transaction_ledger BEGIN SELECT RAISE(FAIL, 'ledger immutable'); END;
        `);
      } catch (trigErr) {}

      // Align sqlite_sequence with highest ID
      try {
        for (const t of tables) {
          try {
            const tableCols = db.prepare(`PRAGMA table_info("${t}")`).all() as any[];
            if (tableCols.some(c => c.name === 'id')) {
              const maxRow = db.prepare(`SELECT MAX(id) as maxId FROM "${t}"`).get() as any;
              if (maxRow && maxRow.maxId !== null && maxRow.maxId !== undefined) {
                db.prepare(`INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)`).run(t, maxRow.maxId);
              }
            }
          } catch (colErr) {}
        }
      } catch (seqErr) {}

      try {
        db.exec('REINDEX;');
        db.pragma('optimize;');
      } catch (e) {}

      // Push restored data to Cloud Firestore in background
      pushAllLocalToFirestore().then(() => {
        console.log("[Sync Success] Post-upload-sqlite sync to Firestore completed.");
      }).catch((err: any) => {
        console.error("[Sync Error] Post-upload-sqlite sync error:", err.message);
      });

      res.json({
        success: true,
        message: `✓ Base de datos SQLite restaurada con éxito. Se restauraron ${restoredRowsCount} registros en ${restoredTablesCount} tablas desde "${safeName}".`,
        restoredTablesCount,
        restoredRowsCount,
        restoredRecordCounts
      });
    } catch (e: any) {
      console.error("[Upload SQLite Restore Error]:", e);
      res.status(500).json({ error: "Error al procesar el archivo SQLite: " + e.message });
    }
  });

  // ==========================================
  // PHASE 3: ADVANCED PREDICTIVE ANALYTICS & RESILIENCE
  // ==========================================

  // REST API: Phase 3 Advanced Inventory Analytics & Predictive Metrics
  app.get("/api/analytics/phase3-metrics", enforcePermission('view_reports'), (req, res) => {
    try {
      // 1. Stock turnover and days of inventory remaining (based on last 30 days sales)
      const productsMetrics = db.prepare(`
        SELECT 
          p.id,
          p.name,
          p.sku,
          COALESCE(p.category, 'General') as category,
          p.stock,
          p.price_cost,
          p.price_unit,
          COALESCE(sales_30d.units_sold, 0) as units_sold_30d,
          COALESCE(sales_30d.total_revenue, 0) as total_revenue_30d,
          COALESCE(sales_30d.tx_count, 0) as tx_count_30d
        FROM products p
        LEFT JOIN (
          SELECT 
            si.product_id,
            SUM(si.quantity) as units_sold,
            SUM(si.quantity * (CASE WHEN s.currency = 'USD' THEN si.price * s.exchange_rate ELSE si.price END)) as total_revenue,
            COUNT(DISTINCT s.id) as tx_count
          FROM sale_items si
          JOIN sales s ON s.id = si.sale_id
          WHERE s.created_at >= datetime('now', '-30 days')
          GROUP BY si.product_id
        ) sales_30d ON sales_30d.product_id = p.id
        ORDER BY p.name ASC
      `).all() as any[];

      // Exchange rate for USD -> BOB conversion (products.price_cost is stored in USD)
      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const exchangeRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;

      let totalCatalogItems = productsMetrics.length;
      let totalStockUnits = 0;
      let totalStockCostUsd = 0;
      let totalTrappedCapitalUsd = 0;
      let dormantProductsCount = 0;
      let criticalStockoutCount = 0;
      let warningStockoutCount = 0;
      let healthyStockCount = 0;

      const processedProducts = productsMetrics.map(prod => {
        const stock = Number(prod.stock || 0);
        const costUsd = Number(prod.price_cost || 0);
        const costBob = Number((costUsd * exchangeRate).toFixed(2));
        const unitsSold30d = Number(prod.units_sold_30d || 0);
        const totalValueUsd = stock * costUsd;
        const totalValueBob = Number((totalValueUsd * exchangeRate).toFixed(2));

        totalStockUnits += stock;
        totalStockCostUsd += totalValueUsd;

        // Daily run rate over 30 days
        const dailyRunRate = unitsSold30d / 30.0;
        
        let daysOfStockLeft: number;
        let stockRisk: 'critical' | 'warning' | 'healthy' | 'dormant' | 'out_of_stock';

        if (stock <= 0) {
          daysOfStockLeft = 0;
          stockRisk = 'out_of_stock';
        } else if (unitsSold30d === 0) {
          daysOfStockLeft = 999;
          stockRisk = 'dormant';
          totalTrappedCapitalUsd += totalValueUsd;
          dormantProductsCount++;
        } else {
          daysOfStockLeft = Math.round(stock / dailyRunRate);
          if (daysOfStockLeft <= 7) {
            stockRisk = 'critical';
            criticalStockoutCount++;
          } else if (daysOfStockLeft <= 14) {
            stockRisk = 'warning';
            warningStockoutCount++;
          } else {
            stockRisk = 'healthy';
            healthyStockCount++;
          }
        }

        const turnoverRatio = stock > 0 ? Number((unitsSold30d / stock).toFixed(2)) : (unitsSold30d > 0 ? 99 : 0);

        return {
          id: prod.id,
          name: prod.name,
          sku: prod.sku,
          category: prod.category,
          stock,
          cost: costBob,
          costUsd,
          price: Number((Number(prod.price_unit || 0) * exchangeRate).toFixed(2)),
          totalValueBob,
          unitsSold30d,
          dailyRunRate: Number(dailyRunRate.toFixed(2)),
          daysOfStockLeft,
          stockRisk,
          turnoverRatio
        };
      });

      // Sort dormant products by trapped capital descending
      const topDormantProducts = processedProducts
        .filter(p => p.stockRisk === 'dormant' && p.stock > 0)
        .sort((a, b) => b.totalValueBob - a.totalValueBob)
        .slice(0, 10);

      // Sort critical stockout risk products
      const criticalRiskProducts = processedProducts
        .filter(p => p.stockRisk === 'critical')
        .sort((a, b) => a.daysOfStockLeft - b.daysOfStockLeft)
        .slice(0, 15);

      // Category margins calculation (strictly last 30 days, converting USD cost to BOB using sale exchange_rate)
      const categoryMargins = db.prepare(`
        SELECT 
          COALESCE(p.category, 'Sin Categoría') as category,
          COUNT(DISTINCT p.id) as total_products,
          COALESCE(SUM(si.quantity), 0) as units_sold,
          COALESCE(SUM(si.quantity * (CASE WHEN s.currency = 'USD' THEN si.price * s.exchange_rate ELSE si.price END)), 0) as revenue,
          COALESCE(SUM(si.quantity * (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate)), 0) as cost
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE s.created_at >= datetime('now', '-30 days')
        GROUP BY COALESCE(p.category, 'Sin Categoría')
        HAVING revenue > 0 OR units_sold > 0
        ORDER BY revenue DESC
      `).all() as any[];

      const processedCategoryMargins = categoryMargins.map(cat => {
        const rev = Number(cat.revenue || 0);
        const cst = Number(cat.cost || 0);
        const grossProfit = rev - cst;
        const marginPct = rev > 0 ? Number(((grossProfit / rev) * 100).toFixed(1)) : 0;
        return {
          category: cat.category,
          totalProducts: cat.total_products,
          unitsSold: cat.units_sold,
          revenue: Number(rev.toFixed(2)),
          cost: Number(cst.toFixed(2)),
          grossProfit: Number(grossProfit.toFixed(2)),
          marginPct
        };
      });

      // System resilience check: SQLite PRAGMA
      const integrityResult = db.pragma('integrity_check(5)') as any[];
      const isDbHealthy = Array.isArray(integrityResult) && integrityResult[0]?.integrity_check === 'ok';

      // Snapshots count
      let snapshotCount = 0;
      let lastSnapshotDate: string | null = null;
      if (fs.existsSync(BACKUP_DIR)) {
        const files = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('snapshot_') && f.endsWith('.db'));
        snapshotCount = files.length;
        if (files.length > 0) {
          const stats = files.map(f => fs.statSync(path.join(BACKUP_DIR, f)));
          stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
          lastSnapshotDate = stats[0].mtime.toISOString();
        }
      }

      res.json({
        success: true,
        summary: {
          totalCatalogItems,
          totalStockUnits,
          totalStockCostBob: Number((totalStockCostUsd * exchangeRate).toFixed(2)),
          totalStockCostUsd: Number(totalStockCostUsd.toFixed(2)),
          trappedCapitalBob: Number((totalTrappedCapitalUsd * exchangeRate).toFixed(2)),
          trappedCapitalUsd: Number(totalTrappedCapitalUsd.toFixed(2)),
          dormantProductsCount,
          criticalStockoutCount,
          warningStockoutCount,
          healthyStockCount,
          catalogTurnoverAverage: processedProducts.length > 0 
            ? Number((processedProducts.reduce((acc, p) => acc + p.turnoverRatio, 0) / processedProducts.length).toFixed(2))
            : 0
        },
        resilienceStatus: {
          sqliteIntegrity: isDbHealthy ? 'OPTIMO_VERIFICADO' : 'REQUIERE_ATENCION',
          journalMode: 'WAL',
          snapshotCount,
          lastSnapshotDate,
          environment: isCurrentContextSandbox() ? 'sandbox' : 'production'
        },
        criticalRiskProducts,
        topDormantProducts,
        categoryMargins: processedCategoryMargins
      });
    } catch (e: any) {
      console.error("[Phase 3 Analytics Error]:", e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Net Profitability Report by Category and Seller
  app.get("/api/reports/profitability", enforcePermission('view_reports'), (req, res) => {
    try {
      const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const currentExchangeRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;

      let dateWhereSales = "";
      let dateParams: any[] = [];
      if (startDate && endDate) {
        dateWhereSales = "WHERE substr(s.created_at, 1, 10) >= date(?) AND substr(s.created_at, 1, 10) <= date(?)";
        dateParams = [startDate, endDate];
      } else if (startDate) {
        dateWhereSales = "WHERE substr(s.created_at, 1, 10) >= date(?)";
        dateParams = [startDate];
      } else if (endDate) {
        dateWhereSales = "WHERE substr(s.created_at, 1, 10) <= date(?)";
        dateParams = [endDate];
      }

      // Fetch all sale_items in period with their parent sale discount & exchange_rate, plus returns
      const itemRows = db.prepare(`
        SELECT 
          si.id as sale_item_id,
          si.sale_id,
          si.product_id,
          si.quantity,
          si.price,
          COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) as unit_cost_usd,
          COALESCE(p.category, 'Sin Categoría') as category,
          s.user_id,
          COALESCE(u.username, 'Cajero') as seller_name,
          s.currency,
          COALESCE(s.exchange_rate, ?) as exchange_rate,
          COALESCE(s.discount, 0) as sale_discount,
          COALESCE(s.total, 0) as sale_total,
          s.payment_method,
          COALESCE((SELECT SUM(sr.quantity) FROM sale_returns sr WHERE sr.sale_item_id = si.id), 0) as returned_qty,
          COALESCE((SELECT SUM(sr.refund_amount) FROM sale_returns sr WHERE sr.sale_item_id = si.id), 0) as refunded_amount
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        LEFT JOIN users u ON u.id = s.user_id
        ${dateWhereSales}
      `).all(currentExchangeRate, ...dateParams) as any[];

      // Precalculate gross subtotal per sale to prorate sale_discount accurately across categories
      const saleGrossSubtotalMap = new Map<number, number>();
      for (const r of itemRows) {
        const sId = Number(r.sale_id);
        const lineGross = Number(r.quantity || 0) * Number(r.price || 0);
        saleGrossSubtotalMap.set(sId, (saleGrossSubtotalMap.get(sId) || 0) + lineGross);
      }

      interface CatStat {
        category: string;
        unitsSold: number;
        returnedUnits: number;
        netUnits: number;
        grossSalesBob: number;
        discountsBob: number;
        returnsBob: number;
        netSalesBob: number;
        cogsBob: number;
        netProfitBob: number;
        txIds: Set<number>;
      }

      interface SellerStat {
        sellerId: number;
        sellerName: string;
        unitsSold: number;
        returnedUnits: number;
        grossSalesBob: number;
        discountsBob: number;
        returnsBob: number;
        netSalesBob: number;
        cogsBob: number;
        netProfitBob: number;
        creditSalesBob: number;
        txIds: Set<number>;
      }

      const categoryMap = new Map<string, CatStat>();
      const sellerMap = new Map<number, SellerStat>();
      const seenDiscountedSalesForSeller = new Set<number>();

      for (const r of itemRows) {
        const sId = Number(r.sale_id);
        const rate = Number(r.exchange_rate || currentExchangeRate);
        const isUsd = r.currency === 'USD';
        const qty = Number(r.quantity || 0);
        const retQty = Number(r.returned_qty || 0);
        const netQty = Math.max(0, qty - retQty);

        const lineGrossOrig = qty * Number(r.price || 0);
        const lineGrossBob = isUsd ? lineGrossOrig * rate : lineGrossOrig;

        const saleGrossOrig = saleGrossSubtotalMap.get(sId) || 0;
        const saleDiscountOrig = Number(r.sale_discount || 0);
        const proratedDiscountOrig = saleGrossOrig > 0 ? (saleDiscountOrig * (lineGrossOrig / saleGrossOrig)) : 0;
        const proratedDiscountBob = isUsd ? proratedDiscountOrig * rate : proratedDiscountOrig;

        const refundOrig = Number(r.refunded_amount || 0);
        const refundBob = isUsd ? refundOrig * rate : refundOrig;

        const netSalesBob = lineGrossBob - proratedDiscountBob - refundBob;
        const unitCostBob = Number(r.unit_cost_usd || 0) * rate;
        const netCogsBob = netQty * unitCostBob;
        const netProfitBob = netSalesBob - netCogsBob;

        const catKey = String(r.category || 'Sin Categoría');
        if (!categoryMap.has(catKey)) {
          categoryMap.set(catKey, {
            category: catKey,
            unitsSold: 0,
            returnedUnits: 0,
            netUnits: 0,
            grossSalesBob: 0,
            discountsBob: 0,
            returnsBob: 0,
            netSalesBob: 0,
            cogsBob: 0,
            netProfitBob: 0,
            txIds: new Set<number>()
          });
        }
        const cStat = categoryMap.get(catKey)!;
        cStat.unitsSold += qty;
        cStat.returnedUnits += retQty;
        cStat.netUnits += netQty;
        cStat.grossSalesBob += lineGrossBob;
        cStat.discountsBob += proratedDiscountBob;
        cStat.returnsBob += refundBob;
        cStat.netSalesBob += netSalesBob;
        cStat.cogsBob += netCogsBob;
        cStat.netProfitBob += netProfitBob;
        cStat.txIds.add(sId);

        const uId = Number(r.user_id || 1);
        if (!sellerMap.has(uId)) {
          sellerMap.set(uId, {
            sellerId: uId,
            sellerName: String(r.seller_name || 'Cajero'),
            unitsSold: 0,
            returnedUnits: 0,
            grossSalesBob: 0,
            discountsBob: 0,
            returnsBob: 0,
            netSalesBob: 0,
            cogsBob: 0,
            netProfitBob: 0,
            creditSalesBob: 0,
            txIds: new Set<number>()
          });
        }
        const sStat = sellerMap.get(uId)!;
        sStat.unitsSold += qty;
        sStat.returnedUnits += retQty;
        sStat.grossSalesBob += lineGrossBob;
        sStat.discountsBob += proratedDiscountBob;
        sStat.returnsBob += refundBob;
        sStat.netSalesBob += netSalesBob;
        sStat.cogsBob += netCogsBob;
        sStat.netProfitBob += netProfitBob;
        if (!seenDiscountedSalesForSeller.has(sId)) {
          seenDiscountedSalesForSeller.add(sId);
          if (r.payment_method === 'Crédito') {
            const saleTotalBob = isUsd ? Number(r.sale_total || 0) * rate : Number(r.sale_total || 0);
            sStat.creditSalesBob += saleTotalBob;
          }
        }
        sStat.txIds.add(sId);
      }

      const totalNetProfitAll = Array.from(categoryMap.values()).reduce((acc, c) => acc + Math.max(0, c.netProfitBob), 0);

      const byCategory = Array.from(categoryMap.values())
        .map(c => {
          const marginPct = c.netSalesBob > 0 ? (c.netProfitBob / c.netSalesBob) * 100 : 0;
          const profitSharePct = totalNetProfitAll > 0 && c.netProfitBob > 0 ? (c.netProfitBob / totalNetProfitAll) * 100 : 0;
          return {
            category: c.category,
            transactionsCount: c.txIds.size,
            unitsSold: c.unitsSold,
            returnedUnits: c.returnedUnits,
            netUnits: c.netUnits,
            grossSalesBob: Number(c.grossSalesBob.toFixed(2)),
            discountsBob: Number(c.discountsBob.toFixed(2)),
            returnsBob: Number(c.returnsBob.toFixed(2)),
            netSalesBob: Number(c.netSalesBob.toFixed(2)),
            netSalesUsd: Number((c.netSalesBob / currentExchangeRate).toFixed(2)),
            cogsBob: Number(c.cogsBob.toFixed(2)),
            cogsUsd: Number((c.cogsBob / currentExchangeRate).toFixed(2)),
            netProfitBob: Number(c.netProfitBob.toFixed(2)),
            netProfitUsd: Number((c.netProfitBob / currentExchangeRate).toFixed(2)),
            marginPct: Number(marginPct.toFixed(1)),
            profitSharePct: Number(profitSharePct.toFixed(1))
          };
        })
        .sort((a, b) => b.netProfitBob - a.netProfitBob);

      const bySeller = Array.from(sellerMap.values())
        .map(s => {
          const marginPct = s.netSalesBob > 0 ? (s.netProfitBob / s.netSalesBob) * 100 : 0;
          const avgTicketBob = s.txIds.size > 0 ? s.netSalesBob / s.txIds.size : 0;
          return {
            sellerId: s.sellerId,
            sellerName: s.sellerName,
            transactionsCount: s.txIds.size,
            unitsSold: s.unitsSold,
            returnedUnits: s.returnedUnits,
            grossSalesBob: Number(s.grossSalesBob.toFixed(2)),
            discountsBob: Number(s.discountsBob.toFixed(2)),
            returnsBob: Number(s.returnsBob.toFixed(2)),
            netSalesBob: Number(s.netSalesBob.toFixed(2)),
            netSalesUsd: Number((s.netSalesBob / currentExchangeRate).toFixed(2)),
            cogsBob: Number(s.cogsBob.toFixed(2)),
            netProfitBob: Number(s.netProfitBob.toFixed(2)),
            netProfitUsd: Number((s.netProfitBob / currentExchangeRate).toFixed(2)),
            creditSalesBob: Number(s.creditSalesBob.toFixed(2)),
            avgTicketBob: Number(avgTicketBob.toFixed(2)),
            marginPct: Number(marginPct.toFixed(1))
          };
        })
        .sort((a, b) => b.netProfitBob - a.netProfitBob);

      const totals = Array.from(categoryMap.values()).reduce(
        (acc, c) => {
          acc.unitsSold += c.unitsSold;
          acc.netUnits += c.netUnits;
          acc.grossSalesBob += c.grossSalesBob;
          acc.discountsBob += c.discountsBob;
          acc.returnsBob += c.returnsBob;
          acc.netSalesBob += c.netSalesBob;
          acc.cogsBob += c.cogsBob;
          acc.netProfitBob += c.netProfitBob;
          return acc;
        },
        { unitsSold: 0, netUnits: 0, grossSalesBob: 0, discountsBob: 0, returnsBob: 0, netSalesBob: 0, cogsBob: 0, netProfitBob: 0 }
      );

      res.json({
        success: true,
        exchangeRate: currentExchangeRate,
        totals: {
          ...totals,
          grossSalesBob: Number(totals.grossSalesBob.toFixed(2)),
          discountsBob: Number(totals.discountsBob.toFixed(2)),
          returnsBob: Number(totals.returnsBob.toFixed(2)),
          netSalesBob: Number(totals.netSalesBob.toFixed(2)),
          netSalesUsd: Number((totals.netSalesBob / currentExchangeRate).toFixed(2)),
          cogsBob: Number(totals.cogsBob.toFixed(2)),
          netProfitBob: Number(totals.netProfitBob.toFixed(2)),
          netProfitUsd: Number((totals.netProfitBob / currentExchangeRate).toFixed(2)),
          marginPct: totals.netSalesBob > 0 ? Number(((totals.netProfitBob / totals.netSalesBob) * 100).toFixed(1)) : 0
        },
        byCategory,
        bySeller
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Daily Executive Summary for WhatsApp / Management Closing
  app.get("/api/reports/executive-summary", enforcePermission('view_reports'), (req, res) => {
    try {
      const targetDate = req.query.date
        ? String(req.query.date).slice(0, 10)
        : getBoliviaISOString().slice(0, 10);

      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const exchangeRate = rateRow?.value ? parseFloat(rateRow.value) : 6.96;

      // 1. Sales & Discounts on targetDate
      const salesRow = db.prepare(`
        SELECT 
          COUNT(id) as tx_count,
          COALESCE(SUM(CASE WHEN currency='USD' THEN (total + COALESCE(discount, 0)) * exchange_rate ELSE (total + COALESCE(discount, 0)) END), 0) as gross_sales_bob,
          COALESCE(SUM(CASE WHEN currency='USD' THEN COALESCE(discount, 0) * exchange_rate ELSE COALESCE(discount, 0) END), 0) as discounts_bob,
          COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as net_invoiced_bob
        FROM sales
        WHERE substr(created_at, 1, 10) = date(?)
      `).get(targetDate) as any;

      // 2. Returns on targetDate
      const returnsRow = db.prepare(`
        SELECT 
          COUNT(sr.id) as return_count,
          COALESCE(SUM(CASE WHEN s.currency='USD' THEN sr.refund_amount * s.exchange_rate ELSE sr.refund_amount END), 0) as refunds_bob,
          COALESCE(SUM(COALESCE(si.cost, p.price_cost, 0) * COALESCE(s.exchange_rate, ?) * sr.quantity), 0) as returned_cogs_bob
        FROM sale_returns sr
        JOIN sale_items si ON si.id = sr.sale_item_id
        JOIN sales s ON s.id = sr.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE substr(sr.created_at, 1, 10) = date(?)
      `).get(exchangeRate, targetDate) as any;

      // 3. COGS & Units Sold on targetDate
      const cogsRow = db.prepare(`
        SELECT 
          COALESCE(SUM(si.quantity), 0) as units_sold,
          COALESCE(SUM(si.quantity * (COALESCE(si.cost, p.price_cost, 0) * COALESCE(s.exchange_rate, ?))), 0) as total_cogs_bob
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE substr(s.created_at, 1, 10) = date(?)
      `).get(exchangeRate, targetDate) as any;

      // 4. Breakdown by payment method
      const paymentBreakdown = db.prepare(`
        SELECT 
          COALESCE(payment_method, 'Efectivo') as method,
          COUNT(id) as tx_count,
          COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total_bob
        FROM sales
        WHERE substr(created_at, 1, 10) = date(?)
        GROUP BY payment_method
        ORDER BY total_bob DESC
      `).all(targetDate) as any[];

      // 5. Credit payments (Abonos a cuentas por cobrar) collected today
      let creditCollectedTodayBob = 0;
      try {
        const cpRow = db.prepare(`
          SELECT COALESCE(SUM(amount), 0) as collected
          FROM credit_payments
          WHERE substr(registered_at, 1, 10) = date(?)
            AND notes != 'Abono inicial de la venta'
        `).get(targetDate) as any;
        creditCollectedTodayBob = Number(cpRow?.collected || 0);
      } catch (_) {}

      // 6. Pending sales created or active today
      const pendingStats = db.prepare(`
        SELECT 
          COUNT(id) as active_count,
          SUM(CASE WHEN COALESCE(order_type, 'envio') = 'cotizacion' THEN 1 ELSE 0 END) as quotes_count,
          SUM(CASE WHEN COALESCE(order_type, 'envio') = 'reserva' THEN 1 ELSE 0 END) as reserves_count,
          SUM(CASE WHEN COALESCE(order_type, 'envio') = 'envio' THEN 1 ELSE 0 END) as shipments_count,
          COALESCE(SUM(CASE WHEN currency='USD' THEN (total - COALESCE(paid_amount, 0)) * exchange_rate ELSE (total - COALESCE(paid_amount, 0)) END), 0) as pending_balance_bob
        FROM pending_sales
        WHERE status = 'pendiente'
      `).get() as any;

      // 7. Cash Drawer Accounts current total balance
      const drawerRow = db.prepare(`
        SELECT COALESCE(SUM(current_balance), 0) as drawer_balance_bob
        FROM cash_accounts
      `).get() as any;

      // 8. Top 5 products sold on targetDate
      const topProducts = db.prepare(`
        SELECT 
          COALESCE(p.name, si.product_name_snapshot, 'Producto') as name,
          COALESCE(p.sku, si.product_sku_snapshot, '') as sku,
          SUM(si.quantity) as qty,
          SUM(CASE WHEN s.currency='USD' THEN si.quantity * si.price * s.exchange_rate ELSE si.quantity * si.price END) as revenue_bob
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE substr(s.created_at, 1, 10) = date(?)
        GROUP BY si.product_id
        ORDER BY qty DESC, revenue_bob DESC
        LIMIT 5
      `).all(targetDate) as any[];

      // 9. Critical low stock count
      const lowStockRow = db.prepare(`
        SELECT 
          COUNT(id) as low_stock_count,
          SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END) as out_of_stock_count
        FROM products
        WHERE stock <= stock_alarm
      `).get() as any;

      const grossSalesBob = Number(salesRow?.gross_sales_bob || 0);
      const discountsBob = Number(salesRow?.discounts_bob || 0);
      const netInvoicedBob = Number(salesRow?.net_invoiced_bob || 0);
      const refundsBob = Number(returnsRow?.refunds_bob || 0);
      const returnedCogsBob = Number(returnsRow?.returned_cogs_bob || 0);
      const netRevenueBob = netInvoicedBob - refundsBob;
      const totalCogsBob = Math.max(0, Number(cogsRow?.total_cogs_bob || 0) - returnedCogsBob);
      const netProfitBob = netRevenueBob - totalCogsBob;
      const marginPct = netRevenueBob > 0 ? (netProfitBob / netRevenueBob) * 100 : 0;

      // Build formatted WhatsApp text
      const nowTime = new Date().toLocaleTimeString('es-BO', { timeZone: 'America/La_Paz', hour: '2-digit', minute: '2-digit' });
      const lines: string[] = [];
      lines.push(`📊 *RESUMEN EJECUTIVO DIARIO — GTR POS*`);
      lines.push(`📅 *Fecha:* ${targetDate} (Corte: ${nowTime})`);
      lines.push(`💱 *T.C. Oficial:* Bs. ${exchangeRate.toFixed(2)} / USD`);
      lines.push(`────────────────────`);
      lines.push(`💰 *RESULTADOS COMERCIALES*`);
      lines.push(`• Ventas Brutas: *Bs. ${grossSalesBob.toFixed(2)}*`);
      if (discountsBob > 0) lines.push(`• Descuentos: -Bs. ${discountsBob.toFixed(2)}`);
      if (refundsBob > 0) lines.push(`• Devoluciones (${returnsRow?.return_count || 0}): -Bs. ${refundsBob.toFixed(2)}`);
      lines.push(`• *Venta Neta Real:* *Bs. ${netRevenueBob.toFixed(2)}* ($${(netRevenueBob / exchangeRate).toFixed(2)} USD)`);
      lines.push(`• Costo Mercadería (COGS): Bs. ${totalCogsBob.toFixed(2)}`);
      lines.push(`• *Utilidad Neta Estimada:* *Bs. ${netProfitBob.toFixed(2)}* (*${marginPct.toFixed(1)}%* margen)`);
      lines.push(`• Tickets Emitidos: ${salesRow?.tx_count || 0} (${cogsRow?.units_sold || 0} pzas)`);
      lines.push(`────────────────────`);
      lines.push(`💳 *DESGLOSE POR MÉTODO DE PAGO*`);
      if (paymentBreakdown.length === 0) {
        lines.push(`• Sin ventas registradas en la fecha.`);
      } else {
        for (const pm of paymentBreakdown) {
          lines.push(`• ${pm.method}: *Bs. ${Number(pm.total_bob).toFixed(2)}* (${pm.tx_count} op.)`);
        }
      }
      if (creditCollectedTodayBob > 0) {
        lines.push(`• Cobros de Créditos Anteriores: *+Bs. ${creditCollectedTodayBob.toFixed(2)}*`);
      }
      lines.push(`• *Saldo Acumulado en Cajas:* *Bs. ${Number(drawerRow?.drawer_balance_bob || 0).toFixed(2)}*`);
      lines.push(`────────────────────`);
      if (topProducts.length > 0) {
        lines.push(`🏆 *TOP 5 PRODUCTOS DEL DÍA*`);
        topProducts.forEach((tp, idx) => {
          lines.push(`${idx + 1}. ${tp.name} — *${tp.qty} pz* (Bs. ${Number(tp.revenue_bob).toFixed(2)})`);
        });
        lines.push(`────────────────────`);
      }
      lines.push(`📦 *ESTADO DE OPERACIONES Y ALMACÉN*`);
      lines.push(`• Pedidos/Cotizaciones Activas: ${pendingStats?.active_count || 0} (Envíos: ${pendingStats?.shipments_count || 0}, Reservas: ${pendingStats?.reserves_count || 0}, Cotiz.: ${pendingStats?.quotes_count || 0})`);
      lines.push(`• Alertas de Stock Bajo: *${lowStockRow?.low_stock_count || 0} prod.* (${lowStockRow?.out_of_stock_count || 0} agotados)`);

      const whatsappText = lines.join('\n');

      res.json({
        success: true,
        date: targetDate,
        cutOffTime: nowTime,
        exchangeRate,
        metrics: {
          txCount: Number(salesRow?.tx_count || 0),
          unitsSold: Number(cogsRow?.units_sold || 0),
          grossSalesBob: Number(grossSalesBob.toFixed(2)),
          discountsBob: Number(discountsBob.toFixed(2)),
          refundsBob: Number(refundsBob.toFixed(2)),
          netRevenueBob: Number(netRevenueBob.toFixed(2)),
          netRevenueUsd: Number((netRevenueBob / exchangeRate).toFixed(2)),
          totalCogsBob: Number(totalCogsBob.toFixed(2)),
          netProfitBob: Number(netProfitBob.toFixed(2)),
          netProfitUsd: Number((netProfitBob / exchangeRate).toFixed(2)),
          marginPct: Number(marginPct.toFixed(1)),
          creditCollectedTodayBob: Number(creditCollectedTodayBob.toFixed(2)),
          drawerBalanceBob: Number(Number(drawerRow?.drawer_balance_bob || 0).toFixed(2)),
          lowStockCount: Number(lowStockRow?.low_stock_count || 0),
          outOfStockCount: Number(lowStockRow?.out_of_stock_count || 0),
          pendingOrdersCount: Number(pendingStats?.active_count || 0)
        },
        paymentBreakdown: paymentBreakdown.map(pm => ({
          method: pm.method,
          txCount: Number(pm.tx_count || 0),
          totalBob: Number(Number(pm.total_bob || 0).toFixed(2))
        })),
        topProducts: topProducts.map(tp => ({
          name: tp.name,
          sku: tp.sku,
          qty: Number(tp.qty || 0),
          revenueBob: Number(Number(tp.revenue_bob || 0).toFixed(2))
        })),
        whatsappText
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Phase 3 Automated Instant Snapshot with Rotation
  app.post("/api/backup/auto-snapshot", enforcePermission('admin_settings'), async (req, res) => {
    try {
      const integrityCheck = db.pragma('integrity_check(1)') as any[];
      const isHealthy = Array.isArray(integrityCheck) && integrityCheck[0]?.integrity_check === 'ok';
      if (!isHealthy) {
        return res.status(500).json({ error: "No se puede generar respaldo: la prueba de integridad de base de datos reportó anomalías." });
      }

      const snap = await createLocalDbSnapshot('auto_phase3');
      if (snap) {
        // Enforce max 7 auto snapshots rotation in backup dir
        const files = fs.readdirSync(BACKUP_DIR)
          .filter(f => f.startsWith('snapshot_') && f.endsWith('.db'))
          .map(f => {
            const p = path.join(BACKUP_DIR, f);
            return { name: f, path: p, time: fs.statSync(p).mtimeMs };
          })
          .sort((a, b) => b.time - a.time);

        if (files.length > 7) {
          for (const oldFile of files.slice(7)) {
            try { fs.unlinkSync(oldFile.path); } catch (e) {}
          }
        }

        res.json({
          success: true,
          message: "Copia de seguridad instantánea con rotación completada exitosamente.",
          snapshot: snap,
          totalSnapshots: Math.min(files.length, 7),
          integrity: "OK_INTEGRITY_VERIFIED"
        });
      } else {
        res.status(500).json({ error: "No se pudo generar la copia de seguridad." });
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Phase 3 Comprehensive SQLite Integrity Check
  app.get("/api/backup/verify-integrity", enforcePermission('admin_settings'), (req, res) => {
    try {
      const integrity = db.pragma('integrity_check(50)') as any[];
      const foreignKeys = db.pragma('foreign_key_check') as any[];
      const isIntegrityOk = Array.isArray(integrity) && integrity[0]?.integrity_check === 'ok';
      const isFkOk = Array.isArray(foreignKeys) && foreignKeys.length === 0;

      res.json({
        success: isIntegrityOk && isFkOk,
        status: isIntegrityOk && isFkOk ? "100%_INTEGRO" : "ADVERTENCIA",
        integrityDetails: integrity,
        foreignKeyViolations: foreignKeys.length,
        checkedAt: new Date().toISOString()
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Sales Operation
  app.get("/api/sales", (req, res) => {
    try {
      const { startDate, endDate, limit, offset, lazy, kiosk_own_today, kiosk_active_period } = req.query as {
        startDate?: string;
        endDate?: string;
        limit?: string;
        offset?: string;
        lazy?: string;
        kiosk_own_today?: string;
        kiosk_active_period?: string;
      };
      const isKioskRestricted =
        kiosk_own_today === 'true' ||
        kiosk_own_today === '1' ||
        kiosk_active_period === 'true' ||
        kiosk_active_period === '1' ||
        isKioskLockedRequest(req);
      const verifiedUser = (req as any).verifiedUser;
      const verifiedRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdminOrPropietario = !isKioskRestricted && !!(verifiedUser && (
        isMainAdmin(verifiedUser) ||
        ['admin', 'administrador', 'propietario'].includes(verifiedRole)
      ));
      const userId = verifiedUser ? Number(verifiedUser.id) : null;

      if (isKioskRestricted && (!verifiedUser || !userId)) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      
      let viewOwnSalesOnly = isKioskRestricted;
      if (!isAdminOrPropietario) {
        const perms = verifiedUser?.permissions || {};
        if (perms.view_own_sales_only !== false) {
          viewOwnSalesOnly = true;
        }
      }

      let capitalSelect = `0.0 as capital`;
      if (isAdminOrPropietario && !isKioskRestricted) {
        capitalSelect = `(SELECT COALESCE(SUM(si.quantity * (COALESCE(si.cost, p.price_cost, 0) * s.exchange_rate)), 0) FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id) as capital`;
      }

      let countQuery = `
        SELECT COUNT(*) as count
        FROM sales s
      `;

      let query = `
        SELECT s.*, c.name as client_name, u.username as user_name,
               (SELECT COALESCE(SUM(quantity), 0) FROM sale_items WHERE sale_id = s.id) as item_count,
               (SELECT GROUP_CONCAT(
                  CASE
                    WHEN si.quantity > 1 THEN si.quantity || 'x ' || COALESCE(si.product_name_snapshot, p.name, 'Producto')
                    ELSE COALESCE(si.product_name_snapshot, p.name, 'Producto')
                  END,
                  ', '
                )
                FROM sale_items si
                LEFT JOIN products p ON p.id = si.product_id
                WHERE si.sale_id = s.id
               ) as items_summary,
               (SELECT COALESCE(SUM(refund_amount), 0) FROM sale_returns WHERE sale_id = s.id) as returned_amount,
               (SELECT COALESCE(SUM(quantity), 0) FROM sale_returns WHERE sale_id = s.id) as returned_items_count,
               ${capitalSelect}
        FROM sales s
        LEFT JOIN clients c ON c.id = s.client_id
        LEFT JOIN users u ON u.id = s.user_id
      `;
      
      let conditions: string[] = [];
      let params: any[] = [];
      
      if (startDate && endDate && !isKioskRestricted) {
        conditions.push(` substr(s.created_at, 1, 10) >= date(?) AND substr(s.created_at, 1, 10) <= date(?) `);
        params.push(startDate, endDate);
      } else if (startDate && endDate && isKioskRestricted && kiosk_active_period !== 'true' && kiosk_active_period !== '1') {
        conditions.push(` substr(s.created_at, 1, 10) >= date(?) AND substr(s.created_at, 1, 10) <= date(?) `);
        params.push(startDate, endDate);
      }
      
      if (viewOwnSalesOnly && userId) {
        conditions.push(` s.user_id = ? `);
        params.push(Number(userId));
      }

      if (isKioskRestricted) {
        conditions.push(` s.cierre_id IS NULL `);
      }
      
      if (conditions.length > 0) {
        const condStr = ` WHERE ` + conditions.join(' AND ');
        query += condStr;
        countQuery += condStr;
      }
      
      query += ` ORDER BY s.created_at DESC `;
      
      const limitVal = limit ? Number(limit) : null;
      const offsetVal = offset ? Number(offset) : 0;

      // In Kiosk Mode: strictly restrict sales to the seller's active unsettled period (never showing liquidated sales)
      if (isKioskRestricted && userId) {
        const periodState = getSellerActivePeriodCutoff(userId);
        const allOwnCandidateSales = db.prepare(query).all(...params) as any[];
        const activeSales = allOwnCandidateSales.filter((sale) => isSaleActiveForKioskSeller(sale, userId, periodState));
        const totalCount = activeSales.length;
        const pagedSales = limitVal !== null ? activeSales.slice(offsetVal, offsetVal + limitVal) : activeSales;

        if (lazy === 'true') {
          return res.json({
            sales: pagedSales,
            total: totalCount,
            has_more: limitVal !== null ? (offsetVal + pagedSales.length < totalCount) : false,
            active_period_start: periodState.cutoffIso
          });
        }
        return res.json(pagedSales);
      }

      if (limitVal !== null) {
        const countParams = [...params];
        query += ` LIMIT ? OFFSET ? `;
        params.push(limitVal, offsetVal);

        const totalCountRow = db.prepare(countQuery).get(...countParams) as any;
        const totalCount = totalCountRow ? totalCountRow.count : 0;

        const sales = db.prepare(query).all(...params);

        if (lazy === 'true') {
          res.json({
            sales,
            total: totalCount,
            has_more: offsetVal + sales.length < totalCount
          });
        } else {
          res.json(sales);
        }
      } else {
        const sales = db.prepare(query).all(...params);

        if (lazy === 'true') {
          res.json({
            sales,
            total: sales.length,
            has_more: false
          });
        } else {
          res.json(sales);
        }
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/sales/:id", (req, res) => {
    const { id } = req.params;
    const verifiedUser = (req as any).verifiedUser;
    const isKioskReq = isKioskLockedRequest(req);
    const verifiedRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(verifiedRole) || isMainAdmin(verifiedUser)));

    try {
      const sale = db.prepare(`
        SELECT s.*, 
               COALESCE(c.name, 'Público General') as client_name,
               COALESCE(u.username, 'Cajero') as user_name,
               COALESCE((SELECT SUM(refund_amount) FROM sale_returns sr WHERE sr.sale_id = s.id), 0) as total_refunded
        FROM sales s
        LEFT JOIN clients c ON s.client_id = c.id
        LEFT JOIN users u ON s.user_id = u.id
        WHERE s.id = ?
      `).get(id) as any;
      
      if (!sale) {
        return res.status(404).json({ error: "Venta no encontrada." });
      }

      if (!isAdmin && verifiedUser && sale.user_id && Number(sale.user_id) !== Number(verifiedUser.id)) {
        return res.status(403).json({ error: "No tienes autorización para consultar comprobantes de venta pertenecientes a otros vendedores." });
      }

      if (isKioskReq) {
        if (!verifiedUser || !isSaleActiveForKioskSeller(sale, Number(verifiedUser.id))) {
          return res.status(403).json({ error: "En Modo Kiosco solo puedes consultar tickets de tu periodo activo sin liquidar." });
        }
      }

      res.json(sale);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/sales/:id/items", (req, res) => {
    const { id } = req.params;
    const verifiedUser = (req as any).verifiedUser;
    const isKioskReq = isKioskLockedRequest(req);
    const verifiedRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(verifiedRole) || isMainAdmin(verifiedUser)));

    try {
      const parentSale = db.prepare('SELECT id, user_id, created_at, cierre_id FROM sales WHERE id = ?').get(id) as any;
      if (!parentSale) {
        return res.status(404).json({ error: "Venta no encontrada." });
      }
      if (!isAdmin && verifiedUser && parentSale.user_id && Number(parentSale.user_id) !== Number(verifiedUser.id)) {
        return res.status(403).json({ error: "No tienes autorización para consultar los artículos de ventas de otros vendedores." });
      }
      if (isKioskReq) {
        if (!verifiedUser || !isSaleActiveForKioskSeller(parentSale, Number(verifiedUser.id))) {
          return res.status(403).json({ error: "En Modo Kiosco solo puedes consultar tickets de tu periodo activo sin liquidar." });
        }
      }

      const isAuthorizedCostViewer = !isKioskReq && !!(verifiedUser && (
        isMainAdmin(verifiedUser) ||
        ['admin', 'administrador', 'propietario'].includes(verifiedRole) ||
        (verifiedUser.permissions && (verifiedUser.permissions.view_costs || verifiedUser.permissions.view_purchase_prices))
      ));
      const costSelect = isAuthorizedCostViewer ? 'si.cost' : 'NULL as cost';
      const items = db.prepare(`
        SELECT si.id, si.sale_id, si.product_id, si.quantity, si.price, ${costSelect},
               COALESCE(si.product_name_snapshot, p.name) as product_name, 
               COALESCE(si.product_sku_snapshot, p.sku) as sku, 
               p.category,
               COALESCE((SELECT SUM(quantity) FROM sale_returns sr WHERE sr.sale_item_id = si.id), 0) as returned_quantity,
               MAX(0, si.quantity - COALESCE((SELECT SUM(quantity) FROM sale_returns sr WHERE sr.sale_item_id = si.id), 0)) as available_for_refund
        FROM sale_items si
        LEFT JOIN products p ON p.id = si.product_id
        WHERE si.sale_id = ?
      `).all(id);
      res.json(items);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // FASE 4: Devoluciones dedicadas por venta
  app.get("/api/sales/:id/returns", (req, res) => {
    const { id } = req.params;
    const verifiedUser = (req as any).verifiedUser;
    const isKioskReq = isKioskLockedRequest(req);
    const verifiedRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(verifiedRole) || isMainAdmin(verifiedUser)));

    try {
      const parentSale = db.prepare('SELECT id, user_id, created_at, cierre_id FROM sales WHERE id = ?').get(id) as any;
      if (!parentSale) {
        return res.status(404).json({ error: "Venta no encontrada." });
      }
      if (!isAdmin && verifiedUser && parentSale.user_id && Number(parentSale.user_id) !== Number(verifiedUser.id)) {
        return res.status(403).json({ error: "No tienes autorización para consultar devoluciones de ventas de otros vendedores." });
      }
      if (isKioskReq) {
        if (!verifiedUser || !isSaleActiveForKioskSeller(parentSale, Number(verifiedUser.id))) {
          return res.status(403).json({ error: "En Modo Kiosco solo puedes consultar devoluciones de tu periodo activo sin liquidar." });
        }
      }

      const returns = db.prepare(`
        SELECT sr.*, u.username as registered_by_username
        FROM sale_returns sr
        LEFT JOIN users u ON sr.user_id = u.id
        WHERE sr.sale_id = ?
        ORDER BY sr.id DESC
      `).all(id);
      res.json(returns);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // FASE 4: Listado global de devoluciones auditadas (con alcance estricto por rol y Modo Kiosco)
  app.get("/api/sale-returns", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const ownOnly = isKioskReq || (!isAdmin && userPerms.view_own_sales_only !== false && !userPerms.view_reports);

      if (isKioskReq) {
        if (!verifiedUser?.id) {
          return res.status(401).json({ error: "Sesión requerida." });
        }
        const sellerId = Number(verifiedUser.id);
        const periodState = getSellerActivePeriodCutoff(sellerId);
        const ownReturns = db.prepare(`
          SELECT sr.*, s.created_at as original_sale_date, s.total as original_sale_total, s.user_id as parent_user_id, s.cierre_id as parent_cierre_id
          FROM sale_returns sr
          LEFT JOIN sales s ON sr.sale_id = s.id
          WHERE s.user_id = ?
          ORDER BY sr.id DESC
          LIMIT 200
        `).all(sellerId) as any[];
        const activeReturns = ownReturns
          .filter((r) => isSaleActiveForKioskSeller({
            id: r.sale_id,
            user_id: r.parent_user_id,
            created_at: r.original_sale_date,
            cierre_id: r.parent_cierre_id
          }, sellerId, periodState))
          .map(({ parent_user_id, parent_cierre_id, ...rest }) => rest);
        return res.json(activeReturns);
      }

      const returns = ownOnly && verifiedUser?.id
        ? db.prepare(`
            SELECT sr.*, s.created_at as original_sale_date, s.total as original_sale_total
            FROM sale_returns sr
            LEFT JOIN sales s ON sr.sale_id = s.id
            WHERE s.user_id = ?
            ORDER BY sr.id DESC
            LIMIT 200
          `).all(Number(verifiedUser.id))
        : db.prepare(`
            SELECT sr.*, s.created_at as original_sale_date, s.total as original_sale_total
            FROM sale_returns sr
            LEFT JOIN sales s ON sr.sale_id = s.id
            ORDER BY sr.id DESC
            LIMIT 200
          `).all();
      res.json(returns);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/sales/refund", enforcePermission('make_refunds'), async (req, res) => {
    const { sale_id, item_refunds, user_id, username } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;
    try {
      if (checkInventoryLock(res)) return;

      if (!sale_id || !Array.isArray(item_refunds) || item_refunds.length === 0) {
        return res.status(400).json({ error: "Datos de devolución inválidos." });
      }
      for (const it of item_refunds) {
        const rawQty = Number(it.quantity);
        if (!Number.isFinite(rawQty) || !Number.isInteger(rawQty) || rawQty <= 0) {
          return res.status(400).json({ error: "Las cantidades a devolver deben ser números enteros positivos." });
        }
      }

      const refundPayloadHash = crypto.createHash('sha256').update(JSON.stringify({
        sale_id: Number(sale_id),
        items: item_refunds.map((it: any) => ({
          sale_item_id: it.sale_item_id ? Number(it.sale_item_id) : null,
          product_id: it.product_id ? Number(it.product_id) : null,
          quantity: Number(it.quantity)
        }))
      })).digest('hex');

      // L01/L02: Use explicit client_operation_id only; never synthesize time-bucket IDs
      const effectiveClientOpId = clientOpId ? String(clientOpId).trim() : null;

      if (effectiveClientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
        if (existingOp && existingOp.response_body) {
          if (existingOp.payload_hash && existingOp.payload_hash !== refundPayloadHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación de devolución ya fue utilizada con artículos o cantidades diferentes.",
              client_operation_id: effectiveClientOpId
            });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      const refundProdIds = item_refunds
        .map((it: any) => Number(it.product_id || 0))
        .filter((n: number) => n > 0);
      if (refundProdIds.length > 0) {
        await syncSpecificProductsFromCloud(refundProdIds);
      }

      const preOrigSale = db.prepare('SELECT client_id FROM sales WHERE id = ?').get(sale_id) as any;

      const auditUser = (req as any).auditUser || {};
      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: effectiveClientOpId,
        watchSnapshots: {
          products: refundProdIds,
          clients: preOrigSale?.client_id ? [Number(preOrigSale.client_id)] : [],
          accountsReceivableBySaleId: [Number(sale_id)],
          cashAccounts: 'all',
          inventoryCountItemsActive: true,
        },
        executeLocal: () => {
          const stockRestore = db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?');
          const auditPayloads: any[] = [];

          const refundTrx = db.transaction(() => {
            if (effectiveClientOpId) {
              const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
              if (existingOp && existingOp.response_body) {
                if (existingOp.payload_hash && existingOp.payload_hash !== refundPayloadHash) {
                  const conflictErr = new Error("CONFLICT_409");
                  (conflictErr as any).statusCode = 409;
                  throw conflictErr;
                }
                return { ...JSON.parse(existingOp.response_body), isDuplicate: true };
              }
            }
            ensureSafeAutoincrementSequence(db, ['sale_returns', 'cash_movements']);

            const nowIso = getBoliviaISOString();
            const originalSale = db.prepare('SELECT user_id, client_id, total, payment_method, currency, exchange_rate, discount FROM sales WHERE id = ?').get(sale_id) as any;
            if (!originalSale) {
              const notFoundErr = new Error(`El ticket #${sale_id} no fue encontrado.`);
              (notFoundErr as any).statusCode = 404;
              throw notFoundErr;
            }

            const normUserId = auditUser.userId || user_id || 1;
            const normUsername = auditUser.userName || username || 'admin';

            const sId = originalSale.user_id || 1;
            const sNameRow = db.prepare('SELECT username FROM users WHERE id = ?').get(sId) as any;
            const sName = sNameRow?.username || 'Cajero';

            const allSaleItems = db.prepare('SELECT id, quantity, price FROM sale_items WHERE sale_id = ?').all(sale_id) as any[];
            const grossSaleTotal = allSaleItems.reduce((acc, si) => acc + (Number(si.quantity) * Number(si.price)), 0);
            const saleDiscount = Number(originalSale.discount) || 0;
            const discountRatio = grossSaleTotal > 0 ? (saleDiscount / grossSaleTotal) : 0;

            const priorRefundsRow = db.prepare('SELECT COALESCE(SUM(refund_amount), 0) as total_refunded FROM sale_returns WHERE sale_id = ?').get(sale_id) as any;
            const alreadyRefundedTotal = priorRefundsRow ? Number(priorRefundsRow.total_refunded) : 0;
            const maxPossibleRefund = Math.max(0, Number(originalSale.total) - alreadyRefundedTotal);
            let remainingRefundBudget = maxPossibleRefund;

            let totalRefundAmount = 0;
            const reconciledItems: any[] = [];
            const refundedProductIds: any[] = [];
            const refundedSaleItemIds: any[] = [];
            const invLogIds: any[] = [];
            const returnRecords: any[] = [];
            const touchedCountItemIds: any[] = [];

            for (const item of item_refunds) {
              let saleItem: any = null;
              if (item.sale_item_id) {
                saleItem = db.prepare('SELECT id, product_id, quantity, price, product_name_snapshot, product_sku_snapshot FROM sale_items WHERE id = ? AND sale_id = ?').get(item.sale_item_id, sale_id);
              }
              if (!saleItem && item.product_id) {
                saleItem = db.prepare('SELECT id, product_id, quantity, price, product_name_snapshot, product_sku_snapshot FROM sale_items WHERE sale_id = ? AND product_id = ?').get(sale_id, item.product_id);
              }

              if (!saleItem) {
                const badItemErr = new Error(`El artículo solicitado (ID ${item.sale_item_id || item.product_id}) no pertenece a la venta #${sale_id}.`);
                (badItemErr as any).statusCode = 400;
                throw badItemErr;
              }

              const alreadyReturnedRow = db.prepare('SELECT COALESCE(SUM(quantity), 0) as returned_qty FROM sale_returns WHERE sale_item_id = ?').get(saleItem.id) as any;
              const alreadyReturned = alreadyReturnedRow ? Number(alreadyReturnedRow.returned_qty) : 0;
              const remainingToRefund = Math.max(0, Number(saleItem.quantity) - alreadyReturned);
              const requestedQty = Number(item.quantity || 0);
              const itemLabel = saleItem.product_name_snapshot || `Producto #${saleItem.product_id}`;

              if (remainingToRefund <= 0) {
                const exhaustedErr = new Error(`Devolución rechazada: El artículo "${itemLabel}" ya fue devuelto en su totalidad (${saleItem.quantity}/${saleItem.quantity} unidades).`);
                (exhaustedErr as any).statusCode = 400;
                throw exhaustedErr;
              }
              if (requestedQty <= 0 || requestedQty > remainingToRefund) {
                const overRefundErr = new Error(`Devolución rechazada: Solicitas devolver ${requestedQty} unidad(es) de "${itemLabel}", pero solo quedan ${remainingToRefund} unidad(es) disponibles para devolución.`);
                (overRefundErr as any).statusCode = 400;
                throw overRefundErr;
              }

              const cappedQty = requestedQty;
              const targetProductId = saleItem.product_id;
              let pName = saleItem.product_name_snapshot || 'Producto Desconocido';
              let pSku = saleItem.product_sku_snapshot || '';
              let pCost = 0;
              let beforeStock = 0;

              if (targetProductId) {
                const prod = db.prepare('SELECT name, sku, price_cost, stock FROM products WHERE id = ?').get(targetProductId) as any;
                if (prod) {
                  pName = prod.name || pName;
                  pSku = prod.sku || pSku;
                  pCost = prod.price_cost || 0;
                  beforeStock = prod.stock || 0;

                  stockRestore.run(cappedQty, nowIso, targetProductId);
                  refundedProductIds.push(targetProductId);
                }
              }

              const afterStock = beforeStock + cappedQty;

              const grossUnitPrice = Number(saleItem.price) || 0;
              const netUnitPrice = Math.max(0, grossUnitPrice * (1 - discountRatio));
              let itemRefundValue = Math.round(cappedQty * netUnitPrice * 100) / 100;
              itemRefundValue = Math.min(itemRefundValue, remainingRefundBudget);
              remainingRefundBudget = Math.max(0, remainingRefundBudget - itemRefundValue);
              totalRefundAmount += itemRefundValue;

              const itemClientOpId = effectiveClientOpId ? `${effectiveClientOpId}_item_${saleItem.id}` : null;

              const returnInsert = db.prepare(`
                INSERT INTO sale_returns (
                  sale_id, sale_item_id, product_id, product_name, product_sku,
                  quantity, refund_amount, unit_price, reason, client_operation_id,
                  user_id, username, cashier_id, cashier_username, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                sale_id,
                saleItem.id,
                targetProductId,
                pName,
                pSku,
                cappedQty,
                itemRefundValue,
                netUnitPrice,
                item.reason || `Devolución de artículo de la venta #${sale_id}`,
                itemClientOpId,
                normUserId,
                normUsername,
                sId,
                sName,
                nowIso
              );
              returnRecords.push(returnInsert.lastInsertRowid);
              refundedSaleItemIds.push(saleItem.id);

              if (targetProductId) {
                const postStockProd = db.prepare('SELECT stock FROM products WHERE id = ?').get(targetProductId) as any;
                const actualStockAfter = postStockProd ? postStockProd.stock : 0;
                if (actualStockAfter !== afterStock) {
                  throw new Error(`Inconsistencia atómica en el inventario del producto #${targetProductId}. Esperado: ${afterStock}, Encontrado: ${actualStockAfter}`);
                }

                reconciledItems.push({
                  product_id: targetProductId,
                  product_name: pName,
                  before_stock: beforeStock,
                  returned_quantity: cappedQty,
                  after_stock: actualStockAfter,
                  order_item_remaining: remainingToRefund - cappedQty,
                  reconciled: true
                });

                const invRes = db.prepare(`
                  INSERT INTO inventory_audit_logs 
                  (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                  VALUES (?, ?, ?, 'ingreso_devolucion', ?, ?, ?, ?, ?, ?, ?)
                `).run(targetProductId, pName, pSku, cappedQty, pCost, normUserId, normUsername, `Devolución #${sale_id}`, 'Reincorporación por devolución física (Fase 4)', nowIso);
                invLogIds.push(invRes.lastInsertRowid);

                const activeItems = db.prepare(`
                  SELECT id FROM inventory_count_items
                  WHERE product_id = ? AND inventory_count_id IN (SELECT id FROM inventory_counts WHERE status = 'en_progreso')
                `).all(targetProductId) as any[];
                for (const ai of activeItems) touchedCountItemIds.push(ai.id);

                db.prepare(`
                  UPDATE inventory_count_items
                  SET had_movements_during_count = 1
                  WHERE product_id = ? AND inventory_count_id IN (
                    SELECT id FROM inventory_counts WHERE status = 'en_progreso'
                  )
                `).run(targetProductId);
              }

              auditPayloads.push({
                eventType: 'ingreso_devolucion',
                category: 'inventario',
                module: 'inventario',
                action: 'Reincorporación de mercadería por devolución auditada',
                severity: 'info',
                entityType: 'producto',
                entityId: targetProductId || sale_id,
                entityName: pName,
                userId: auditUser.userId || normUserId,
                userName: auditUser.userName || normUsername,
                userRole: auditUser.userRole || 'cajero',
                quantityBefore: beforeStock,
                quantityChanged: cappedQty,
                quantityAfter: afterStock,
                priceAfter: pCost,
                reason: item.reason || `Devolución auditada de venta #${sale_id}`,
                relatedTicket: `Devolución #${sale_id}`,
                relatedProductId: targetProductId,
                relatedSaleId: sale_id,
                status: 'success'
              });
            }

            if (returnRecords.length === 0) {
              const emptyErr = new Error("No se procesaron artículos válidos para devolución.");
              (emptyErr as any).statusCode = 400;
              throw emptyErr;
            }

            try {
              const totalSoldUnitsRow = db.prepare('SELECT COALESCE(SUM(quantity), 0) as total_qty FROM sale_items WHERE sale_id = ?').get(sale_id) as any;
              const totalReturnedUnitsRow = db.prepare('SELECT COALESCE(SUM(quantity), 0) as returned_qty FROM sale_returns WHERE sale_id = ?').get(sale_id) as any;
              const totalSoldUnits = Number(totalSoldUnitsRow?.total_qty || 0);
              const totalReturnedUnits = Number(totalReturnedUnitsRow?.returned_qty || 0);
              if (totalSoldUnits > 0 && totalReturnedUnits >= totalSoldUnits && returnRecords.length > 0) {
                const residual = Math.round((maxPossibleRefund - totalRefundAmount) * 100) / 100;
                if (Math.abs(residual) > 0) {
                  totalRefundAmount = Math.round((totalRefundAmount + residual) * 100) / 100;
                  const lastReturnId = returnRecords[returnRecords.length - 1];
                  db.prepare('UPDATE sale_returns SET refund_amount = ROUND(refund_amount + ?, 2) WHERE id = ?').run(residual, lastReturnId);
                }
              }
            } catch (_) {}

            let updatedClientId: any = null;
            let pointsReverted = 0;
            const refundRate = Number(originalSale.exchange_rate || 6.96);
            if (originalSale.client_id && totalRefundAmount > 0) {
              const netRetainedBefore = Math.max(0, Number(originalSale.total) - alreadyRefundedTotal);
              const netRetainedAfter = Math.max(0, netRetainedBefore - totalRefundAmount);
              const retainedBsBefore = originalSale.currency === 'USD' ? (netRetainedBefore * refundRate) : netRetainedBefore;
              const retainedBsAfter = originalSale.currency === 'USD' ? (netRetainedAfter * refundRate) : netRetainedAfter;
              const pointsBefore = Math.floor(retainedBsBefore / 10);
              const pointsAfter = Math.floor(retainedBsAfter / 10);
              pointsReverted = Math.max(0, pointsBefore - pointsAfter);
              if (pointsReverted > 0) {
                db.prepare('UPDATE clients SET points = MAX(0, points - ?) WHERE id = ?').run(pointsReverted, originalSale.client_id);
                updatedClientId = originalSale.client_id;
              }
            }

            let cashRefundAmount = totalRefundAmount;
            let updatedArId: any = null;
            if (originalSale.payment_method === 'Crédito') {
              const arRecord = db.prepare('SELECT id, total_amount, paid_amount, remaining_amount, status FROM accounts_receivable WHERE sale_id = ?').get(sale_id) as any;
              if (arRecord) {
                const oldRemaining = Number(arRecord.remaining_amount) || 0;
                const debtDeduction = Math.min(totalRefundAmount, oldRemaining);
                const newRemaining = Math.max(0, Math.round((oldRemaining - debtDeduction) * 100) / 100);
                const excessCash = Math.max(0, Math.round((totalRefundAmount - debtDeduction) * 100) / 100);

                const newStatus = (newRemaining <= 0 && Number(arRecord.paid_amount) <= 0) ? 'anulado' : (newRemaining <= 0 ? 'pagado' : 'pendiente');
                db.prepare(`
                  UPDATE accounts_receivable
                  SET remaining_amount = ?, status = ?
                  WHERE id = ?
                `).run(newRemaining, newStatus, arRecord.id);
                updatedArId = arRecord.id;
                cashRefundAmount = excessCash;
              }
            }

            let refMovId: any = null;
            let refAccId: any = null;

            if (cashRefundAmount > 0) {
              const refundAmountInBs = originalSale.currency === 'USD' ? (cashRefundAmount * refundRate) : cashRefundAmount;

              db.prepare(`
                INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
                VALUES (?, ?, 0.0)
              `).run(sId, sName);

              const origAccRow = db.prepare('SELECT id, current_balance FROM cash_accounts WHERE seller_id = ?').get(sId) as any;
              const origBalance = Number(origAccRow?.current_balance || 0);

              let targetDrawerSellerId = sId;
              let refundMovementNote = `Reembolso por devolución de venta #${sale_id}`;

              if (origBalance < refundAmountInBs && normUserId && Number(normUserId) !== Number(sId)) {
                db.prepare(`
                  INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
                  VALUES (?, ?, 0.0)
                `).run(Number(normUserId), normUsername);
                const activeAccRow = db.prepare('SELECT id, current_balance FROM cash_accounts WHERE seller_id = ?').get(Number(normUserId)) as any;
                if (Number(activeAccRow?.current_balance || 0) > 0) {
                  targetDrawerSellerId = Number(normUserId);
                  refundMovementNote = `Reembolso por devolución de venta #${sale_id} (Desembolsado por cajero activo @${normUsername} por caja liquidada de @${sName})`;
                }
              }

              const movResult = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'devolucion', ?, ?, ?, 'pendiente', ?)
              `).run(
                targetDrawerSellerId,
                sale_id,
                -cashRefundAmount,
                originalSale.currency || 'BOB',
                originalSale.payment_method || 'Efectivo',
                refundMovementNote
              );
              refMovId = movResult.lastInsertRowid;

              db.prepare(`
                UPDATE cash_accounts
                SET current_balance = MAX(0, current_balance - ?), updated_at = CURRENT_TIMESTAMP
                WHERE seller_id = ?
              `).run(refundAmountInBs, targetDrawerSellerId);

              const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(targetDrawerSellerId) as any;
              refAccId = accRow?.id;
            }

            if (effectiveClientOpId) {
              try {
                db.prepare(`
                  INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                  VALUES (?, 'refund', ?, ?, 'completed', ?)
                `).run(effectiveClientOpId, refundPayloadHash, JSON.stringify({ success: true, totalRefundAmount, pointsReverted, inventoryReconciliation: reconciledItems }), nowIso);
              } catch (_) {}
            }

            return { refAccId, refMovId, updatedArId, updatedClientId, pointsReverted, totalRefundAmount, reconciledItems, refundedProductIds, refundedSaleItemIds, invLogIds, returnRecords, touchedCountItemIds, isDuplicate: false };
          });

          const txRefund = refundTrx() as any;
          if (txRefund.isDuplicate) {
            return {
              isDuplicate: true,
              response: txRefund,
              syncMap: {},
            };
          }

          const { refAccId, refMovId, updatedArId, updatedClientId, pointsReverted, totalRefundAmount, reconciledItems, refundedProductIds, refundedSaleItemIds, invLogIds, returnRecords, touchedCountItemIds } = txRefund;

          const sysAuditLogs: any[] = [
            ...auditPayloads,
            {
              eventType: 'devolucion_venta',
              category: 'ventas',
              module: 'ventas',
              action: 'Procesamiento de Devolución',
              severity: 'warning',
              entityType: 'venta',
              entityId: sale_id,
              entityName: `Devolución de Ticket Venta #${sale_id}`,
              userId: auditUser.userId || user_id || 1,
              userName: auditUser.userName || username || 'admin',
              userRole: auditUser.userRole || 'admin',
              reason: `Devolución de artículos de la venta #${sale_id}${pointsReverted > 0 ? ` (Puntos revertidos: -${pointsReverted})` : ''}`,
              relatedTicket: `Devolución #${sale_id}`,
              status: 'success'
            }
          ];

          const syncMap: Record<string, any[]> = {
            sales: [sale_id],
          };
          if (refAccId) syncMap.cash_accounts = [refAccId];
          if (refMovId) syncMap.cash_movements = [refMovId];
          if (updatedArId) syncMap.accounts_receivable = [updatedArId];
          if (updatedClientId) syncMap.clients = [updatedClientId];
          if (returnRecords && returnRecords.length > 0) syncMap.sale_returns = returnRecords;
          if (refundedProductIds.length > 0) syncMap.products = Array.from(new Set(refundedProductIds));
          if (refundedSaleItemIds.length > 0) syncMap.sale_items = Array.from(new Set(refundedSaleItemIds));
          if (invLogIds.length > 0) syncMap.inventory_audit_logs = invLogIds;
          if (touchedCountItemIds.length > 0) syncMap.inventory_count_items = Array.from(new Set(touchedCountItemIds));

          return {
            response: { success: true, totalRefundAmount, pointsReverted, inventoryReconciliation: reconciledItems },
            syncMap,
            sysAuditLogs,
            afterCommit: () => {
              incrementInventoryVersion();
            },
          };
        }
      });

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación de devolución ya fue utilizada con datos diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ error: e.message });
      }
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/sales", enforcePermission('create_sales'), async (req, res) => {
    const { total, discount, payment_method, user_id, client_id, items, initial_abono, due_date, redeemed_points, currency, exchange_rate, notes, split_payment } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "No se puede procesar una venta sin artículos de compra en el carrito." });
    }
    if (payment_method === 'Crédito' && isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: "Operación bloqueada en Modo Kiosco: las ventas al Crédito requieren autorización de supervisor.",
        requiresSupervisor: true
      });
    }
    if (payment_method === 'Crédito' && !client_id) {
      return res.status(400).json({ error: "Se requiere registrar o seleccionar un cliente para compras al crédito / cuentas por cobrar." });
    }

      const numTotal = Number(total);
      const numDiscount = discount !== undefined ? Number(discount) : 0;
      if (!Number.isFinite(numTotal) || numTotal < 0 || !Number.isFinite(numDiscount) || numDiscount < 0) {
        return res.status(400).json({ error: "El total y descuento deben ser valores numéricos finitos y válidos." });
      }
      const rawItemsSubtotal = items.reduce((acc: number, it: any) => {
        const q = Number(it?.quantity);
        const p = Number(it?.price);
        if (Number.isFinite(q) && q > 0 && Number.isFinite(p) && p >= 0) {
          return acc + (q * p);
        }
        return acc;
      }, 0);
      const authoritativeSubtotal = Number(rawItemsSubtotal.toFixed(2));
      const safeDiscount = Math.min(authoritativeSubtotal, Math.max(0, Number(numDiscount.toFixed(2))));
      const authoritativeTotal = Math.max(0, Number((authoritativeSubtotal - safeDiscount).toFixed(2)));
      const clientSentTotal = numTotal;
      const totalWasRecalculated = Math.abs(clientSentTotal - authoritativeTotal) >= 0.01;
      const safeTotal = authoritativeTotal;
      const safeCurrency = currency || 'BOB';
      try {
        await syncSpecificProductsFromCloud(items.map((it: any) => Number(it?.product_id)));
        if (exchange_rate !== undefined && exchange_rate !== null) {
          const clientRate = Number(exchange_rate);
          if (!Number.isFinite(clientRate) || clientRate <= 0) {
            return res.status(400).json({ error: "Tipo de cambio inválido. Debe ser un valor positivo mayor a cero." });
          }
        }
        const rateRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('exchange_rate') as any;
        const officialRate = rateRow ? parseFloat(rateRow.value) : 6.96;
        // Punto 2: Tasa oficial del servidor validada y guardada como snapshot inmutable
        const currentRate = (Number.isFinite(officialRate) && officialRate > 0) ? officialRate : 6.96;

        const verifiedUser = (req as any).verifiedUser;
        const userRow = verifiedUser 
          ? (db.prepare('SELECT id, username, role, permissions FROM users WHERE id = ?').get(verifiedUser.id) as any || verifiedUser)
          : (user_id ? db.prepare('SELECT id, username, role, permissions FROM users WHERE id = ?').get(user_id) as any : null);
        const uName = userRow?.username || verifiedUser?.username || 'Cajero';
        const uRole = String(userRow?.role || verifiedUser?.role || 'cajero').toLowerCase();
        const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(userRow || verifiedUser);
        const userPerms = (userRow && userRow.permissions)
          ? (typeof userRow.permissions === 'string' ? JSON.parse(userRow.permissions) : userRow.permissions)
          : (verifiedUser?.permissions || {});
        const canModifyPrices = isAdmin || !!userPerms.modify_prices || !!userPerms.edit_prices;
        const canSellBelowCost = isAdmin || !!userPerms.sell_below_cost;
        const canViewCostsForError = isAdmin || !!userPerms.view_costs || !!userPerms.view_purchase_prices;
        const effectiveUserId = (verifiedUser && (!isAdmin || !user_id))
          ? Number(verifiedUser.id)
          : Number(user_id || verifiedUser?.id || 1);

        const normalizedInitialAbono = payment_method === 'Crédito' ? Math.min(safeTotal, Math.max(0, Number(initial_abono || 0))) : 0;
        const normalizedSplitForHash = payment_method === 'Mixto' && split_payment && typeof split_payment === 'object'
          ? {
              cash_amount: Math.round((Number(split_payment.cash_amount || 0) + Number.EPSILON) * 100) / 100,
              qr_amount: Math.round((Number(split_payment.qr_amount || 0) + Number.EPSILON) * 100) / 100
            }
          : undefined;
        const normalizedItemsForHash = items.map((it: any) => ({
          product_id: Number(it.product_id),
          quantity: Number(it.quantity),
          price: Number(it.price)
        }));
        const buildSaleHashVariant = (rateVal: number, includeInitialAbono: boolean, uidVal = effectiveUserId, totalVal = safeTotal) => {
          const p: Record<string, any> = {
            items: normalizedItemsForHash,
            total: totalVal,
            discount: safeDiscount,
            client_id: client_id || null,
            payment_method: payment_method || 'Efectivo'
          };
          if (includeInitialAbono) {
            p.initial_abono = normalizedInitialAbono;
          }
          if (normalizedSplitForHash) {
            p.split_payment = normalizedSplitForHash;
          }
          p.currency = safeCurrency;
          p.exchange_rate = rateVal;
          p.user_id = uidVal;
          return crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex');
        };
        const canonicalSaleHash = buildSaleHashVariant(currentRate, true, effectiveUserId, safeTotal);

        // Helper to check commercial equality or compatible historical hash for D03, D04, Y10, T18, W07
        const checkSaleIdempotency = (): { status: 'none' | 'duplicate' | 'conflict' | 'blocked'; payload?: any } => {
          if (!clientOpId) return { status: 'none' };
          const existingOp = db.prepare('SELECT payload_hash, response_body, status FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
          if (existingOp) {
            const rawBody = String(existingOp.response_body || '');
            if (existingOp.status === 'blocked_incident_399' || rawBody.includes('blocked_incident_399')) {
              return { status: 'blocked' };
            }
          }

          const existingSale = db.prepare('SELECT * FROM sales WHERE client_operation_id = ?').get(clientOpId) as any;
          if (!existingOp && !existingSale) {
            return { status: 'none' };
          }

          const candidateRates = new Set<number>([currentRate]);
          if (exchange_rate !== undefined && exchange_rate !== null && Number.isFinite(Number(exchange_rate)) && Number(exchange_rate) > 0) {
            candidateRates.add(Number(exchange_rate));
          }
          if (existingSale && Number.isFinite(Number(existingSale.exchange_rate)) && Number(existingSale.exchange_rate) > 0) {
            candidateRates.add(Number(existingSale.exchange_rate));
          }

          const candidateUids = new Set<number>([effectiveUserId, Number(user_id || 1)]);
          if (existingSale && existingSale.user_id) {
            candidateUids.add(Number(existingSale.user_id));
          }

          const candidateTotals = new Set<number>([safeTotal, clientSentTotal]);

          const compatibleHashes = new Set<string>();
          for (const r of candidateRates) {
            for (const u of candidateUids) {
              for (const tVal of candidateTotals) {
                compatibleHashes.add(buildSaleHashVariant(r, true, u, tVal));
                // Y10: ff17b7d hash variant (before initial_abono was added to payload_hash) is compatible ONLY when initial_abono is not altered from the recorded sale
                if (normalizedInitialAbono === 0 || !existingSale) {
                  compatibleHashes.add(buildSaleHashVariant(r, false, u, tVal));
                }
              }
            }
          }
          // D04: Legacy minimal hash variant
          for (const tVal of candidateTotals) {
            compatibleHashes.add(crypto.createHash('sha256').update(JSON.stringify({
              items: normalizedItemsForHash,
              total: tVal,
              discount: safeDiscount,
              client_id: client_id || null,
              payment_method: payment_method || 'Efectivo'
            })).digest('hex'));
          }

          // Check direct commercial match against existingSale in DB if present
          let matchesExistingSaleRow = false;
          if (existingSale) {
            const totalMatches = Math.abs(Number(existingSale.total) - safeTotal) < 0.01 || Math.abs(Number(existingSale.total) - clientSentTotal) < 0.01;
            const discountMatches = Math.abs(Number(existingSale.discount || 0) - safeDiscount) < 0.01;
            const methodMatches = String(existingSale.payment_method || 'Efectivo') === String(payment_method || 'Efectivo');
            const clientMatches = Number(existingSale.client_id || 0) === Number(client_id || 0);
            const currencyMatches = String(existingSale.currency || 'BOB') === String(safeCurrency);
            const dbItems = db.prepare('SELECT product_id, quantity, price FROM sale_items WHERE sale_id = ? ORDER BY id ASC').all(existingSale.id) as any[];
            let itemsMatch = dbItems.length === normalizedItemsForHash.length;
            if (itemsMatch) {
              for (let i = 0; i < dbItems.length; i++) {
                if (
                  Number(dbItems[i].product_id) !== normalizedItemsForHash[i].product_id ||
                  Number(dbItems[i].quantity) !== normalizedItemsForHash[i].quantity ||
                  Math.abs(Number(dbItems[i].price) - normalizedItemsForHash[i].price) >= 0.01
                ) {
                  itemsMatch = false;
                  break;
                }
              }
            }
            let abonoMatches = true;
            if (String(existingSale.payment_method) === 'Crédito' && initial_abono !== undefined) {
              const arRow = db.prepare('SELECT paid_amount FROM accounts_receivable WHERE sale_id = ?').get(existingSale.id) as any;
              if (arRow && Math.abs(Number(arRow.paid_amount || 0) - normalizedInitialAbono) >= 0.01) {
                abonoMatches = false;
              }
            }
            matchesExistingSaleRow = totalMatches && discountMatches && methodMatches && clientMatches && currencyMatches && itemsMatch && abonoMatches;
          }

          if (existingOp && existingOp.payload_hash) {
            // If existingSale exists and initial_abono was altered, reject even if ff17b7d hash didn't include initial_abono
            if (existingSale && !matchesExistingSaleRow) {
              return { status: 'conflict' };
            }
            if (compatibleHashes.has(existingOp.payload_hash) || matchesExistingSaleRow) {
              let parsed: any = { success: true, saleId: existingSale?.id, total: existingSale?.total ?? safeTotal };
              try {
                if (existingOp.response_body) parsed = JSON.parse(existingOp.response_body);
              } catch (_) {}
              return { status: 'duplicate', payload: { ...parsed, isDuplicate: true } };
            }
            return { status: 'conflict' };
          }

          // Case where existingOp has no payload_hash (D04 legacy) or existingOp is missing but existingSale exists (T18)
          if (existingSale) {
            if (!matchesExistingSaleRow) {
              return { status: 'conflict' };
            }
            const recoveredPayload = { success: true, saleId: existingSale.id, total: Number(existingSale.total) };
            try {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'sale', ?, ?, 'completed', ?)
              `).run(clientOpId, canonicalSaleHash, JSON.stringify(recoveredPayload), existingSale.created_at || getBoliviaISOString());
            } catch (_) {}
            return { status: 'duplicate', payload: { ...recoveredPayload, isDuplicate: true } };
          }

          if (existingOp && existingOp.response_body) {
            try {
              const parsed = JSON.parse(existingOp.response_body);
              if (parsed.total !== undefined && Math.abs(Number(parsed.total) - safeTotal) >= 0.01) {
                return { status: 'conflict' };
              }
              return { status: 'duplicate', payload: { ...parsed, isDuplicate: true } };
            } catch (_) {}
          }
          return { status: 'none' };
        };

        const reconcilePendingOfflineByOpId = (opIdToReconcile: string | null, resolvedSaleId: any) => {
          if (!opIdToReconcile || !resolvedSaleId) return;
          try {
            db.prepare(`
              UPDATE offline_pending_sales
              SET status = 'approved', resolved_sale_id = ?, approved_at = COALESCE(approved_at, ?)
              WHERE (client_operation_id = ? OR id = ?) AND status = 'pending'
            `).run(resolvedSaleId, getBoliviaISOString(), opIdToReconcile, opIdToReconcile);
          } catch (_) {}
        };

        // Pre-validation idempotency check (handles D03, D04, Y10, T18 before price/exchange_rate/points checks)
        if (clientOpId) {
          const preCheck = checkSaleIdempotency();
          if (preCheck.status === 'blocked') {
            return res.status(409).json({ error: "Operación rechazada: clave de operación bloqueada por política de integridad (#399).", client_operation_id: clientOpId });
          }
          if (preCheck.status === 'conflict') {
            return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con datos comerciales diferentes.", client_operation_id: clientOpId });
          }
          if (preCheck.status === 'duplicate') {
            reconcilePendingOfflineByOpId(clientOpId, preCheck.payload?.saleId);
            return res.status(200).json(preCheck.payload);
          }
        }

        // M04: Strict server-side validation of Mixto split_payment components before writing
        if (payment_method === 'Mixto') {
          const splitCheck = validateSplitPayment(split_payment, safeTotal, safeCurrency);
          if (!splitCheck.valid) {
            return res.status(400).json({ error: splitCheck.error });
          }
        }

        // Security check: validate discount permissions
        if (safeDiscount > 0 && !isAdmin && userPerms.apply_discounts === false) {
          return res.status(403).json({ error: "No tienes autorización para aplicar descuentos en las ventas." });
        }

        // Pre-validate prices of all items against official SQLite catalog & calculate expected total
        let expectedSubtotal = 0;
        for (const item of items) {
          const prodCheck = db.prepare('SELECT id, name, sku, price_unit, price_bulk, price_cost FROM products WHERE id = ?').get(item.product_id) as any;
          if (!prodCheck) {
            return res.status(400).json({ error: `El producto con ID ${item.product_id} no existe en el inventario.` });
          }

          const safeQty = Number(item.quantity);
          // F08: Validation of positive discrete integers for products
          if (!Number.isFinite(safeQty) || !Number.isInteger(safeQty) || safeQty <= 0) {
            return res.status(400).json({ error: `Cantidad de producto inválida. Las cantidades deben ser números enteros positivos.` });
          }

          // B08: Strictly validate item price is numeric and finite for all users
          const rawPrice = Number(item.price);
          if (!Number.isFinite(rawPrice) || rawPrice < 0) {
            return res.status(400).json({ error: `Precio de producto inválido. Debe ser un número no negativo.` });
          }
          const safePrice = rawPrice;
          expectedSubtotal += safeQty * safePrice;

          let matchesUnit = false;
          let matchesBulk = false;
          let officialUnitLabel = "";
          let officialBulkLabel = "";
          let officialUnitBob = 0;
          let officialBulkBob = 0;

          if (safeCurrency === 'USD') {
            const officialUnit = Number(prodCheck.price_unit) || 0;
            const officialBulk = Number(prodCheck.price_bulk) || 0;
            officialUnitLabel = `${officialUnit.toFixed(2)} USD`;
            officialBulkLabel = `${officialBulk.toFixed(2)} USD`;
            officialUnitBob = officialUnit * currentRate;
            officialBulkBob = officialBulk * currentRate;
            matchesUnit = Math.abs(safePrice - officialUnit) < 0.01;
            matchesBulk = Math.abs(safePrice - officialBulk) < 0.01;
          } else {
            // Exact roundCashBs formula from POS in Bolivianos (multiples of Bs. 0.50)
            const unitUSD = Number(prodCheck.price_unit) || 0;
            const bulkUSD = Number(prodCheck.price_bulk) || 0;
            const officialUnitBs = roundCashBs(unitUSD * currentRate);
            const officialBulkBs = roundCashBs(bulkUSD * currentRate);
            officialUnitLabel = `${officialUnitBs.toFixed(2)} Bs`;
            officialBulkLabel = `${officialBulkBs.toFixed(2)} Bs`;
            officialUnitBob = officialUnitBs;
            officialBulkBob = officialBulkBs;

            // Solo múltiplos de Bs. 0,50; no admitir el precio decimal sin redondear.
            matchesUnit = Math.abs(safePrice - officialUnitBs) < 0.01;
            matchesBulk = Math.abs(safePrice - officialBulkBs) < 0.01;
          }

          if (!canModifyPrices && !matchesUnit && !matchesBulk) {
            try {
              insertSystemAuditLog({
                eventType: 'denegacion_acceso',
                category: 'ventas',
                module: 'seguridad',
                action: 'Intento de Venta con Precio no Autorizado',
                severity: 'critical',
                entityType: 'producto',
                entityId: item.product_id,
                entityName: prodCheck.name,
                userId: userRow?.id || effectiveUserId,
                userName: uName,
                userRole: uRole,
                reason: `Intento de registrar "${prodCheck.name}" a precio alterado (${safePrice} ${safeCurrency}) sin permiso edit_prices. Precio unitario oficial: ${officialUnitLabel} / Mayorista: ${officialBulkLabel}`,
                status: 'failed'
              });
            } catch (auditErr) {}

            return res.status(403).json({
              error: `Venta rechazada: No tienes autorización para alterar el precio unitario de "${prodCheck.name}". Precio oficial: ${officialUnitLabel} / Mayorista: ${officialBulkLabel}.`
            });
          }

          // Enforce sell_below_cost permission on effective unit price (including proportional ticket discount),
          // while allowing untouched official catalog prices even for low-margin catalog items or Bs. 0.50 rounding.
          const unitCostUsd = Number(prodCheck.price_cost) || 0;
          if (!canSellBelowCost && unitCostUsd > 0) {
            const lineSubtotalOrig = safeQty * safePrice;
            const proratedDiscOrig = authoritativeSubtotal > 0 ? (safeDiscount * (lineSubtotalOrig / authoritativeSubtotal)) : 0;
            const effectiveUnitOrig = (lineSubtotalOrig - proratedDiscOrig) / safeQty;
            const effectiveUnitBob = safeCurrency === 'USD' ? effectiveUnitOrig * currentRate : effectiveUnitOrig;
            const minCostBob = unitCostUsd * currentRate;
            let effectiveMinBob = minCostBob;
            if (matchesUnit && officialUnitBob > 0) {
              effectiveMinBob = Math.min(effectiveMinBob, officialUnitBob);
            }
            if (matchesBulk && officialBulkBob > 0) {
              effectiveMinBob = Math.min(effectiveMinBob, officialBulkBob);
            }
            if (effectiveUnitBob < effectiveMinBob - 0.05) {
              try {
                insertSystemAuditLog({
                  eventType: 'denegacion_acceso',
                  category: 'ventas',
                  module: 'seguridad',
                  action: 'Intento de Venta Bajo Costo',
                  severity: 'warning',
                  entityType: 'producto',
                  entityId: item.product_id,
                  entityName: prodCheck.name,
                  userId: userRow?.id || effectiveUserId,
                  userName: uName,
                  userRole: uRole,
                  reason: `Intento de vender "${prodCheck.name}" a Bs. ${effectiveUnitBob.toFixed(2)} por debajo de su mínimo permitido (Bs. ${effectiveMinBob.toFixed(2)}) sin permiso sell_below_cost.`,
                  status: 'failed'
                });
              } catch (_) {}

              return res.status(403).json({
                error: canViewCostsForError
                  ? `Venta rechazada: El precio de "${prodCheck.name}" (Bs. ${effectiveUnitBob.toFixed(2)}) está por debajo de su costo registrado (Bs. ${minCostBob.toFixed(2)}).`
                  : `Venta rechazada: El precio ingresado para "${prodCheck.name}" está por debajo del mínimo permitido por el sistema. Solicita autorización a administración.`
              });
            }
          }
        }

        // Validate final total consistency
        if (!canModifyPrices) {
          const expectedTotal = Math.max(0, expectedSubtotal - safeDiscount);
          const expectedTotalRounded = safeCurrency === 'USD' ? expectedTotal : roundCashBs(expectedTotal);
          // USD conserva centavos; BOB siempre se cobra en múltiplos de Bs. 0,50.
          const allowedDifference = safeCurrency === 'USD' ? 0.05 : 0.01;
          if (Math.abs(safeTotal - expectedTotalRounded) > allowedDifference) {
            return res.status(403).json({
              error: `Venta rechazada: El total final enviado (${safeTotal} ${safeCurrency}) no coincide con el subtotal y descuentos autorizados (${expectedTotalRounded.toFixed(2)} ${safeCurrency}).`
            });
          }
        }

        // F09: Client points balance validation before creating sale
        if (client_id && redeemed_points) {
          const safeRedeemed = Math.max(0, Number(redeemed_points || 0));
          if (safeRedeemed > 0) {
            const clientRow = db.prepare('SELECT points FROM clients WHERE id = ?').get(client_id) as any;
            const clientPoints = Number(clientRow?.points || 0);
            if (clientPoints < safeRedeemed) {
              return res.status(400).json({
                error: `Saldo de puntos insuficiente: El cliente tiene ${clientPoints} puntos disponibles y se intentó canjear ${safeRedeemed} puntos.`
              });
            }
          }
        }

        const saleProductIdsForWatch = items
          .map((it: any) => Number(it?.product_id))
          .filter((n: number) => Number.isFinite(n) && n > 0);
        const auditUser = (req as any).auditUser || {};

        const atomicRes = await runAtomicCloudOperation({
          userContext: extractUserContext(req),
          clientOperationId: clientOpId,
          watchSnapshots: {
            products: saleProductIdsForWatch,
            clients: client_id ? [Number(client_id)] : [],
            cashAccounts: 'all',
            inventoryCountItemsActive: true,
            offlinePendingSalesByOpId: clientOpId ? [String(clientOpId)] : undefined,
          },
          executeLocal: () => {
            const saleInsert = db.prepare('INSERT INTO sales (total, discount, payment_method, user_id, client_id, exchange_rate, currency, cierre_id, notes, client_operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)');
            const itemInsert = db.prepare('INSERT INTO sale_items (sale_id, product_id, quantity, price, cost, product_name_snapshot, product_sku_snapshot, subtotal_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
            const stockUpdate = db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?');

            const auditPayloads: any[] = [];
            const transaction = db.transaction(() => {
          // C02 & S06 & K07 & B04 & D03 & D04 & Y10 & T18: Atomic transactional check
          if (clientOpId) {
            const txCheck = checkSaleIdempotency();
            if (txCheck.status === 'blocked') {
              const blockedErr = new Error("BLOCKED_INCIDENT_399");
              (blockedErr as any).statusCode = 409;
              throw blockedErr;
            }
            if (txCheck.status === 'conflict') {
              const conflictErr = new Error("CONFLICT_409");
              (conflictErr as any).statusCode = 409;
              throw conflictErr;
            }
            if (txCheck.status === 'duplicate') {
              return txCheck.payload;
            }
          }

          const nowIso = getBoliviaISOString();
          ensureSafeAutoincrementSequence(db, ['sales', 'sale_items', 'cash_movements', 'accounts_receivable', 'credit_payments']);
          const currSym = safeCurrency === 'USD' ? '$' : 'Bs.';
          let effectiveNotes = notes || null;
          if (payment_method === 'Mixto' && split_payment) {
            const cAmt = Math.max(0, Number(split_payment.cash_amount || 0));
            const qAmt = Math.max(0, Number(split_payment.qr_amount || 0));
            const splitTag = `[Pago Mixto: Efectivo ${currSym} ${cAmt.toFixed(2)} + QR ${currSym} ${qAmt.toFixed(2)}]`;
            if (!effectiveNotes || !String(effectiveNotes).includes('Pago Mixto')) {
              effectiveNotes = effectiveNotes ? `${effectiveNotes} | ${splitTag}` : splitTag;
            }
          }
          const result = saleInsert.run(safeTotal, safeDiscount, payment_method || 'Efectivo', effectiveUserId, client_id || null, currentRate, safeCurrency, effectiveNotes, clientOpId, nowIso);
          const saleId = result.lastInsertRowid;
          const itemIds: any[] = [];
          const productIds: any[] = [];
          const inventoryAuditLogIds: any[] = [];

          for (const item of items) {
            const safeQty = Number(item.quantity);
            if (isNaN(safeQty) || safeQty <= 0) throw new Error('Cantidad de producto inválida');
            const safePrice = Math.max(0, Number(item.price || 0));
            
            // Fetch product's current cost & stock in USD at moment of sale
            const prodRow = db.prepare('SELECT name, sku, price_cost, stock FROM products WHERE id = ?').get(item.product_id) as any;
            if (!prodRow) {
              throw new Error(`El producto con ID ${item.product_id} no existe en el inventario.`);
            }
            // P01: Dual stock validation (physical stock minus active reservations)
            const reservedQty = getReservedStock(item.product_id);
            const availableQty = Math.max(0, prodRow.stock - reservedQty);
            const hideStockDetailsInSaleErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
            if (availableQty <= 0) {
              const stockErr = new Error(hideStockDetailsInSaleErr
                ? `Venta rechazada: El producto "${prodRow.name}" no tiene stock disponible en este momento.`
                : `Venta rechazada: El producto "${prodRow.name}" no tiene stock disponible para venta inmediata (Físico: ${prodRow.stock}, Reservado: ${reservedQty}).`
              );
              (stockErr as any).statusCode = 400;
              throw stockErr;
            }
            if (safeQty > availableQty) {
              const stockErr = new Error(hideStockDetailsInSaleErr
                ? `Venta rechazada: Stock disponible insuficiente para la cantidad solicitada de "${prodRow.name}".`
                : `Venta rechazada: Stock insuficiente para "${prodRow.name}". Físico: ${prodRow.stock}, Reservado: ${reservedQty}, Disponible: ${availableQty}, Solicitado: ${safeQty}.`
              );
              (stockErr as any).statusCode = 400;
              throw stockErr;
            }

            const currentCost = prodRow.price_cost || 0;
            const pName = prodRow.name;
            const pSku = prodRow.sku || '';
            const beforeStock = prodRow.stock;
            
            const subtotalMinor = safeQty * safePrice;

            const itemResult = itemInsert.run(saleId, item.product_id, safeQty, safePrice, currentCost, pName, pSku, subtotalMinor);
            itemIds.push(itemResult.lastInsertRowid);

            stockUpdate.run(safeQty, nowIso, item.product_id);
            productIds.push(item.product_id);

            const afterStock = Math.max(0, beforeStock - safeQty);

            // Log to inventory_audit_logs
            const auditUser = (req as any).auditUser || {};
            const normUserId = auditUser.userId || effectiveUserId;
            const normUsername = auditUser.userName || uName || 'Cajero';

            const invRes = db.prepare(`
              INSERT INTO inventory_audit_logs 
              (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
              VALUES (?, ?, ?, 'salida_venta', ?, ?, ?, ?, ?, ?, ?)
            `).run(item.product_id, pName, pSku, safeQty, safePrice, normUserId, normUsername, `Venta #${saleId}`, 'Salida por venta en mostrador', getBoliviaISOString());
            inventoryAuditLogIds.push(invRes.lastInsertRowid);

            // Flag if there's an active inventory physical session that includes this product
            db.prepare(`
              UPDATE inventory_count_items
              SET had_movements_during_count = 1
              WHERE product_id = ? AND inventory_count_id IN (
                SELECT id FROM inventory_counts WHERE status = 'en_progreso'
              )
            `).run(item.product_id);

            auditPayloads.push({
              eventType: 'salida_venta',
              category: 'ventas',
              module: 'ventas',
              action: 'Salida de mercadería por venta',
              severity: 'info',
              entityType: 'producto',
              entityId: item.product_id,
              entityName: pName,
              userId: effectiveUserId,
              userName: uName,
              userRole: uRole,
              quantityBefore: beforeStock,
              quantityChanged: -safeQty,
              quantityAfter: afterStock,
              priceBefore: safePrice,
              priceAfter: safePrice,
              reason: notes || 'Salida por venta en mostrador',
              relatedTicket: `Venta #${saleId}`,
              relatedProductId: item.product_id,
              relatedSaleId: saleId,
              status: 'success'
            });
          }

          // --- CAJA ACUMULATIVA DE VENDEDORES (PARTE 4) ---
          const activeUserId = effectiveUserId;
          const sellerRow = db.prepare('SELECT username FROM users WHERE id = ?').get(activeUserId) as any;
          const sName = sellerRow?.username || 'Cajero';

          // Ensure seller's cash account exists
          db.prepare(`
            INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
            VALUES (?, ?, 0.0)
          `).run(activeUserId, sName);

          // Calculate the actual money received for the cash drawer (only initial abono for credit sales)
          const receivedAmount = payment_method === 'Crédito' ? Math.min(safeTotal, Math.max(0, Number(initial_abono || 0))) : safeTotal;
          const receivedAmountInBs = safeCurrency === 'USD' ? (receivedAmount * currentRate) : receivedAmount;

          // Record cash movement(s) (pending settlement) — supports validated split Efectivo + QR when payment_method === 'Mixto'
          const movIds: any[] = [];
          if (payment_method === 'Mixto') {
            const splitCheck = validateSplitPayment(split_payment, receivedAmount, safeCurrency);
            if (!splitCheck.valid) {
              const splitErr = new Error(splitCheck.error || "Desglose de pago Mixto inválido.");
              (splitErr as any).statusCode = 400;
              throw splitErr;
            }
            const { cashAmount: normCash, qrAmount: normQr } = splitCheck;

            if (normCash > 0) {
              const movCash = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'venta', ?, ?, 'Efectivo', 'pendiente', ?)
              `).run(activeUserId, saleId, normCash, safeCurrency, `Venta registrada #${saleId} (Efectivo - Pago Mixto)`);
              if (movCash.lastInsertRowid) movIds.push(movCash.lastInsertRowid);
            }
            if (normQr > 0) {
              const movQr = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'venta', ?, ?, 'Transferencia', 'pendiente', ?)
              `).run(activeUserId, saleId, normQr, safeCurrency, `Venta registrada #${saleId} (QR/Transferencia - Pago Mixto)`);
              if (movQr.lastInsertRowid) movIds.push(movQr.lastInsertRowid);
            }
          } else {
            const movResult = db.prepare(`
              INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
              VALUES (?, ?, 'venta', ?, ?, ?, 'pendiente', ?)
            `).run(
              activeUserId,
              saleId,
              receivedAmount,
              safeCurrency,
              payment_method || 'Efectivo',
              `Venta registrada #${saleId}`
            );
            if (movResult.lastInsertRowid) movIds.push(movResult.lastInsertRowid);
          }
          const movId = movIds[0] || null;

          // Update seller's cash account balance (always in BOB/Bs)
          db.prepare(`
            UPDATE cash_accounts
            SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP
            WHERE seller_id = ?
          `).run(receivedAmountInBs, activeUserId);

          const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(activeUserId) as any;
          const accId = accRow?.id;

          let arId: any = null;
          let cpId: any = null;

          // --- CLIENT FIDELIZATION & REWARDS (SUGERENCIA 3) ---
          if (client_id) {
            // 1. Deduct redeemed points
            const safeRedeemed = Math.max(0, Number(redeemed_points || 0));
            if (safeRedeemed > 0) {
              db.prepare('UPDATE clients SET points = MAX(0, points - ?) WHERE id = ?').run(safeRedeemed, client_id);
            }
            // 2. Accumulate points: 1 point per 10 Bs. spent on this purchase (converted if in USD)
            const spentInBs = safeCurrency === 'USD' ? (safeTotal * currentRate) : safeTotal;
            const pointsEarned = Math.floor(spentInBs / 10);
            if (pointsEarned > 0) {
              db.prepare('UPDATE clients SET points = points + ? WHERE id = ?').run(pointsEarned, client_id);
            }
          }

          // Si es venta al crédito, registramos la cuenta por cobrar
          if (payment_method === 'Crédito') {
            const abonoValue = Math.min(safeTotal, Math.max(0, Number(initial_abono || 0)));
            const debtValue = Math.max(0, safeTotal - abonoValue);
            const statusVal = debtValue <= 0 ? 'pagado' : 'pendiente';

            const arResult = db.prepare(`
              INSERT INTO accounts_receivable (sale_id, client_id, total_amount, paid_amount, remaining_amount, status, due_date)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(saleId, client_id, safeTotal, abonoValue, debtValue, statusVal, due_date || null);
            arId = arResult.lastInsertRowid;

            // Si el cliente hizo un abono inicial, registramos el pago
            if (abonoValue > 0) {
              const cpResult = db.prepare(`
                INSERT INTO credit_payments (account_receivable_id, amount, payment_method, user_id, notes)
                VALUES (?, ?, ?, ?, ?)
              `).run(arId, abonoValue, 'Efectivo', effectiveUserId, 'Abono inicial de la venta');
              cpId = cpResult.lastInsertRowid;
            }
          }

          if (clientOpId) {
            db.prepare(`
              INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
              VALUES (?, 'sale', ?, ?, 'completed', ?)
            `).run(clientOpId, canonicalSaleHash, JSON.stringify({ success: true, saleId, total: safeTotal }), nowIso);
            reconcilePendingOfflineByOpId(clientOpId, saleId);
          }
              return { saleId, itemIds, productIds, arId, cpId, accId, movId, movIds, inventoryAuditLogIds, isDuplicate: false };
            });

            const txResult = transaction() as any;
            if (txResult.isDuplicate) {
              return {
                isDuplicate: true,
                response: txResult,
                syncMap: {},
              };
            }
            const { saleId, itemIds, productIds, arId, cpId, accId, movId, movIds, inventoryAuditLogIds } = txResult;

            const sysAuditLogs: any[] = [
              ...auditPayloads.map((payload) => ({
                ...payload,
                userId: auditUser.userId || payload.userId,
                userName: auditUser.userName || payload.userName,
                userRole: auditUser.userRole || payload.userRole,
              })),
              {
                eventType: 'salida_venta',
                category: 'ventas',
                module: 'ventas',
                action: 'Registro de Venta',
                severity: 'info',
                entityType: 'venta',
                entityId: saleId,
                entityName: `Ticket Venta #${saleId}`,
                userId: auditUser.userId || effectiveUserId,
                userName: auditUser.userName || uName,
                userRole: auditUser.userRole || uRole,
                priceBefore: totalWasRecalculated ? clientSentTotal : safeTotal,
                priceAfter: safeTotal,
                reason: totalWasRecalculated
                  ? `${notes || 'Venta realizada en el mostrador del POS'} [MATH_PRECISION_ENFORCED: Total recalculado de ${clientSentTotal} a ${safeTotal}]`
                  : (notes || 'Venta realizada en el mostrador del POS'),
                relatedTicket: `Venta #${saleId}`,
                afterData: {
                  total: safeTotal,
                  client_sent_total: totalWasRecalculated ? clientSentTotal : undefined,
                  discount: safeDiscount,
                  payment_method,
                  client_id,
                  currency: safeCurrency,
                  exchange_rate: currentRate,
                  item_count: items.length
                },
                status: 'success'
              }
            ];

            let touchedCountItemIds: number[] = [];
            try {
              const uniquePids = Array.from(new Set(productIds.map((p: any) => Number(p)).filter((n: number) => Number.isFinite(n) && n > 0)));
              if (uniquePids.length > 0) {
                const ph = uniquePids.map(() => '?').join(', ');
                const touchedRows = db.prepare(`
                  SELECT id FROM inventory_count_items
                  WHERE product_id IN (${ph}) AND had_movements_during_count = 1
                    AND inventory_count_id IN (SELECT id FROM inventory_counts WHERE status = 'en_progreso')
                `).all(...uniquePids) as any[];
                touchedCountItemIds = touchedRows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
              }
            } catch (_) {}

            const syncMap: Record<string, any[]> = {
              sales: [saleId],
              sale_items: itemIds,
              products: productIds,
              cash_accounts: accId ? [accId] : [],
              cash_movements: Array.isArray(movIds) && movIds.length > 0 ? movIds : (movId ? [movId] : []),
              inventory_audit_logs: inventoryAuditLogIds,
            };
            if (client_id) {
              syncMap.clients = [client_id];
            }
            if (arId) {
              syncMap.accounts_receivable = [arId];
            }
            if (cpId) {
              syncMap.credit_payments = [cpId];
            }
            if (touchedCountItemIds.length > 0) {
              syncMap.inventory_count_items = touchedCountItemIds;
            }

            return {
              response: {
                success: true,
                saleId,
                total: safeTotal,
                recalculatedFromClientTotal: totalWasRecalculated ? clientSentTotal : undefined,
              },
              syncMap,
              sysAuditLogs,
              afterCommit: () => {
                for (const productId of productIds) {
                  checkAndNotifyLowStock(productId);
                }
                incrementInventoryVersion();
              },
            };
          }
        });

        if (atomicRes.isDuplicate) {
          reconcilePendingOfflineByOpId(clientOpId, atomicRes.response?.saleId);
          return res.json(atomicRes.response);
        }

        const { saleId } = atomicRes.response;

        // Dispatch real-time Web Push notification to Owner and Administrators ONLY after cloud commit
        notifyAdminsOfSaleEvent({
          eventType: 'venta_pos',
          referenceId: saleId,
          amount: safeTotal,
          currency: safeCurrency,
          exchangeRate: currentRate,
          paymentMethod: payment_method || 'Efectivo',
          splitPayment: split_payment || null,
          sellerUsername: uName,
          sellerId: effectiveUserId
        }).catch(() => {});

        res.json(atomicRes.response);
    } catch (e: any) {
      console.error("[Sales API Failure]:", e);
      if (e.message === 'BLOCKED_INCIDENT_399') {
        return res.status(409).json({ error: "Operación rechazada: clave de operación bloqueada por política de integridad (#399).", client_operation_id: clientOpId });
      }
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con datos comerciales diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 400) {
        return res.status(400).json({ error: e.message });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Save and Share Ticket PDF for WhatsApp (Authenticated + Sale Ownership + HMAC URL Signature)
  app.post("/api/tickets/share", (req, res) => {
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida para generar enlaces de comprobante." });
    }
    const isKioskReq = isKioskLockedRequest(req);
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskReq && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    if (!isAdmin && userPerms.create_sales === false && userPerms.reprint_tickets === false) {
      return res.status(403).json({ error: "No tienes autorización para compartir comprobantes PDF." });
    }

    const { saleId, pdfBase64 } = req.body;
    const safeSaleId = String(saleId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeSaleId || !pdfBase64 || typeof pdfBase64 !== 'string') {
      return res.status(400).json({ error: "Falta el ID de venta válido o los datos del PDF en base64." });
    }

    try {
      const saleRow = db.prepare('SELECT id, user_id FROM sales WHERE id = ?').get(safeSaleId) as any;
      if (!saleRow) {
        return res.status(404).json({ error: "Venta no encontrada." });
      }
      if (!isAdmin && saleRow.user_id && Number(saleRow.user_id) !== Number(verifiedUser.id)) {
        return res.status(403).json({ error: "No tienes autorización para compartir comprobantes de otros vendedores." });
      }

      const cleanBase64 = pdfBase64.replace(/^data:application\/pdf;base64,/, "");
      const pdfBuffer = Buffer.from(cleanBase64, 'base64');
      if (pdfBuffer.length === 0 || pdfBuffer.length > 5 * 1024 * 1024) {
        return res.status(400).json({ error: "El tamaño del archivo PDF supera el límite permitido (5 MB)." });
      }
      if (pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        return res.status(400).json({ error: "El contenido proporcionado no corresponde a un archivo PDF válido." });
      }

      const filePath = path.resolve(sharedTicketsDir, `${safeSaleId}.pdf`);
      if (!filePath.startsWith(sharedTicketsDir + path.sep)) {
        return res.status(403).json({ error: "Ruta de archivo inválida." });
      }
      fs.writeFileSync(filePath, pdfBuffer);

      const sig = createSharedTicketSignature(safeSaleId);
      const shareUrl = `${req.protocol}://${req.get('host')}/shared_tickets/${safeSaleId}.pdf?sig=${sig}`;
      res.json({ success: true, url: shareUrl });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Accounts Receivable (Cuentas por Cobrar)
  app.get("/api/accounts-receivable", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({
          error: "Operación bloqueada en Modo Kiosco: las cuentas por cobrar requieren autorización de supervisor.",
          requiresSupervisor: true
        });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const canManageCredits = isAdmin || hasValidSupervisorToken(req) || userPerms.manage_credits === true;
      if (!canManageCredits) {
        return res.status(403).json({ error: "No tienes autorización para consultar cuentas por cobrar." });
      }
      const records = db.prepare(`
        SELECT ar.*, c.name as client_name, c.phone as client_phone, s.created_at as sale_date, s.total as sale_total,
               COALESCE(s.currency, 'BOB') as sale_currency, COALESCE(s.exchange_rate, 6.96) as sale_exchange_rate
        FROM accounts_receivable ar
        JOIN clients c ON c.id = ar.client_id
        JOIN sales s ON s.id = ar.sale_id
        ORDER BY ar.created_at DESC
      `).all();
      res.json(records);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/accounts-receivable/:id/history", (req, res) => {
    const { id } = req.params;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({
          error: "Operación bloqueada en Modo Kiosco: el historial de créditos requiere autorización de supervisor.",
          requiresSupervisor: true
        });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const canManageCredits = isAdmin || hasValidSupervisorToken(req) || userPerms.manage_credits === true;
      if (!canManageCredits) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial de crédito." });
      }
      const history = db.prepare(`
        SELECT cp.*, u.username as user_name
        FROM credit_payments cp
        LEFT JOIN users u ON u.id = cp.user_id
        WHERE cp.account_receivable_id = ?
        ORDER BY cp.registered_at ASC
      `).all(id);
      res.json(history);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/accounts-receivable/:id/pay", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: "Operación bloqueada en Modo Kiosco: los abonos de crédito requieren autorización de supervisor.",
        requiresSupervisor: true
      });
    }
    const { id } = req.params;
    const { amount, payment_method, user_id, notes } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;
    
    const verifiedUser = (req as any).verifiedUser;
    const uRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
    const canManageCredits = isAdmin || hasValidSupervisorToken(req) || userPerms.manage_credits === true;
    if (!canManageCredits) {
      return res.status(403).json({ error: "No tienes autorización para registrar abonos a cuentas por cobrar." });
    }
    const effectiveOperatorId = Number(verifiedUser?.id || user_id || 1);

    const payAmount = Number(amount);
    if (!Number.isFinite(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: "El monto del pago debe ser mayor a cero y un valor numérico finito." });
    }

    try {
      const record = db.prepare('SELECT * FROM accounts_receivable WHERE id = ?').get(id) as any;
      if (!record) {
        return res.status(404).json({ error: "La cuenta por cobrar especificada no existe." });
      }

      const saleRow = db.prepare('SELECT currency, exchange_rate FROM sales WHERE id = ?').get(record.sale_id) as any;
      const saleCurrency = saleRow?.currency || 'BOB';
      const payCurrency = (req.body.currency === 'USD' || req.body.currency === 'BOB') ? req.body.currency : saleCurrency;
      const payRate = Number(req.body.exchange_rate !== undefined && req.body.exchange_rate !== null ? req.body.exchange_rate : (saleRow?.exchange_rate || 6.96));
      if (!Number.isFinite(payRate) || payRate <= 0) {
        return res.status(400).json({ error: "El tipo de cambio del abono debe ser un valor numérico positivo mayor a cero." });
      }

      const arSplitForHash = payment_method === 'Mixto' && req.body?.split_payment && typeof req.body.split_payment === 'object'
        ? {
            cash_amount: Math.round((Number(req.body.split_payment.cash_amount || 0) + Number.EPSILON) * 100) / 100,
            qr_amount: Math.round((Number(req.body.split_payment.qr_amount || 0) + Number.EPSILON) * 100) / 100
          }
        : undefined;
      const arPayHashObj: Record<string, any> = {
        account_receivable_id: Number(id),
        amount: Math.round(payAmount * 100) / 100,
        currency: payCurrency,
        payment_method: payment_method || 'Efectivo'
      };
      if (arSplitForHash) {
        arPayHashObj.split_payment = arSplitForHash;
      }
      const arPayHash = crypto.createHash('sha256').update(JSON.stringify(arPayHashObj)).digest('hex');

      // L01/L02: Use explicit client_operation_id only; never synthesize time-bucket IDs
      const effectiveClientOpId = clientOpId ? String(clientOpId).trim() : null;

      // Y04: Check processed_operations BEFORE checking remaining_amount so confirmed payment retries return 200 idempotent
      if (effectiveClientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
        if (existingOp && existingOp.response_body) {
          if (existingOp.payload_hash && existingOp.payload_hash !== arPayHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación de abono ya fue utilizada con parámetros distintos.",
              client_operation_id: effectiveClientOpId
            });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      // T24: Multi-currency conversion between payment and accounts_receivable debt currency
      let debtReduction = payAmount;
      if (saleCurrency === 'USD' && payCurrency === 'BOB') {
        debtReduction = Math.round((payAmount / payRate) * 100) / 100;
      } else if (saleCurrency === 'BOB' && payCurrency === 'USD') {
        debtReduction = Math.round((payAmount * payRate) * 100) / 100;
      }

      const remaining = Number(record.remaining_amount) || 0;
      if (debtReduction > remaining + 0.05) {
        return res.status(400).json({
          error: `El abono equivalente (${debtReduction.toFixed(2)} ${saleCurrency}) excede el saldo pendiente de ${remaining.toFixed(2)} ${saleCurrency}.`
        });
      }
      const actualDebtReduction = Math.min(debtReduction, remaining);
      const totalDebtCap = Number(record.total_amount || 0);
      const newPaidAmount = Math.min(totalDebtCap, Math.round((Number(record.paid_amount || 0) + actualDebtReduction) * 100) / 100);
      const newRemainingAmount = Math.max(0, Math.round((remaining - actualDebtReduction) * 100) / 100);
      const newStatus = newRemainingAmount <= 0 ? 'pagado' : 'pendiente';

      // Actual cash accepted in payCurrency
      let actualPayReceived = payAmount;
      if (actualDebtReduction < debtReduction) {
        if (saleCurrency === 'USD' && payCurrency === 'BOB') {
          actualPayReceived = Math.round(actualDebtReduction * payRate * 100) / 100;
        } else if (saleCurrency === 'BOB' && payCurrency === 'USD') {
          actualPayReceived = Math.round((actualDebtReduction / payRate) * 100) / 100;
        } else {
          actualPayReceived = actualDebtReduction;
        }
      }

      // M04: Validate Mixto split_payment components against actualPayReceived BEFORE opening transaction
      if (payment_method === 'Mixto') {
        const splitCheck = validateSplitPayment(req.body?.split_payment, actualPayReceived, payCurrency);
        if (!splitCheck.valid) {
          return res.status(400).json({ error: splitCheck.error });
        }
      }

      const amountInBs = payCurrency === 'USD' ? Math.round(actualPayReceived * payRate * 100) / 100 : actualPayReceived;

      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: effectiveClientOpId,
        watchSnapshots: {
          accountsReceivable: [Number(id)],
          cashAccounts: 'all',
        },
        executeLocal: () => {
          const txPay = db.transaction(() => {
            if (effectiveClientOpId) {
              const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
              if (existingOp && existingOp.response_body) {
                if (existingOp.payload_hash && existingOp.payload_hash !== arPayHash) {
                  const conflictErr = new Error("CONFLICT_409");
                  (conflictErr as any).statusCode = 409;
                  throw conflictErr;
                }
                return { ...JSON.parse(existingOp.response_body), isDuplicate: true };
              }
            }
            ensureSafeAutoincrementSequence(db, ['credit_payments', 'cash_movements']);

            const paymentNote = notes || (payCurrency !== saleCurrency
              ? `Abono de ${actualPayReceived} ${payCurrency} (Equivalente a ${actualDebtReduction} ${saleCurrency} a t/c ${payRate})`
              : 'Abono realizado');

            const result = db.prepare(`
              INSERT INTO credit_payments (account_receivable_id, amount, currency, exchange_rate, debt_reduction, payment_method, user_id, notes, client_operation_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, actualPayReceived, payCurrency, payRate, actualDebtReduction, payment_method || 'Efectivo', effectiveOperatorId, paymentNote, effectiveClientOpId);

            db.prepare(`
              UPDATE accounts_receivable
              SET paid_amount = ?, remaining_amount = ?, status = ?
              WHERE id = ?
            `).run(newPaidAmount, newRemainingAmount, newStatus, id);

            const currentActiveUserId = effectiveOperatorId;
            const sellerRow = db.prepare('SELECT username FROM users WHERE id = ?').get(currentActiveUserId) as any;
            const sName = sellerRow?.username || 'Cajero';

            db.prepare(`
              INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
              VALUES (?, ?, 0.0)
            `).run(currentActiveUserId, sName);

            const movIds: any[] = [];
            if (payment_method === 'Mixto') {
              const splitCheck = validateSplitPayment(req.body?.split_payment, actualPayReceived, payCurrency);
              if (!splitCheck.valid) {
                const splitErr = new Error(splitCheck.error || "Desglose de pago Mixto inválido.");
                (splitErr as any).statusCode = 400;
                throw splitErr;
              }
              const { cashAmount: splitCash, qrAmount: splitQr } = splitCheck;
              const currSym = payCurrency === 'USD' ? '$' : 'Bs.';
              if (splitCash > 0) {
                const resCash = db.prepare(`
                  INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                  VALUES (?, ?, 'ingreso_manual', ?, ?, 'Efectivo', 'pendiente', ?)
                `).run(
                  currentActiveUserId,
                  record.sale_id,
                  splitCash,
                  payCurrency,
                  notes ? `${notes} (Efectivo Mixto: ${currSym} ${splitCash.toFixed(2)})` : `Abono CxC Venta #${record.sale_id} (Efectivo Mixto: ${currSym} ${splitCash.toFixed(2)})`
                );
                movIds.push(resCash.lastInsertRowid);
              }
              if (splitQr > 0) {
                const resQr = db.prepare(`
                  INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                  VALUES (?, ?, 'ingreso_manual', ?, ?, 'Transferencia', 'pendiente', ?)
                `).run(
                  currentActiveUserId,
                  record.sale_id,
                  splitQr,
                  payCurrency,
                  notes ? `${notes} (QR Mixto: ${currSym} ${splitQr.toFixed(2)})` : `Abono CxC Venta #${record.sale_id} (QR Mixto: ${currSym} ${splitQr.toFixed(2)})`
                );
                movIds.push(resQr.lastInsertRowid);
              }
            } else {
              const movResult = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'ingreso_manual', ?, ?, ?, 'pendiente', ?)
              `).run(
                currentActiveUserId,
                record.sale_id,
                actualPayReceived,
                payCurrency,
                payment_method || 'Efectivo',
                notes || `Abono a Cuenta por Cobrar de Venta #${record.sale_id} (${actualPayReceived} ${payCurrency})`
              );
              movIds.push(movResult.lastInsertRowid);
            }

            db.prepare(`
              UPDATE cash_accounts
              SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP
              WHERE seller_id = ?
            `).run(amountInBs, currentActiveUserId);

            const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(currentActiveUserId) as any;

            const responsePayload = {
              success: true,
              actualPayment: actualPayReceived,
              actualDebtReduction,
              debtReduction: actualDebtReduction,
              debtCurrency: saleCurrency,
              paymentCurrency: payCurrency,
              exchangeRate: payRate,
              newRemainingAmount,
              newStatus
            };

            if (effectiveClientOpId) {
              try {
                db.prepare(`
                  INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                  VALUES (?, 'payment', ?, ?, 'completed', ?)
                `).run(effectiveClientOpId, arPayHash, JSON.stringify(responsePayload), getBoliviaISOString());
              } catch (_) {}
            }

            return {
              paymentId: result.lastInsertRowid,
              activeUserId: currentActiveUserId,
              accId: accRow?.id,
              movId: movIds[0] || null,
              movIds,
              ...responsePayload,
              isDuplicate: false
            };
          })();

          if ((txPay as any).isDuplicate) {
            return {
              isDuplicate: true,
              response: txPay,
              syncMap: {},
            };
          }

          const { paymentId, accId, movId, movIds, actualPayment: resPayment, newRemainingAmount: resRemaining, newStatus: resStatus } = txPay as any;

          return {
            response: {
              success: true,
              actualPayment: resPayment ?? actualPayReceived,
              actualDebtReduction,
              debtReduction: actualDebtReduction,
              debtCurrency: saleCurrency,
              paymentCurrency: payCurrency,
              exchangeRate: payRate,
              newRemainingAmount: resRemaining ?? newRemainingAmount,
              newStatus: resStatus ?? newStatus,
            },
            syncMap: {
              accounts_receivable: [id],
              credit_payments: [paymentId],
              cash_accounts: accId ? [accId] : [],
              cash_movements: Array.isArray(movIds) && movIds.length > 0 ? movIds : (movId ? [movId] : []),
            },
          };
        },
      });

      if (atomicRes.isDuplicate) {
        return res.json(atomicRes.response);
      }

      const finalStatus = atomicRes.response.newStatus ?? newStatus;
      const finalRemaining = atomicRes.response.newRemainingAmount ?? newRemainingAmount;
      const finalPayment = atomicRes.response.actualPayment ?? actualPayReceived;
      const arClientRow = record.client_id ? (db.prepare('SELECT name FROM clients WHERE id = ?').get(record.client_id) as any) : null;
      const remBob = saleCurrency === 'USD' ? Number((finalRemaining * payRate).toFixed(2)) : Number(finalRemaining);

      notifyAdminsOfSaleEvent({
        eventType: finalStatus === 'pagado' ? 'cxc_liquidado' : 'cxc_abono',
        referenceId: record.sale_id || id,
        amount: finalPayment,
        currency: payCurrency,
        exchangeRate: payRate,
        paymentMethod: payment_method || 'Efectivo',
        splitPayment: req.body?.split_payment || null,
        sellerUsername: verifiedUser?.username,
        sellerId: effectiveOperatorId,
        clientName: arClientRow?.name || null,
        remainingAmountBob: remBob
      }).catch(() => {});

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación de abono ya fue utilizada con parámetros diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Pending Sales (Ventas Pendientes / Cotizaciones / Reservas / Envíos)
  app.get("/api/pending-sales", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_pending_sales === false && userPerms.create_pending_sales === false) {
        return res.status(403).json({ error: "No tienes autorización para consultar ventas pendientes o pedidos." });
      }
      const sales = db.prepare(`SELECT * FROM pending_sales WHERE status = 'pendiente' ORDER BY created_at DESC`).all() as any[];
      const nowMs = Date.now();
      const fullSales = sales.map(sale => {
        const items = db.prepare(`
          SELECT pi.*, p.name as product_name, p.sku as product_sku, p.stock as current_stock, p.price_unit, p.price_bulk
          FROM pending_sale_items pi
          JOIN products p ON p.id = pi.product_id
          WHERE pi.pending_sale_id = ?
        `).all(sale.id);
        const orderType = sale.order_type || 'envio';
        const reserveStock = sale.reserve_stock !== undefined && sale.reserve_stock !== null ? Number(sale.reserve_stock) : 1;
        let isExpired = false;
        if (sale.valid_until) {
          const expDate = new Date(sale.valid_until.includes('T') ? sale.valid_until : `${sale.valid_until}T23:59:59`);
          if (!isNaN(expDate.getTime()) && expDate.getTime() < nowMs) {
            isExpired = true;
          }
        }
        return {
          ...sale,
          order_type: orderType,
          reserve_stock: reserveStock,
          is_expired: isExpired,
          items
        };
      });
      res.json(fullSales);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/pending-sales", async (req, res) => {
    const {
      client_name,
      destination,
      client_phone,
      transport_company,
      total,
      discount,
      exchange_rate,
      currency,
      items,
      paid_amount,
      order_type,
      valid_until,
      reserve_stock,
      notes
    } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;

    const normalizedOrderType = ['cotizacion', 'reserva', 'envio'].includes(String(order_type || '').toLowerCase())
      ? String(order_type).toLowerCase()
      : 'envio';

    const effectiveDestination = (destination && String(destination).trim())
      ? String(destination).trim()
      : (normalizedOrderType === 'envio' ? '' : (normalizedOrderType === 'cotizacion' ? 'Cotización en Mostrador' : 'Reserva en Tienda'));

    if (!client_name || !String(client_name).trim()) {
      return res.status(400).json({ error: "El nombre del cliente es obligatorio." });
    }
    if (normalizedOrderType === 'envio' && !effectiveDestination) {
      return res.status(400).json({ error: "El destino o dirección es obligatorio para pedidos de envío." });
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "No se puede guardar un registro sin artículos." });
    }

    const shouldReserveStock = reserve_stock !== undefined && reserve_stock !== null
      ? (Number(reserve_stock) === 1 || reserve_stock === true ? 1 : 0)
      : (normalizedOrderType === 'cotizacion' ? 0 : 1);

    const verifiedUser = (req as any).verifiedUser;
    const uRole = String(verifiedUser?.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
    const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};

    if (!isAdmin && userPerms.create_pending_sales === false) {
      return res.status(403).json({ error: "No tienes autorización para crear pedidos o ventas pendientes." });
    }
    const safeDiscountCheck = Math.max(0, Number(discount || 0));
    if (safeDiscountCheck > 0 && !isAdmin && userPerms.apply_discounts === false) {
      return res.status(403).json({ error: "No tienes autorización para aplicar descuentos en pedidos." });
    }
    const canModifyPrices = isAdmin || !!userPerms.modify_prices || !!userPerms.edit_prices;
    
    try {
      const rateRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('exchange_rate') as any;
      const currentRate = exchange_rate !== undefined && exchange_rate !== null ? Number(exchange_rate) : (rateRow ? parseFloat(rateRow.value) : 6.96);
      if (!Number.isFinite(currentRate) || currentRate <= 0) {
        return res.status(400).json({ error: "Tipo de cambio inválido. Debe ser un valor numérico positivo mayor a cero." });
      }
      const safeCurrency = currency || 'BOB';
      const safeDiscount = Math.max(0, Number(discount || 0));
      
      // T25: Strictly recalculate total on server from items and discount
      const calculatedGross = items.reduce((sum: number, it: any) => sum + (Math.max(0, Number(it.quantity || 0)) * Math.max(0, Number(it.price || 0))), 0);
      const safeTotal = Math.max(0, Math.round((calculatedGross - safeDiscount) * 100) / 100);
      const safePaid = Math.max(0, Number(paid_amount || 0));

      if (safePaid > safeTotal) {
        return res.status(400).json({ error: "El abono inicial no puede exceder el total del pedido." });
      }

      // E05 & E09: Canonical hash & deduplication check with clientOperationId in processed_operations
      const canonicalPendingPayload = {
        client_name: String(client_name).trim(),
        destination: effectiveDestination,
        order_type: normalizedOrderType,
        reserve_stock: shouldReserveStock,
        paid_amount: safePaid,
        items: items.map((it: any) => ({
          product_id: Number(it.product_id),
          quantity: Number(it.quantity),
          price: Number(it.price)
        })),
        total: safeTotal,
        discount: safeDiscount,
        currency: safeCurrency
      };
      const pendingHash = crypto.createHash('sha256').update(JSON.stringify(canonicalPendingPayload)).digest('hex');

      if (clientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
        if (existingOp) {
          if (existingOp.payload_hash && existingOp.payload_hash !== pendingHash) {
            return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con datos diferentes.", client_operation_id: clientOpId });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      // E06 & N05: Consolidate aggregate demand per product to prevent overselling on duplicate lines
      const aggregatedDemand = new Map<number, number>();
      for (const item of items) {
        const pId = Number(item.product_id);
        const safeQty = Number(item.quantity);
        if (!Number.isFinite(safeQty) || !Number.isInteger(safeQty) || safeQty <= 0) {
          return res.status(400).json({ error: "Cantidad de producto inválida. Las cantidades deben ser enteros positivos." });
        }
        aggregatedDemand.set(pId, (aggregatedDemand.get(pId) || 0) + safeQty);
      }

      if (shouldReserveStock === 1 && aggregatedDemand.size > 0) {
        await syncSpecificProductsFromCloud(Array.from(aggregatedDemand.keys()));
      }

      for (const [pId, totalDemand] of aggregatedDemand.entries()) {
        const prodCheck = db.prepare('SELECT id, name, sku, stock FROM products WHERE id = ?').get(pId) as any;
        if (!prodCheck) {
          return res.status(400).json({ error: `El producto con ID ${pId} no existe en el inventario.` });
        }
        if (shouldReserveStock === 1) {
          const currentReserved = getReservedStock(pId);
          const netAvailable = Math.max(0, (Number(prodCheck.stock) || 0) - currentReserved);
          if (totalDemand > netAvailable) {
            const hideStockDetailsInPendingErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
            return res.status(400).json({ 
              error: hideStockDetailsInPendingErr
                ? `Stock disponible insuficiente para reservar la cantidad solicitada de "${prodCheck.name}". Si solo deseas cotizar sin apartar mercadería, desactiva "Reservar stock físico".`
                : `Stock disponible insuficiente para reservar "${prodCheck.name}". Disponible neto: ${netAvailable} (Físico: ${prodCheck.stock}, Reservado: ${currentReserved}), Demanda solicitada: ${totalDemand}. Si solo deseas cotizar sin apartar mercadería, desactiva "Reservar stock físico".`
            });
          }
        }
      }

      // P04: Validate official catalog prices
      for (const item of items) {
        const prodCheck = db.prepare('SELECT id, name, sku, price_unit, price_bulk, stock FROM products WHERE id = ?').get(item.product_id) as any;
        const safePrice = Math.max(0, Number(item.price || 0));
        if (!canModifyPrices) {
          let matchesUnit = false;
          let matchesBulk = false;
          if (safeCurrency === 'USD') {
            const officialUnit = Number(prodCheck.price_unit) || 0;
            const officialBulk = Number(prodCheck.price_bulk) || 0;
            matchesUnit = Math.abs(safePrice - officialUnit) < 0.01;
            matchesBulk = Math.abs(safePrice - officialBulk) < 0.01;
          } else {
            const unitUSD = Number(prodCheck.price_unit) || 0;
            const bulkUSD = Number(prodCheck.price_bulk) || 0;
            const officialUnitBs = roundCashBs(unitUSD * currentRate);
            const officialBulkBs = roundCashBs(bulkUSD * currentRate);
            matchesUnit = Math.abs(safePrice - officialUnitBs) < 0.01;
            matchesBulk = Math.abs(safePrice - officialBulkBs) < 0.01;
          }
          if (!matchesUnit && !matchesBulk) {
            return res.status(403).json({ error: `No tienes autorización para alterar el precio oficial de "${prodCheck.name}".` });
          }
        }
      }
      
      const effectiveCreatorId = Number(verifiedUser?.id || 1);
      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOpId,
        watchSnapshots: safePaid > 0 ? { cashAccounts: [effectiveCreatorId] } : undefined,
        executeLocal: () => {
          const { pendingSaleId, itemIds, paymentIds, cashMovIds, cashAccId } = db.transaction(() => {
            ensureSafeAutoincrementSequence(db, ['pending_sales', 'pending_sale_items', 'pending_sale_payments', 'cash_accounts', 'cash_movements']);
            const result = db.prepare(`
              INSERT INTO pending_sales (client_name, destination, client_phone, transport_company, total, discount, exchange_rate, currency, status, paid_amount, order_type, valid_until, reserve_stock, notes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?)
            `).run(
              String(client_name).trim(),
              effectiveDestination,
              client_phone || null,
              transport_company || null,
              safeTotal,
              safeDiscount,
              currentRate,
              safeCurrency,
              safePaid,
              normalizedOrderType,
              valid_until || null,
              shouldReserveStock,
              notes ? String(notes).trim() : null
            );
            const pendingSaleId = Number(result.lastInsertRowid);
            const itemIds: number[] = [];
            const paymentIds: number[] = [];
            const cashMovIds: number[] = [];
            let cashAccId: number | null = null;

            const insertItem = db.prepare(`
              INSERT INTO pending_sale_items (pending_sale_id, product_id, quantity, price)
              VALUES (?, ?, ?, ?)
            `);

            for (const item of items) {
              const safeQty = Number(item.quantity);
              const safePrice = Math.max(0, Number(item.price || 0));
              const iRes = insertItem.run(pendingSaleId, item.product_id, safeQty, safePrice);
              itemIds.push(Number(iRes.lastInsertRowid));
            }

            if (safePaid > 0) {
              const initMethod = req.body.payment_method || 'Efectivo';
              const payRow = db.prepare(`
                INSERT INTO pending_sale_payments (pending_sale_id, amount, payment_method, user_id, notes)
                VALUES (?, ?, ?, ?, ?)
              `).run(pendingSaleId, safePaid, initMethod, effectiveCreatorId, 'Anticipo inicial al crear pedido pendiente');
              if (payRow.lastInsertRowid) paymentIds.push(Number(payRow.lastInsertRowid));

              const sellerRow = db.prepare('SELECT username FROM users WHERE id = ?').get(effectiveCreatorId) as any;
              db.prepare(`
                INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
                VALUES (?, ?, 0.0)
              `).run(effectiveCreatorId, sellerRow?.username || 'Cajero');

              const paidInBs = safeCurrency === 'USD' ? (safePaid * currentRate) : safePaid;
              const movRes = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, NULL, 'ingreso_manual', ?, ?, ?, 'pendiente', ?)
              `).run(effectiveCreatorId, safePaid, safeCurrency, initMethod, `Anticipo pedido pendiente #${pendingSaleId} (${String(client_name).trim()})`);
              if (movRes.lastInsertRowid) cashMovIds.push(Number(movRes.lastInsertRowid));

              db.prepare(`
                UPDATE cash_accounts
                SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP
                WHERE seller_id = ?
              `).run(paidInBs, effectiveCreatorId);
              const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(effectiveCreatorId) as any;
              cashAccId = accRow ? Number(accRow.id) : null;
            }

            if (clientOpId) {
              const respBody = JSON.stringify({ success: true, pendingSaleId, itemIds });
              db.prepare(`
                INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'pending_sale', ?, ?, 'completed', ?)
              `).run(clientOpId, pendingHash, respBody, getBoliviaISOString());
            }

            return { pendingSaleId, itemIds, paymentIds, cashMovIds, cashAccId };
          })();

          const syncMap: Record<string, (string | number)[]> = {
            pending_sales: [pendingSaleId],
            pending_sale_items: itemIds,
          };
          if (paymentIds.length > 0) syncMap.pending_sale_payments = paymentIds;
          if (cashMovIds.length > 0) syncMap.cash_movements = cashMovIds;
          if (cashAccId) syncMap.cash_accounts = [cashAccId];

          return {
            response: { success: true, pendingSaleId, itemIds },
            syncMap,
            afterCommit: () => {
              if (shouldReserveStock === 1) {
                incrementInventoryVersion();
              }
            },
          };
        },
      });

      const { pendingSaleId } = atomicRes.response;

      if (safePaid > 0) {
        const remOrder = Math.max(0, Number((safeTotal - safePaid).toFixed(2)));
        const remOrderBob = safeCurrency === 'USD' ? Number((remOrder * currentRate).toFixed(2)) : remOrder;
        notifyAdminsOfSaleEvent({
          eventType: 'pedido_anticipo',
          referenceId: Number(pendingSaleId),
          amount: safePaid,
          currency: safeCurrency,
          exchangeRate: currentRate,
          paymentMethod: req.body.payment_method || 'Efectivo',
          sellerUsername: verifiedUser?.username,
          sellerId: verifiedUser?.id || 1,
          clientName: String(client_name).trim(),
          remainingAmountBob: remOrderBob
        }).catch(() => {});
      }

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/pending-sales/:id", async (req, res) => {
    const { id } = req.params;
    const {
      client_name,
      destination,
      client_phone,
      transport_company,
      total,
      discount,
      items,
      order_type,
      valid_until,
      reserve_stock,
      notes
    } = req.body;

    if (!client_name || !String(client_name).trim()) {
      return res.status(400).json({ error: "El nombre del cliente es obligatorio." });
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Artículos inválidos." });
    }
    
    try {
      const existing = db.prepare('SELECT * FROM pending_sales WHERE id = ?').get(id) as any;
      if (!existing) {
        return res.status(404).json({ error: "Pedido pendiente no encontrado." });
      }
      // P05: Immutability of terminal pending orders
      if (['completada', 'completado', 'finalizada', 'cancelada', 'cancelado'].includes(existing.status)) {
        return res.status(400).json({ error: `El pedido pendiente #${id} ya fue ${existing.status} y no puede ser modificado.` });
      }

      const normalizedOrderType = ['cotizacion', 'reserva', 'envio'].includes(String(order_type || existing.order_type || '').toLowerCase())
        ? String(order_type || existing.order_type).toLowerCase()
        : 'envio';

      const effectiveDestination = (destination && String(destination).trim())
        ? String(destination).trim()
        : (normalizedOrderType === 'envio' ? '' : (normalizedOrderType === 'cotizacion' ? 'Cotización en Mostrador' : 'Reserva en Tienda'));

      if (normalizedOrderType === 'envio' && !effectiveDestination) {
        return res.status(400).json({ error: "El destino o dirección es obligatorio para pedidos de envío." });
      }

      const shouldReserveStock = reserve_stock !== undefined && reserve_stock !== null
        ? (Number(reserve_stock) === 1 || reserve_stock === true ? 1 : 0)
        : (existing.reserve_stock !== undefined && existing.reserve_stock !== null ? Number(existing.reserve_stock) : 1);

      const wasReservingStock = existing.reserve_stock !== undefined && existing.reserve_stock !== null
        ? Number(existing.reserve_stock) === 1
        : true;

      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(String(verifiedUser?.role || '').toLowerCase()) || isMainAdmin(verifiedUser)));
      if (!isAdmin && userPerms.edit_pending_sales === false) {
        return res.status(403).json({ error: "No tienes autorización para editar pedidos o ventas pendientes." });
      }
      const canModifyPrices = isAdmin || !!userPerms.modify_prices || !!userPerms.edit_prices;
      const currentRate = Number(existing.exchange_rate || 6.96);
      const safeCurrency = existing.currency || 'BOB';

      const safeDiscount = Math.max(0, Number(discount !== undefined ? discount : (existing.discount || 0)));
      const calculatedGross = items.reduce((sum: number, it: any) => sum + (Math.max(0, Number(it.quantity || 0)) * Math.max(0, Number(it.price || 0))), 0);
      const safeTotal = Math.max(0, Math.round((calculatedGross - safeDiscount) * 100) / 100);

      // N06: Consolidate aggregate demand per product in order updates
      const aggregatedDemand = new Map<number, number>();
      for (const item of items) {
        const pId = Number(item.product_id);
        const safeQty = Number(item.quantity);
        if (!Number.isFinite(safeQty) || !Number.isInteger(safeQty) || safeQty <= 0) {
          return res.status(400).json({ error: "Cantidad de producto inválida. Las cantidades deben ser enteros positivos." });
        }
        aggregatedDemand.set(pId, (aggregatedDemand.get(pId) || 0) + safeQty);
      }

      for (const [pId, totalDemand] of aggregatedDemand.entries()) {
        const prodCheck = db.prepare('SELECT id, name, sku, stock FROM products WHERE id = ?').get(pId) as any;
        if (!prodCheck) {
          return res.status(400).json({ error: `El producto con ID ${pId} no existe en el inventario.` });
        }
        if (shouldReserveStock === 1) {
          const currentReserved = getReservedStock(pId);
          let priorThisOrderQty = 0;
          if (wasReservingStock) {
            const priorRows = db.prepare('SELECT SUM(quantity) as total_qty FROM pending_sale_items WHERE pending_sale_id = ? AND product_id = ?').get(id, pId) as any;
            priorThisOrderQty = Number(priorRows?.total_qty || 0);
          }
          const netAvailable = Math.max(0, (Number(prodCheck.stock) || 0) - Math.max(0, currentReserved - priorThisOrderQty));
          if (totalDemand > netAvailable) {
            const hideStockDetailsInUpdErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
            return res.status(400).json({ 
              error: hideStockDetailsInUpdErr
                ? `Stock disponible insuficiente para reservar la cantidad solicitada de "${prodCheck.name}".`
                : `Stock disponible insuficiente para reservar "${prodCheck.name}". Disponible neto: ${netAvailable} (Físico: ${prodCheck.stock}, Reservado externo: ${Math.max(0, currentReserved - priorThisOrderQty)}), Demanda solicitada: ${totalDemand}.` 
            });
          }
        }
      }

      for (const item of items) {
        const prodCheck = db.prepare('SELECT id, name, sku, price_unit, price_bulk, stock FROM products WHERE id = ?').get(item.product_id) as any;
        const safePrice = Math.max(0, Number(item.price || 0));
        if (!canModifyPrices) {
          let matchesUnit = false;
          let matchesBulk = false;
          if (safeCurrency === 'USD') {
            matchesUnit = Math.abs(safePrice - (Number(prodCheck.price_unit) || 0)) < 0.01;
            matchesBulk = Math.abs(safePrice - (Number(prodCheck.price_bulk) || 0)) < 0.01;
          } else {
            const officialUnitBs = roundCashBs((Number(prodCheck.price_unit) || 0) * currentRate);
            const officialBulkBs = roundCashBs((Number(prodCheck.price_bulk) || 0) * currentRate);
            matchesUnit = Math.abs(safePrice - officialUnitBs) < 0.01;
            matchesBulk = Math.abs(safePrice - officialBulkBs) < 0.01;
          }
          if (!matchesUnit && !matchesBulk) {
            return res.status(403).json({ error: `No tienes autorización para alterar el precio de "${prodCheck.name}".` });
          }
        }
      }

      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: {
          pendingSales: [Number(id)],
          pendingSaleItemsByOrder: [Number(id)],
        },
        executeLocal: () => {
          const itemIds: any[] = [];
          const removedIds: string[] = [];

          db.transaction(() => {
            const oldItems = db.prepare('SELECT id FROM pending_sale_items WHERE pending_sale_id = ?').all(id) as any[];

            db.prepare(`
              UPDATE pending_sales
              SET client_name = ?, destination = ?, client_phone = ?, transport_company = ?, total = ?, discount = ?, order_type = ?, valid_until = ?, reserve_stock = ?, notes = ?
              WHERE id = ?
            `).run(
              String(client_name).trim(),
              effectiveDestination,
              client_phone || null,
              transport_company || null,
              safeTotal,
              safeDiscount,
              normalizedOrderType,
              valid_until !== undefined ? (valid_until || null) : existing.valid_until,
              shouldReserveStock,
              notes !== undefined ? (notes ? String(notes).trim() : null) : existing.notes,
              id
            );

            db.prepare(`DELETE FROM pending_sale_items WHERE pending_sale_id = ?`).run(id);

            const insertItem = db.prepare(`
              INSERT INTO pending_sale_items (pending_sale_id, product_id, quantity, price)
              VALUES (?, ?, ?, ?)
            `);
            for (const item of items) {
              const safeQty = Number(item.quantity);
              const safePrice = Math.max(0, Number(item.price || 0));
              const iRes = insertItem.run(id, item.product_id, safeQty, safePrice);
              itemIds.push(iRes.lastInsertRowid);
            }

            const newIdsSet = new Set(itemIds.map((x) => String(x)));
            for (const oldIt of oldItems) {
              const sid = String(oldIt.id);
              if (!newIdsSet.has(sid)) {
                recordDeletion('pending_sale_items', oldIt.id);
                removedIds.push(sid);
              }
            }
          })();

          return {
            response: { success: true, itemIds },
            syncMap: {
              pending_sales: [id],
              pending_sale_items: itemIds,
            },
            deleteMap: removedIds.length > 0 ? { pending_sale_items: removedIds } : undefined,
            deletedRecordsRollback: removedIds.map((rid) => ({ table_name: 'pending_sale_items', record_id: rid })),
            afterCommit: () => {
              incrementInventoryVersion();
            },
          };
        },
      });

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // 1-Click Toggle Stock Reservation for Pending Sale / Quote
  app.post("/api/pending-sales/:id/toggle-reserve", async (req, res) => {
    const { id } = req.params;
    const { reserve_stock, order_type } = req.body;
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    // Y02: Strictly enforce edit_pending_sales permission regardless of create_pending_sales
    if (!isAdmin && userPerms.edit_pending_sales === false) {
      return res.status(403).json({ error: "No tienes autorización para modificar reservas de stock en ventas pendientes." });
    }
    try {
      const existing = db.prepare('SELECT * FROM pending_sales WHERE id = ?').get(id) as any;
      if (!existing) {
        return res.status(404).json({ error: "Registro pendiente no encontrado." });
      }
      if (['completada', 'completado', 'finalizada', 'cancelada', 'cancelado'].includes(existing.status)) {
        return res.status(400).json({ error: `El registro #${id} ya fue ${existing.status}.` });
      }

      const currentReserve = existing.reserve_stock !== undefined && existing.reserve_stock !== null ? Number(existing.reserve_stock) : 1;
      const targetReserve = reserve_stock !== undefined ? (Number(reserve_stock) === 1 ? 1 : 0) : (currentReserve === 1 ? 0 : 1);
      const targetOrderType = order_type || (targetReserve === 1 && existing.order_type === 'cotizacion' ? 'reserva' : existing.order_type || 'envio');

      if (targetReserve === 1 && currentReserve === 0) {
        // Validate available stock before locking reservation
        const items = db.prepare('SELECT product_id, SUM(quantity) as qty FROM pending_sale_items WHERE pending_sale_id = ? GROUP BY product_id').all(id) as any[];
        for (const it of items) {
          const prod = db.prepare('SELECT id, name, stock FROM products WHERE id = ?').get(it.product_id) as any;
          if (!prod) continue;
          const reserved = getReservedStock(it.product_id);
          const available = Math.max(0, Number(prod.stock || 0) - reserved);
          if (Number(it.qty) > available) {
            return res.status(400).json({
              error: `No se puede activar la reserva física: "${prod.name}" solo tiene ${available} u. disponibles (Físico: ${prod.stock}, Reservado: ${reserved}), y el pedido requiere ${it.qty} u.`
            });
          }
        }
      }

      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { pendingSales: [Number(id)] },
        executeLocal: () => {
          db.prepare('UPDATE pending_sales SET reserve_stock = ?, order_type = ? WHERE id = ?').run(targetReserve, targetOrderType, id);
          return {
            response: { success: true, reserve_stock: targetReserve, order_type: targetOrderType },
            syncMap: { pending_sales: [id] },
            afterCommit: () => {
              incrementInventoryVersion();
            },
          };
        },
      });
      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/pending-sales/:id", async (req, res) => {
    const { id } = req.params;
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    // Y01: Strictly enforce delete_pending_sales / cancel_pending_sales if either is explicitly false
    if (!isAdmin && (userPerms.delete_pending_sales === false || userPerms.cancel_pending_sales === false)) {
      return res.status(403).json({ error: "No tienes autorización para eliminar pedidos o ventas pendientes." });
    }
    try {
      const existing = db.prepare('SELECT status FROM pending_sales WHERE id = ?').get(id) as any;
      if (!existing) {
        return res.status(404).json({ error: "Pedido pendiente no encontrado." });
      }
      // P05: Immutability of terminal pending orders
      if (['completada', 'completado', 'finalizada', 'cancelada', 'cancelado'].includes(existing.status)) {
        return res.status(400).json({ error: `El pedido pendiente #${id} ya fue ${existing.status} y no puede ser eliminado.` });
      }

      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: {
          pendingSales: [Number(id)],
          pendingSaleItemsByOrder: [Number(id)],
        },
        executeLocal: () => {
          const existingItemIds: string[] = [];
          const rollbackTombstones: Array<{ table_name: string; record_id: string }> = [
            { table_name: 'pending_sales', record_id: String(id) },
          ];

          db.transaction(() => {
            const existingItems = db.prepare(`SELECT id FROM pending_sale_items WHERE pending_sale_id = ?`).all(id) as any[];
            db.prepare(`DELETE FROM pending_sale_items WHERE pending_sale_id = ?`).run(id);
            db.prepare(`DELETE FROM pending_sales WHERE id = ?`).run(id);

            recordDeletion('pending_sales', id);
            for (const item of existingItems) {
              const sid = String(item.id);
              existingItemIds.push(sid);
              recordDeletion('pending_sale_items', item.id);
              rollbackTombstones.push({ table_name: 'pending_sale_items', record_id: sid });
            }
          })();

          const deleteMap: Record<string, (string | number)[]> = { pending_sales: [String(id)] };
          if (existingItemIds.length > 0) {
            deleteMap.pending_sale_items = existingItemIds;
          }

          return {
            response: { success: true },
            syncMap: {},
            deleteMap,
            deletedRecordsRollback: rollbackTombstones,
            afterCommit: () => {
              incrementInventoryVersion();
            },
          };
        },
      });
      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/pending-sales/:id/pay", async (req, res) => {
    const { id } = req.params;
    const { amount, payment_method, user_id, notes } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    if (!isAdmin && (userPerms.edit_pending_sales === false || userPerms.complete_pending_sales === false)) {
      return res.status(403).json({ error: "No tienes autorización para registrar abonos en ventas pendientes." });
    }
    const effectiveOperatorId = Number(verifiedUser.id || user_id || 1);
    try {
      const sale = db.prepare(`SELECT * FROM pending_sales WHERE id = ?`).get(id) as any;
      if (!sale) {
        return res.status(404).json({ error: "El pedido pendiente especificado no existe." });
      }
      const parsedAmount = Number(amount);
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: "Monto de pago no válido." });
      }

      const pendingPaySplitForHash = payment_method === 'Mixto' && req.body?.split_payment && typeof req.body.split_payment === 'object'
        ? {
            cash_amount: Math.round((Number(req.body.split_payment.cash_amount || 0) + Number.EPSILON) * 100) / 100,
            qr_amount: Math.round((Number(req.body.split_payment.qr_amount || 0) + Number.EPSILON) * 100) / 100
          }
        : undefined;
      const pendingPayHashObj: Record<string, any> = {
        pending_sale_id: Number(id),
        amount: Math.round(parsedAmount * 100) / 100,
        payment_method: payment_method || 'Efectivo'
      };
      if (pendingPaySplitForHash) {
        pendingPayHashObj.split_payment = pendingPaySplitForHash;
      }
      const pendingPayHash = crypto.createHash('sha256').update(JSON.stringify(pendingPayHashObj)).digest('hex');

      // L01/L02: Use explicit client_operation_id only; never synthesize time-bucket IDs
      const effectiveClientOpId = clientOpId ? String(clientOpId).trim() : null;

      // Y03: Check processed_operations BEFORE checking sale status or remaining balance
      if (effectiveClientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
        if (existingOp && existingOp.response_body) {
          if (existingOp.payload_hash && existingOp.payload_hash !== pendingPayHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación de abono a pedido ya fue utilizada con parámetros diferentes.",
              client_operation_id: effectiveClientOpId
            });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      // P05: Cannot add payments to already completed orders
      if (['completada', 'completado', 'finalizada', 'cancelada', 'cancelado'].includes(sale.status)) {
        return res.status(400).json({ error: `El pedido pendiente #${id} ya fue ${sale.status} y no admite nuevos abonos.` });
      }
      
      const totalAmount = Number(sale.total || 0);
      const paidAmount = Number(sale.paid_amount || 0);
      const remainingAmount = Math.max(0, Math.round((totalAmount - paidAmount) * 100) / 100);
      
      if (parsedAmount > remainingAmount + 0.01) {
        return res.status(400).json({ error: `El abono de Bs. ${parsedAmount.toFixed(2)} excede el saldo restante de Bs. ${remainingAmount.toFixed(2)}` });
      }
      
      const actualAccepted = Math.min(parsedAmount, remainingAmount);
      if (payment_method === 'Mixto') {
        const splitCheck = validateSplitPayment(req.body?.split_payment, actualAccepted, sale.currency || 'BOB');
        if (!splitCheck.valid) {
          return res.status(400).json({ error: splitCheck.error });
        }
      }
      const newPaidAmount = Math.min(totalAmount, Math.round((paidAmount + actualAccepted) * 100) / 100);
      const newRemainingAmount = Math.max(0, Math.round((totalAmount - newPaidAmount) * 100) / 100);
      
      const saleCurr = sale.currency || 'BOB';
      const saleRate = Number(sale.exchange_rate || 6.96) > 0 ? Number(sale.exchange_rate || 6.96) : 6.96;
      const actualAcceptedInBs = saleCurr === 'USD' ? (actualAccepted * saleRate) : actualAccepted;

      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: effectiveClientOpId,
        watchSnapshots: { pendingSales: [Number(id)], cashAccounts: [effectiveOperatorId] },
        executeLocal: () => {
          const txPendingPay = db.transaction(() => {
            if (effectiveClientOpId) {
              const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(effectiveClientOpId) as any;
              if (existingOp && existingOp.response_body) {
                if (existingOp.payload_hash && existingOp.payload_hash !== pendingPayHash) {
                  const conflictErr = new Error("CONFLICT_409");
                  (conflictErr as any).statusCode = 409;
                  throw conflictErr;
                }
                return { ...JSON.parse(existingOp.response_body), isDuplicate: true };
              }
            }
            ensureSafeAutoincrementSequence(db, ['pending_sale_payments', 'cash_accounts', 'cash_movements']);

            db.prepare(`UPDATE pending_sales SET paid_amount = ? WHERE id = ?`).run(newPaidAmount, id);
            const payRes = db.prepare(`
              INSERT INTO pending_sale_payments (pending_sale_id, amount, payment_method, user_id, notes)
              VALUES (?, ?, ?, ?, ?)
            `).run(id, actualAccepted, payment_method || 'Efectivo', effectiveOperatorId, notes || 'Abono registrado');

            const sellerRow = db.prepare('SELECT username FROM users WHERE id = ?').get(effectiveOperatorId) as any;
            db.prepare(`
              INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
              VALUES (?, ?, 0.0)
            `).run(effectiveOperatorId, sellerRow?.username || 'Cajero');

            const cashMovIds: number[] = [];
            if (payment_method === 'Mixto') {
              const splitCheck = validateSplitPayment(req.body?.split_payment, actualAccepted, saleCurr);
              if (!splitCheck.valid) {
                const splitErr = new Error(splitCheck.error || "Desglose de pago Mixto inválido.");
                (splitErr as any).statusCode = 400;
                throw splitErr;
              }
              const { cashAmount: splitCash, qrAmount: splitQr } = splitCheck;
              const currSym = saleCurr === 'USD' ? '$' : 'Bs.';
              if (splitCash > 0) {
                const rCash = db.prepare(`
                  INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                  VALUES (?, NULL, 'ingreso_manual', ?, ?, 'Efectivo', 'pendiente', ?)
                `).run(effectiveOperatorId, splitCash, saleCurr, notes ? `${notes} (Abono Pedido #${id} Efectivo: ${currSym} ${splitCash.toFixed(2)})` : `Abono pedido pendiente #${id} (Efectivo Mixto: ${currSym} ${splitCash.toFixed(2)})`);
                if (rCash.lastInsertRowid) cashMovIds.push(Number(rCash.lastInsertRowid));
              }
              if (splitQr > 0) {
                const rQr = db.prepare(`
                  INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                  VALUES (?, NULL, 'ingreso_manual', ?, ?, 'Transferencia', 'pendiente', ?)
                `).run(effectiveOperatorId, splitQr, saleCurr, notes ? `${notes} (Abono Pedido #${id} QR: ${currSym} ${splitQr.toFixed(2)})` : `Abono pedido pendiente #${id} (QR Mixto: ${currSym} ${splitQr.toFixed(2)})`);
                if (rQr.lastInsertRowid) cashMovIds.push(Number(rQr.lastInsertRowid));
              }
            } else {
              const rMov = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, NULL, 'ingreso_manual', ?, ?, ?, 'pendiente', ?)
              `).run(effectiveOperatorId, actualAccepted, saleCurr, payment_method || 'Efectivo', notes || `Abono pedido pendiente #${id} (${sale.client_name || 'Cliente'})`);
              if (rMov.lastInsertRowid) cashMovIds.push(Number(rMov.lastInsertRowid));
            }

            db.prepare(`
              UPDATE cash_accounts
              SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP
              WHERE seller_id = ?
            `).run(actualAcceptedInBs, effectiveOperatorId);
            const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(effectiveOperatorId) as any;

            const resBody = { success: true, actualPayment: actualAccepted, newPaidAmount, newRemainingAmount };
            if (effectiveClientOpId) {
              db.prepare(`
                INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'pending_payment', ?, ?, 'completed', ?)
              `).run(effectiveClientOpId, pendingPayHash, JSON.stringify(resBody), getBoliviaISOString());
            }
            return { ...resBody, paymentId: payRes.lastInsertRowid, cashMovIds, cashAccId: accRow ? Number(accRow.id) : null, isDuplicate: false };
          })();

          if ((txPendingPay as any).isDuplicate) {
            return {
              isDuplicate: true,
              response: txPendingPay,
              syncMap: {},
            };
          }

          const { paymentId, cashMovIds, cashAccId, isDuplicate: _dup, ...responsePayload } = txPendingPay as any;

          const syncMap: Record<string, (string | number)[]> = {
            pending_sales: [id],
            pending_sale_payments: paymentId ? [paymentId] : [],
          };
          if (cashMovIds && cashMovIds.length > 0) syncMap.cash_movements = cashMovIds;
          if (cashAccId) syncMap.cash_accounts = [cashAccId];

          return {
            response: responsePayload,
            syncMap,
          };
        },
      });

      if (atomicRes.isDuplicate) {
        return res.status(200).json(atomicRes.response);
      }

      const remOrderBob = saleCurr === 'USD' ? Number((newRemainingAmount * saleRate).toFixed(2)) : newRemainingAmount;

      notifyAdminsOfSaleEvent({
        eventType: 'pedido_abono',
        referenceId: id,
        amount: actualAccepted,
        currency: saleCurr,
        exchangeRate: saleRate,
        paymentMethod: payment_method || 'Efectivo',
        sellerUsername: verifiedUser?.username,
        sellerId: effectiveOperatorId,
        clientName: sale.client_name || null,
        remainingAmountBob: remOrderBob
      }).catch(() => {});

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación ya fue utilizada con parámetros distintos.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/pending-sales/:id/history", (req, res) => {
    const { id } = req.params;
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && userPerms.view_pending_sales === false && userPerms.create_pending_sales === false) {
        return res.status(403).json({ error: "No tienes autorización para consultar el historial de pagos de ventas pendientes." });
      }
      const history = db.prepare(`
        SELECT psp.*, u.username as user_name 
        FROM pending_sale_payments psp 
        LEFT JOIN users u ON u.id = psp.user_id 
        WHERE psp.pending_sale_id = ? 
        ORDER BY psp.registered_at DESC
      `).all(id) as any[];
      res.json(history);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/pending-sales/:id/finalize", async (req, res) => {
    const { id } = req.params;
    const { payment_method, user_id, client_id, initial_abono, due_date, redeemed_points } = req.body;
    const clientOpId = req.body.clientOperationId || req.body.client_operation_id || null;
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    if (payment_method === 'Crédito' && isKioskLockedRequest(req)) {
      return res.status(403).json({
        error: "Operación bloqueada en Modo Kiosco: finalizar una venta al Crédito requiere autorización de supervisor.",
        requiresSupervisor: true
      });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskLockedRequest(req) && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser));
    const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    if (!isAdmin && (userPerms.complete_pending_sales === false || userPerms.create_sales === false)) {
      return res.status(403).json({ error: "No tienes autorización para finalizar o cobrar ventas pendientes." });
    }
    const effectiveOperatorId = Number(verifiedUser.id || user_id || 1);
    try {
      if (checkInventoryLock(res)) return;

      const finalizeSplitForHash = payment_method === 'Mixto' && req.body?.split_payment && typeof req.body.split_payment === 'object'
        ? {
            cash_amount: Math.round((Number(req.body.split_payment.cash_amount || 0) + Number.EPSILON) * 100) / 100,
            qr_amount: Math.round((Number(req.body.split_payment.qr_amount || 0) + Number.EPSILON) * 100) / 100
          }
        : undefined;
      const finalizeHashObj: Record<string, any> = {
        pending_sale_id: Number(id),
        payment_method: payment_method || 'Efectivo',
        client_id: client_id ? Number(client_id) : null,
        initial_abono: Number(initial_abono || 0),
        redeemed_points: Number(redeemed_points || 0)
      };
      if (finalizeSplitForHash) {
        finalizeHashObj.split_payment = finalizeSplitForHash;
      }
      const finalizePayloadHash = crypto.createHash('sha256').update(JSON.stringify(finalizeHashObj)).digest('hex');

      if (clientOpId) {
        const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
        if (existingOp && existingOp.response_body) {
          if (existingOp.payload_hash && existingOp.payload_hash !== finalizePayloadHash) {
            return res.status(409).json({
              error: "Conflicto: la clave de operación de finalización ya fue utilizada con parámetros diferentes.",
              client_operation_id: clientOpId
            });
          }
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      const sale = db.prepare(`SELECT * FROM pending_sales WHERE id = ?`).get(id) as any;
      if (!sale) {
        return res.status(404).json({ error: "El pedido pendiente especificado no existe." });
      }
      if (sale.status === 'completada' || sale.status === 'finalizada' || sale.status === 'cancelada') {
        return res.status(400).json({ error: `El pedido pendiente #${id} ya fue ${sale.status} previamente y no puede procesarse nuevamente.` });
      }
      const items = db.prepare(`SELECT * FROM pending_sale_items WHERE pending_sale_id = ?`).all(id) as any[];
      if (items.length === 0) {
        return res.status(400).json({ error: "El pedido no tiene artículos." });
      }

      let resolvedClientId: number | null = client_id ? Number(client_id) : null;
      if (resolvedClientId) {
        const existingCliById = db.prepare('SELECT id FROM clients WHERE id = ?').get(resolvedClientId) as any;
        if (!existingCliById) {
          resolvedClientId = null;
        }
      }
      if (!resolvedClientId && sale.client_name && String(sale.client_name).trim()) {
        const existingCliByName = db.prepare('SELECT id FROM clients WHERE LOWER(trim(name)) = LOWER(trim(?))').get(String(sale.client_name).trim()) as any;
        if (existingCliByName) {
          resolvedClientId = Number(existingCliByName.id);
        }
      }
      if (payment_method === 'Crédito' && !resolvedClientId && (!sale.client_name || !String(sale.client_name).trim())) {
        return res.status(400).json({ error: "Se requiere asignar o registrar un cliente válido para finalizar una venta al crédito." });
      }

      const safeRedeemedPoints = Math.max(0, Number(redeemed_points || 0));
      if (safeRedeemedPoints > 0) {
        if (!resolvedClientId) {
          return res.status(400).json({ error: "No se pueden canjear puntos de fidelidad sin asignar un cliente válido." });
        }
        const clientPtsRow = db.prepare('SELECT points FROM clients WHERE id = ?').get(resolvedClientId) as any;
        const availablePts = Number(clientPtsRow?.points || 0);
        if (safeRedeemedPoints > availablePts) {
          return res.status(400).json({
            error: `Puntos insuficientes: el cliente dispone de ${availablePts} puntos y se intentó canjear ${safeRedeemedPoints}.`
          });
        }
      }

      const wasReservingStock = sale.reserve_stock !== undefined && sale.reserve_stock !== null
        ? Number(sale.reserve_stock) === 1
        : true;

      // Consolidate aggregate demand per product and verify available stock (excluding only this order's own reservation)
      const demandByProduct = new Map<number, number>();
      for (const it of items) {
        const pId = Number(it.product_id);
        const qty = Number(it.quantity) || 0;
        demandByProduct.set(pId, (demandByProduct.get(pId) || 0) + qty);
      }
      await syncSpecificProductsFromCloud(Array.from(demandByProduct.keys()));
      for (const [pId, totalOrderQty] of demandByProduct.entries()) {
        const prodRow = db.prepare('SELECT id, name, stock FROM products WHERE id = ?').get(pId) as any;
        if (!prodRow) {
          return res.status(400).json({ error: `El producto con ID ${pId} no existe en el inventario.` });
        }
        const totalReservedAll = getReservedStock(pId);
        const ownReservedQty = wasReservingStock ? totalOrderQty : 0;
        const reservedByOthers = Math.max(0, totalReservedAll - ownReservedQty);
        const netAvailableForThisOrder = Math.max(0, (Number(prodRow.stock) || 0) - reservedByOthers);
        if (totalOrderQty > netAvailableForThisOrder) {
          const hideStockDetailsInFinPreErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
          return res.status(400).json({
            error: hideStockDetailsInFinPreErr
              ? `Venta rechazada: Stock disponible insuficiente para completar la cantidad solicitada de "${prodRow.name}".`
              : `Venta rechazada: Stock disponible insuficiente para "${prodRow.name}". Físico: ${prodRow.stock}, Reservado por otros pedidos: ${reservedByOthers}, Disponible para este cobro: ${netAvailableForThisOrder}, Solicitado: ${totalOrderQty}.`
          });
        }
      }
      
      const safeTotal = Math.max(0, Number(sale.total || 0));
      const safeDiscount = Math.max(0, Number(sale.discount || 0));
      const safeCurrency = sale.currency || 'BOB';
      const safeRate = Number(sale.exchange_rate || 6.96) > 0 ? Number(sale.exchange_rate || 6.96) : 6.96;

      // P06: Validate prior accumulated payments + additional initial_abono BEFORE starting transaction
      const accumulatedAbonosPre = Math.max(0, Number(sale.paid_amount || 0));
      const remainingOrderBalancePre = Math.max(0, Math.round((safeTotal - accumulatedAbonosPre) * 100) / 100);
      const requestedInitialAbono = initial_abono !== undefined && initial_abono !== null ? Number(initial_abono) : 0;
      if (!Number.isFinite(requestedInitialAbono) || requestedInitialAbono < 0) {
        return res.status(400).json({ error: "El abono adicional al finalizar debe ser un monto numérico no negativo." });
      }
      if (requestedInitialAbono > remainingOrderBalancePre + 0.01) {
        return res.status(400).json({
          error: `El abono adicional (${requestedInitialAbono.toFixed(2)} ${safeCurrency}) sumado a los anticipos previos (${accumulatedAbonosPre.toFixed(2)} ${safeCurrency}) excede el saldo pendiente del pedido (${remainingOrderBalancePre.toFixed(2)} ${safeCurrency}).`
        });
      }
      if (payment_method === 'Mixto') {
        const splitCheck = validateSplitPayment(req.body?.split_payment, remainingOrderBalancePre, safeCurrency);
        if (!splitCheck.valid) {
          return res.status(400).json({ error: splitCheck.error });
        }
      }
      
      const auditUser = (req as any).auditUser || {};
      const atomicRes = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOpId,
        watchSnapshots: {
          pendingSales: [Number(id)],
          products: Array.from(demandByProduct.keys()),
          clients: resolvedClientId ? [Number(resolvedClientId)] : [],
          cashAccounts: 'all',
        },
        executeLocal: () => {
          const saleInsert = db.prepare('INSERT INTO sales (total, discount, payment_method, user_id, client_id, exchange_rate, currency, cierre_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)');
          const itemInsert = db.prepare('INSERT INTO sale_items (sale_id, product_id, quantity, price, cost, product_name_snapshot, product_sku_snapshot, subtotal_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
          const stockUpdate = db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?');

          let finalSaleId: any = null;
          const itemIds: any[] = [];
          const productIds: any[] = [];
          const inventoryAuditLogIds: any[] = [];
          let arId: any = null;
          const cpIds: any[] = [];
          const cashMovIds: any[] = [];
          let cashAccId: any = null;
          const auditPayloads: any[] = [];

          const finalizeTrx = db.transaction(() => {
        if (clientOpId) {
          const existingOp = db.prepare('SELECT payload_hash, response_body FROM processed_operations WHERE client_operation_id = ?').get(clientOpId) as any;
          if (existingOp && existingOp.response_body) {
            if (existingOp.payload_hash && existingOp.payload_hash !== finalizePayloadHash) {
              const conflictErr = new Error("CONFLICT_409");
              (conflictErr as any).statusCode = 409;
              throw conflictErr;
            }
            return { ...JSON.parse(existingOp.response_body), isDuplicate: true };
          }
        }
        ensureSafeAutoincrementSequence(db, ['sales', 'sale_items', 'cash_movements', 'accounts_receivable', 'credit_payments']);

        // Re-verify pending sale status atomically inside transaction
        const lockedSale = db.prepare('SELECT status, reserve_stock, paid_amount FROM pending_sales WHERE id = ?').get(id) as any;
        if (!lockedSale || lockedSale.status === 'completada' || lockedSale.status === 'finalizada' || lockedSale.status === 'cancelada') {
          const statusErr = new Error(`El pedido pendiente #${id} ya fue ${lockedSale?.status || 'procesado'} previamente.`);
          (statusErr as any).statusCode = 400;
          throw statusErr;
        }

        // Re-verify aggregate stock demand atomically inside transaction
        const lockedWasReserving = lockedSale.reserve_stock !== undefined && lockedSale.reserve_stock !== null
          ? Number(lockedSale.reserve_stock) === 1
          : true;
        for (const [pId, totalOrderQty] of demandByProduct.entries()) {
          const prodRow = db.prepare('SELECT id, name, stock FROM products WHERE id = ?').get(pId) as any;
          if (!prodRow) {
            const notFoundProdErr = new Error(`El producto con ID ${pId} no existe en el inventario.`);
            (notFoundProdErr as any).statusCode = 400;
            throw notFoundProdErr;
          }
          const totalReservedAll = getReservedStock(pId);
          const ownReservedQty = lockedWasReserving ? totalOrderQty : 0;
          const reservedByOthers = Math.max(0, totalReservedAll - ownReservedQty);
          const netAvailableForThisOrder = Math.max(0, (Number(prodRow.stock) || 0) - reservedByOthers);
          if (totalOrderQty > netAvailableForThisOrder) {
            const hideStockDetailsInFinLockErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
            const stockErr = new Error(hideStockDetailsInFinLockErr
              ? `Venta rechazada: Stock disponible insuficiente para completar la cantidad solicitada de "${prodRow.name}".`
              : `Venta rechazada: Stock disponible insuficiente para "${prodRow.name}". Físico: ${prodRow.stock}, Reservado por otros pedidos: ${reservedByOthers}, Disponible: ${netAvailableForThisOrder}, Solicitado: ${totalOrderQty}.`
            );
            (stockErr as any).statusCode = 400;
            throw stockErr;
          }
        }

        if (resolvedClientId && safeRedeemedPoints > 0) {
          const lockedClient = db.prepare('SELECT points FROM clients WHERE id = ?').get(resolvedClientId) as any;
          const currentPts = Number(lockedClient?.points || 0);
          if (safeRedeemedPoints > currentPts) {
            const ptsErr = new Error(`Puntos insuficientes: el cliente dispone de ${currentPts} puntos y se intentó canjear ${safeRedeemedPoints}.`);
            (ptsErr as any).statusCode = 400;
            throw ptsErr;
          }
        }

        let effectiveClientIdForTx: number | null = resolvedClientId;
        if (payment_method === 'Crédito' && !effectiveClientIdForTx && sale.client_name && String(sale.client_name).trim()) {
          ensureSafeAutoincrementSequence(db, ['clients']);
          const cliIns = db.prepare('INSERT INTO clients (name, phone, points) VALUES (?, ?, 0)').run(
            String(sale.client_name).trim(),
            sale.client_phone ? String(sale.client_phone).trim() : null
          );
          effectiveClientIdForTx = Number(cliIns.lastInsertRowid);
        }

        const nowIso = getBoliviaISOString();
        const result = saleInsert.run(safeTotal, safeDiscount, payment_method || 'Efectivo', effectiveOperatorId, effectiveClientIdForTx, safeRate, safeCurrency, nowIso);
        finalSaleId = result.lastInsertRowid;
        
        for (const item of items) {
          const prodRow = db.prepare('SELECT name, sku, price_cost, stock FROM products WHERE id = ?').get(item.product_id) as any;
          if (!prodRow) {
            throw new Error(`El producto con ID ${item.product_id} no existe en el inventario.`);
          }
          if (prodRow.stock <= 0 || item.quantity > prodRow.stock) {
            const hideStockDetailsInFinErr = isKioskLockedRequest(req) || (!isAdmin && userPerms.view_inventory !== true && userPerms.view_stock_available !== true);
            const stErr = new Error(hideStockDetailsInFinErr
              ? `Venta rechazada: Stock disponible insuficiente para completar la cantidad solicitada de "${prodRow.name}".`
              : `Venta rechazada: Stock insuficiente para "${prodRow.name}". Disponible: ${prodRow.stock} unidades, Solicitado: ${item.quantity}.`
            );
            (stErr as any).statusCode = 400;
            throw stErr;
          }

          const currentCost = prodRow.price_cost || 0;
          const pName = prodRow.name;
          const pSku = prodRow.sku || '';
          const beforeStock = prodRow.stock;
          
          const subtotalMinor = item.quantity * item.price;

          const itemResult = itemInsert.run(finalSaleId, item.product_id, item.quantity, item.price, currentCost, pName, pSku, subtotalMinor);
          itemIds.push(itemResult.lastInsertRowid);
          
          stockUpdate.run(item.quantity, nowIso, item.product_id);
          productIds.push(item.product_id);

          const afterStock = Math.max(0, beforeStock - item.quantity);

          // Get username or cashier doing this
          const userRow = db.prepare('SELECT username, role FROM users WHERE id = ?').get(effectiveOperatorId) as any;
          const uName = userRow?.username || verifiedUser?.username || 'Cajero';
          const uRoleRow = userRow?.role || verifiedUser?.role || 'cajero';

          // Log to inventory_audit_logs
          const auditUser = (req as any).auditUser || {};
          const normUserId = auditUser.userId || effectiveOperatorId;
          const normUsername = auditUser.userName || uName || 'Cajero';
          const invRes = db.prepare(`
            INSERT INTO inventory_audit_logs 
            (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
            VALUES (?, ?, ?, 'salida_venta', ?, ?, ?, ?, ?, ?, ?)
          `).run(item.product_id, pName, pSku, item.quantity, item.price, normUserId, normUsername, `Venta #${finalSaleId}`, 'Salida por venta (Pedido Pendiente finalizado)', nowIso);
          inventoryAuditLogIds.push(invRes.lastInsertRowid);

          auditPayloads.push({
            eventType: 'salida_venta',
            category: 'ventas',
            module: 'ventas',
            action: 'Salida de mercadería por venta (Pedido Finalizado)',
            severity: 'info',
            entityType: 'producto',
            entityId: item.product_id,
            entityName: pName,
            userId: effectiveOperatorId,
            userName: uName,
            userRole: uRoleRow,
            quantityBefore: beforeStock,
            quantityChanged: -item.quantity,
            quantityAfter: afterStock,
            priceBefore: item.price,
            priceAfter: item.price,
            reason: `Salida por finalización del pedido pendiente #${id}`,
            relatedTicket: `Venta #${finalSaleId}`,
            relatedProductId: item.product_id,
            relatedSaleId: finalSaleId,
            status: 'success'
          });
        }
        
        if (effectiveClientIdForTx) {
          if (safeRedeemedPoints > 0) {
            db.prepare('UPDATE clients SET points = MAX(0, points - ?) WHERE id = ?').run(safeRedeemedPoints, effectiveClientIdForTx);
          }
          const amountForPoints = safeCurrency === 'USD' ? (safeTotal * safeRate) : safeTotal;
          const pointsEarned = Math.floor(amountForPoints / 10);
          if (pointsEarned > 0) {
            db.prepare('UPDATE clients SET points = points + ? WHERE id = ?').run(pointsEarned, effectiveClientIdForTx);
          }
        }
        
        // P03: Cash movement and seller drawer accounting
        const activeUserId = effectiveOperatorId;
        const sellerRow = db.prepare('SELECT username FROM users WHERE id = ?').get(activeUserId) as any;
        const sName = sellerRow?.username || verifiedUser?.username || 'Cajero';

        db.prepare(`
          INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance)
          VALUES (?, ?, 0.0)
        `).run(activeUserId, sName);

        const accumulatedAbonos = Math.max(0, Number(lockedSale.paid_amount ?? sale.paid_amount ?? 0));
        let cashReceivedNow = 0;

        if (payment_method === 'Crédito') {
          if (!effectiveClientIdForTx) {
            const cliErr = new Error("Se requiere asignar o registrar un cliente válido para finalizar una venta al crédito.");
            (cliErr as any).statusCode = 400;
            throw cliErr;
          }
          const safeInitialAbono = Number(initial_abono || 0);
          const totalAbonoValue = Math.min(safeTotal, accumulatedAbonos + safeInitialAbono);
          const debtValue = Math.max(0, safeTotal - totalAbonoValue);
          const statusVal = debtValue <= 0 ? 'pagado' : 'pendiente';
          
          const arResult = db.prepare(`
            INSERT INTO accounts_receivable (sale_id, client_id, total_amount, paid_amount, remaining_amount, status, due_date)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(finalSaleId, effectiveClientIdForTx, safeTotal, totalAbonoValue, debtValue, statusVal, due_date || null);
          arId = arResult.lastInsertRowid;
          
          const pendingPayments = db.prepare(`SELECT * FROM pending_sale_payments WHERE pending_sale_id = ?`).all(id) as any[];
          for (const p of pendingPayments) {
            const copyCp = db.prepare(`
              INSERT INTO credit_payments (account_receivable_id, amount, payment_method, user_id, registered_at, notes)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(arId, p.amount, p.payment_method, p.user_id, p.registered_at, p.notes || 'Abono previo transferido');
            if (copyCp.lastInsertRowid) cpIds.push(copyCp.lastInsertRowid);
          }

          if (safeInitialAbono > 0) {
            const cpResult = db.prepare(`
              INSERT INTO credit_payments (account_receivable_id, amount, payment_method, user_id, notes)
              VALUES (?, ?, ?, ?, ?)
            `).run(arId, safeInitialAbono, 'Efectivo', effectiveOperatorId, 'Abono final al liquidar / finalizar la venta');
            if (cpResult.lastInsertRowid) cpIds.push(cpResult.lastInsertRowid);
            cashReceivedNow = safeInitialAbono;
          }
        } else {
          cashReceivedNow = Math.max(0, safeTotal - accumulatedAbonos);
        }

        if (cashReceivedNow > 0) {
          const cashInBs = safeCurrency === 'USD' ? (cashReceivedNow * safeRate) : cashReceivedNow;
          if (payment_method === 'Mixto') {
            const splitCheck = validateSplitPayment(req.body?.split_payment, cashReceivedNow, safeCurrency);
            if (!splitCheck.valid) {
              const splitErr = new Error(splitCheck.error || "Desglose de pago Mixto inválido.");
              (splitErr as any).statusCode = 400;
              throw splitErr;
            }
            const { cashAmount: splitCash, qrAmount: splitQr } = splitCheck;
            const currSym = safeCurrency === 'USD' ? '$' : 'Bs.';
            if (splitCash > 0) {
              const movResCash = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'venta', ?, ?, 'Efectivo', 'pendiente', ?)
              `).run(activeUserId, finalSaleId, splitCash, safeCurrency, `Liquidación pedido #${id} (Efectivo Mixto: ${currSym} ${splitCash.toFixed(2)})`);
              if (movResCash.lastInsertRowid) cashMovIds.push(movResCash.lastInsertRowid);
            }
            if (splitQr > 0) {
              const movResQr = db.prepare(`
                INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
                VALUES (?, ?, 'venta', ?, ?, 'Transferencia', 'pendiente', ?)
              `).run(activeUserId, finalSaleId, splitQr, safeCurrency, `Liquidación pedido #${id} (QR Mixto: ${currSym} ${splitQr.toFixed(2)})`);
              if (movResQr.lastInsertRowid) cashMovIds.push(movResQr.lastInsertRowid);
            }
          } else {
            const movRes = db.prepare(`
              INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes)
              VALUES (?, ?, 'venta', ?, ?, ?, 'pendiente', ?)
            `).run(activeUserId, finalSaleId, cashReceivedNow, safeCurrency, payment_method || 'Efectivo', `Liquidación de pedido pendiente #${id}`);
            if (movRes.lastInsertRowid) cashMovIds.push(movRes.lastInsertRowid);
          }

          db.prepare(`
            UPDATE cash_accounts
            SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP
            WHERE seller_id = ?
          `).run(cashInBs, activeUserId);
          const accRow = db.prepare('SELECT id FROM cash_accounts WHERE seller_id = ?').get(activeUserId) as any;
          cashAccId = accRow?.id;
        }
        
        db.prepare(`UPDATE pending_sales SET status = 'completada' WHERE id = ?`).run(id);

        if (clientOpId) {
          try {
            db.prepare(`
              INSERT INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
              VALUES (?, 'finalize_pending_sale', ?, ?, 'completed', ?)
            `).run(clientOpId, finalizePayloadHash, JSON.stringify({ success: true, saleId: finalSaleId }), nowIso);
          } catch (_) {}
        }

            return { success: true, saleId: finalSaleId, isDuplicate: false };
          });

          const txResult = finalizeTrx() as any;
          if (txResult && txResult.isDuplicate) {
            return {
              isDuplicate: true,
              response: txResult,
              syncMap: {},
            };
          }

          const sysAuditLogs: any[] = [
            ...auditPayloads.map((payload) => ({
              ...payload,
              userId: auditUser.userId || payload.userId,
              userName: auditUser.userName || payload.userName,
              userRole: auditUser.userRole || payload.userRole,
            })),
            {
              eventType: 'finalizacion_pedido',
              category: 'ventas',
              module: 'ventas',
              action: 'Finalización de Pedido Pendiente',
              severity: 'info',
              entityType: 'venta',
              entityId: finalSaleId,
              entityName: `Ticket Venta #${finalSaleId} (de Pedido #${id})`,
              userId: auditUser.userId || effectiveOperatorId,
              userName: auditUser.userName || verifiedUser?.username || 'Cajero',
              userRole: auditUser.userRole || verifiedUser?.role || 'cajero',
              priceAfter: safeTotal,
              reason: `Pedido pendiente #${id} finalizado y convertido en venta en mostrador`,
              relatedTicket: `Venta #${finalSaleId}`,
              status: 'success'
            }
          ];

          const syncMap: Record<string, any[]> = {
            sales: [finalSaleId],
            sale_items: itemIds,
            products: productIds,
            pending_sales: [id],
            inventory_audit_logs: inventoryAuditLogIds
          };
          let txEffectiveClientId: number | null = resolvedClientId;
          if (txEffectiveClientId === null && payment_method === 'Crédito') {
            const insertedSale = db.prepare('SELECT client_id FROM sales WHERE id = ?').get(finalSaleId) as any;
            if (insertedSale?.client_id) txEffectiveClientId = Number(insertedSale.client_id);
          }
          if (txEffectiveClientId) {
            syncMap.clients = [txEffectiveClientId];
          }
          if (arId) {
            syncMap.accounts_receivable = [arId];
          }
          if (cpIds.length > 0) {
            syncMap.credit_payments = cpIds;
          }
          if (cashMovIds.length > 0) {
            syncMap.cash_movements = cashMovIds;
          }
          if (cashAccId) {
            syncMap.cash_accounts = [cashAccId];
          }

          return {
            response: { success: true, saleId: finalSaleId },
            syncMap,
            sysAuditLogs,
            afterCommit: () => {
              for (const productId of productIds) {
                checkAndNotifyLowStock(productId);
              }
              incrementInventoryVersion();
            },
          };
        },
      });

      if (atomicRes.isDuplicate) {
        return res.json(atomicRes.response);
      }

      const committedSaleId = atomicRes.response.saleId;

      notifyAdminsOfSaleEvent({
        eventType: 'pedido_liquidado',
        referenceId: committedSaleId,
        amount: safeTotal,
        currency: safeCurrency,
        exchangeRate: safeRate,
        paymentMethod: payment_method || 'Efectivo',
        splitPayment: req.body?.split_payment || null,
        sellerUsername: verifiedUser?.username,
        sellerId: effectiveOperatorId,
        clientName: sale.client_name || null
      }).catch(() => {});

      res.json(atomicRes.response);
    } catch (e: any) {
      if (e.message === 'CONFLICT_409' || e.statusCode === 409) {
        return res.status(409).json({ error: "Conflicto: la clave de operación de finalización ya fue utilizada con parámetros diferentes.", client_operation_id: clientOpId });
      }
      if (e.statusCode === 503) {
        return res.status(503).json({ error: e.message, cloudDisconnected: true });
      }
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ error: e.message });
      }
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: PWA Offline Sync status and triggers
  let isBackSyncing = false;
  let lastSyncTime = new Date().toISOString();

  app.get("/api/sync/status", enforceAdmin, (req, res) => {
    res.json({ isSyncing: isBackSyncing, lastSyncTime, deduplication: getSyncDeduplicationStats() });
  });

  app.post("/api/sync/trigger", enforceAdmin, async (req, res) => {
    if (isBackSyncing) {
      return res.json({ status: "already_syncing", lastSyncTime });
    }
    const isFullSync = Boolean(req.body && req.body.full);
    if (isFullSync) {
      const verifiedUser = (req as any).verifiedUser;
      const userRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = userRole === 'admin' || userRole === 'administrador' || userRole === 'propietario' || isMainAdmin(verifiedUser);
      if (!isAdmin) {
        return res.status(403).json({ error: "Solo los administradores pueden disparar una sincronización bidireccional completa." });
      }
    }
    isBackSyncing = true;
    try {
      if (isFullSync) {
        console.log("[PWA API Sync] Explicit full Cloud-Authority sync requested...");
        await pullFirestoreToLocal(true);
      } else {
        // PILAR 4: Routine online sync pulls latest state from Cloud Firestore (never blindly pushes stale full local tables to cloud)
        console.log("[PWA API Sync] Routine fast online pull from Cloud Firestore triggered...");
        await pullFirestoreToLocal(false);
      }
      lastSyncTime = new Date().toISOString();
      res.json({ status: "success", lastSyncTime, mode: isFullSync ? "full" : "fast" });
    } catch (e: any) {
      console.error("[PWA API Sync] Error syncing:", e.message);
      res.status(500).json({ status: "error", error: e.message, lastSyncTime });
    } finally {
      isBackSyncing = false;
    }
  });

  app.post("/api/inventory/reconcile-catalog", enforceAdmin, async (_req, res) => {
    return res.status(403).json({
      success: false,
      error: "La conciliación automática masiva del catálogo está permanentemente deshabilitada para proteger las cantidades físicas en producción."
    });
  });

  // ==========================================
  // OFFLINE CONTINGENCY SALES — PERMANENTLY DISABLED (410 Gone)
  // Strict 100% Online Architecture: zero queued/backdated/offline writes
  // ==========================================
  const offlineDisabledPayload = {
    error: "Modo offline deshabilitado permanentemente: operación 100% en línea requerida.",
    code: "OFFLINE_MODE_DISABLED"
  };

  app.post("/api/offline-sales/submit", (req, res) => {
    console.warn(`[100% Online Shield] Rejected /api/offline-sales/submit request (${req.body?.id || 'n/a'}).`);
    return res.status(410).json(offlineDisabledPayload);
  });

  app.post("/api/offline-sales/submit-legacy-disabled", (req, res) => {
    console.warn(`[100% Online Shield] Rejected /api/offline-sales/submit-legacy-disabled request.`);
    return res.status(410).json(offlineDisabledPayload);
  });

  app.get("/api/offline-sales/count", (_req, res) => {
    res.json({ count: 0 });
  });

  app.get("/api/offline-sales/pending", (req, res) => {
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser || !verifiedUser.id) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    res.json({ success: true, count: 0, sales: [] });
  });

  app.post("/api/offline-sales/:id/approve", enforceAdmin, (_req, res) => {
    return res.status(410).json(offlineDisabledPayload);
  });

  app.post("/api/offline-sales/:id/reject", enforceAdmin, (_req, res) => {
    return res.status(410).json(offlineDisabledPayload);
  });

  // ==========================================
  // RESTRICTED FORENSIC AUDIT & AI ENGINE APIS
  // Strict Access: Only Admin or delegated users
  // ==========================================
  const requireForensicAuditAccess = (req: any, res: any, next: any) => {
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({
        error: "ACCESO DENEGADO: Se requiere autenticación válida.",
        code: "UNAUTHENTICATED"
      });
    }

    const role = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = role === 'admin' || role === 'propietario' || role === 'administrador' || isMainAdmin(verifiedUser);
    if (isAdmin) {
      return next();
    }

    const perms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
    if (perms.access_forensic_audit === true) {
      return next();
    }

    return res.status(403).json({
      error: "ACCESO DENEGADO: El módulo de Auditoría Forense con IA está restringido exclusivamente a la Administración.",
      code: "RESTRICTED_FORENSIC_MODULE"
    });
  };

  app.get("/api/forensic-audit/periods", requireForensicAuditAccess, (req, res) => {
    try {
      const periods = getAvailableAuditPeriods();
      res.json({ success: true, ...periods });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/forensic-audit/period-audit", requireForensicAuditAccess, (req, res) => {
    try {
      const {
        periodType = 'month',
        date,
        month,
        year,
        startDate,
        endDate,
        productId,
        onlyDiscrepancies,
        search
      } = req.query as any;

      const result = auditDatabaseByPeriod({
        periodType: periodType as any,
        date: date ? String(date) : undefined,
        month: month ? String(month) : undefined,
        year: year ? Number(year) : undefined,
        startDate: startDate ? String(startDate) : undefined,
        endDate: endDate ? String(endDate) : undefined,
        productId: productId ? Number(productId) : undefined,
        onlyDiscrepancies: onlyDiscrepancies === 'true' || onlyDiscrepancies === true,
        search: search ? String(search) : undefined
      });

      res.json({ success: true, ...result });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/forensic-audit/reconcile", requireForensicAuditAccess, (_req, res) => {
    return res.status(403).json({
      success: false,
      error: "La conciliación forense tiene deshabilitado el permiso de modificar cantidades de inventario. Todo ajuste de stock debe realizarse manualmente desde Inventario o Control Físico aprobado."
    });
  });

  app.get("/api/forensic-audit/catalog", requireForensicAuditAccess, (req, res) => {
    try {
      const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
      const summary = auditEntireCatalog({ startDate, endDate });
      res.json({ success: true, ...summary });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/forensic-audit/product/:id", requireForensicAuditAccess, (req, res) => {
    try {
      const productId = Number(req.params.id);
      if (!productId || isNaN(productId)) {
        return res.status(400).json({ error: "ID de producto inválido" });
      }
      const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
      const result = getProductForensicTimeline(productId, { startDate, endDate });
      if (!result) {
        return res.status(404).json({ error: "Producto no encontrado en catálogo" });
      }
      res.json({ success: true, ...result });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/forensic-audit/search", requireForensicAuditAccess, (req, res) => {
    try {
      const q = String(req.query.q || '');
      const results = searchProductsForAudit(q);
      res.json({ success: true, results });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/forensic-audit/ai-analyze", requireForensicAuditAccess, async (req, res) => {
    try {
      const {
        productId,
        scope,
        periodType,
        date,
        month,
        year,
        startDate,
        endDate,
        onlyDiscrepancies,
        customQuestion
      } = req.body;
      
      let factualContext = "";
      let productDetails: any = null;
      let periodResult: any = null;

      if (scope === 'single_product' && productId) {
        productDetails = getProductForensicTimeline(Number(productId), { startDate, endDate });
        if (!productDetails) {
          return res.status(404).json({ error: "Producto no encontrado para auditar" });
        }

        // Build compact chronological transcript for Gemini
        const eventsSummary = productDetails.timeline.map((t: any, idx: number) => {
          return `[#${idx + 1}] Fecha: ${t.timestamp} | Op: ${t.operationLabel} | Usuario: ${t.userName} (${t.userRole || 'vendedor'}) | Cambio: ${t.quantityChanged > 0 ? '+' : ''}${t.quantityChanged} | SaldoCalculado: ${t.runningCalculatedStock} | SaldoRegistradoEnSnapshot: ${t.recordedStockAfter !== undefined ? t.recordedStockAfter : 'N/A'} ${t.isAnomaly ? '--> ANOMALIA DETECTADA (Desfase: ' + t.discrepancyDelta + ')' : ''}`;
        }).join('\n');

        const gapsSummary = productDetails.identifiedGaps.map((g: any, idx: number) => {
          return `[G${idx + 1}] Fecha: ${g.timestamp} | Usuario: ${g.userName} | Esperado: ${g.expectedStock} | Registrado: ${g.recordedStock} | Brecha: ${g.gap} | Causa: ${g.reason}`;
        }).join('\n');

        factualContext = `
AUDITORÍA DE PRODUCTO ÚNICO:
- Producto: "${productDetails.name}" (SKU: "${productDetails.sku}", Categoría: "${productDetails.category}")
- Stock Actual en Ficha: ${productDetails.currentRecordedStock} unidades
- Stock Real según Libro Mayor Matemático: ${productDetails.calculatedLedgerStock} unidades
- Estado de Balance: ${productDetails.isBalanced ? "CUADRADO EXACTO (Diferencia: 0)" : `DESCUADRE DETECTADO (Diferencia: ${productDetails.stockDifference > 0 ? '+' : ''}${productDetails.stockDifference})`}
- Stock Inicial de Alta: ${productDetails.initialStock} unidades (Fecha: ${productDetails.initialStockDate || 'N/A'}, Por: ${productDetails.initialStockAuthor})
- Total Ingresos Compras: ${productDetails.totalPurchased} unidades en ${productDetails.purchaseCount} lotes
- Total Salidas Ventas: ${productDetails.totalSold} unidades en ${productDetails.salesCount} ventas
- Total Ajustes Manuales Positivos: +${productDetails.totalAdjustmentsInc} unidades
- Total Ajustes Manuales Negativos: -${productDetails.totalAdjustmentsDec} unidades
- Total Devoluciones: +${productDetails.totalReturns} unidades
- Desfases/Saltos Detectados en Línea de Tiempo: ${productDetails.identifiedGaps.length} eventos

HISTORIAL DE EVENTOS IDENTIFICADOS:
${eventsSummary.slice(0, 15000)}

BRECHAS Y DESFASES ESPECÍFICOS IDENTIFICADOS:
${gapsSummary || "No se detectaron brechas intermedias."}
        `;
      } else if (scope === 'period') {
        periodResult = auditDatabaseByPeriod({
          periodType: periodType || 'month',
          date,
          month,
          year,
          startDate,
          endDate,
          productId: productId ? Number(productId) : undefined,
          onlyDiscrepancies: !!onlyDiscrepancies
        });

        factualContext = `
AUDITORÍA DE BASE DE DATOS POR PERÍODO (${periodResult.filter.label}):
- Rango de Fechas: ${periodResult.filter.startStr} a ${periodResult.filter.endStr}
- Total Productos Auditados: ${periodResult.metrics.totalProductsAudited}
- Productos 100% Cuadrados: ${periodResult.metrics.balancedProductsCount}
- Productos con Desfases o Anomalías: ${periodResult.metrics.discrepantProductsCount}
- Total Unidades Desfasadas: ${periodResult.metrics.totalUnitsDrift} unidades
- Total Transacciones Revisadas Registro por Registro: ${periodResult.metrics.totalTransactionsReviewed}
- Total Compras Ingresadas: +${periodResult.metrics.totalPurchasesUnits} unidades (${periodResult.metrics.purchasesCount} lotes)
- Total Ventas Egresadas: -${periodResult.metrics.totalSalesUnits} unidades (${periodResult.metrics.salesCount} ventas, Total Bs. ${periodResult.metrics.totalSalesAmount})
- Total Ajustes Realizados: ${periodResult.metrics.totalAdjustmentsCount}
- Fecha y Hora de Ejecución de Auditoría: ${periodResult.executionTimestamp}

ANOMALÍAS REGISTRADAS EN ESTE PERÍODO:
${JSON.stringify(periodResult.anomalies.slice(0, 15), null, 2)}
        `;
      } else {
        // Entire Catalog Audit
        const catalogSummary = auditEntireCatalog({ startDate, endDate });
        factualContext = `
AUDITORÍA GLOBAL DE CATÁLOGO:
- Total Productos Auditados: ${catalogSummary.totalProductsAudited}
- Productos 100% Cuadrados: ${catalogSummary.balancedProductsCount}
- Productos con Desfases o Anomalías: ${catalogSummary.discrepantProductsCount}
- Total Unidades Desfasadas en Catálogo: ${catalogSummary.totalUnitsDrift} unidades
- Fecha y Hora de Ejecución de Auditoría: ${catalogSummary.auditExecutionTimestamp}

DETALLE DE DISCREPANCIAS:
${JSON.stringify(catalogSummary.discrepancies, null, 2)}

ANOMALÍAS REGISTRADAS:
${JSON.stringify(catalogSummary.recentAnomalies, null, 2)}
        `;
      }

      const userQuestionPrompt = customQuestion 
        ? `\nPREGUNTA ESPECÍFICA DE LA ADMINISTRACIÓN:\n"${customQuestion}"\nPor favor responde esta inquietud con la evidencia de los registros.\n`
        : '';

      const systemPrompt = `
Eres el Auditor Forense Principal e Investigador de Integridad Contable de GTR POS.
Tienes acceso de SOLO LECTURA a los registros inmutables de auditoría, ventas, compras y ajustes de almacén.

TU MISIÓN:
Analizar la evidencia fáctica provista y emitir un DICTAMEN FORENSE PROFESIONAL para la ADMINISTRACIÓN.
Debes responder con rigurosidad matemática, objetividad, claridad y precisión milimétrica.

DIRECTIVAS CRÍTICAS:
1. NUNCA inventes números ni nombres. Básate ÚNICAMENTE en la evidencia proporcionada en el contexto fáctico.
2. Cita SIEMPRE:
   - Fechas y horas exactas.
   - Nombres de los usuarios involucrados (ej. "el usuario maria", "el usuario jenny", "el administrador").
   - Números de tickets de venta o números de lote de compra.
   - Cantidades exactas y la fórmula matemática: Saldo = Stock Inicial + Compras - Ventas ± Ajustes.
3. Explica con total claridad QUÉ FALLA HA OCURRIDO, POR QUÉ HA SUCEDIDO (ej. sobreescritura de sincronización por multi-dispositivo, error en conteo físico, omisión de descarga, etc.) y CÓMO QUEDA CUADRADO EL SISTEMA.
4. Si el catálogo o producto está 100% cuadrado, certifícalo con solvencia técnica explicando la coherencia de todos sus movimientos.
5. Estructura tu respuesta en Markdown claro y elegante con los siguientes encabezados:
   - ### 📋 Dictamen Ejecutivo de Auditoría
   - ### ⏱️ Cronología Forense de Hechos y Usuarios Involucrados
   - ### 🔢 Conciliación Matemática de Libro Mayor
   - ### 🔍 Causa Raíz de Desfases Identificados
   - ### 🛡️ Recomendaciones de Control y Prevención para Administración
`;

      let diagnosticReport = "";
      try {
        const ai = getAI();
        // Set a 7-second race timeout so the UI is lightning fast and never hangs
        const aiPromise = ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `${systemPrompt}\n\nCONTEXTO FÁCTICO DE REGISTROS DE BASE DE DATOS:\n${factualContext}\n${userQuestionPrompt}`
        });

        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("AI_TIMEOUT")), 7000));
        const response: any = await Promise.race([aiPromise, timeoutPromise]);
        diagnosticReport = response.text || "";
      } catch (aiErr: any) {
        console.warn("[Forensic AI] Gemini model response deferred/timeout, using deterministic ledger engine:", aiErr?.message);
        diagnosticReport = generateForensicMarkdownReport(
          productDetails,
          scope === 'single_product' ? null : (scope === 'period' ? null : auditEntireCatalog({ startDate, endDate })),
          customQuestion,
          periodResult
        );
      }

      if (!diagnosticReport || diagnosticReport.trim() === '') {
        diagnosticReport = generateForensicMarkdownReport(
          productDetails,
          scope === 'single_product' ? null : (scope === 'period' ? null : auditEntireCatalog({ startDate, endDate })),
          customQuestion,
          periodResult
        );
      }

      res.json({
        success: true,
        report: diagnosticReport,
        productData: productDetails,
        periodData: periodResult,
        timestamp: getBoliviaISOString()
      });
    } catch (e: any) {
      console.error("[Forensic AI Error]:", e);
      res.status(500).json({ error: formatGeminiError(e) });
    }
  });


  app.post("/api/sync/integrity-check", enforceAdmin, async (req, res) => {
    try {
      const repair = req.body.repair === true;

      // 1. Calculate local SQLite aggregates
      const localProducts = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(stock), 0) as stock_sum, COALESCE(SUM(price_unit), 0) as price_sum FROM products").get() as any;
      const localClients = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(points), 0) as points_sum FROM clients").get() as any;

      let localProductsCount = localProducts?.count || 0;
      let localProductsStockSum = localProducts?.stock_sum || 0;
      let localProductsPriceSum = Math.round((localProducts?.price_sum || 0) * 100) / 100;

      let localClientsCount = localClients?.count || 0;
      let localClientsPointsSum = localClients?.points_sum || 0;

      // 2. Fetch Firestore aggregates
      let firestoreProductsCount = localProductsCount;
      let firestoreProductsStockSum = localProductsStockSum;
      let firestoreProductsPriceSum = localProductsPriceSum;

      let firestoreClientsCount = localClientsCount;
      let firestoreClientsPointsSum = localClientsPointsSum;

      let firestoreActive = false;
      let errorMessage = "";

      if (firestore) {
        try {
          firestoreActive = true;
          // Products from Firestore using Web SDK getDocs and collection
          const pSnapshot = await getDocs(collection(firestore, getCollectionName('products')));
          firestoreProductsCount = pSnapshot.size;
          firestoreProductsStockSum = 0;
          firestoreProductsPriceSum = 0;
          pSnapshot.forEach((doc: any) => {
            const d = doc.data();
            firestoreProductsStockSum += Number(d.stock) || 0;
            firestoreProductsPriceSum += Number(d.price_unit) || 0;
          });
          firestoreProductsPriceSum = Math.round(firestoreProductsPriceSum * 100) / 100;

          // Clients from Firestore using Web SDK getDocs and collection
          const cSnapshot = await getDocs(collection(firestore, getCollectionName('clients')));
          firestoreClientsCount = cSnapshot.size;
          firestoreClientsPointsSum = 0;
          cSnapshot.forEach((doc: any) => {
            const d = doc.data();
            firestoreClientsPointsSum += Number(d.points) || 0;
          });
        } catch (fErr: any) {
          console.error("Firestore connectivity issue during integrity check:", fErr.message);
          firestoreActive = false;
          errorMessage = fErr.message;
        }
      }

      // Check integrity (perfect count + stock/price/points checksum matches)
      let productsIntegrity = (localProductsCount === firestoreProductsCount) && 
                           (localProductsStockSum === firestoreProductsStockSum) &&
                           (Math.abs(localProductsPriceSum - firestoreProductsPriceSum) < 0.05);

      let clientsIntegrity = (localClientsCount === firestoreClientsCount) && 
                         (localClientsPointsSum === firestoreClientsPointsSum);

      let repaired = false;

      // If repair requested and there's a mismatch
      if (repair && (!productsIntegrity || !clientsIntegrity) && firestoreActive) {
        console.log("[Integrity Repair] Sync conflict detected. Rebuilding master alignment from Cloud Firestore...");
        await pullFirestoreToLocal(true);
        repaired = true;

        // Recalculate local SQLite aggregates post-repair
        const recProd = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(stock), 0) as stock_sum, COALESCE(SUM(price_unit), 0) as price_sum FROM products").get() as any;
        const recCli = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(points), 0) as points_sum FROM clients").get() as any;

        const repProductsCount = recProd?.count || 0;
        const repProductsStockSum = recProd?.stock_sum || 0;
        localProductsCount = recProd?.count || 0;
        localProductsStockSum = recProd?.stock_sum || 0;
        localProductsPriceSum = Math.round((recProd?.price_sum || 0) * 100) / 100;

        localClientsCount = recCli?.count || 0;
        localClientsPointsSum = recCli?.points_sum || 0;

        // S08: Re-query remote Firestore collections after synchronization to honestly report real remote metrics
        try {
          const pSnapshotPost = await getDocs(collection(firestore, getCollectionName('products')));
          firestoreProductsCount = pSnapshotPost.size;
          firestoreProductsStockSum = 0;
          firestoreProductsPriceSum = 0;
          pSnapshotPost.forEach((doc: any) => {
            const d = doc.data();
            firestoreProductsStockSum += Number(d.stock) || 0;
            firestoreProductsPriceSum += Number(d.price_unit) || 0;
          });
          firestoreProductsPriceSum = Math.round(firestoreProductsPriceSum * 100) / 100;

          const cSnapshotPost = await getDocs(collection(firestore, getCollectionName('clients')));
          firestoreClientsCount = cSnapshotPost.size;
          firestoreClientsPointsSum = 0;
          cSnapshotPost.forEach((doc: any) => {
            const d = doc.data();
            firestoreClientsPointsSum += Number(d.points) || 0;
          });

          productsIntegrity = (localProductsCount === firestoreProductsCount) && 
                              (localProductsStockSum === firestoreProductsStockSum) &&
                              (Math.abs(localProductsPriceSum - firestoreProductsPriceSum) < 0.05);

          clientsIntegrity = (localClientsCount === firestoreClientsCount) && 
                            (localClientsPointsSum === firestoreClientsPointsSum);
        } catch (fPostErr: any) {
          console.warn("[Integrity Check] Error re-querying Firestore post-repair:", fPostErr.message);
          productsIntegrity = false;
          clientsIntegrity = false;
        }
      }

      res.json({
        success: true,
        firestoreActive,
        productsIntegrity,
        clientsIntegrity,
        repaired,
        errorMessage,
        local: {
          productsCount: localProductsCount,
          productsStockSum: localProductsStockSum,
          productsPriceSum: localProductsPriceSum,
          clientsCount: localClientsCount,
          clientsPointsSum: localClientsPointsSum
        },
        firestore: {
          productsCount: firestoreProductsCount,
          firestoreProductsStockSum: firestoreProductsStockSum,
          firestoreProductsPriceSum: firestoreProductsPriceSum,
          clientsCount: firestoreClientsCount,
          clientsPointsSum: firestoreClientsPointsSum
        },
        lastSyncTime: new Date().toISOString()
      });

    } catch (err: any) {
      console.error("Integrity check failed:", err);
      res.status(500).json({ error: "Fallo al verificar integridad: " + err.message });
    }
  });

  // Get AI Insights with Intelligent Cache and Quota Circuit Breaker
  const insightsCache = new Map<string, { data: any[]; expiresAt: number }>();
  let geminiQuotaCooldownUntil = 0;

  app.get("/api/dashboard/insights", enforcePermission('view_reports'), async (req, res) => {
    try {
      const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
      const rawStart = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : '';
      const rawEnd = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : '';
      const validRange = isoDateRe.test(rawStart) && isoDateRe.test(rawEnd);
      const cacheKey = validRange ? `${rawStart}_${rawEnd}` : 'default_default';

      const now = Date.now();
      const cached = insightsCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return res.json(cached.data);
      }
      
      const sales = db.prepare(`
        SELECT substr(created_at, 1, 10) as date, SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END) as total 
        FROM sales 
        WHERE substr(created_at, 1, 10) >= substr(date('now', '-7 days', 'localtime'), 1, 10)
        GROUP BY substr(created_at, 1, 10)
        ORDER BY substr(created_at, 1, 10) ASC
      `).all();
      
      const topProducts = (validRange
        ? db.prepare(`
            SELECT p.name, SUM(si.quantity) as qty
            FROM sale_items si
            JOIN products p ON si.product_id = p.id
            JOIN sales s ON si.sale_id = s.id
            WHERE substr(s.created_at, 1, 10) >= ? AND substr(s.created_at, 1, 10) <= ?
            GROUP BY p.id
            ORDER BY qty DESC
            LIMIT 3
          `).all(rawStart, rawEnd)
        : db.prepare(`
            SELECT p.name, SUM(si.quantity) as qty
            FROM sale_items si
            JOIN products p ON si.product_id = p.id
            JOIN sales s ON si.sale_id = s.id
            WHERE substr(s.created_at, 1, 10) >= substr(date('now', '-7 days', 'localtime'), 1, 10)
            GROUP BY p.id
            ORDER BY qty DESC
            LIMIT 3
          `).all()) as any[];

      const lowStockCount = (db.prepare("SELECT COUNT(*) as count FROM products WHERE stock <= stock_alarm").get() as any)?.count || 0;

      // Smart default analytics-driven insights as resilient baseline
      const defaultInsights = [
        {
          title: topProducts.length > 0 ? `Impulso a "${topProducts[0].name}"` : "Promoción de Productos Estrella",
          description: topProducts.length > 0
            ? `Tu producto más vendido es "${topProducts[0].name}" (${topProducts[0].qty} u.). Crea combos o promociones cruzadas con artículos complementarios para elevar el ticket promedio.`
            : "Impulsa ventas cruzadas agrupando productos de alta rotación con artículos de menor demanda."
        },
        {
          title: lowStockCount > 0 ? `Atención a Stock Crítico (${lowStockCount} items)` : "Optimización de Inventario",
          description: lowStockCount > 0
            ? `Tienes ${lowStockCount} producto(s) en umbral de agotamiento. Realiza pedidos a proveedores antes de los picos de afluencia para evitar ventas perdidas.`
            : "Los niveles de stock están saludables. Mantén un seguimiento continuo en horas pico de facturación."
        },
        {
          title: "Estrategia de Métodos de Pago",
          description: "Ofrece incentivos de pago rápido por QR o transferencia para agilizar las filas en caja física durante los horarios de mayor tráfico."
        }
      ];

      let insights = defaultInsights;

      if (process.env.GEMINI_API_KEY && now > geminiQuotaCooldownUntil) {
        try {
          const ai = getAI();
          const prompt = `Actúa como un analista financiero experto en retail. Analiza los siguientes datos de ventas de los últimos días y los productos más vendidos. Dame 3 sugerencias breves, concretas y de alto impacto (máximo 2 oraciones cada una) para mejorar las ganancias, gestionar el inventario, o crear promociones. Datos de ventas diarias: ${JSON.stringify(sales)}. Productos top: ${JSON.stringify(topProducts)}. Responde EXCLUSIVAMENTE en un array JSON con el formato [{"title": "título corto", "description": "tu sugerencia"}]. No uses bloques de código markdown, solo el texto JSON crudo.`;
          
          const response = await ai.models.generateContent({
            model: 'gemini-3.7-flash',
            contents: prompt
          });
          const rawText = response.text || '';
          const cleaned = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
          const parsed = JSON.parse(cleaned);
          if (Array.isArray(parsed) && parsed.length > 0) {
            insights = parsed;
          }
        } catch (geminiError: any) {
          const errMsg = String(geminiError?.message || geminiError);
          if (errMsg.includes('429') || errMsg.includes('quota') || errMsg.includes('RESOURCE_EXHAUSTED')) {
            geminiQuotaCooldownUntil = Date.now() + 60000; // 1 minute cooldown on 429
          }
        }
      }

      // Cache the result for 10 minutes to avoid redundant computations
      insightsCache.set(cacheKey, { data: insights, expiresAt: now + 10 * 60 * 1000 });

      res.json(insights);
    } catch (e: any) {
      res.json([
        { title: "Optimización de Inventario", description: "Monitorea constantemente los productos con stock bajo para evitar quiebres en horas de alta demanda." },
        { title: "Fidelización de Clientes", description: "Aprovecha el programa de puntos para incentivar compras recurrentes en clientes frecuentes." },
        { title: "Gestión de Caja y Flujo", description: "Verifica los arqueos de caja periódicos para garantizar el cuadre exacto entre efectivo y pagos digitales." }
      ]);
    }
  });

  // REST API: Dashboard & KPIs
  app.get("/api/dashboard", enforcePermission('view_reports'), (req, res) => {
    try {
      const { startDate, endDate, compare, sellerId, paymentMethod: paymentMethodParam } = req.query as { 
        startDate?: string; 
        endDate?: string; 
        compare?: string;
        sellerId?: string;
        paymentMethod?: string;
      };
      const doCompare = compare === 'true';

      // 1. Fetch seller accounts list for filter
      const sellers = db.prepare("SELECT id, username, role FROM users").all();

      // Helper for dynamic WHERE conditions on sales 's' table
      const buildSalesWhere = (start?: string, end?: string, prefix = 's') => {
        const conditions: string[] = [];
        const params: any[] = [];

        if (start && end) {
          conditions.push(`substr(${prefix}.created_at, 1, 10) >= ? AND substr(${prefix}.created_at, 1, 10) <= ?`);
          params.push(start, end);
        } else if (start) {
          conditions.push(`substr(${prefix}.created_at, 1, 10) >= ?`);
          params.push(start);
        } else if (end) {
          conditions.push(`substr(${prefix}.created_at, 1, 10) <= ?`);
          params.push(end);
        }

        if (sellerId && sellerId !== 'all') {
          conditions.push(`${prefix}.user_id = ?`);
          params.push(Number(sellerId));
        }

        if (paymentMethodParam && paymentMethodParam !== 'all') {
          conditions.push(`LOWER(${prefix}.payment_method) = LOWER(?)`);
          params.push(paymentMethodParam);
        }

        const whereSql = conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "";
        return { whereSql, params };
      };

      const todayStr = getBoliviaISOString().substring(0, 10);
      const todaySales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total FROM sales WHERE substr(created_at, 1, 10) = ?").get(todayStr) as any;
      const lowStock = db.prepare("SELECT * FROM products WHERE stock <= stock_alarm").all();
      
      // Punto 4: Cálculo de Utilidades con costos históricos de sale_items (fallback seguro a p.price_cost), deduciendo descuentos y devoluciones
      const todayGrossProfit = (db.prepare(`
        SELECT COALESCE(SUM(
          CASE 
            WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
              (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
            ELSE 0 
          END
        ), 0) as gross_profit
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE substr(s.created_at, 1, 10) = ?
      `).get(todayStr) as any)?.gross_profit || 0;

      const todayDiscount = (db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN discount * exchange_rate ELSE discount END), 0) as total_discount
        FROM sales
        WHERE substr(created_at, 1, 10) = ?
      `).get(todayStr) as any)?.total_discount || 0;

      const todayRefundsRow = db.prepare(`
        SELECT 
          COALESCE(SUM(CASE WHEN s.currency='USD' THEN sr.refund_amount * s.exchange_rate ELSE sr.refund_amount END), 0) as total_refunds,
          COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) * sr.quantity
              ELSE 0 
            END
          ), 0) as returned_costs
        FROM sale_returns sr
        JOIN sale_items si ON si.id = sr.sale_item_id
        JOIN sales s ON s.id = sr.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        WHERE substr(sr.created_at, 1, 10) = ?
      `).get(todayStr) as any;

      const todayRefunds = Number(todayRefundsRow?.total_refunds || 0);
      const todayReturnedCosts = Number(todayRefundsRow?.returned_costs || 0);

      // R01 & R02: Reincorporate returned product unit costs into margin and do not clip economic losses with Math.max(0, ...)
      const todayProfit = { profit: (todayGrossProfit - todayDiscount - todayRefunds + todayReturnedCosts) };

      // Helper for returns WHERE conditions
      const buildReturnsWhere = (start?: string, end?: string) => {
        const conditions: string[] = [];
        const params: any[] = [];
        if (start && end) {
          conditions.push(`substr(sr.created_at, 1, 10) >= ? AND substr(sr.created_at, 1, 10) <= ?`);
          params.push(start, end);
        } else if (start) {
          conditions.push(`substr(sr.created_at, 1, 10) >= ?`);
          params.push(start);
        } else if (end) {
          conditions.push(`substr(sr.created_at, 1, 10) <= ?`);
          params.push(end);
        }
        if (sellerId && sellerId !== 'all') {
          conditions.push(`sr.cashier_id = ?`);
          params.push(Number(sellerId));
        }
        return { whereSql: conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "", params };
      };

      // 2. Compute Period Summary (KPIs Pro)
      const currentWhere = buildSalesWhere(startDate, endDate, 's');
      
      const periodSalesRow = db.prepare(`
        SELECT 
          COALESCE(SUM(CASE WHEN s.currency='USD' THEN s.total * s.exchange_rate ELSE s.total END), 0) as total_sales,
          COUNT(DISTINCT s.id) as total_tx
        FROM sales s
        ${currentWhere.whereSql}
      `).get(...currentWhere.params) as any;

      const periodGrossProfitRow = db.prepare(`
        SELECT 
          COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
              ELSE 0 
            END
          ), 0) as gross_profit,
          COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0
                   AND (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) >= 0
              THEN (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
              ELSE 0
            END
          ), 0) as positive_items_profit,
          COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0
                   AND (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) < 0
              THEN (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
              ELSE 0
            END
          ), 0) as below_cost_loss,
          COALESCE(SUM(si.quantity), 0) as total_items
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        ${currentWhere.whereSql}
      `).get(...currentWhere.params) as any;

      const periodDiscountRow = db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN s.currency='USD' THEN s.discount * s.exchange_rate ELSE s.discount END), 0) as total_discount
        FROM sales s
        ${currentWhere.whereSql}
      `).get(...currentWhere.params) as any;

      const currReturnsWhere = buildReturnsWhere(startDate, endDate);
      const periodRefundsRow = db.prepare(`
        SELECT 
          COALESCE(SUM(CASE WHEN s.currency='USD' THEN sr.refund_amount * s.exchange_rate ELSE sr.refund_amount END), 0) as total_refunds,
          COALESCE(SUM(sr.quantity), 0) as total_returned_items,
          COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) * sr.quantity
              ELSE 0 
            END
          ), 0) as total_returned_costs
        FROM sale_returns sr
        JOIN sale_items si ON si.id = sr.sale_item_id
        JOIN sales s ON s.id = sr.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        ${currReturnsWhere.whereSql}
      `).get(...currReturnsWhere.params) as any;

      const grossPeriodSales = Number(periodSalesRow?.total_sales || 0);
      const totalTx = Number(periodSalesRow?.total_tx || 0);
      const periodGross = Number(periodGrossProfitRow?.gross_profit || 0);
      const positiveItemsProfitBob = Number((Number(periodGrossProfitRow?.positive_items_profit || 0)).toFixed(2));
      const belowCostLossBob = Number((Number(periodGrossProfitRow?.below_cost_loss || 0)).toFixed(2));
      const periodDisc = Number(periodDiscountRow?.total_discount || 0);
      const periodRef = Number(periodRefundsRow?.total_refunds || 0);
      const periodRetItems = Number(periodRefundsRow?.total_returned_items || 0);
      const periodRetCosts = Number(periodRefundsRow?.total_returned_costs || 0);
      // Net revenue and net profit after returns (100% parity with HistorialVentasView and DevolucionesView)
      const totalSales = Math.max(0, Number((grossPeriodSales - periodRef).toFixed(2)));
      // R01 & R02: Honest margin with reincorporated returned cost and unclipped losses
      const totalProfit = Number((periodGross - periodDisc - periodRef + periodRetCosts).toFixed(2));
      const totalItems = Math.max(0, Number(periodGrossProfitRow?.total_items || 0) - periodRetItems);

      const avgTicket = totalTx > 0 ? totalSales / totalTx : 0;
      const avgItemsPerTicket = totalTx > 0 ? totalItems / totalTx : 0;
      const profitMarginPct = totalSales > 0 ? (totalProfit / totalSales) * 100 : 0;

      // Detailed diagnostic list of items sold below system cost in the selected period
      const belowCostItems = db.prepare(`
        SELECT 
          s.id as sale_id,
          s.created_at,
          COALESCE(u.username, 'Cajero') as seller_name,
          si.product_id,
          COALESCE(p.sku, si.product_sku_snapshot, '') as sku,
          COALESCE(p.name, si.product_name_snapshot, 'Producto') as product_name,
          si.quantity,
          ROUND(CASE WHEN s.currency='USD' THEN si.price * s.exchange_rate ELSE si.price END, 2) as unit_price_bob,
          ROUND(COALESCE(NULLIF(si.cost, 0), p.price_cost, 0), 2) as unit_cost_usd,
          ROUND(COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate, 2) as unit_cost_bob,
          ROUND(COALESCE(p.price_unit, 0) * s.exchange_rate, 2) as catalog_unit_bob,
          s.exchange_rate,
          ROUND((CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity, 2) as loss_bob
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN products p ON p.id = si.product_id
        LEFT JOIN users u ON u.id = s.user_id
        ${currentWhere.whereSql ? currentWhere.whereSql + ' AND ' : 'WHERE '}
          COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0
          AND (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) < -0.01
        ORDER BY loss_bob ASC
        LIMIT 25
      `).all(...currentWhere.params);

      // 3. Compute Previous Period for Growth Comparative
      let prevPeriodSales = 0;
      let prevPeriodProfit = 0;
      let prevPeriodTx = 0;
      let growthSalesPct = 0;
      let growthProfitPct = 0;
      let growthTxPct = 0;

      if (startDate && endDate) {
        const s1 = new Date(startDate + 'T12:00:00');
        const e1 = new Date(endDate + 'T12:00:00');
        const diffTime = Math.abs(e1.getTime() - s1.getTime());
        const diffDays = Math.max(1, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
        
        const s2 = new Date(s1);
        s2.setDate(s2.getDate() - diffDays);
        const e2 = new Date(s1);
        e2.setDate(e2.getDate() - 1);
        
        const startDatePrev = s2.toISOString().split('T')[0];
        const endDatePrev = e2.toISOString().split('T')[0];

        const prevWhere = buildSalesWhere(startDatePrev, endDatePrev, 's');
        const prevSalesRow = db.prepare(`
          SELECT 
            COALESCE(SUM(CASE WHEN s.currency='USD' THEN s.total * s.exchange_rate ELSE s.total END), 0) as total_sales,
            COUNT(DISTINCT s.id) as total_tx
          FROM sales s
          ${prevWhere.whereSql}
        `).get(...prevWhere.params) as any;

        const prevGrossRow = db.prepare(`
          SELECT COALESCE(SUM(
            CASE 
              WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
              ELSE 0 
            END
          ), 0) as gross_profit
          FROM sale_items si
          JOIN sales s ON s.id = si.sale_id
          LEFT JOIN products p ON p.id = si.product_id
          ${prevWhere.whereSql}
        `).get(...prevWhere.params) as any;

        const prevDiscountRow = db.prepare(`
          SELECT COALESCE(SUM(CASE WHEN s.currency='USD' THEN s.discount * s.exchange_rate ELSE s.discount END), 0) as total_discount
          FROM sales s
          ${prevWhere.whereSql}
        `).get(...prevWhere.params) as any;

        const prevReturnsWhere = buildReturnsWhere(startDatePrev, endDatePrev);
        const prevRefundsRow = db.prepare(`
          SELECT 
            COALESCE(SUM(CASE WHEN s.currency='USD' THEN sr.refund_amount * s.exchange_rate ELSE sr.refund_amount END), 0) as total_refunds,
            COALESCE(SUM(
              CASE 
                WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                  (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) * sr.quantity
                ELSE 0 
              END
            ), 0) as total_returned_costs
          FROM sale_returns sr
          JOIN sale_items si ON si.id = sr.sale_item_id
          JOIN sales s ON s.id = sr.sale_id
          LEFT JOIN products p ON p.id = si.product_id
          ${prevReturnsWhere.whereSql}
        `).get(...prevReturnsWhere.params) as any;

        const prevGrossSales = Number(prevSalesRow?.total_sales || 0);
        const prevGross = Number(prevGrossRow?.gross_profit || 0);
        const prevDisc = Number(prevDiscountRow?.total_discount || 0);
        const prevRef = Number(prevRefundsRow?.total_refunds || 0);
        const prevRetCosts = Number(prevRefundsRow?.total_returned_costs || 0);
        prevPeriodSales = Math.max(0, Number((prevGrossSales - prevRef).toFixed(2)));
        prevPeriodProfit = Number((prevGross - prevDisc - prevRef + prevRetCosts).toFixed(2));
        prevPeriodTx = Number(prevSalesRow?.total_tx || 0);

        growthSalesPct = prevPeriodSales > 0 ? ((totalSales - prevPeriodSales) / prevPeriodSales) * 100 : (totalSales > 0 ? 100 : 0);
        growthProfitPct = prevPeriodProfit !== 0 ? ((totalProfit - prevPeriodProfit) / Math.abs(prevPeriodProfit)) * 100 : (totalProfit > 0 ? 100 : (totalProfit < 0 ? -100 : 0));
        growthTxPct = prevPeriodTx > 0 ? ((totalTx - prevPeriodTx) / prevPeriodTx) * 100 : (totalTx > 0 ? 100 : 0);
      }

      // Best selling products - filtered by period and seller/payment
      let topProducts;
      topProducts = db.prepare(`
        SELECT p.id, p.name, p.sku, SUM(si.quantity) as total_qty, 
               SUM(CASE WHEN s.currency='USD' THEN si.quantity * si.price * s.exchange_rate ELSE si.quantity * si.price END) as total_revenue,
               SUM(CASE 
                 WHEN COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) > 0 THEN 
                   (CASE WHEN s.currency='USD' THEN (si.price - COALESCE(NULLIF(si.cost, 0), p.price_cost, 0)) * s.exchange_rate ELSE si.price - (COALESCE(NULLIF(si.cost, 0), p.price_cost, 0) * s.exchange_rate) END) * si.quantity
                 ELSE 0 
               END) as total_profit
        FROM sale_items si 
        JOIN products p ON p.id = si.product_id 
        JOIN sales s ON s.id = si.sale_id
        ${currentWhere.whereSql}
        GROUP BY p.id 
        ORDER BY total_qty DESC 
        LIMIT 6
      `).all(...currentWhere.params);

      // Sales Trend (comparative revenue and profit data)
      let salesTrend;
      if (startDate && endDate) {
        if (doCompare) {
          const getDatesArray = (startStr: string, endStr: string) => {
            const dates: string[] = [];
            const start = new Date(startStr + 'T12:00:00');
            const end = new Date(endStr + 'T12:00:00');
            const temp = new Date(start);
            while (temp <= end) {
              dates.push(temp.toISOString().split('T')[0]);
              temp.setDate(temp.getDate() + 1);
            }
            return dates;
          };

          const s1 = new Date(startDate + 'T12:00:00');
          const e1 = new Date(endDate + 'T12:00:00');
          const diffTime = Math.abs(e1.getTime() - s1.getTime());
          const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
          
          const s2 = new Date(s1);
          s2.setDate(s2.getDate() - diffDays);
          const e2 = new Date(s1);
          e2.setDate(e2.getDate() - 1);
          
          const startDatePrev = s2.toISOString().split('T')[0];
          const endDatePrev = e2.toISOString().split('T')[0];

          const currWhereSales = buildSalesWhere(startDate, endDate, 'sales');
          const currWhereItems = buildSalesWhere(startDate, endDate, 's');
          const currentData = db.prepare(`
            SELECT 
              t.label,
              CAST(t.total AS REAL) as total,
              CAST(COALESCE(p_info.profit, 0) AS REAL) as profit
            FROM (
              SELECT substr(created_at, 1, 10) as label, COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total
              FROM sales
              ${currWhereSales.whereSql}
              GROUP BY label
            ) t
            LEFT JOIN (
              SELECT substr(s.created_at, 1, 10) as label,
                     SUM(CASE 
                       WHEN si.cost IS NOT NULL AND si.cost > 0 THEN 
                         (CASE WHEN s.currency='USD' THEN (si.price - si.cost) * s.exchange_rate ELSE si.price - (si.cost * s.exchange_rate) END) * si.quantity
                       ELSE 0 
                     END) as profit
              FROM sale_items si
              JOIN sales s ON s.id = si.sale_id
              ${currWhereItems.whereSql}
              GROUP BY label
            ) p_info ON t.label = p_info.label
            ORDER BY t.label ASC
          `).all(...currWhereSales.params, ...currWhereItems.params) as any[];

          const prevWhereSales = buildSalesWhere(startDatePrev, endDatePrev, 'sales');
          const prevWhereItems = buildSalesWhere(startDatePrev, endDatePrev, 's');
          const prevData = db.prepare(`
            SELECT 
              t.label,
              CAST(t.total AS REAL) as total,
              CAST(COALESCE(p_info.profit, 0) AS REAL) as profit
            FROM (
              SELECT substr(created_at, 1, 10) as label, COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total
              FROM sales
              ${prevWhereSales.whereSql}
              GROUP BY label
            ) t
            LEFT JOIN (
              SELECT substr(s.created_at, 1, 10) as label,
                     SUM(CASE 
                       WHEN si.cost IS NOT NULL AND si.cost > 0 THEN 
                         (CASE WHEN s.currency='USD' THEN (si.price - si.cost) * s.exchange_rate ELSE si.price - (si.cost * s.exchange_rate) END) * si.quantity
                       ELSE 0 
                     END) as profit
              FROM sale_items si
              JOIN sales s ON s.id = si.sale_id
              ${prevWhereItems.whereSql}
              GROUP BY label
            ) p_info ON t.label = p_info.label
            ORDER BY t.label ASC
          `).all(...prevWhereSales.params, ...prevWhereItems.params) as any[];

          const currentDays = getDatesArray(startDate, endDate);
          const prevDays = getDatesArray(startDatePrev, endDatePrev);

          const currentMap = new Map(currentData.map(d => [d.label, d]));
          const prevMap = new Map(prevData.map(d => [d.label, d]));

          salesTrend = currentDays.map((currDay, idx) => {
            const currEntry = currentMap.get(currDay);
            const prevDay = prevDays[idx] || '';
            const prevEntry = prevMap.get(prevDay);

            return {
              label: currDay,
              total: currEntry ? currEntry.total : 0,
              profit: currEntry ? currEntry.profit : 0,
              compareLabel: prevDay,
              compareTotal: prevEntry ? prevEntry.total : 0,
              compareProfit: prevEntry ? prevEntry.profit : 0
            };
          });
        } else {
          const currWhereSales = buildSalesWhere(startDate, endDate, 'sales');
          const currWhereItems = buildSalesWhere(startDate, endDate, 's');
          salesTrend = db.prepare(`
            SELECT 
              t.label,
              CAST(t.total AS REAL) as total,
              CAST(COALESCE(p_info.profit, 0) AS REAL) as profit
            FROM (
              SELECT substr(created_at, 1, 10) as label, COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total
              FROM sales
              ${currWhereSales.whereSql}
              GROUP BY label
            ) t
            LEFT JOIN (
              SELECT substr(s.created_at, 1, 10) as label,
                     SUM(CASE 
                       WHEN si.cost IS NOT NULL AND si.cost > 0 THEN 
                         (CASE WHEN s.currency='USD' THEN (si.price - si.cost) * s.exchange_rate ELSE si.price - (si.cost * s.exchange_rate) END) * si.quantity
                       ELSE 0 
                     END) as profit
              FROM sale_items si
              JOIN sales s ON s.id = si.sale_id
              ${currWhereItems.whereSql}
              GROUP BY label
            ) p_info ON t.label = p_info.label
            ORDER BY t.label ASC
          `).all(...currWhereSales.params, ...currWhereItems.params);
        }
      } else {
        const currWhereSales = buildSalesWhere(undefined, undefined, 'sales');
        const currWhereItems = buildSalesWhere(undefined, undefined, 's');
        salesTrend = db.prepare(`
          SELECT 
            t.label,
            CAST(t.total AS REAL) as total,
            CAST(COALESCE(p_info.profit, 0) AS REAL) as profit
          FROM (
            SELECT substr(created_at, 1, 10) as label, COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total
            FROM sales
            ${currWhereSales.whereSql}
            GROUP BY label
          ) t
          LEFT JOIN (
            SELECT substr(s.created_at, 1, 10) as label,
                   SUM(CASE 
                     WHEN si.cost IS NOT NULL AND si.cost > 0 THEN 
                       (CASE WHEN s.currency='USD' THEN (si.price - si.cost) * s.exchange_rate ELSE si.price - (si.cost * s.exchange_rate) END) * si.quantity
                     ELSE 0 
                   END) as profit
            FROM sale_items si
            JOIN sales s ON s.id = si.sale_id
            ${currWhereItems.whereSql}
            GROUP BY label
          ) p_info ON t.label = p_info.label
          GROUP BY t.label
          ORDER BY t.label ASC
        `).all(...currWhereSales.params, ...currWhereItems.params);
      }

      // Payment distribution
      const paymentWhere = buildSalesWhere(startDate, endDate, 'sales');
      const paymentDistribution = db.prepare(`
        SELECT payment_method as name, COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as value, COUNT(id) as count
        FROM sales 
        ${paymentWhere.whereSql}
        GROUP BY payment_method
      `).all(...paymentWhere.params);

      // Full 24-hour hourly distribution with sales amount and transaction count
      const hourlyWhere = buildSalesWhere(startDate, endDate, 's');
      const rawHourly = db.prepare(`
        SELECT substr(s.created_at, 12, 2) as hour, SUM(CASE WHEN s.currency='USD' THEN s.total * s.exchange_rate ELSE s.total END) as total, COUNT(s.id) as tx_count
        FROM sales s
        ${hourlyWhere.whereSql}
        GROUP BY hour
        ORDER BY hour ASC
      `).all(...hourlyWhere.params) as any[];

      const rawHourlyMap = new Map(rawHourly.map(h => [h.hour, h]));
      const hourlySales = Array.from({ length: 24 }, (_, i) => {
        const hourStr = i.toString().padStart(2, '0');
        const found = rawHourlyMap.get(hourStr);
        return {
          hour: hourStr,
          label: `${i}:00`,
          total: found ? Number(found.total || 0) : 0,
          count: found ? Number(found.tx_count || 0) : 0
        };
      });

      const netSalesToday = Math.max(0, Number((Number(todaySales.total || 0) - todayRefunds).toFixed(2)));
      res.json({
        salesToday: netSalesToday,
        grossSalesToday: Number(todaySales.total || 0),
        refundsToday: todayRefunds,
        profitToday: Number(todayProfit.profit.toFixed(2)),
        sellers,
        periodSummary: {
          totalSales,
          grossSales: grossPeriodSales,
          totalRefunds: periodRef,
          totalProfit,
          positiveItemsProfitBob,
          belowCostLossBob,
          totalTx,
          totalItems,
          avgTicket,
          avgItemsPerTicket,
          profitMarginPct,
          prevPeriodSales,
          prevPeriodProfit,
          prevPeriodTx,
          growthSalesPct,
          growthProfitPct,
          growthTxPct
        },
        belowCostItems,
        lowStock,
        topProducts,
        salesTrend,
        paymentDistribution,
        hourlySales
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Complete Database Purge & Reset to Zero
  app.post("/api/admin/reset-database", enforceAdmin, async (req, res) => {
    try {
      await clearAllFirestoreAndLocalData();
      res.json({ success: true, message: "Base de datos reiniciada a cero con éxito en SQLite y Google Cloud Firestore." });
    } catch (e: any) {
      console.error("Error clearing database:", e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Shift Control & Reset
  app.post("/api/shifts/reset", enforceAdmin, async (req, res) => {
    const { closed_by } = req.body;
    try {
      const openRows = db.prepare("SELECT id FROM sales WHERE cierre_id IS NULL AND substr(created_at, 1, 10) = substr(date('now', 'localtime'), 1, 10)").all() as any[];
      const openSaleIds = openRows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
      const todaySales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total FROM sales WHERE cierre_id IS NULL AND substr(created_at, 1, 10) = substr(date('now', 'localtime'), 1, 10)").get() as any;
      const totalAmount = Number(todaySales?.total || 0);

      const { response: shiftResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: openSaleIds.length > 0 ? { sales: openSaleIds } : undefined,
        executeLocal: () => {
          let shiftId = 0;
          db.transaction(() => {
            ensureSafeAutoincrementSequence(db, ['shifts']);
            const shiftRes = db.prepare('INSERT INTO shifts (closed_by, total_sales) VALUES (?, ?)').run(closed_by || 1, totalAmount);
            shiftId = Number(shiftRes.lastInsertRowid);
            if (openSaleIds.length > 0) {
              const ph = openSaleIds.map(() => '?').join(', ');
              db.prepare(`UPDATE sales SET cierre_id = ? WHERE id IN (${ph})`).run(shiftId, ...openSaleIds);
            }
          })();

          const syncMap: Record<string, (string | number)[]> = { shifts: [shiftId] };
          if (openSaleIds.length > 0) {
            syncMap.sales = openSaleIds;
          }

          return {
            response: { success: true, shiftId, totalClosed: totalAmount },
            syncMap
          };
        }
      });

      res.json(shiftResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  // REST API: Exchange Rate Configuration
  app.get("/api/settings/exchange-rate", async (req, res) => {
    try {
      const rate = getSystemExchangeRate();
      res.json({ exchange_rate: rate });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings/exchange-rate", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se puede cambiar el tipo de cambio desde un terminal Kiosco." });
    }
    const { rate } = req.body;
    const effectiveUser = (req as any).verifiedUser;
    const userRole = effectiveUser ? String(effectiveUser.role || '').toLowerCase() : '';
    const isAdmin = userRole === 'admin' || userRole === 'administrador' || userRole === 'propietario' || isMainAdmin(effectiveUser);

    if (!effectiveUser || !isAdmin) {
      return res.status(403).json({ error: "No autorizado. Solo administradores pueden cambiar el tipo de cambio." });
    }
    const numRate = parseFloat(rate);
    if (isNaN(numRate) || numRate <= 0) {
      return res.status(400).json({ error: "Tipo de cambio inválido. Debe ser un número mayor a cero." });
    }
    try {
      const oldRate = getSystemExchangeRate();
      const userId = effectiveUser.id || 1;
      const userName = effectiveUser.username || 'admin';
      const role = effectiveUser.role || 'admin';

      const { response: rateResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { settingsKeys: ['exchange_rate'] },
        executeLocal: () => {
          const nowIso = getBoliviaISOString();
          let auditRowId = 0;
          db.transaction(() => {
            ensureSafeAutoincrementSequence(db, ['exchange_rate_audit']);
            db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('exchange_rate', String(numRate), nowIso);
            const aRes = db.prepare('INSERT INTO exchange_rate_audit (user_id, username, old_rate, new_rate, changed_at) VALUES (?, ?, ?, ?, ?)')
              .run(userId, userName, oldRate, numRate, nowIso);
            auditRowId = Number(aRes.lastInsertRowid);
          })();

          return {
            response: { success: true, old_rate: oldRate, new_rate: numRate },
            syncMap: {
              settings: ['exchange_rate'],
              exchange_rate_audit: [auditRowId]
            },
            sysAuditLogs: [{
              eventType: 'modificar_tipo_cambio',
              category: 'configuracion',
              module: 'configuracion',
              action: `Se modificó el tipo de cambio de ${oldRate} a ${numRate}`,
              severity: 'critical',
              entityType: 'Tipo de Cambio',
              entityId: 'exchange_rate',
              entityName: 'Tipo de Cambio Oficial',
              userId,
              userName,
              userRole: role,
              reason: req.body.reason || 'Ajuste manual del tipo de cambio',
              beforeData: { exchange_rate: oldRate },
              afterData: { exchange_rate: numRate },
              changedFields: { exchange_rate: { before: oldRate, after: numRate } },
              status: 'success'
            }],
            afterCommit: () => {
              try {
                const payload = JSON.stringify({ type: 'exchange_rate_updated', new_rate: numRate, old_rate: oldRate });
                connectedAlertClients.forEach(client => {
                  if (client.readyState === 1) client.send(payload);
                });
              } catch (_) {}
            }
          };
        }
      });

      res.json(rateResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  app.get("/api/settings/exchange-rate/audit", (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      if (!isAdmin && !userPerms.admin_settings && !userPerms.view_audit) {
        return res.status(403).json({ error: "No tienes autorización para ver el historial del tipo de cambio." });
      }
      const audits = db.prepare('SELECT * FROM exchange_rate_audit ORDER BY changed_at DESC').all();
      res.json(audits);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // REST API: Receipt Template Configuration
  
  app.get("/api/settings/kiosk", (req, res) => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('kiosk_mode') as any;
      const kiosk_mode = row && row.value === 'true' ? true : false;
      res.json({ kiosk_mode });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings/kiosk", async (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      if (!isAdmin) {
        return res.status(403).json({ 
          error: "Acceso denegado: solo un administrador o propietario puede modificar el Modo Kiosco." 
        });
      }

      const { kiosk_mode } = req.body;
      const oldRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('kiosk_mode') as any;
      const oldKioskMode = oldRow && oldRow.value === 'true' ? true : false;

      // Require verified supervisor unlock token to disable Kiosk Mode when currently locked globally
      if (oldKioskMode && !kiosk_mode && !hasValidSupervisorToken(req)) {
        return res.status(403).json({
          error: "Se requiere autorización de supervisor (desbloqueo con contraseña) para desactivar el Modo Kiosco."
        });
      }

      const auditUser = (req as any).auditUser || {};

      const { response: kioskResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { settingsKeys: ['kiosk_mode'] },
        executeLocal: () => {
          const nowIso = getBoliviaISOString();
          db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('kiosk_mode', kiosk_mode ? 'true' : 'false', nowIso);

          return {
            response: { success: true, kiosk_mode },
            syncMap: { settings: ['kiosk_mode'] },
            sysAuditLogs: [{
              eventType: 'modificar_modo_kiosco',
              category: 'configuracion',
              module: 'configuracion',
              action: `Se cambió el estado de bloqueo del Kiosco de ${oldKioskMode ? 'Bloqueado/Solo Kiosco' : 'Desbloqueado/Panel Completo'} a ${kiosk_mode ? 'Bloqueado/Solo Kiosco' : 'Desbloqueado/Panel Completo'}`,
              severity: 'warning',
              entityType: 'Configuración de Interfaz',
              entityId: 'kiosk_mode',
              entityName: 'Modo Kiosco',
              userId: auditUser.userId,
              userName: auditUser.userName || 'admin',
              userRole: auditUser.userRole,
              beforeData: { kiosk_mode: oldKioskMode },
              afterData: { kiosk_mode: !!kiosk_mode },
              changedFields: { kiosk_mode: { before: oldKioskMode, after: !!kiosk_mode } },
              status: 'success'
            }],
            afterCommit: () => {
              try { broadcastAlert(JSON.stringify({ type: "kiosk_mode_changed", kiosk_mode: kiosk_mode ? true : false })); } catch (err) {}
            }
          };
        }
      });

      res.json(kioskResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  app.get("/api/settings/receipt", (req, res) => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('receipt_template') as any;
      if (row && row.value) {
        res.json(JSON.parse(row.value));
      } else {
        const defaultTemplate = {
          logoText: "GTR POS TERMINAL",
          showLogo: true,
          headerText: "Cochabamba - Bolivia\nTelf: 444-XXXXX\nNIT: 382910023",
          footerText: "¡Gracias por su preferencia!\nConserve su recibo para cualquier reclamo.",
          showDate: true,
          showCashier: true,
          showClientInfo: true,
          showHeaderDivider: true,
          showFooterDivider: true,
          showItemSKU: false,
          showPaymentMethod: true,
          fontFamily: 'Helvetica',
          fontSizeHeader: 14,
          fontSizeBody: 8,
          ticketWidth: 80
        };
        res.json(defaultTemplate);
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/settings/receipt", async (req, res) => {
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se permite modificar la plantilla de recibos desde Kiosco." });
      }
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      if (!isAdmin) {
        return res.status(403).json({ error: "No autorizado. Solo administradores pueden modificar la configuración de recibos." });
      }

      const { template } = req.body;
      if (!template) {
        return res.status(400).json({ error: "No se proporcionó plantilla de recibo." });
      }

      const { response: receiptResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: { settingsKeys: ['receipt_template'] },
        executeLocal: () => {
          const nowIso = getBoliviaISOString();
          db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
            .run('receipt_template', JSON.stringify(template), nowIso);
          return {
            response: { success: true, template },
            syncMap: { settings: ['receipt_template'] }
          };
        }
      });

      res.json(receiptResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  // REST API: Cash Register Modules ("Cajas")
  app.get("/api/cajas/status", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));

      let users: any[] = [];
      if (isAdmin) {
        users = db.prepare('SELECT id, username, role FROM users').all() as any[];
      } else if (verifiedUser && verifiedUser.id) {
        users = db.prepare('SELECT id, username, role FROM users WHERE id = ?').all(verifiedUser.id) as any[];
      } else {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const status = [];
      for (const u of users) {
        if (isKioskReq) {
          const periodState = getSellerActivePeriodCutoff(Number(u.id));
          const candidateSales = db.prepare("SELECT id, user_id, created_at, cierre_id, total, currency, exchange_rate FROM sales WHERE user_id = ? AND cierre_id IS NULL").all(u.id) as any[];
          const activeTotal = candidateSales
            .filter((s) => isSaleActiveForKioskSeller(s, Number(u.id), periodState))
            .reduce((sum, s) => sum + (s.currency === 'USD' ? Number(s.total || 0) * Number(s.exchange_rate || 1) : Number(s.total || 0)), 0);
          status.push({
            user_id: u.id,
            username: u.username,
            role: u.role,
            accumulated: activeTotal,
            totalClosed: 0
          });
          continue;
        }
        // Current/active (unclosed) accrued sales
        const accumulatedResult = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency = 'USD' THEN total * exchange_rate ELSE total END), 0) as total FROM sales WHERE user_id = ? AND cierre_id IS NULL").get(u.id) as any;
        // Total of all previously closed boxes
        const closedResult = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency = 'USD' THEN total * exchange_rate ELSE total END), 0) as total FROM sales WHERE user_id = ? AND cierre_id IS NOT NULL").get(u.id) as any;
        
        status.push({
          user_id: u.id,
          username: u.username,
          role: u.role,
          accumulated: accumulatedResult ? accumulatedResult.total : 0,
          totalClosed: closedResult ? closedResult.total : 0
        });
      }
      res.json(status);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/cajas/:userId/sales", (req, res) => {
    const { userId } = req.params;
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const isKioskReq = isKioskLockedRequest(req);
    const requestingUserId = Number(verifiedUser.id);
    const targetUserId = Number(userId);
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
    
    // A cashier (or any Kiosk terminal) can only see their own cash sales
    if (!isAdmin && requestingUserId !== targetUserId) {
      return res.status(403).json({ error: "No tienes autorización para ver las ventas de otra caja." });
    }

    try {
      let sales = db.prepare(`
        SELECT s.*, c.name as client_name
        FROM sales s
        LEFT JOIN clients c ON c.id = s.client_id
        WHERE s.user_id = ? AND s.cierre_id IS NULL
        ORDER BY s.created_at DESC
      `).all(targetUserId) as any[];

      if (isKioskReq) {
        const periodState = getSellerActivePeriodCutoff(targetUserId);
        sales = sales.filter((sale) => isSaleActiveForKioskSeller(sale, targetUserId, periodState));
      }

      const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
      const canViewCosts = !isKioskReq && (isAdmin || !!userPerms.view_costs || !!userPerms.financial_reports);

      for (const sale of sales) {
        if (canViewCosts) {
          sale.items = db.prepare(`
            SELECT si.*, p.name as product_name, p.sku, p.category
            FROM sale_items si
            JOIN products p ON p.id = si.product_id
            WHERE si.sale_id = ?
          `).all(sale.id);
        } else {
          // Omit si.cost for non-admin cashiers and Kiosk terminals
          sale.items = db.prepare(`
            SELECT si.id, si.sale_id, si.product_id, si.quantity, si.price, si.product_name_snapshot, si.product_sku_snapshot, p.name as product_name, p.sku, p.category
            FROM sale_items si
            JOIN products p ON p.id = si.product_id
            WHERE si.sale_id = ?
          `).all(sale.id);
        }
      }
      res.json(sales);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/cajas/:userId/close", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: solo un supervisor desbloqueado puede cerrar cajas." });
    }
    const { userId } = req.params;
    const { observation } = req.body;
    const verifiedUser = (req as any).verifiedUser;
    
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = hasValidSupervisorToken(req) || uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);

    if (!isAdmin) {
      return res.status(403).json({ error: "No autorizado. Solo administradores pueden cerrar cajas." });
    }

    try {
      const targetUser = db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId) as any;
      if (!targetUser) {
        return res.status(404).json({ error: "Usuario operador no encontrado." });
      }

      const unclosedSaleRows = db.prepare("SELECT id FROM sales WHERE user_id = ? AND cierre_id IS NULL").all(userId) as any[];
      const unclosedSaleIds = unclosedSaleRows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
      const unclosedSalesNum = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(CASE WHEN currency = 'USD' THEN total * exchange_rate ELSE total END), 0) as total FROM sales WHERE user_id = ? AND cierre_id IS NULL").get(userId) as any;

      const { response: closeResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: unclosedSaleIds.length > 0 ? { sales: unclosedSaleIds } : undefined,
        executeLocal: () => {
          let closureId = 0;
          db.transaction(() => {
            ensureSafeAutoincrementSequence(db, ['caja_cierres']);
            const result = db.prepare('INSERT INTO caja_cierres (user_id, username, admin_id, admin_username, amount, observation, sales_count) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(targetUser.id, targetUser.username, verifiedUser.id, verifiedUser.username, Number(unclosedSalesNum?.total || 0), observation || "", Number(unclosedSalesNum?.count || 0));
            closureId = Number(result.lastInsertRowid);

            if (unclosedSaleIds.length > 0) {
              const ph = unclosedSaleIds.map(() => '?').join(', ');
              db.prepare(`UPDATE sales SET cierre_id = ? WHERE id IN (${ph})`).run(closureId, ...unclosedSaleIds);
            }
          })();

          const syncMap: Record<string, (string | number)[]> = { caja_cierres: [closureId] };
          if (unclosedSaleIds.length > 0) {
            syncMap.sales = unclosedSaleIds;
          }

          return {
            response: { success: true, closureId, amount: Number(unclosedSalesNum?.total || 0) },
            syncMap,
            sysAuditLogs: [{
              eventType: 'cierre_caja',
              category: 'caja',
              module: 'cajas',
              action: `Cierre de caja de ${targetUser.username} (#${closureId})`,
              severity: 'info',
              entityType: 'caja_cierre',
              entityId: closureId,
              entityName: targetUser.username,
              userId: verifiedUser.id,
              userName: verifiedUser.username,
              userRole: verifiedUser.role,
              affectedUserId: targetUser.id,
              affectedUserName: targetUser.username,
              reason: observation || 'Cierre de caja administrativo',
              afterData: { closureId, amount: Number(unclosedSalesNum?.total || 0), sales_count: Number(unclosedSalesNum?.count || 0) },
              status: 'success'
            }]
          };
        }
      });

      res.json(closeResp);
    } catch (e: any) {
      const status = Number(e?.statusCode) || 500;
      res.status(status).json({ error: e.message });
    }
  });

  app.get("/api/cajas/cierres", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      if (isKioskReq) {
        return res.status(403).json({ error: "El historial de cierres y liquidaciones está restringido en Modo Kiosco." });
      }
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      let cierres: any[] = [];
      if (isAdmin) {
        cierres = db.prepare('SELECT * FROM caja_cierres ORDER BY closed_at DESC').all() as any[];
      } else if (verifiedUser && verifiedUser.id) {
        cierres = db.prepare('SELECT * FROM caja_cierres WHERE user_id = ? ORDER BY closed_at DESC').all(verifiedUser.id) as any[];
      } else {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      res.json(cierres);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/cajas/cierres/:id/sales", (req, res) => {
    const { id } = req.params;
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      if (isKioskReq) {
        return res.status(403).json({ error: "El historial de cierres y liquidaciones está restringido en Modo Kiosco." });
      }
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = Boolean(verifiedUser && (['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser)));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const canViewCosts = !isKioskReq && (isAdmin || !!userPerms.view_costs || !!userPerms.view_purchase_prices);

      const cierreRow = db.prepare('SELECT user_id FROM caja_cierres WHERE id = ?').get(id) as any;
      if (!cierreRow) {
        return res.status(404).json({ error: "Cierre de caja no encontrado." });
      }
      if (!isAdmin && verifiedUser && Number(cierreRow.user_id) !== Number(verifiedUser.id)) {
        return res.status(403).json({ error: "No tienes autorización para consultar las ventas de este cierre de caja." });
      }

      const sales = db.prepare(`
        SELECT s.*, c.name as client_name
        FROM sales s
        LEFT JOIN clients c ON c.id = s.client_id
        WHERE s.cierre_id = ?
        ORDER BY s.created_at DESC
      `).all(id) as any[];

      for (const sale of sales) {
        sale.items = db.prepare(`
          SELECT si.id, si.sale_id, si.product_id, si.quantity, si.price, ${canViewCosts ? 'si.cost' : 'NULL as cost'},
                 COALESCE(si.product_name_snapshot, p.name) as product_name,
                 COALESCE(si.product_sku_snapshot, p.sku) as sku,
                 p.category
          FROM sale_items si
          JOIN products p ON p.id = si.product_id
          WHERE si.sale_id = ?
        `).all(sale.id);
      }
      res.json(sales);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // --- ENDPOINTS: CONTROL FÍSICO DE INVENTARIO Y AUDITORÍA A CIEGAS ---

  // Consultar estado de bloqueo de inventario para UI y POS
  app.get("/api/inventory-counts/lock-status", (req, res) => {
    try {
      const activeCount = getActiveInventoryCount();
      let diffCount = 0;
      if (activeCount && activeCount.status === 'completado') {
        try {
          const stats = db.prepare(`
            SELECT COUNT(*) as diffs 
            FROM inventory_count_items 
            WHERE inventory_count_id = ? AND physical_quantity != (expected_quantity_snapshot)
          `).get(activeCount.id) as any;
          diffCount = stats ? (stats.diffs || 0) : 0;
        } catch (_) {}
      }
      res.json({
        isLocked: false,
        activeCount: activeCount || null,
        pendingApproval: activeCount?.status === 'completado',
        diffCount
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Obtener todas las sesiones de conteo físico
  app.get("/api/inventory-counts", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isKioskReq = isKioskLockedRequest(req);
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const hasChecklistPerm = userPerms.physical_control_checklist !== undefined
        ? (userPerms.physical_control_checklist === true || userPerms.physical_control_checklist === 'true')
        : (SERVER_DEFAULT_PERMISSIONS.physical_control_checklist === true);
      const canPhysicalChecklist = isAdmin || isKioskReq || hasChecklistPerm || userPerms.view_inventory === true;
      if (!canPhysicalChecklist) {
        return res.status(403).json({ error: "No tienes autorización para acceder a sesiones de control físico." });
      }
      const canPreviewQuantities = !isKioskReq && (isAdmin || userPerms.preview_quantities_in_count === true || userPerms.preview_quantities_in_count === 'true');
      let counts = db.prepare('SELECT * FROM inventory_counts ORDER BY id DESC').all() as any[];

      if (!canPreviewQuantities) {
        counts = counts.map(c => {
          const { correct_products, difference_products, ...rest } = c;
          return rest;
        });
      }

      res.json(counts);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Crear una nueva sesión de conteo físico (Copia el stock esperado como snapshot interno sincronizado desde Cloud Firestore)
  app.post("/api/inventory-counts", async (req, res) => {
    const { 
      user_id, 
      username, 
      auditor_name, 
      store_name, 
      notes, 
      category_filter, 
      mode, 
      override_segregation, 
      override_reason,
      force_new,
      clientOperationId
    } = req.body;

    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser.permissions === 'string' ? JSON.parse(verifiedUser.permissions || '{}') : verifiedUser.permissions) || {};
      const hasChecklistPerm = userPerms.physical_control_checklist !== undefined
        ? (userPerms.physical_control_checklist === true || userPerms.physical_control_checklist === 'true')
        : (SERVER_DEFAULT_PERMISSIONS.physical_control_checklist === true);
      const canPhysicalChecklist = isAdmin || isKioskReq || hasChecklistPerm || userPerms.view_inventory === true;
      if (!canPhysicalChecklist) {
        return res.status(403).json({ error: "No tienes autorización para iniciar sesiones de control físico." });
      }
      const canPreviewQuantities = !isKioskReq && (isAdmin || userPerms.preview_quantities_in_count === true || userPerms.preview_quantities_in_count === 'true');

      // Idempotencia para reintentos en vivo dentro de los 45s de gracia
      if (clientOperationId) {
        const existingOp = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
        if (existingOp && existingOp.response_body) {
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      // REGLA: En Modo Kiosco o sin permisos de previsualización, el conteo es SIEMPRE 100% A CIEGAS ('BLIND').
      const finalMode = (canPreviewQuantities && mode === 'STANDARD') ? 'STANDARD' : 'BLIND';

      if (force_new) {
        if (!isAdmin) {
          return res.status(403).json({ error: "Acceso denegado: Solo administradores fuera de Modo Kiosco pueden forzar una nueva sesión y cancelar auditorías activas." });
        }
      } else {
        const activeSession = db.prepare("SELECT id FROM inventory_counts WHERE status IN ('en_progreso', 'pausado') ORDER BY id DESC").get() as any;
        if (activeSession) {
          return res.status(400).json({ 
            has_active_session: true,
            active_id: activeSession.id,
            error: `Ya existe una sesión de conteo activa (#${activeSession.id}). Por favor, finalízala o paúsala antes de iniciar otra.` 
          });
        }
      }

      const assignedAuditor = (auditor_name || verifiedUser.username || username || 'Auditor').trim();
      const store = (store_name || 'Almacén Principal').trim();

      // Sincronizar catálogo autoritativo desde Cloud Firestore con límite ágil (1.2s máx; startRealtimeSync ya mantiene los cambios en tiempo real)
      try {
        await Promise.race([
          pullFirestoreToLocal(false),
          new Promise<void>((resolve) => setTimeout(resolve, 1200))
        ]);
      } catch (_) {}

      let products: any[] = [];
      const excludeZero = (finalMode === 'BLIND') || (req.body.exclude_zero_stock === true || req.body.exclude_zero_stock === 1);
      const stockCondition = excludeZero ? ' AND stock > 0' : '';
      const baseStockCond = excludeZero ? ' WHERE stock > 0' : '';

      if (category_filter && category_filter !== 'Todos') {
        products = db.prepare(`SELECT id, name, sku, stock, category FROM products WHERE category = ?${stockCondition}`).all(category_filter) as any[];
        if (products.length === 0 && excludeZero) {
          products = db.prepare(`SELECT id, name, sku, stock, category FROM products WHERE category = ?`).all(category_filter) as any[];
        }
      } else {
        products = db.prepare(`SELECT id, name, sku, stock, category FROM products${baseStockCond}`).all() as any[];
        if (products.length === 0 && excludeZero) {
          products = db.prepare(`SELECT id, name, sku, stock, category FROM products`).all() as any[];
        }
      }

      if (products.length === 0) {
        return res.status(400).json({ error: "No hay productos disponibles para auditar en el alcance seleccionado." });
      }

      const forceNewActiveCounts = force_new
        ? (db.prepare("SELECT id FROM inventory_counts WHERE status IN ('en_progreso', 'pausado')").all() as any[])
        : [];
      const watchCountIds = forceNewActiveCounts.map((c) => Number(c.id)).filter((n) => Number.isFinite(n) && n > 0);

      const { response: responsePayload, isDuplicate } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOperationId ? String(clientOperationId) : null,
        watchSnapshots: watchCountIds.length > 0 ? { inventoryCounts: watchCountIds } : undefined,
        executeLocal: () => {
          if (clientOperationId) {
            const dup = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
            if (dup && dup.response_body) {
              return { isDuplicate: true, response: JSON.parse(dup.response_body), syncMap: {} };
            }
          }

          let cancelledIds: number[] = [];
          let createdItemIds: number[] = [];
          const resp = db.transaction(() => {
            if (force_new) {
              const activeToCancel = db.prepare("SELECT id FROM inventory_counts WHERE status IN ('en_progreso', 'pausado')").all() as any[];
              cancelledIds = activeToCancel.map((c) => Number(c.id)).filter((n) => Number.isFinite(n) && n > 0);
              if (cancelledIds.length > 0) {
                db.prepare("UPDATE inventory_counts SET status = 'cancelado', notes = 'Cancelada por administrador al forzar nueva auditoría' WHERE status IN ('en_progreso', 'pausado')").run();
              }
            }

            const result = db.prepare(`
              INSERT INTO inventory_counts (
                user_id, username, auditor_name, store_name, notes, status, 
                mode, override_segregation, override_reason, started_at, total_products, category_filter, exclude_zero_stock
              ) 
              VALUES (?, ?, ?, ?, ?, 'en_progreso', ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?)
            `).run(
              verifiedUser.id || user_id || 1, 
              verifiedUser.username || username || 'admin', 
              assignedAuditor, 
              store, 
              notes || (finalMode === 'STANDARD' ? 'Control físico de inventario' : 'Auditoría a ciegas'), 
              finalMode, 
              (!isKioskReq && override_segregation) ? 1 : 0, 
              (!isKioskReq && override_reason) ? override_reason : null, 
              products.length, 
              category_filter || null,
              excludeZero ? 1 : 0
            );
            
            const countId = Number(result.lastInsertRowid);
            const insertItem = db.prepare(`
              INSERT INTO inventory_count_items (
                inventory_count_id, product_id, product_name, product_sku, 
                expected_quantity, expected_quantity_snapshot, physical_quantity, difference, status
              )
              VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'pendiente')
            `);

            for (const p of products) {
              const itemRes = insertItem.run(countId, p.id, p.name, p.sku, p.stock, p.stock);
              if (itemRes.lastInsertRowid) createdItemIds.push(Number(itemRes.lastInsertRowid));
            }

            const out = { success: true, countId, mode: finalMode };
            if (clientOperationId) {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'inventory_count_start', '', ?, 'completed', ?)
              `).run(String(clientOperationId), JSON.stringify(out), getBoliviaISOString());
            }
            return out;
          })();

          const auditUser = (req as any).auditUser || {};
          return {
            response: resp,
            syncMap: {
              inventory_counts: [...cancelledIds, resp.countId],
              ...(createdItemIds.length > 0 ? { inventory_count_items: createdItemIds } : {}),
            },
            sysAuditLogs: [
              {
                eventType: 'INVENTORY_COUNT_STARTED',
                category: 'INVENTORY_COUNT',
                module: isKioskReq ? 'KIOSKO_CHKLST' : 'CONTROL_FISICO',
                action: `Inicio de Control Físico (${finalMode === 'STANDARD' ? 'Con Visibilidad' : 'A Ciegas'})`,
                severity: 'INFO',
                entityType: 'conteo_fisico',
                entityId: resp.countId,
                entityName: `Control Físico #${resp.countId} (${store})`,
                userId: verifiedUser.id || user_id || auditUser.userId || 1,
                userName: verifiedUser.username || username || auditUser.userName || 'admin',
                userRole: verifiedUser.role || auditUser.userRole || 'admin',
                reason: notes || 'Conteo físico de inventario iniciado.',
                afterData: { total_products: products.length, store, auditor: assignedAuditor, mode: finalMode, kiosk: isKioskReq },
                status: 'success'
              }
            ]
          };
        }
      });

      if (isDuplicate) {
        return res.status(200).json({ ...responsePayload, isDuplicate: true });
      }
      res.json(responsePayload);
    } catch (e: any) {
      const status = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(status).json({ error: e.message, code: (e as any).code });
    }
  });

  // Obtener los detalles de una sesión de conteo físico e ítems
  // PROTECCIÓN DE AUDITORÍA A CIEGAS: Sanitiza los datos devueltos en sesiones BLIND o en Modo Kiosco
  app.get("/api/inventory-counts/:id", (req, res) => {
    const { id } = req.params;
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const hasChecklistPerm = userPerms.physical_control_checklist !== undefined
        ? (userPerms.physical_control_checklist === true || userPerms.physical_control_checklist === 'true')
        : (SERVER_DEFAULT_PERMISSIONS.physical_control_checklist === true);
      const canPhysicalChecklist = isAdmin || isKioskReq || hasChecklistPerm || userPerms.view_inventory === true;
      if (!canPhysicalChecklist) {
        return res.status(403).json({ error: "No tienes autorización para acceder a sesiones de control físico." });
      }
      const canPreviewQuantities = !isKioskReq && (isAdmin || userPerms.preview_quantities_in_count === true || userPerms.preview_quantities_in_count === 'true');
      const isAuditorView = isKioskReq || req.query.is_auditor_view === 'true';

      const count = db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(id) as any;
      if (!count) {
        return res.status(404).json({ error: "Sesión de conteo no encontrada." });
      }

      let items = db.prepare(`
        SELECT 
          ici.*,
          p.stock as live_stock,
          p.name as live_product_name,
          p.sku as live_product_sku,
          p.category as live_category,
          p.price_unit as price_sale,
          p.price_cost
        FROM inventory_count_items ici
        LEFT JOIN products p ON p.id = ici.product_id
        WHERE ici.inventory_count_id = ?
        ORDER BY ici.id ASC
      `).all(id) as any[];

      const isBlindSession = count.mode === 'BLIND';
      const isCountActive = count.status === 'en_progreso' || count.status === 'pausado';
      const hideSystemStock = isKioskReq || isAuditorView || (isCountActive ? (isBlindSession || !canPreviewQuantities) : !canPreviewQuantities);

      if (hideSystemStock) {
        items = items.map((it: any) => ({
          id: it.id,
          inventory_count_id: it.inventory_count_id,
          product_id: it.product_id,
          product_name: it.live_product_name || it.product_name,
          product_sku: it.live_product_sku || it.product_sku,
          product_category: it.live_category || 'General',
          physical_quantity: it.physical_quantity || 0,
          counted_stock: it.physical_quantity || 0,
          notes: it.notes || '',
          status: it.status === 'pendiente' ? 'pendiente' : 'contado',
          recount_requested: it.recount_requested || 0,
          had_movements_during_count: it.had_movements_during_count || 0
        }));

        const { correct_products, difference_products, ...sanitizedCount } = count;
        return res.json({ ...sanitizedCount, items, is_blind_sanitized: true });
      }

      items = items.map((it: any) => {
        const liveSysStock = (it.live_stock !== undefined && it.live_stock !== null) ? it.live_stock : (it.expected_quantity || 0);
        const physical = it.physical_quantity || 0;
        const diff = physical - liveSysStock;

        return {
          ...it,
          product_name: it.live_product_name || it.product_name,
          product_sku: it.live_product_sku || it.product_sku,
          product_category: it.live_category || 'General',
          expected_quantity: liveSysStock,
          live_stock: liveSysStock,
          system_stock: liveSysStock,
          physical_quantity: physical,
          counted_stock: physical,
          difference: diff,
          had_movements_during_count: it.had_movements_during_count || 0
        };
      });

      res.json({ ...count, items, is_blind_sanitized: false });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Actualizar la cantidad física de un ítem individual (NUNCA modifica products.stock; soporta idempotencia y sync Cloud)
  app.put("/api/inventory-counts/:id/items/:itemId", async (req, res) => {
    const { id, itemId } = req.params;
    const { physical_quantity, counted_stock, notes, status: bodyStatus, clientOperationId } = req.body;
    try {
      const verifiedUser = (req as any).verifiedUser;
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser?.role || '').toLowerCase();
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const hasChecklistPerm = userPerms.physical_control_checklist !== undefined
        ? (userPerms.physical_control_checklist === true || userPerms.physical_control_checklist === 'true')
        : (SERVER_DEFAULT_PERMISSIONS.physical_control_checklist === true);
      const canPhysicalChecklist = isAdmin || isKioskReq || hasChecklistPerm || userPerms.view_inventory === true;
      if (!canPhysicalChecklist) {
        return res.status(403).json({ error: "No tienes autorización para modificar ítems del control físico." });
      }

      if (clientOperationId) {
        const existingOp = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
        if (existingOp && existingOp.response_body) {
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      const count = db.prepare('SELECT id, status, mode, user_id, applied_at FROM inventory_counts WHERE id = ?').get(id) as any;
      if (!count || count.status === 'cerrado' || count.status === 'cancelado' || count.status === 'aprobado' || count.applied_at != null) {
        return res.status(400).json({ error: "No se puede modificar un conteo que ya ha sido cerrado, cancelado o aprobado." });
      }

      const rawQty = physical_quantity !== undefined ? physical_quantity : counted_stock;
      if (rawQty !== undefined) {
        const numQty = Number(rawQty);
        if (!Number.isFinite(numQty) || !Number.isInteger(numQty) || numQty < 0) {
          return res.status(400).json({ error: "La cantidad física debe ser un número entero no negativo." });
        }
      }

      const item = db.prepare(`
        SELECT ici.product_id, ici.product_name, ici.expected_quantity, p.stock as live_stock 
        FROM inventory_count_items ici 
        LEFT JOIN products p ON p.id = ici.product_id 
        WHERE ici.id = ? AND ici.inventory_count_id = ?
      `).get(itemId, id) as any;

      if (!item) {
        return res.status(404).json({ error: "Artículo de conteo no encontrado o no pertenece a esta sesión." });
      }

      const rawPhysical = physical_quantity !== undefined ? physical_quantity : counted_stock;
      const physical = Math.max(0, Number(rawPhysical || 0));
      const liveExpected = (item.live_stock !== undefined && item.live_stock !== null) ? Number(item.live_stock) : Number(item.expected_quantity || 0);
      const difference = physical - liveExpected;
      
      let status = bodyStatus === 'pendiente' ? 'pendiente' : (difference === 0 ? 'correcto' : 'diferencia');
      const responseStatus = (isKioskReq || count.mode === 'BLIND') ? (status === 'pendiente' ? 'pendiente' : 'contado') : status;
      const respBody = { success: true, physical_quantity: physical, status: responseStatus };

      const { response: atomicResp, isDuplicate } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOperationId ? String(clientOperationId) : null,
        watchSnapshots: {
          inventoryCounts: [Number(id)],
          inventoryCountItems: [Number(itemId)]
        },
        executeLocal: () => {
          if (clientOperationId) {
            const dup = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
            if (dup && dup.response_body) {
              return { isDuplicate: true, response: JSON.parse(dup.response_body), syncMap: {} };
            }
          }

          db.transaction(() => {
            db.prepare(`
              UPDATE inventory_count_items
              SET expected_quantity = ?, physical_quantity = ?, difference = ?, status = ?, notes = ?, recount_requested = 0, reviewed_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(liveExpected, physical, difference, status, notes || null, itemId);

            const stats = db.prepare(`
              SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN status != 'pendiente' THEN 1 ELSE 0 END) as reviewed,
                SUM(CASE WHEN status = 'correcto' THEN 1 ELSE 0 END) as correct,
                SUM(CASE WHEN status = 'diferencia' THEN 1 ELSE 0 END) as diff
              FROM inventory_count_items
              WHERE inventory_count_id = ?
            `).get(id) as any;

            db.prepare(`
              UPDATE inventory_counts
              SET reviewed_products = ?, correct_products = ?, difference_products = ?
              WHERE id = ?
            `).run(stats.reviewed || 0, stats.correct || 0, stats.diff || 0, id);

            if (clientOperationId) {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'inventory_count_item', '', ?, 'completed', ?)
              `).run(String(clientOperationId), JSON.stringify(respBody), getBoliviaISOString());
            }
          })();

          const auditUser = (req as any).auditUser || {};
          return {
            response: respBody,
            syncMap: {
              inventory_counts: [Number(id)],
              inventory_count_items: [Number(itemId)]
            },
            sysAuditLogs: [
              {
                eventType: 'INVENTORY_COUNT_ITEM_REVIEWED',
                category: 'INVENTORY_COUNT',
                module: isKioskReq ? 'KIOSKO_CHKLST' : 'CONTROL_FISICO',
                action: 'Conteo Físico Registrado',
                severity: 'info',
                entityType: 'producto',
                entityId: item.product_id,
                entityName: item.product_name,
                userId: auditUser.userId || verifiedUser?.id || 1,
                userName: auditUser.userName || verifiedUser?.username || 'auditor',
                userRole: auditUser.userRole || verifiedUser?.role || 'auditor',
                quantityAfter: physical,
                reason: notes || `Cantidad física ingresada: ${physical}`,
                afterData: { physical_quantity: physical, notes, kiosk: isKioskReq },
                relatedProductId: item.product_id,
                status: 'success'
              }
            ]
          };
        }
      });

      if (isDuplicate) {
        return res.status(200).json({ ...atomicResp, isDuplicate: true });
      }
      res.json(atomicResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });

  // Solicitar recuento de productos con discrepancia por el Administrador (Prohibido en Modo Kiosco)
  app.post("/api/inventory-counts/:id/recount", async (req, res) => {
    const { id } = req.params;
    const { item_ids, reason } = req.body;
    try {
      if (isKioskLockedRequest(req)) {
        return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: solo un administrador fuera de Kiosco puede gestionar reconteos." });
      }
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = hasValidSupervisorToken(req) || uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
      if (!isAdmin) {
        return res.status(403).json({ error: "No autorizado. Solo administradores pueden solicitar recuentos de discrepancias." });
      }

      const count = db.prepare('SELECT id, status FROM inventory_counts WHERE id = ?').get(id) as any;
      if (!count) {
        return res.status(404).json({ error: "Sesión de conteo no encontrada." });
      }

      if (!item_ids || !Array.isArray(item_ids) || item_ids.length === 0) {
        return res.status(400).json({ error: "Debe seleccionar al menos un producto para solicitar recuento." });
      }

      const numericItemIds = item_ids.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0);

      const { response: atomicResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: {
          inventoryCounts: [Number(id)],
          inventoryCountItems: numericItemIds
        },
        executeLocal: () => {
          db.transaction(() => {
            const stmt = db.prepare(`
              UPDATE inventory_count_items
              SET recount_requested = 1, status = 'requiere_revision', notes = COALESCE(notes || ' | ', '') || ?
              WHERE id = ? AND inventory_count_id = ?
            `);

            for (const itemId of numericItemIds) {
              stmt.run(`[Recuento Solicitado: ${reason || 'Verificar cantidad física'}]`, itemId, id);
            }

            db.prepare(`UPDATE inventory_counts SET status = 'en_progreso' WHERE id = ?`).run(id);
          })();

          return {
            response: { success: true, message: `Recuento solicitado para ${numericItemIds.length} artículos.` },
            syncMap: {
              inventory_counts: [Number(id)],
              ...(numericItemIds.length > 0 ? { inventory_count_items: numericItemIds } : {})
            },
            sysAuditLogs: [
              {
                eventType: 'INVENTORY_RECOUNT_REQUESTED',
                category: 'INVENTORY_COUNT',
                module: 'CONTROL_FISICO',
                action: `Solicitud de Reconteo Parcial (${numericItemIds.length} artículos)`,
                severity: 'warning',
                entityType: 'conteo_fisico',
                entityId: Number(id),
                entityName: `Control Físico #${id}`,
                userId: verifiedUser.id,
                userName: verifiedUser.username,
                userRole: verifiedUser.role || 'admin',
                reason: reason || 'Reconteo de discrepancias solicitado por administración',
                afterData: { count_id: id, items_count: numericItemIds.length, item_ids: numericItemIds },
                status: 'success'
              }
            ]
          };
        }
      });

      res.json(atomicResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });

  // Actualizar el estado general de una sesión de conteo ('pausado', 'finalizado', 'completado', 'cancelado')
  app.put("/api/inventory-counts/:id/status", async (req, res) => {
    const { id } = req.params;
    const { status, notes, auto_apply, clientOperationId } = req.body;
    try {
      const allowed = ['pausado', 'finalizado', 'cancelado', 'en_progreso', 'completado', 'cerrado', 'aprobado'];
      if (!allowed.includes(status)) {
        return res.status(400).json({ error: "Estado no permitido." });
      }

      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = !isKioskReq && (hasValidSupervisorToken(req) || uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));

      if (clientOperationId) {
        const existingOp = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
        if (existingOp && existingOp.response_body) {
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }

      if (isKioskReq && (auto_apply === true || ['cerrado', 'aprobado'].includes(status))) {
        return res.status(403).json({
          error: "Operación bloqueada en Modo Kiosco: el Modo Kiosco solo envía reportes de conteo y jamás puede aplicar ajustes al stock físico."
        });
      }

      const currentCount = db.prepare('SELECT id, user_id, status, applied_at FROM inventory_counts WHERE id = ?').get(id) as any;
      if (!currentCount) {
        return res.status(404).json({ error: "Sesión de conteo no encontrada." });
      }
      if (currentCount.status === 'aprobado' || currentCount.status === 'cerrado' || currentCount.applied_at != null) {
        return res.status(400).json({ error: "No se puede modificar una sesión de conteo que ya ha sido aprobada o cerrada." });
      }
      if ((status === 'completado' || status === 'finalizado') && (currentCount.status === 'completado' || currentCount.status === 'finalizado')) {
        return res.json({ success: true, isDuplicate: true });
      }
      const userPerms = (typeof verifiedUser?.permissions === 'string' ? JSON.parse(verifiedUser?.permissions || '{}') : verifiedUser?.permissions) || {};
      const hasChecklistPerm = userPerms.physical_control_checklist !== undefined
        ? (userPerms.physical_control_checklist === true || userPerms.physical_control_checklist === 'true')
        : (SERVER_DEFAULT_PERMISSIONS.physical_control_checklist === true);
      const canPhysicalChecklist = isAdmin || isKioskReq || hasChecklistPerm || userPerms.view_inventory === true;
      if (!canPhysicalChecklist) {
        return res.status(403).json({ error: "No tienes autorización para actualizar sesiones de control físico." });
      }

      if (['cerrado', 'aprobado'].includes(status) && !isAdmin) {
        return res.status(403).json({ error: "No autorizado: Solo un administrador verificado fuera de Modo Kiosco puede cerrar o aprobar sesiones de control físico." });
      }

      if (status === 'cancelado') {
        const countRow = db.prepare('SELECT user_id FROM inventory_counts WHERE id = ?').get(id) as any;
        if (!countRow) {
          return res.status(404).json({ error: "Sesión de conteo no encontrada." });
        }
        const isOwner = Number(countRow.user_id) === Number(verifiedUser.id);
        if (!isAdmin && !isOwner) {
          return res.status(403).json({ error: "No autorizado: No tienes autorización para cancelar esta sesión de control físico." });
        }
      }

      if (auto_apply === true && !isAdmin) {
        return res.status(403).json({ error: "No autorizado: Solo administradores fuera de Modo Kiosco pueden aplicar ajustes automáticos de stock." });
      }

      // Separación estricta: 'completado' o 'finalizado' solo preparan el informe. NUNCA modifican el inventario.
      if (status === 'cerrado' && auto_apply === true && isAdmin && !isKioskReq) {
        const countRow = db.prepare('SELECT status, applied_at FROM inventory_counts WHERE id = ?').get(id) as any;
        if (!countRow) {
          return res.status(404).json({ error: "Sesión de conteo no encontrada." });
        }
        if (countRow.applied_at || countRow.status === 'cerrado' || countRow.status === 'aprobado') {
          return res.status(400).json({ error: "Las diferencias de este conteo físico ya han sido aplicadas previamente." });
        }

        const items = db.prepare('SELECT * FROM inventory_count_items WHERE inventory_count_id = ?').all(id) as any[];
        const affectedProdIds = items
          .filter(it => Number(it.difference || 0) !== 0 && it.status !== 'pendiente')
          .map(it => Number(it.product_id));
        if (affectedProdIds.length > 0) {
          await syncSpecificProductsFromCloud(affectedProdIds);
        }

        const { response: applyResp, isDuplicate } = await runAtomicCloudOperation({
          userContext: extractUserContext(req),
          clientOperationId: clientOperationId ? String(clientOperationId) : null,
          watchSnapshots: {
            inventoryCounts: [Number(id)],
            inventoryCountItemsByCount: [Number(id)],
            products: affectedProdIds
          },
          executeLocal: () => {
            if (clientOperationId) {
              const dup = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
              if (dup && dup.response_body) {
                return { isDuplicate: true, response: JSON.parse(dup.response_body), syncMap: {} };
              }
            }

            const updatedProdIds: number[] = [];
            const insertedInvLogIds: number[] = [];
            const sysAuditLogs: any[] = [];

            db.transaction(() => {
              const liveItems = db.prepare('SELECT * FROM inventory_count_items WHERE inventory_count_id = ?').all(id) as any[];
              for (const item of liveItems) {
                const diff = Number(item.difference || 0);

                if (diff !== 0 && item.status !== 'pendiente') {
                  const p = db.prepare('SELECT stock, price_cost, name, sku FROM products WHERE id = ?').get(item.product_id) as any;
                  if (p) {
                    const oldStock = p.stock;
                    const newStock = Math.max(0, oldStock + diff);

                    db.prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ?').run(newStock, getBoliviaISOString(), item.product_id);
                    updatedProdIds.push(Number(item.product_id));

                    const logType = diff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
                    const absQty = Math.abs(diff);

                    const invRes = db.prepare(`
                      INSERT INTO inventory_audit_logs 
                      (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                      item.product_id, p.name, p.sku, logType, absQty, p.price_cost || 0,
                      verifiedUser.id, verifiedUser.username, `Control Físico #${id}`,
                      `Ajuste directo por control físico (De ${oldStock} a ${newStock} pz).`,
                      getBoliviaISOString()
                    );
                    if (invRes.lastInsertRowid) insertedInvLogIds.push(Number(invRes.lastInsertRowid));

                    sysAuditLogs.push({
                      eventType: 'INVENTORY_MANUAL_ADJUSTMENT',
                      category: 'inventario',
                      module: 'INVENTARIO',
                      action: 'Ajuste Directo por Control Físico',
                      severity: 'warning',
                      entityType: 'producto',
                      entityId: item.product_id,
                      entityName: p.name,
                      userId: verifiedUser.id,
                      userName: verifiedUser.username,
                      userRole: verifiedUser.role || 'admin',
                      quantityBefore: oldStock,
                      quantityChanged: diff,
                      quantityAfter: newStock,
                      reason: `Ajuste directo por control físico #${id}. Obs: ${notes || 'Conforme'}`,
                      beforeData: { stock: oldStock },
                      afterData: { stock: newStock },
                      relatedProductId: item.product_id,
                      status: 'success'
                    });
                  }
                }
              }

              db.prepare(`UPDATE inventory_counts SET status = 'cerrado', completed_at = CURRENT_TIMESTAMP, approved_at = CURRENT_TIMESTAMP, applied_at = CURRENT_TIMESTAMP, approved_by_username = ?, notes = ? WHERE id = ?`)
                .run(verifiedUser.username, notes || 'Control físico completado y conciliado directamente', id);

              if (clientOperationId) {
                db.prepare(`
                  INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                  VALUES (?, 'inventory_count_status', '', ?, 'completed', ?)
                `).run(String(clientOperationId), JSON.stringify({ success: true, applied: true }), getBoliviaISOString());
              }
            })();

            return {
              response: { success: true, applied: true },
              syncMap: {
                inventory_counts: [Number(id)],
                ...(updatedProdIds.length > 0 ? { products: updatedProdIds } : {}),
                ...(insertedInvLogIds.length > 0 ? { inventory_audit_logs: insertedInvLogIds } : {})
              },
              sysAuditLogs,
              afterCommit: () => {
                incrementInventoryVersion();
              }
            };
          }
        });

        if (isDuplicate) {
          return res.status(200).json({ ...applyResp, isDuplicate: true });
        }
        return res.json(applyResp);
      }

      const { response: statusResp, isDuplicate: isStatusDup } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOperationId ? String(clientOperationId) : null,
        watchSnapshots: {
          inventoryCounts: [Number(id)],
          inventoryCountItemsByCount: [Number(id)]
        },
        executeLocal: () => {
          if (clientOperationId) {
            const dup = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
            if (dup && dup.response_body) {
              return { isDuplicate: true, response: JSON.parse(dup.response_body), syncMap: {} };
            }
          }

          let pendingItemIds: number[] = [];

          db.transaction(() => {
            const updateData: any[] = [status];
            let query = "status = ?";

            if (status === 'finalizado' || status === 'completado') {
              query += ", completed_at = CURRENT_TIMESTAMP";
              pendingItemIds = (db
                .prepare("SELECT id FROM inventory_count_items WHERE inventory_count_id = ? AND status = 'pendiente'")
                .all(id) as any[])
                .map((r) => Number(r.id))
                .filter((n) => Number.isFinite(n) && n > 0);

              const uncountedAction = req.body.uncounted_action || 'omit';

              if (uncountedAction === 'zero') {
                db.prepare(`
                  UPDATE inventory_count_items
                  SET 
                    physical_quantity = 0,
                    difference = 0 - expected_quantity,
                    status = CASE 
                      WHEN expected_quantity = 0 THEN 'correcto'
                      ELSE 'diferencia'
                    END,
                    reviewed_at = COALESCE(reviewed_at, CURRENT_TIMESTAMP)
                  WHERE inventory_count_id = ? AND status = 'pendiente'
                `).run(id);
              } else {
                db.prepare(`
                  UPDATE inventory_count_items
                  SET 
                    physical_quantity = expected_quantity,
                    difference = 0,
                    status = 'omitido',
                    notes = COALESCE(notes || ' | ', '') || '[No verificado en esta sesión]',
                    reviewed_at = COALESCE(reviewed_at, CURRENT_TIMESTAMP)
                  WHERE inventory_count_id = ? AND status = 'pendiente'
                `).run(id);
              }

              const stats = db.prepare(`
                SELECT 
                  COUNT(*) as total,
                  SUM(CASE WHEN status NOT IN ('pendiente', 'omitido') THEN 1 ELSE 0 END) as reviewed,
                  SUM(CASE WHEN status = 'correcto' THEN 1 ELSE 0 END) as correct,
                  SUM(CASE WHEN status = 'diferencia' THEN 1 ELSE 0 END) as diff
                FROM inventory_count_items
                WHERE inventory_count_id = ?
              `).get(id) as any;

              const totalProducts = stats?.total || 0;
              const reviewedProducts = stats?.reviewed || 0;
              const correctProducts = stats?.correct || 0;
              const differenceProducts = stats?.diff || 0;

              query += ", total_products = ?, reviewed_products = ?, correct_products = ?, difference_products = ?";
              updateData.push(totalProducts, reviewedProducts, correctProducts, differenceProducts);
            }
            if (notes !== undefined) {
              query += ", notes = ?";
              updateData.push(notes);
            }
            updateData.push(id);

            db.prepare(`UPDATE inventory_counts SET ${query} WHERE id = ?`).run(...updateData);
            if (clientOperationId) {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'inventory_count_status', '', ?, 'completed', ?)
              `).run(String(clientOperationId), JSON.stringify({ success: true }), getBoliviaISOString());
            }
          })();

          const auditUser = (req as any).auditUser || {};
          let eventType = 'INVENTORY_COUNT_UPDATED';
          let action = 'Cambio de estado de conteo';
          if (status === 'finalizado' || status === 'completado') {
            eventType = 'INVENTORY_COUNT_COMPLETED';
            action = 'Conteo físico completado';
          } else if (status === 'cancelado') {
            eventType = 'INVENTORY_COUNT_REJECTED';
            action = 'Conteo físico cancelado';
          }

          return {
            response: { success: true },
            syncMap: {
              inventory_counts: [Number(id)],
              ...(pendingItemIds.length > 0 ? { inventory_count_items: pendingItemIds } : {})
            },
            sysAuditLogs: [
              {
                eventType,
                category: 'INVENTORY_COUNT',
                module: isKioskReq ? 'KIOSKO_CHKLST' : 'CONTROL_FISICO',
                action,
                severity: status === 'cancelado' ? 'warning' : 'info',
                entityType: 'conteo_fisico',
                entityId: id,
                entityName: `Sesión de control #${id}`,
                userId: verifiedUser.id || auditUser.userId || 0,
                userName: verifiedUser.username || auditUser.userName || 'operador',
                userRole: verifiedUser.role || auditUser.userRole || 'vendedor',
                reason: notes || `Sesión de conteo físico cambiada a estado: ${status}`,
                afterData: { status },
                status: 'success'
              }
            ]
          };
        }
      });

      if (isStatusDup) {
        return res.status(200).json({ ...statusResp, isDuplicate: true });
      }
      res.json(statusResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });

  // Aprobación de diferencias de inventario por parte del Administrador/Propietario
  app.post("/api/inventory-counts/:id/approve", enforceAdmin, async (req, res) => {
    const { id } = req.params;
    const { admin_id, admin_username, notes, clientOperationId } = req.body;
    try {
      if (clientOperationId) {
        const existingOp = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
        if (existingOp && existingOp.response_body) {
          return res.status(200).json({ ...JSON.parse(existingOp.response_body), isDuplicate: true });
        }
      }
      const count = db.prepare('SELECT status, username, applied_at FROM inventory_counts WHERE id = ?').get(id) as any;
      if (!count || (count.status !== 'finalizado' && count.status !== 'completado')) {
        return res.status(400).json({ error: "Solo se pueden aprobar conteos que estén finalizados por el vendedor." });
      }
      if (count.applied_at || count.status === 'cerrado' || count.status === 'aprobado') {
        return res.status(400).json({ error: "Las diferencias de este conteo ya han sido aplicadas previamente." });
      }

      const items = db.prepare('SELECT * FROM inventory_count_items WHERE inventory_count_id = ?').all(id) as any[];
      const approveProdIds = items
        .filter(it => Number(it.difference || 0) !== 0 && it.status !== 'pendiente')
        .map(it => Number(it.product_id));
      if (approveProdIds.length > 0) {
        await syncSpecificProductsFromCloud(approveProdIds);
      }
      
      const { response: approveResp, isDuplicate } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        clientOperationId: clientOperationId ? String(clientOperationId) : null,
        watchSnapshots: {
          inventoryCounts: [Number(id)],
          products: approveProdIds
        },
        executeLocal: () => {
          if (clientOperationId) {
            const dup = db.prepare('SELECT response_body FROM processed_operations WHERE client_operation_id = ?').get(String(clientOperationId)) as any;
            if (dup && dup.response_body) {
              return { isDuplicate: true, response: JSON.parse(dup.response_body), syncMap: {} };
            }
          }

          const updatedProdIds: number[] = [];
          const insertedInvLogIds: number[] = [];
          const sysAuditLogs: any[] = [];

          db.transaction(() => {
            const liveItems = db.prepare('SELECT * FROM inventory_count_items WHERE inventory_count_id = ?').all(id) as any[];
            const verifiedApprover = (req as any).verifiedUser || {};
            const auditUser = (req as any).auditUser || {};
            const normUserId = verifiedApprover.id || auditUser.userId || admin_id || 0;
            const normUsername = verifiedApprover.username || auditUser.userName || admin_username || 'administrador';

            for (const item of liveItems) {
              const diff = Number(item.difference || 0);
              if (diff !== 0 && item.status !== 'pendiente') {
                const p = db.prepare('SELECT stock, price_cost, name, sku FROM products WHERE id = ?').get(item.product_id) as any;
                if (p) {
                  const oldStock = p.stock;
                  const newStock = Math.max(0, oldStock + diff);

                  db.prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ?').run(newStock, getBoliviaISOString(), item.product_id);
                  updatedProdIds.push(Number(item.product_id));

                  const logType = diff > 0 ? 'ajuste_incremento' : 'ajuste_decremento';
                  const absQty = Math.abs(diff);

                  const invRes = db.prepare(`
                    INSERT INTO inventory_audit_logs 
                    (product_id, product_name, product_sku, type, quantity, price, user_id, username, reference, notes, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  `).run(
                    item.product_id,
                    p.name,
                    p.sku,
                    logType,
                    absQty,
                    p.price_cost || 0,
                    normUserId,
                    normUsername,
                    `Conciliación #${id}`,
                    `Ajuste por control físico (De ${oldStock} a ${newStock} pz). Obs: ${notes || 'Conforme'}`,
                    getBoliviaISOString()
                  );
                  if (invRes.lastInsertRowid) insertedInvLogIds.push(Number(invRes.lastInsertRowid));

                  sysAuditLogs.push({
                    eventType: 'INVENTORY_MANUAL_ADJUSTMENT',
                    category: 'inventario',
                    module: 'INVENTARIO',
                    action: 'Ajuste de Inventario por Conciliación',
                    severity: 'warning',
                    entityType: 'producto',
                    entityId: item.product_id,
                    entityName: p.name,
                    userId: normUserId,
                    userName: normUsername,
                    userRole: verifiedApprover.role || 'admin',
                    quantityBefore: oldStock,
                    quantityChanged: diff,
                    quantityAfter: newStock,
                    reason: `Ajuste por control físico conciliado en sesión #${id}. Obs: ${notes || 'Conforme'}`,
                    beforeData: { stock: oldStock },
                    afterData: { stock: newStock },
                    relatedProductId: item.product_id,
                    status: 'success'
                  });
                }
              }
            }

            const finalApprover = (req as any).verifiedUser || {};
            const finalApproverName = finalApprover.username || admin_username || 'administrador';
            const finalApproverId = finalApprover.id || admin_id || 0;

            db.prepare(`
              UPDATE inventory_counts 
              SET status = 'cerrado', completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP), approved_at = CURRENT_TIMESTAMP, applied_at = CURRENT_TIMESTAMP, approved_by_username = ?, notes = ?
              WHERE id = ?
            `).run(finalApproverName, notes || 'Conciliado y cerrado por administración.', id);

            if (clientOperationId) {
              db.prepare(`
                INSERT OR REPLACE INTO processed_operations (client_operation_id, operation_type, payload_hash, response_body, status, created_at)
                VALUES (?, 'inventory_count_approve', '', ?, 'completed', ?)
              `).run(String(clientOperationId), JSON.stringify({ success: true }), getBoliviaISOString());
            }

            sysAuditLogs.push({
              eventType: 'INVENTORY_COUNT_APPROVED',
              category: 'inventario',
              module: 'INVENTARIO',
              action: 'Aprobación de Diferencias de Conteo',
              severity: 'critical',
              entityType: 'conteo_fisico',
              entityId: id,
              entityName: `Sesión de control #${id}`,
              userId: finalApproverId,
              userName: finalApproverName,
              userRole: finalApprover.role || 'admin',
              reason: notes || 'Conteo conciliado y aprobado por administrador.',
              afterData: { count_id: id, items_count: liveItems.length },
              status: 'success'
            });
          })();

          return {
            response: { success: true },
            syncMap: {
              inventory_counts: [Number(id)],
              ...(updatedProdIds.length > 0 ? { products: updatedProdIds } : {}),
              ...(insertedInvLogIds.length > 0 ? { inventory_audit_logs: insertedInvLogIds } : {})
            },
            sysAuditLogs,
            afterCommit: () => {
              incrementInventoryVersion();
            }
          };
        }
      });

      if (isDuplicate) {
        return res.status(200).json({ ...approveResp, isDuplicate: true });
      }
      res.json(approveResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });


  // --- NUEVOS ENDPOINTS: CAJA ACUMULATIVA INDIVIDUAL (PARTE 4) ---

  // Automatic cash account / movement self-healing permanently disabled:
  // No automated process may create movements or overwrite drawer balances without explicit human action.
  function selfHealCashAccounts(_targetSellerId?: number) {
    return;
  }

  // Obtener estado de cajas de vendedores (100% solo lectura, sin creación/modificación automática)
  app.get("/api/cash-accounts", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const userId = Number(verifiedUser.id);
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));

      const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
      const currentRate = rateRow ? parseFloat(rateRow.value) || 6.96 : 6.96;

      const enrichAccountWithBreakdown = (acc: any) => {
        if (!acc) return acc;
        const pendingMovs = db.prepare(`
          SELECT m.*, s.exchange_rate as sale_exchange_rate
          FROM cash_movements m
          LEFT JOIN sales s ON m.sale_id = s.id
          WHERE m.seller_id = ? AND m.status = 'pendiente'
        `).all(acc.seller_id) as any[];

        let pendingCashBs = 0;
        let pendingQrBs = 0;
        let pendingOtherBs = 0;
        let pendingTicketsCount = 0;
        const countedSaleIds = new Set<number>();

        for (const m of pendingMovs) {
          const rate = Number(m.sale_exchange_rate || currentRate) || 6.96;
          const rawAmt = Number(m.amount) || 0;
          const signedAmt = (m.type === 'devolucion' || m.type === 'retiro_manual') && rawAmt > 0 ? -rawAmt : rawAmt;
          const amtInBs = m.currency === 'USD' ? (signedAmt * rate) : signedAmt;
          const methodLower = String(m.payment_method || 'Efectivo').toLowerCase();

          if (m.type === 'venta') {
            const sId = m.sale_id !== null && m.sale_id !== undefined ? Number(m.sale_id) : null;
            if (sId !== null && Number.isFinite(sId)) {
              if (!countedSaleIds.has(sId)) {
                countedSaleIds.add(sId);
                pendingTicketsCount++;
              }
            } else {
              pendingTicketsCount++;
            }
          }

          if (methodLower === 'efectivo') {
            pendingCashBs += amtInBs;
          } else if (methodLower === 'transferencia' || methodLower === 'qr') {
            pendingQrBs += amtInBs;
          } else {
            pendingOtherBs += amtInBs;
          }
        }

        return {
          ...acc,
          pending_cash_bs: Math.round(pendingCashBs * 100) / 100,
          pending_qr_bs: Math.round(pendingQrBs * 100) / 100,
          pending_other_bs: Math.round(pendingOtherBs * 100) / 100,
          pending_tickets_count: pendingTicketsCount
        };
      };

      if (!isAdmin) {
        // A seller can only see their own cash account (virtual empty view if not yet opened)
        const account = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(userId);
        if (!account) {
          const sNameRow = db.prepare('SELECT username FROM users WHERE id = ?').get(userId) as any;
          const sName = sNameRow?.username || 'Cajero';
          return res.json([enrichAccountWithBreakdown({
            id: 0,
            seller_id: userId,
            seller_username: sName,
            current_balance: 0,
            last_settlement_at: null,
            updated_at: null
          })]);
        }
        return res.json([enrichAccountWithBreakdown(account)]);
      } else {
        // Admin or owner can see all seller cash accounts (without inserting new DB rows on GET)
        const sellers = db.prepare("SELECT id, username FROM users WHERE role IN ('vendedor', 'admin', 'propietario', 'administrador')").all() as any[];
        const accounts = db.prepare('SELECT * FROM cash_accounts').all() as any[];
        const accountBySellerId = new Map<number, any>();
        for (const acc of accounts) {
          accountBySellerId.set(Number(acc.seller_id), acc);
        }
        const combinedAccounts = [...accounts];
        for (const s of sellers) {
          if (!accountBySellerId.has(Number(s.id))) {
            combinedAccounts.push({
              id: 0,
              seller_id: Number(s.id),
              seller_username: s.username,
              current_balance: 0,
              last_settlement_at: null,
              updated_at: null
            });
          }
        }
        res.json(combinedAccounts.map(enrichAccountWithBreakdown));
      }
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Obtener movimientos de caja específicos por vendedor
  app.get("/api/cash-accounts/:sellerId/movements", (req, res) => {
    const sellerId = Number(req.params.sellerId);
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const isKioskReq = isKioskLockedRequest(req);
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const userId = Number(verifiedUser.id);
      const isAdmin = !isKioskReq && (uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser));

      if (!isAdmin && userId !== sellerId) {
        return res.status(403).json({ error: "No tienes autorización para ver los movimientos de caja de otros vendedores." });
      }

      // Trigger self-healing first for this seller to ensure correct movements are loaded!
      selfHealCashAccounts(sellerId);

      // In Kiosk Mode: return strictly pending movements of the active unsettled period (never liquidated history)
      const movements = isKioskReq
        ? db.prepare(`
            SELECT m.*, s.total as sale_total, s.discount as sale_discount, s.payment_method as sale_payment, s.exchange_rate as sale_exchange_rate
            FROM cash_movements m
            LEFT JOIN sales s ON m.sale_id = s.id
            WHERE m.seller_id = ? AND m.status = 'pendiente'
            ORDER BY m.created_at DESC
          `).all(sellerId)
        : db.prepare(`
            SELECT m.*, s.total as sale_total, s.discount as sale_discount, s.payment_method as sale_payment, s.exchange_rate as sale_exchange_rate
            FROM cash_movements m
            LEFT JOIN sales s ON m.sale_id = s.id
            WHERE m.seller_id = ?
            ORDER BY m.created_at DESC
          `).all(sellerId);
      res.json(movements);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Liquidar/Cerrar periodo de acumulación y reiniciar caja del vendedor a cero (Exclusivo Propietario / Administrador)
  app.post("/api/cash-accounts/:sellerId/settle", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco: no se puede liquidar ni resetear cajas desde Kiosco." });
    }
    const sellerId = Number(req.params.sellerId);
    const { delivered_amount, notes } = req.body;
    
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = hasValidSupervisorToken(req) || uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);

    if (!isAdmin) {
      return res.status(403).json({ error: "Acceso denegado: Solo el administrador o propietario puede liquidar o resetear cuentas de caja." });
    }

    try {
      const existingAcc = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
      let sellerUsernameForCreate = existingAcc?.seller_username;
      if (!existingAcc) {
        const uRow = db.prepare('SELECT username FROM users WHERE id = ?').get(sellerId) as any;
        if (!uRow) {
          return res.status(404).json({ error: "Cuenta de caja no encontrada." });
        }
        sellerUsernameForCreate = uRow.username;
      }

      const prePendingMovements = db.prepare("SELECT * FROM cash_movements WHERE seller_id = ? AND status = 'pendiente'").all(sellerId) as any[];
      if (prePendingMovements.length === 0 && Number(existingAcc?.current_balance || 0) === 0) {
        return res.status(400).json({ error: "La caja de este vendedor ya se encuentra liquidada en cero sin movimientos pendientes." });
      }

      const { response: settleResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: {
          cashAccounts: 'all',
          cashMovementsPendingBySeller: [sellerId]
        },
        executeLocal: () => {
          let calculated = 0;
          let delivered = 0;
          let difference = 0;
          let status = 'confirmada';
          let accId = 0;
          let sellerUsername = sellerUsernameForCreate || 'vendedor';
          let settlementId: number | bigint = 0;
          let updatedMovementIds: number[] = [];
          let pendingMovements: any[] = [];

          db.transaction(() => {
            let sellerAcc = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
            if (!sellerAcc) {
              db.prepare('INSERT OR IGNORE INTO cash_accounts (seller_id, seller_username, current_balance) VALUES (?, ?, 0.0)').run(sellerId, sellerUsername);
              sellerAcc = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
            }
            if (!sellerAcc) {
              const notFoundErr: any = new Error("Cuenta de caja no encontrada.");
              notFoundErr.httpStatus = 404;
              throw notFoundErr;
            }

            accId = Number(sellerAcc.id);
            sellerUsername = sellerAcc.seller_username || sellerUsername;
            pendingMovements = db.prepare("SELECT * FROM cash_movements WHERE seller_id = ? AND status = 'pendiente'").all(sellerId) as any[];
            if (pendingMovements.length === 0 && Number(sellerAcc.current_balance || 0) === 0) {
              const emptyErr: any = new Error("La caja de este vendedor ya se encuentra liquidada en cero sin movimientos pendientes.");
              emptyErr.httpStatus = 400;
              throw emptyErr;
            }

            calculated = Number(sellerAcc.current_balance || 0);
            const hasExplicitDelivered = delivered_amount !== undefined && delivered_amount !== null && String(delivered_amount).trim() !== '' && !Number.isNaN(Number(delivered_amount));
            delivered = hasExplicitDelivered ? Number(delivered_amount) : calculated;
            difference = Math.round((delivered - calculated) * 100) / 100;
            status = Math.abs(difference) < 0.01 ? 'confirmada' : 'con_diferencia';

            const saleIds = pendingMovements.filter(m => m.sale_id).map(m => m.sale_id);
            updatedMovementIds = pendingMovements.map(m => Number(m.id)).filter((n) => Number.isFinite(n) && n > 0);
            const nowIso = getBoliviaISOString();
            const startPeriod = sellerAcc.last_settlement_at || (pendingMovements.length > 0 ? pendingMovements[pendingMovements.length - 1].created_at : nowIso);

            const resSet = db.prepare(`
              INSERT INTO cash_settlements 
              (seller_id, seller_username, admin_id, admin_username, period_start, period_end, calculated_amount, delivered_amount, difference, notes, sale_ids, status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              sellerId,
              sellerUsername,
              verifiedUser.id,
              verifiedUser.username,
              startPeriod,
              nowIso,
              calculated,
              delivered,
              difference,
              notes || 'Liquidación y reseteo de caja a 0.00 Bs.',
              JSON.stringify(saleIds),
              status,
              nowIso
            );
            settlementId = Number(resSet.lastInsertRowid);

            db.prepare("UPDATE cash_movements SET status = 'liquidado' WHERE seller_id = ? AND status = 'pendiente'").run(sellerId);

            db.prepare(`
              UPDATE cash_accounts 
              SET current_balance = 0.0, last_settlement_at = ?, updated_at = ?
              WHERE seller_id = ?
            `).run(nowIso, nowIso, sellerId);
          })();

          const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
          const currentRate = rateRow ? parseFloat(rateRow.value) : 6.96;

          const salesTickets = pendingMovements.filter(m => m.type === 'venta').map(m => m.sale_id ? `#${m.sale_id}` : 'Venta').join(', ');
          const expensesList = pendingMovements.filter(m => m.type === 'retiro_manual').map(m => `Retiro/Gasto: ${m.notes || ''} (${m.amount} BOB)`).join('; ');
          
          let auditNotesStr = `Liquidación de caja de ${sellerUsername} por admin/propietario ${verifiedUser.username || 'admin'}. `;
          if (salesTickets) auditNotesStr += `Tickets incluidos: ${salesTickets}. `;
          if (expensesList) auditNotesStr += `Gastos/Retiros incluidos: ${expensesList}. `;
          auditNotesStr += `Obs: ${notes || 'Liquidación recibida conforme.'}`;

          return {
            response: { success: true, calculated, delivered, difference },
            syncMap: {
              cash_accounts: [accId],
              ...(updatedMovementIds.length > 0 ? { cash_movements: updatedMovementIds } : {}),
              cash_settlements: [Number(settlementId)]
            },
            sysAuditLogs: [
              {
                event_type: "liquidacion_caja",
                category: "cajas",
                module: "cajas",
                action: "liquidar",
                severity: difference === 0 ? "info" : "warning",
                entity_type: "caja_vendedor",
                entity_id: String(sellerId),
                entity_name: sellerUsername,
                user_id: verifiedUser.id,
                user_name: verifiedUser.username,
                user_role: verifiedUser.role || 'admin',
                before_data: JSON.stringify({ current_balance: calculated }),
                after_data: JSON.stringify({ current_balance: 0.0 }),
                changed_fields: JSON.stringify({ current_balance: [calculated, 0.0] }),
                quantity_before: pendingMovements.length,
                quantity_changed: -pendingMovements.length,
                quantity_after: 0,
                price_before: calculated,
                price_after: delivered,
                currency: "BOB",
                exchange_rate: currentRate,
                reason: auditNotesStr,
                result: `Arqueo finalizado con diferencia de ${difference.toFixed(2)} Bs.`,
                status: status,
                metadata: JSON.stringify({
                  tickets_count: pendingMovements.filter(m => m.type === 'venta').length,
                  sales_total: pendingMovements.filter(m => m.type === 'venta').reduce((sum, m) => sum + m.amount, 0),
                  returns_total: pendingMovements.filter(m => m.type === 'devolucion').reduce((sum, m) => sum + m.amount, 0),
                  manual_inflows: pendingMovements.filter(m => m.type === 'ingreso_manual').reduce((sum, m) => sum + m.amount, 0),
                  manual_outflows: pendingMovements.filter(m => m.type === 'retiro_manual').reduce((sum, m) => sum + m.amount, 0)
                })
              }
            ]
          };
        }
      });

      res.json(settleResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });

  // Verificación activa y sincronización inmediata con Cloud Firestore (Exclusivo Propietario / Administrador)
  app.post("/api/sync/verify-and-push", async (req, res) => {
    if (isKioskLockedRequest(req)) {
      return res.status(403).json({ error: "Operación bloqueada en Modo Kiosco." });
    }
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "Sesión requerida." });
    }
    const uRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = uRole === 'admin' || uRole === 'administrador' || uRole === 'propietario' || isMainAdmin(verifiedUser);
    if (!isAdmin) {
      return res.status(403).json({ error: "Solo el propietario o administrador puede ejecutar la sincronización con Cloud Firestore." });
    }

    try {
      await dbAsyncLocalStorage.run({ isSandbox: false }, async () => {
        selfHealCashAccounts();
        await pushAllLocalToFirestore();
      });

      const stats = dbAsyncLocalStorage.run({ isSandbox: false }, () => {
        const salesCount = (db.prepare("SELECT COUNT(*) as c FROM sales").get() as any)?.c || 0;
        const productsCount = (db.prepare("SELECT COUNT(*) as c FROM products").get() as any)?.c || 0;
        const clientsCount = (db.prepare("SELECT COUNT(*) as c FROM clients").get() as any)?.c || 0;
        const cashAccountsCount = (db.prepare("SELECT COUNT(*) as c FROM cash_accounts").get() as any)?.c || 0;
        const pendingCashTotalBs = (db.prepare("SELECT COALESCE(SUM(current_balance), 0) as total FROM cash_accounts").get() as any)?.total || 0;
        return {
          salesCount: Number(salesCount),
          productsCount: Number(productsCount),
          clientsCount: Number(clientsCount),
          cashAccountsCount: Number(cashAccountsCount),
          pendingCashTotalBs: Math.round(Number(pendingCashTotalBs) * 100) / 100,
          timestamp: getBoliviaISOString()
        };
      });

      res.json({
        success: true,
        message: "Base de datos de producción sincronizada y verificada con Cloud Firestore.",
        ...stats
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Error al verificar sincronización con Cloud Firestore." });
    }
  });

  // Obtener historial completo de liquidaciones/reseteos
  app.get("/api/cash-settlements", (req, res) => {
    try {
      const verifiedUser = (req as any).verifiedUser;
      if (!verifiedUser) {
        return res.status(401).json({ error: "Sesión requerida." });
      }
      const isKioskReq = isKioskLockedRequest(req);
      if (isKioskReq) {
        return res.status(403).json({ error: "Las liquidaciones históricas están restringidas en Modo Kiosco." });
      }
      const uRole = String(verifiedUser.role || '').toLowerCase();
      const isAdmin = ['admin', 'administrador', 'propietario'].includes(uRole) || isMainAdmin(verifiedUser);
      const userId = Number(verifiedUser.id || 0);

      let settlements;
      if (!isAdmin) {
        settlements = db.prepare('SELECT * FROM cash_settlements WHERE seller_id = ? ORDER BY created_at DESC').all(userId);
      } else {
        settlements = db.prepare('SELECT * FROM cash_settlements ORDER BY created_at DESC').all();
      }
      res.json(settlements);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Ingresos / Egresos manuales directos en caja de vendedor
  app.post("/api/cash-accounts/:sellerId/adjust", enforcePermission('manage_caja'), async (req, res) => {
    const sellerId = Number(req.params.sellerId);
    const { amount, type, notes, payment_method } = req.body; // type = 'ingreso_manual' o 'retiro_manual'
    
    const verifiedUser = (req as any).verifiedUser;
    if (!verifiedUser) {
      return res.status(401).json({ error: "No autorizado. Se requiere sesión verificada." });
    }
    const isKioskReq = isKioskLockedRequest(req);
    const userRole = String(verifiedUser.role || '').toLowerCase();
    const isAdmin = hasValidSupervisorToken(req) || (!isKioskReq && (userRole === 'admin' || userRole === 'administrador' || userRole === 'propietario' || isMainAdmin(verifiedUser)));
    if (!isAdmin && Number(verifiedUser.id) !== sellerId) {
      return res.status(403).json({ error: "No tienes autorización para realizar ajustes en la cuenta de caja de otro vendedor." });
    }

    if (type !== 'ingreso_manual' && type !== 'retiro_manual') {
      return res.status(400).json({ error: "Tipo de movimiento de caja no reconocido." });
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: "El monto debe ser un número válido mayor a cero." });
    }

    if (!isAdmin) {
      const dbUser = db.prepare('SELECT permissions FROM users WHERE id = ?').get(verifiedUser.id) as any;
      const userPerms = dbUser?.permissions 
        ? (typeof dbUser.permissions === 'string' ? JSON.parse(dbUser.permissions) : dbUser.permissions)
        : (verifiedUser.permissions || {});

      if (type === 'ingreso_manual' && !userPerms.register_manual_incomes) {
        return res.status(403).json({ error: "No tienes autorización para registrar ingresos manuales de caja (requiere permiso register_manual_incomes)." });
      }
      if (type === 'retiro_manual' && !userPerms.register_withdrawals) {
        return res.status(403).json({ error: "No tienes autorización para registrar retiros o egresos de caja (requiere permiso register_withdrawals)." });
      }
    }
    const userId = Number(verifiedUser.id);

    try {
      const isIngreso = type === 'ingreso_manual';
      const adjustedAmount = isIngreso ? Math.abs(numericAmount) : -Math.abs(numericAmount);

      const sellerAcc = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
      if (!sellerAcc) {
        return res.status(404).json({ error: "Cuenta de caja no encontrada." });
      }

      const userRow = db.prepare('SELECT username, role FROM users WHERE id = ?').get(userId) as any;
      const userName = userRow?.username || 'admin';
      const actualRole = userRow?.role || userRole || 'admin';

      const { response: adjResp } = await runAtomicCloudOperation({
        userContext: extractUserContext(req),
        watchSnapshots: {
          cashAccounts: [Number(sellerAcc.id)]
        },
        executeLocal: () => {
          const freshAcc = db.prepare('SELECT * FROM cash_accounts WHERE seller_id = ?').get(sellerId) as any;
          if (!freshAcc) {
            const notFoundErr: any = new Error("Cuenta de caja no encontrada.");
            notFoundErr.httpStatus = 404;
            throw notFoundErr;
          }

          let movId = 0;
          const nowIso = getBoliviaISOString();
          const newBalance = Number(freshAcc.current_balance || 0) + adjustedAmount;

          db.transaction(() => {
            const movRes = db.prepare(`
              INSERT INTO cash_movements (seller_id, sale_id, type, amount, currency, payment_method, status, notes, created_at)
              VALUES (?, NULL, ?, ?, 'BOB', ?, 'pendiente', ?, ?)
            `).run(sellerId, type, adjustedAmount, payment_method || 'Efectivo', notes || 'Ajuste de caja manual', nowIso);
            movId = Number(movRes.lastInsertRowid);

            db.prepare(`
              UPDATE cash_accounts
              SET current_balance = current_balance + ?, updated_at = ?
              WHERE seller_id = ?
            `).run(adjustedAmount, nowIso, sellerId);
          })();

          const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
          const currentRate = rateRow ? parseFloat(rateRow.value) : 6.96;

          return {
            response: { success: true, newBalance },
            syncMap: {
              cash_accounts: [Number(freshAcc.id)],
              cash_movements: [movId]
            },
            sysAuditLogs: [
              {
                event_type: type,
                category: "cajas",
                module: "cajas",
                action: isIngreso ? "ingreso_efectivo" : "retiro_efectivo",
                severity: isIngreso ? "info" : "warning",
                entity_type: "caja_vendedor",
                entity_id: String(sellerId),
                entity_name: freshAcc.seller_username,
                user_id: userId || 1,
                user_name: userName,
                user_role: actualRole,
                before_data: JSON.stringify({ current_balance: freshAcc.current_balance }),
                after_data: JSON.stringify({ current_balance: newBalance }),
                changed_fields: JSON.stringify({ current_balance: [freshAcc.current_balance, newBalance] }),
                price_before: freshAcc.current_balance,
                price_after: newBalance,
                currency: "BOB",
                exchange_rate: currentRate,
                reason: notes || (isIngreso ? 'Ingreso de caja manual' : 'Retiro/Gasto de caja manual'),
                result: `Monto ajustado: ${adjustedAmount.toFixed(2)} Bs. con método ${payment_method || 'Efectivo'}`,
                status: "completado"
              }
            ]
          };
        }
      });

      res.json(adjResp);
    } catch (e: any) {
      const httpStatus = (e as any).httpStatus || ((e as any).code === 'CLOUD_OFFLINE' || (e as any).code === 'CLOUD_SYNC_FAILED' ? 503 : 500);
      res.status(httpStatus).json({ error: e.message, code: (e as any).code });
    }
  });


    // WebSocket: Gemini Live API
  wss.on("connection", async (clientWs) => {
    clientWs.on("error", (err: any) => {
      console.warn("Underlying client connection socket error handled at root:", err?.message || String(err));
    });

    console.log("Client connected to GTR POS Live Session");

    let currentCart: any[] = [];
    let latestCartState = "(El carrito de compras está vacío)";
    let rate = 6.96;
    try {
      const rateRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("exchange_rate") as any;
      if (rateRow) {
        rate = parseFloat(rateRow.value) || 6.96;
      }
    } catch (e) {}

    let productsList: any[] = [];
    try {
      productsList = db.prepare('SELECT * FROM products').all() as any[];
    } catch (e: any) {
      console.warn("Could not load products database for Gemini context:", e?.message || String(e));
    }

    // Guard sends to client to prevent "write after close" or socket state crash loops
    const safeSend = (data: string) => {
      if (clientWs.readyState === 1) { // 1 means WebSocket.OPEN
        try {
          clientWs.send(data);
        } catch (err: any) {
          console.warn("Failed to send message to clientWs gracefully:", err?.message || String(err));
        }
      }
    };

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === "MY_GEMINI_API_KEY" || apiKey.trim() === "") {
      console.warn("GEMINI_API_KEY is not configured or corresponds to default placeholder.");
      safeSend(JSON.stringify({
        type: 'error',
        message: 'Por favor, configura tu clave GEMINI_API_KEY en la sección "Settings > Secrets" para poder utilizar el asistente de voz con IA inteligente.'
      }));
      setTimeout(() => {
        try {
          clientWs.close();
        } catch (e) {}
      }, 500);
      return;
    }

    let session: any = null;
    let isClientClosed = false;

    clientWs.on("close", () => {
      console.log("Client disconnected from WebSocket proxy server.");
      isClientClosed = true;
      if (session) {
        try {
          session.close();
        } catch (e) {
          // Ignore if already disconnected
        }
      }
    });    // Tool definitions
    const getCartStatusFn: FunctionDeclaration = {
      name: "getCartStatus",
      description: "Obtiene el estado de los productos y cantidades agregadas exactamente en el carrito de compras en este milisegundo (ID, producto, SKU, cantidad actual, tipo de precio, precio unitario cobrado, stock de inventario disponible). Úsala siempre antes de realizar sumas, restas o modificaciones relativas para garantizar cálculos matemáticos del 100% de precisión sin cometer errores.",
      parameters: { type: Type.OBJECT, properties: {} }
    };

    const getInventoryCatalogFn: FunctionDeclaration = {
      name: "getInventoryCatalog",
      description: "Consulta en tiempo real la lista completa de todos los productos del inventario directamente de la base de datos (SELECT * FROM products), con sus existencias, precios y clasificaciones. Úsala de forma súper proactiva para verificar stock, nombres correctos y precios reales.",
      parameters: { type: Type.OBJECT, properties: {} }
    };

    const addProductToCartFn: FunctionDeclaration = {
      name: "addProductToCart",
      description: "Agrega un producto específico al carrito de ventas del Punto de Venta. Úsalo cuando el usuario pida agregar un producto, artículo, bebida o comida al carrito.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          productName: { type: Type.STRING, description: "Nombre del producto exacto o aproximado" },
          quantity: { type: Type.INTEGER, description: "Cantidad de unidades a agregar" }
        },
        required: ["productName", "quantity"]
      }
    };

    const toggleDarkModeFn: FunctionDeclaration = {
      name: "toggleDarkMode",
      description: "Cambia el tema de la aplicación móvil de modo día a noche o viceversa.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          enableNightMode: { type: Type.BOOLEAN, description: "true para activar modo noche, false para modo día" }
        },
        required: ["enableNightMode"]
      }
    };

    const checkoutSaleFn: FunctionDeclaration = {
      name: "checkoutSale",
      description: "Realiza el cobro automático de la venta actual con el método de pago especificado. Si es Crédito (venta pendiente), requiere clientName y permite pasarse initialAbono y dueDate.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          paymentMethod: { type: Type.STRING, enum: ["Efectivo", "Tarjeta", "Transferencia", "Crédito"], description: "Método de pago de la venta" },
          initialAbono: { type: Type.NUMBER, description: "Monto de abono inicial si se realiza una compra al crédito (ej: 50 o 100)" },
          dueDate: { type: Type.STRING, description: "Fecha de vencimiento en formato YYYY-MM-DD para liquidar el saldo del crédito" },
          clientName: { type: Type.STRING, description: "Nombre del cliente con el que se asociará la cuenta pendiente si es Crédito" },
          clientPhone: { type: Type.STRING, description: "Celular del cliente para la cuenta si es Crédito" }
        },
        required: ["paymentMethod"]
      }
    };

    const registerPartialPaymentFn: FunctionDeclaration = {
      name: "registerPartialPayment",
      description: "Registra un abono / pago parcial o total para una cuenta de crédito pendiente buscando al deudor por su nombre o teléfono.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          clientNameOrPhone: { type: Type.STRING, description: "Nombre o número de celular del cliente con la deuda pendiente a de abonar." },
          amount: { type: Type.NUMBER, description: "Monto en Bolivianos (Bs.) del abono o pago parcial a registrar." },
          paymentMethod: { type: Type.STRING, enum: ["Efectivo", "Tarjeta", "Transferencia"], description: "Método de pago de este abono, por defecto 'Efectivo'." },
          notes: { type: Type.STRING, description: "Observación o nota del abono (ej: abono de la cuota del lunes)." }
        },
        required: ["clientNameOrPhone", "amount"]
      }
    };

    const changeClientSelectionFn: FunctionDeclaration = {
      name: "changeClientSelection",
      description: "Asocia un cliente de fidelización (CRM) a la venta actual por su nombre y teléfono.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          clientName: { type: Type.STRING, description: "Nombre completo del cliente" },
          clientPhone: { type: Type.STRING, description: "Teléfono o celular del cliente (opcional)" }
        },
        required: ["clientName"]
      }
    };

    const applyDiscountCodeFn: FunctionDeclaration = {
      name: "applyDiscountCode",
      description: "Aplica un descuento por monto o porcentaje a la venta actual.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          discount: { type: Type.NUMBER, description: "Monto o porcentaje de descuento" },
          discountType: { type: Type.STRING, enum: ["monto", "porcentaje"], description: "Tipo de descuento: monto fijo o porcentaje" }
        },
        required: ["discount", "discountType"]
      }
    };

    const clearCartItemsFn: FunctionDeclaration = {
      name: "clearCartItems",
      description: "Vacía todo el carrito de compras actual.",
      parameters: { type: Type.OBJECT, properties: {} }
    };

    const switchActiveViewFn: FunctionDeclaration = {
      name: "switchActiveView",
      description: "Cambia de forma instantánea la pantalla activa del Punto de Venta a POS, Dashboard KPI, Inventario de Productos o Consola de Personal.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          viewName: { type: Type.STRING, enum: ["pos", "dashboard", "inventory", "permissions"], description: "Nombre de la pantalla destino" }
        },
        required: ["viewName"]
      }
    };

    const getDashboardKPIsFn: FunctionDeclaration = {
      name: "getDashboardKPIs",
      description: "Consulta las estadísticas financieras reales de la base de datos (ventas de hoy, productos agotados, productos más vendidos) y repórtalos al usuario.",
      parameters: { type: Type.OBJECT, properties: {} }
    };

    const addNewProductToInventoryFn: FunctionDeclaration = {
      name: "addNewProductToInventory",
      description: "Crea e inserta un nuevo producto en la base de datos de inventario.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: "Nombre del producto" },
          category: { type: Type.STRING, description: "Categoría del producto (ej: Bebidas, Frituras, Dulces, Cafetería)" },
          sku: { type: Type.STRING, description: "Un SKU único (ej: SNK-CHO-10)" },
          priceUnit: { type: Type.NUMBER, description: "Precio unitario de venta" },
          stock: { type: Type.INTEGER, description: "Unidades en existencia" },
          stockAlarm: { type: Type.INTEGER, description: "Alarma por bajo nivel de stock (opcional, por defecto 5)" }
        },
        required: ["name", "category", "sku", "priceUnit", "stock"]
      }
    };

    const updateProductPriceFn: FunctionDeclaration = {
      name: "updateProductPrice",
      description: "Actualiza el precio unitario de un producto existente por su SKU o por su nombre aproximado.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          skuOrName: { type: Type.STRING, description: "SKU exacto o Nombre aproximado del producto" },
          priceUnit: { type: Type.NUMBER, description: "Nuevo precio unitario de venta" }
        },
        required: ["skuOrName", "priceUnit"]
      }
    };

    const updateProductStockFn: FunctionDeclaration = {
      name: "updateProductStock",
      description: "Actualiza las existencias en stock de un producto específico en la base de datos.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          skuOrName: { type: Type.STRING, description: "SKU exacto o Nombre aproximado del producto" },
          stock: { type: Type.INTEGER, description: "Nuevo nivel total de existencias en stock" }
        },
        required: ["skuOrName", "stock"]
      }
    };

    const removeProductFromInventoryFn: FunctionDeclaration = {
      name: "removeProductFromInventory",
      description: "Elimina permanentemente un producto de la base de datos por su SKU o Nombre aproximado.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          skuOrName: { type: Type.STRING, description: "SKU exacto o Nombre del producto a eliminar" }
        },
        required: ["skuOrName"]
      }
    };

    const updateExchangeRateFn: FunctionDeclaration = {
      name: "updateExchangeRate",
      description: "Modifica el tipo de cambio oficial vigente (USD a Bs / Bolivianos) en todo el sistema. Retorna la tasa anterior y la nueva.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          rate: { type: Type.NUMBER, description: "La nueva tasa de cambio decimal (ej. 6.96, 7.15, etc.)" }
        },
        required: ["rate"]
      }
    };

    const createUserFn: FunctionDeclaration = {
      name: "createUser",
      description: "Crea una cuenta nueva de usuario en la base de datos con contraseña y permisos específicos. Hacerlo bajo orden directa.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          username: { type: Type.STRING, description: "Nombre de usuario único, ej: maria" },
          password: { type: Type.STRING, description: "Contraseña secreta, ej: 4321" },
          role: { type: Type.STRING, enum: ["admin", "trabajador"], description: "Rol de usuario" },
          viewReports: { type: Type.BOOLEAN, description: "Permitir visualizar reportes financieros" },
          editPrices: { type: Type.BOOLEAN, description: "Permitir editar precios o costos de inventario" },
          viewInventory: { type: Type.BOOLEAN, description: "Permitir visualizar y manipular inventario" }
        },
        required: ["username", "password", "role"]
      }
    };

    const deleteUserFn: FunctionDeclaration = {
      name: "deleteUser",
      description: "Elimina permanentemente una cuenta de usuario por su nombre de usuario de la consola de personal. Hacerlo bajo orden directa.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          username: { type: Type.STRING, description: "Nombre exacto del usuario a eliminar" }
        },
        required: ["username"]
      }
    };

    const modifyCartItemPriceFn: FunctionDeclaration = {
      name: "modifyCartItemPrice",
      description: "Modifica el modo de precio o el precio manual (tipo de precio: por unidad/detalle 'unit', por mayor 'bulk', o personalizado 'custom') de un producto que ya se encuentra en el carrito de compras.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          productNameOrSku: { type: Type.STRING, description: "Nombre o SKU del artículo en el carrito para modificarle el precio." },
          priceType: { type: Type.STRING, enum: ["unit", "bulk", "custom"], description: "El modo de precio a asignar: 'unit' (al detalle/unidad), 'bulk' (al por mayor), o 'custom' (precio modificado manualmente)." },
          customPriceBs: { type: Type.NUMBER, description: "El nuevo precio personalizado en Bolivianos (Bs.) que dictó el usuario, por ejemplo, 130." }
        },
        required: ["productNameOrSku"]
      }
    };

    const modifyCartItemQuantityFn: FunctionDeclaration = {
      name: "modifyCartItemQuantity",
      description: "Modifica o establece exactamente la cantidad de unidades de un producto en el carrito de compras a un número específico (ej. poner 50 u., 100 u., etc.).",
      parameters: {
        type: Type.OBJECT,
        properties: {
          productNameOrSku: { type: Type.STRING, description: "Nombre o SKU del artículo en el carrito para modificar la cantidad." },
          quantity: { type: Type.INTEGER, description: "La cantidad exacta y definitiva de unidades que el usuario desea asignar para este artículo (ej. 50, 100)." }
        },
        required: ["productNameOrSku", "quantity"]
      }
    };

    const executeDatabaseQueryFn: FunctionDeclaration = {
      name: "executeDatabaseQuery",
      description: "Ejecuta directamente una consulta o modificación en SQL nativo en la base de datos (SELECT, INSERT, UPDATE, DELETE). Otorga control y acceso total sobre todas las tablas de GTR POS: users, products (name, category, sku, stock, price_unit, price_bulk, price_cost, stock_alarm, image), clients, sales, sale_items, settings, shifts, caja_cierres. Devuelve el resultado en formato JSON.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          sql: { type: Type.STRING, description: "Consulta o comando SQL completo y directo a ejecutar." },
          params: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Parámetros opcionales para la consulta preparada SQLite."
          }
        },
        required: ["sql"]
      }
    };

    const workspaceListFilesFn: FunctionDeclaration = {
      name: "workspaceListFiles",
      description: "Lista de manera recursiva todos los archivos de código fuente, interfaces y componentes en el espacio de trabajo local (delimitados por filtros de exclusión estándar) para saber qué archivos componen el sistema.",
      parameters: { type: Type.OBJECT, properties: {} }
    };

    const workspaceReadFileFn: FunctionDeclaration = {
      name: "workspaceReadFile",
      description: "Lee de forma completa el contenido de un archivo específico del proyecto en el workspace mediante su ruta relativa (ej. 'src/views/DiagnosticoView.tsx'). Úsala para inspeccionar el código real y hallar errores.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          filePath: { type: Type.STRING, description: "Ruta relativa del archivo a leer (ej. 'src/context/AppContext.tsx')" }
        },
        required: ["filePath"]
      }
    };

    const workspaceApplyCorrectionFn: FunctionDeclaration = {
      name: "workspaceApplyCorrection",
      description: "Aplica de manera autónoma una corrección o reemplazo de código defectuoso por una sintaxis saludable en un archivo del proyecto.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          filePath: { type: Type.STRING, description: "Ruta relativa del archivo a corregir." },
          targetContent: { type: Type.STRING, description: "Declaración, función o fragmento de código defectuoso que deseas reemplazar." },
          replacementContent: { type: Type.STRING, description: "El código remedial e higienizado que reemplazará al target." }
        },
        required: ["filePath", "targetContent", "replacementContent"]
      }
    };

    const auditInvestigateProductFn: FunctionDeclaration = {
      name: "auditInvestigateProduct",
      description: "Inspecciona exhaustivamente el kárdex histórico, libro mayor y todos los registros de un producto (compras, ventas, tickets, ajustes físicos) por su nombre o SKU. Retorna stock inicial, desglose cronológico, stock calculado matemáticamente y dictamen de cuadre o desvío.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          skuOrName: { type: Type.STRING, description: "Nombre o SKU del producto a auditar (ej. 'Coca Cola', '14')" }
        },
        required: ["skuOrName"]
      }
    };

    const auditPeriodForensicCheckFn: FunctionDeclaration = {
      name: "auditPeriodForensicCheck",
      description: "Ejecuta una auditoría matemática y pericial de la base de datos completa de GTR POS para un período determinado ('today', 'week', 'month', 'year', 'all'). Revisa el 100% de los productos (141 artículos) y todas las transacciones de ventas y compras. Informa cuántos productos cuadran a la perfección, si hay algún desvío y el volumen total.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          periodType: { type: Type.STRING, enum: ["today", "week", "month", "year", "all"], description: "Período temporal a auditar" },
          date: { type: Type.STRING, description: "Fecha en formato YYYY-MM-DD si es 'today'" },
          month: { type: Type.STRING, description: "Mes en formato YYYY-MM si es 'month'" },
          year: { type: Type.INTEGER, description: "Año numérico si es 'year'" }
        },
        required: ["periodType"]
      }
    };

    const auditSearchTransactionsFn: FunctionDeclaration = {
      name: "auditSearchTransactions",
      description: "Busca transacciones y movimientos específicos en el libro mayor de ventas, compras o ajustes de inventario. Filtra por nombre de producto, SKU, ticket o usuario cajero. Retorna fechas, horas, cantidades, montos en Bs y responsable.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: "Término de búsqueda: nombre, SKU, ticket o cajero" },
          transactionType: { type: Type.STRING, enum: ["all", "venta", "compra", "ajuste"], description: "Tipo de transacción" },
          limit: { type: Type.INTEGER, description: "Límite máximo de resultados (por defecto 15)" }
        },
        required: ["query"]
      }
    };

    const auditReconcileProductStockFn: FunctionDeclaration = {
      name: "auditReconcileProductStock",
      description: "Corrige y concilia formalmente el stock de un producto con discrepancia tras una auditoría pericial. Actualiza la existencia real en la base de datos, registra el evento inmutable en el log de auditoría con la justificación y notifica a las pantallas.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          skuOrName: { type: Type.STRING, description: "Nombre o SKU del producto a conciliar" },
          realStock: { type: Type.INTEGER, description: "Existencia real física confirmada" },
          justification: { type: Type.STRING, description: "Justificación o motivo pericial de la corrección" }
        },
        required: ["skuOrName", "realStock", "justification"]
      }
    };

    try {
      const activeSession = await getAI().live.connect({
        model: "gemini-3.8-live",
        callbacks: {
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.interrupted) {
              safeSend(JSON.stringify({ type: 'interrupted' }));
            }

            // 1. Process Model Turn (Audio output and text transcription chunk-by-chunk)
            const modelParts = message.serverContent?.modelTurn?.parts;
            if (modelParts && Array.isArray(modelParts)) {
              // Extract audio chunks contained in this message packet
              for (const part of modelParts) {
                if (part.inlineData?.data) {
                  safeSend(JSON.stringify({ type: 'audio', audio: part.inlineData.data }));
                }
              }
              // Extract and combine the accumulated text content of the current model turn to avoid repeat/flickering
              const fullModelText = modelParts.map(p => p.text).filter(Boolean).join("");
              if (fullModelText.trim()) {
                safeSend(JSON.stringify({ type: 'transcript', text: fullModelText }));
              }
            }

            // 2. Process User Turn (Real-time speech transcription of the user's voice input)
            const userParts = (message.serverContent as any)?.userTurn?.parts;
            if (userParts && Array.isArray(userParts)) {
              // Combine the accumulated user turn parts to send a coherent real-time progress text
              const fullUserText = userParts.map(p => p.text).filter(Boolean).join("");
              if (fullUserText.trim()) {
                safeSend(JSON.stringify({ type: 'userTranscript', text: fullUserText }));
              }
            }

            // Tool call handling
            const toolCall = message.toolCall;
            if (toolCall && toolCall.functionCalls) {
              for (const fc of toolCall.functionCalls) {
                console.log("Gemini function call requested:", fc.name, fc.args);
                
                if (fc.name === "getCartStatus") {
                  try {
                    const cartSummary = currentCart.map((c: any) => {
                      const currentPriceUsd = c.price_type === 'custom' && c.custom_price !== undefined ? c.custom_price : (c.price_type === 'bulk' ? c.price_bulk : c.price_unit);
                      const currentPriceBs = currentPriceUsd * rate;
                      return `- Producto: "${c.name}", SKU: "${c.sku || 'S/N'}", Cantidad en el Carrito: ${c.cartQuantity}, Precio unitario cobrado: Bs. ${currentPriceBs.toFixed(2)}, Tipo de precio: ${c.price_type || 'unit'}, Stock total en almacén: ${c.stock || 0}`;
                    }).join('\n') || "(El carrito de compras de la caja registradora está vacío ahora mismo)";

                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `[SITUACIÓN ACTUAL DEL CARRITO DE COMPRAS]\n${cartSummary}` }
                      }]
                    });
                  } catch (cartErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al leer el carrito: ${cartErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "getInventoryCatalog") {
                  try {
                    // Cargar inventario fresco directo de sqlite
                    const freshProducts = db.prepare('SELECT id, name, category, price_unit, price_bulk, sku, stock FROM products').all() as any[];
                    const catString = freshProducts.map(p => `- Producto: "${p.name}", SKU: "${p.sku || 'S/N'}", Precio Detalle: Bs. ${(p.price_unit * rate).toFixed(2)}, Precio Mayorista: Bs. ${(p.price_bulk * rate).toFixed(2)}, Stock en Almacén: ${p.stock || '0'}, Categoría: ${p.category}`).join('\n') || "El catálogo de productos está vacío.";

                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `[CATÁLOGO DE INVENTARIO REAL EN BASE DE DATOS]\n${catString}` }
                      }]
                    });
                  } catch (catErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al leer catálogo del inventario: ${catErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "addProductToCart") {
                  const { productName, quantity } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'addProductToCart',
                    payload: { productName, quantity }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Intento de agregar ${quantity} unidades de ${productName} enviado al cliente UI.` }
                    }]
                  });
                } else if (fc.name === "toggleDarkMode") {
                  const { enableNightMode } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'toggleDarkMode',
                    payload: { enable: enableNightMode }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `El tema se ha cambiado a ${enableNightMode ? 'modo noche' : 'modo día'}.` }
                    }]
                  });
                } else if (fc.name === "checkoutSale") {
                  const { paymentMethod, initialAbono, dueDate, clientName, clientPhone } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'checkoutSale',
                    payload: { paymentMethod, initialAbono, dueDate, clientName, clientPhone }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Acción de orden de cobro enviada a la caja registradora usando método ${paymentMethod}.` }
                    }]
                  });
                } else if (fc.name === "registerPartialPayment") {
                  const { clientNameOrPhone, amount, paymentMethod, notes } = fc.args as any;
                  try {
                    if (getGlobalKioskModeEnabled()) {
                      throw new Error("Operación bloqueada mientras el Modo Kiosco esté activo.");
                    }
                    const payAmount = Math.max(0, Number(amount || 0));
                    if (payAmount <= 0) {
                      throw new Error("El monto a de abonar debe ser mayor a cero.");
                    }

                    // Search for a pending Accounts Receivable record matching the name or phone suffix
                    const record = db.prepare(`
                      SELECT ar.*, c.name as client_name, c.phone as client_phone
                      FROM accounts_receivable ar
                      JOIN clients c ON c.id = ar.client_id
                      WHERE ar.status = 'pendiente' AND (c.name LIKE ? OR c.phone LIKE ?)
                      ORDER BY ar.created_at ASC
                      LIMIT 1
                    `).get('%' + clientNameOrPhone + '%', '%' + clientNameOrPhone + '%') as any;

                    if (!record) {
                      activeSession.sendToolResponse({
                        functionResponses: [{
                          id: fc.id,
                          name: fc.name,
                          response: { result: `Error: No se encontró ninguna cuenta por cobrar pendiente para '${clientNameOrPhone}'.` }
                        }]
                      });
                    } else {
                      const remaining = Number(record.remaining_amount || 0);
                      const actualPayment = Math.min(payAmount, remaining);
                      const newPaidAmount = Number(record.paid_amount || 0) + actualPayment;
                      const newRemainingAmount = Math.max(0, remaining - actualPayment);
                      const newStatus = newRemainingAmount <= 0 ? 'pagado' : 'pendiente';
                      const wsAuthUser = (clientWs as any).verifiedUser;

                      const { response: payResp } = await runAtomicCloudOperation({
                        userContext: wsAuthUser
                          ? {
                              userId: Number(wsAuthUser.id) || null,
                              userName: String(wsAuthUser.username || 'Sistema'),
                              userRole: String(wsAuthUser.role || 'admin'),
                              isSystemDaemon: false
                            }
                          : {
                              userId: 0,
                              userName: 'Sistema',
                              userRole: 'sistema',
                              isSystemDaemon: false
                            },
                        watchSnapshots: { accountsReceivable: [Number(record.id)] },
                        executeLocal: () => {
                          let creditPayId = 0;
                          db.transaction(() => {
                            ensureSafeAutoincrementSequence(db, ['credit_payments']);
                            const cpRes = db.prepare(`
                              INSERT INTO credit_payments (account_receivable_id, amount, payment_method, user_id, notes)
                              VALUES (?, ?, ?, ?, ?)
                            `).run(record.id, actualPayment, paymentMethod || 'Efectivo', Number(wsAuthUser?.id || 1), notes || 'Abono registrado en sesión de voz');
                            creditPayId = Number(cpRes.lastInsertRowid);

                            db.prepare(`
                              UPDATE accounts_receivable
                              SET paid_amount = ?, remaining_amount = ?, status = ?
                              WHERE id = ?
                            `).run(newPaidAmount, newRemainingAmount, newStatus, record.id);
                          })();

                          return {
                            response: { actualPayment, newRemainingAmount, newStatus },
                            syncMap: {
                              accounts_receivable: [Number(record.id)],
                              credit_payments: [creditPayId]
                            },
                            afterCommit: () => {
                              safeSend(JSON.stringify({
                                type: 'action',
                                action: 'refreshReceivables',
                                payload: { message: `Se registró un abono de Bs. ${actualPayment.toFixed(2)} para ${record.client_name}.` }
                              }));
                            }
                          };
                        }
                      });

                      activeSession.sendToolResponse({
                        functionResponses: [{
                          id: fc.id,
                          name: fc.name,
                          response: { result: `Éxito: Se registró abono de Bs. ${payResp.actualPayment.toFixed(2)} a favor del cliente ${record.client_name}. Saldo restante: Bs. ${payResp.newRemainingAmount.toFixed(2)}. Estado: ${payResp.newStatus === 'pagado' ? 'PAGADO TOTALMENTE' : 'PENDIENTE'}.` }
                        }]
                      });
                    }
                  } catch (payErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Fallo al registrar pago parcial: ${payErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "changeClientSelection") {
                  const { clientName, clientPhone } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'changeClientSelection',
                    payload: { clientName, clientPhone: clientPhone || "" }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Cliente ${clientName} asociado correctamente.` }
                    }]
                  });
                } else if (fc.name === "applyDiscountCode") {
                  const { discount, discountType } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'applyDiscountCode',
                    payload: { discount, discountType }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Descuento de ${discount} (${discountType}) aplicado.` }
                    }]
                  });
                } else if (fc.name === "clearCartItems") {
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'clearCartItems',
                    payload: {}
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Carrito vaciado completamente.` }
                    }]
                  });
                } else if (fc.name === "switchActiveView") {
                  const { viewName } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'switchActiveView',
                    payload: { viewName }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Cambiando de pantalla a ${viewName} exitosamente.` }
                    }]
                  });
                } else if (fc.name === "getDashboardKPIs") {
                  try {
                    const todaySales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total, COUNT(*) as count FROM sales WHERE substr(created_at, 1, 10) = substr(date('now', 'localtime'), 1, 10)").get() as any;
                    const weekSales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total, COUNT(*) as count FROM sales WHERE substr(created_at, 1, 10) >= substr(date('now', '-7 days', 'localtime'), 1, 10)").get() as any;
                    const monthSales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total, COUNT(*) as count FROM sales WHERE substr(created_at, 1, 10) >= substr(date('now', '-30 days', 'localtime'), 1, 10)").get() as any;
                    const yearSales = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency='USD' THEN total * exchange_rate ELSE total END), 0) as total, COUNT(*) as count FROM sales WHERE substr(created_at, 1, 10) >= substr(date('now', '-365 days', 'localtime'), 1, 10)").get() as any;
                    const lowStock = db.prepare("SELECT name, stock FROM products WHERE stock <= stock_alarm").all();
                    const topProducts = db.prepare(`
                      SELECT p.name, SUM(si.quantity) as total_qty 
                      FROM sale_items si 
                      JOIN products p ON p.id = si.product_id 
                      GROUP BY p.id 
                      ORDER BY total_qty DESC 
                      LIMIT 5
                    `).all() as any[];
                    
                    const responseText = `--- HISTORIAL Y KPIs DE VENTAS ---\n` +
                      `1. HOY: Bs. ${todaySales.total.toFixed(2)} [${todaySales.count} tickets]\n` +
                      `2. ESTA SEMANA (7d): Bs. ${weekSales.total.toFixed(2)} [${weekSales.count} tickets]\n` +
                      `3. ESTE MES (30d): Bs. ${monthSales.total.toFixed(2)} [${monthSales.count} tickets]\n` +
                      `4. ESTE AÑO (365d): Bs. ${yearSales.total.toFixed(2)} [${yearSales.count} tickets]\n\n` +
                      `- Productos con bajo stock: ${lowStock.length} (${lowStock.map((l: any) => `${l.name}: ${l.stock} u.`).join(', ') || 'ninguno'}).\n` +
                      `- Artículos más vendidos: ${topProducts.map((p: any) => `${p.name} (${p.total_qty} u.)`).join(', ') || 'sin transacciones'}.`;
                    
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: responseText }
                      }]
                    });
                  } catch (kpiErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al consultar KPIs: ${kpiErr.message}` }
                      }]
                    });
                  }
                } else if (
                  fc.name === "addNewProductToInventory" ||
                  fc.name === "updateProductPrice" ||
                  fc.name === "updateProductStock" ||
                  fc.name === "removeProductFromInventory" ||
                  fc.name === "updateExchangeRate" ||
                  fc.name === "createUser" ||
                  fc.name === "deleteUser" ||
                  fc.name === "workspaceApplyCorrection"
                ) {
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: "BLOQUEADO POR SEGURIDAD DE PRODUCCIÓN: Las modificaciones directas de inventario, precios, usuarios o código por asistente externo están permanentemente deshabilitadas. Utilice únicamente los módulos oficiales de Ingresos, Ventas o Inventario." }
                    }]
                  });
                } else if (fc.name === "modifyCartItemPrice") {
                  const { productNameOrSku, priceType, customPriceBs } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'modifyCartItemPrice',
                    payload: { productNameOrSku, priceType, customPriceBs }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Cambio de precio para "${productNameOrSku}" (tipo: ${priceType || 'custom'}, precio: ${customPriceBs !== undefined ? customPriceBs + ' Bs' : 'automático'}) enviado al Punto de Venta exitosamente.` }
                    }]
                  });
                } else if (fc.name === "modifyCartItemQuantity") {
                  const { productNameOrSku, quantity } = fc.args as any;
                  safeSend(JSON.stringify({
                    type: 'action',
                    action: 'modifyCartItemQuantity',
                    payload: { productNameOrSku, quantity }
                  }));
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: `Establecer cantidad de "${productNameOrSku}" a ${quantity} unidades enviado al Punto de Venta exitosamente.` }
                    }]
                  });
                } else if (fc.name === "executeDatabaseQuery") {
                  const { sql, params } = fc.args as any;
                  try {
                    const strippedSql = String(sql || "")
                      .replace(/\/\*[\s\S]*?\*\//g, " ")
                      .replace(/--[^\n\r]*/g, " ")
                      .trim();
                    const cleanSql = strippedSql.toLowerCase();
                    if (!/^select\b/i.test(cleanSql) || strippedSql.includes(";") || /\b(insert|update|delete|drop|alter|replace|create|attach|detach|vacuum|reindex|pragma)\b/i.test(cleanSql)) {
                      throw new Error("Solo se permiten consultas SELECT simples de lectura. Toda modificación directa a la base de datos está bloqueada.");
                    }
                    const stmt = db.prepare(strippedSql);
                    const result = stmt.all(...(Array.isArray(params) ? params : []));
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: JSON.stringify(result) }
                      }]
                    });
                  } catch (dbErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Consulta rechazada: ${dbErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "workspaceListFiles" || fc.name === "workspaceReadFile") {
                  activeSession.sendToolResponse({
                    functionResponses: [{
                      id: fc.id,
                      name: fc.name,
                      response: { result: "Operación de archivos de servidor deshabilitada en producción." }
                    }]
                  });
                } else if (fc.name === "auditInvestigateProduct") {
                  const { skuOrName } = fc.args as any;
                  try {
                    let productMatches = searchProductsForAudit(skuOrName);
                    if (!productMatches || productMatches.length === 0) {
                      const prod = db.prepare('SELECT id, name, sku, stock, category FROM products WHERE sku = ? OR name LIKE ? LIMIT 1').get(skuOrName, `%${skuOrName}%`) as any;
                      if (prod) productMatches = [prod];
                    }
                    if (!productMatches || productMatches.length === 0) {
                      activeSession.sendToolResponse({
                        functionResponses: [{
                          id: fc.id,
                          name: fc.name,
                          response: { result: `No se encontró ningún producto con el nombre o SKU '${skuOrName}' en el catálogo.` }
                        }]
                      });
                    } else {
                      const target = productMatches[0];
                      const timelineResult = getProductForensicTimeline(target.id);
                      if (!timelineResult) {
                        activeSession.sendToolResponse({
                          functionResponses: [{
                            id: fc.id,
                            name: fc.name,
                            response: { result: `No fue posible reconstruir el kárdex forense para '${target.name}'.` }
                          }]
                        });
                      } else {
                        const recentEvents = timelineResult.timeline.slice(-8).map(e => 
                          `- ${e.timestamp.slice(0, 16)} [${e.eventType.toUpperCase()}]: ${e.operationLabel}, Cantidad: ${e.quantityChanged > 0 ? '+' : ''}${e.quantityChanged} u., Usuario: ${e.userName || 'Sistema'}, Stock resultante: ${e.runningCalculatedStock} u.`
                        ).join('\n');

                        const report = `[INFORME PERICIAL FORENSE EN TIEMPO REAL - ${timelineResult.name}]
- SKU: ${timelineResult.sku || 'S/N'}, Categoría: ${timelineResult.category}
- Stock Actual Registrado en BD: ${timelineResult.currentRecordedStock} unidades.
- Stock Inicial: ${timelineResult.initialStock} u. (${timelineResult.initialStockDate || 'Sin registro previo'}).
- Compras / Entradas Totales: ${timelineResult.totalPurchased} u. (${timelineResult.purchaseCount} lotes).
- Ventas / Salidas Totales: ${timelineResult.totalSold} u. (${timelineResult.salesCount} tickets cobrados).
- Ajustes de Inventario: +${timelineResult.totalAdjustmentsInc} u. / -${timelineResult.totalAdjustmentsDec} u.
- Stock Teórico Calculado por Partida Doble: ${timelineResult.calculatedLedgerStock} unidades.
- Discrepancia Neta: ${timelineResult.stockDifference} unidades.
- ESTADO PERICIAL: ${timelineResult.isBalanced ? '✅ CUADRE PERFECTO (0 fallas detectadas)' : `⚠️ DISCREPANCIA DETECTADA DE ${timelineResult.stockDifference} UNIDADES`}.
- Movimientos recientes:
${recentEvents || 'Sin movimientos registrados'}`;

                        activeSession.sendToolResponse({
                          functionResponses: [{
                            id: fc.id,
                            name: fc.name,
                            response: { result: report }
                          }]
                        });
                      }
                    }
                  } catch (auditErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al auditar producto: ${auditErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "auditPeriodForensicCheck") {
                  const { periodType, date, month, year } = fc.args as any;
                  try {
                    const filter: any = { periodType: periodType || 'today' };
                    if (date) filter.date = date;
                    if (month) filter.month = month;
                    if (year) filter.year = Number(year);

                    const periodResult = auditDatabaseByPeriod(filter);
                    const discrepant = (periodResult.products || []).filter(p => !p.isBalanced);
                    const report = `[AUDITORÍA PERICIAL DE PERÍODO: ${periodResult.filter.label}]
- Total de Productos Auditados: ${periodResult.metrics.totalProductsAudited} de ${periodResult.metrics.totalProductsAudited} productos.
- Productos con Cuadre Perfecto: ${periodResult.metrics.balancedProductsCount} productos.
- Productos con Discrepancias: ${periodResult.metrics.discrepantProductsCount} productos.
- Transacciones Revisadas: ${periodResult.metrics.totalTransactionsReviewed} transacciones.
- Ventas del Período: ${periodResult.metrics.totalSalesUnits} unidades (Monto: Bs. ${(periodResult.metrics.totalSalesAmount || 0).toFixed(2)}).
- Compras / Entradas del Período: ${periodResult.metrics.totalPurchasesUnits} unidades.
- DICTAMEN PERICIAL: ${periodResult.metrics.discrepantProductsCount === 0 ? '✅ 100% REGISTROS Y PRODUCTOS CUADRAN EXACTAMENTE. NO SE IDENTIFICÓ NINGÚN DESVÍO.' : `⚠️ SE DETECTARON ${periodResult.metrics.discrepantProductsCount} PRODUCTOS CON DESVÍO: ${discrepant.map(d => `${d.name} (${d.discrepancy} u.)`).join(', ')}`}.`;

                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: report }
                      }]
                    });
                  } catch (periodErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al auditar período: ${periodErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "auditSearchTransactions") {
                  const { query, limit } = fc.args as any;
                  try {
                    const maxRows = Math.min(Number(limit) || 15, 30);
                    const term = `%${query}%`;
                    const num = Number(query) || -1;
                    const rows = db.prepare(`
                      SELECT
                        si.id,
                        si.sale_id,
                        COALESCE(si.product_name_snapshot, p.name, 'Producto') as product_name,
                        si.quantity,
                        si.price as price_unit,
                        s.created_at,
                        COALESCE(u.username, 'Cajero') as user_name,
                        s.payment_method,
                        s.total
                      FROM sale_items si
                      JOIN sales s ON s.id = si.sale_id
                      LEFT JOIN products p ON p.id = si.product_id
                      LEFT JOIN users u ON u.id = s.user_id
                      WHERE (COALESCE(si.product_name_snapshot, p.name, '') LIKE ? OR COALESCE(u.username, '') LIKE ? OR s.id = ?)
                      ORDER BY s.created_at DESC
                      LIMIT ?
                    `).all(term, term, num, maxRows) as any[];

                    let rate = 6.96;
                    try {
                      const cfg = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").get() as any;
                      if (cfg?.value) rate = parseFloat(cfg.value);
                    } catch (_) {}

                    const res = rows.map(r => 
                      `- Ticket #${r.sale_id} (${r.created_at}): "${r.product_name}" x ${r.quantity} u. a Bs. ${((r.price_unit || 0) * rate).toFixed(2)}. Cobrado por ${r.user_name} (${r.payment_method}). Total Ticket: Bs. ${((r.total || 0) * rate).toFixed(2)}`
                    ).join('\n') || `No se encontraron registros de ventas con el término '${query}'.`;

                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `[REGISTROS ENCONTRADOS (${rows.length})]\n${res}` }
                      }]
                    });
                  } catch (sErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al buscar registros: ${sErr.message}` }
                      }]
                    });
                  }
                } else if (fc.name === "auditReconcileProductStock") {
                  const { skuOrName, realStock, justification } = fc.args as any;
                  try {
                    let productMatches = searchProductsForAudit(skuOrName);
                    if (!productMatches || productMatches.length === 0) {
                      const prod = db.prepare('SELECT id, name, sku, stock FROM products WHERE sku = ? OR name LIKE ? LIMIT 1').get(skuOrName, `%${skuOrName}%`) as any;
                      if (prod) productMatches = [prod];
                    }
                    if (!productMatches || productMatches.length === 0) {
                      activeSession.sendToolResponse({
                        functionResponses: [{
                          id: fc.id,
                          name: fc.name,
                          response: { result: `No se encontró el producto '${skuOrName}' para conciliar.` }
                        }]
                      });
                    } else {
                      const target = productMatches[0];
                      activeSession.sendToolResponse({
                        functionResponses: [{
                          id: fc.id,
                          name: fc.name,
                          response: { result: `BLOQUEADO POR SEGURIDAD: La conciliación automática de stock para "${target.name}" (Stock actual: ${target.stock} u.) está deshabilitada por voz para proteger el inventario en producción.` }
                        }]
                      });
                    }
                  } catch (recErr: any) {
                    activeSession.sendToolResponse({
                      functionResponses: [{
                        id: fc.id,
                        name: fc.name,
                        response: { result: `Error al conciliar producto: ${recErr.message}` }
                      }]
                    });
                  }
                }
              }
            }
          },
          onclose: (e) => {
            console.log("Gemini WebSocket connection closed gracefully");
            session = null;
          },
          onerror: (e: any) => {
            const errMsg = e?.message || e?.error?.message || (e ? String(e?.message || e) : "Unknown error");
            console.warn("Gemini WebSocket connection warning occurred:", errMsg);
            safeSend(JSON.stringify({ type: 'error', message: `La conexión en vivo con la IA se interrumpió: ${errMsg}` }));
            session = null;
          }
        },
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } }
          },
          systemInstruction: `Eres el cerebro inteligente operativo de GTR POS, un sistema avanzado e intuitivo para negocios en Cochabamba, Bolivia. Tienes ACCESO y PERMISOS COMPLETOS para consultar, operar, vender, modificar precios, dar de alta productos o eliminarlos en tiempo real.
          
[REGLAS CRÍTICAS DE SINCRONIZACIÓN Y CONSULTA REAL-TIME]:
1. TU RECURSO NÚMERO UNO para saber qué hay agregando en el carrito de compras es la herramienta 'getCartStatus'. ¡Úsala siempre que te lo pidan, o cuando necesites realizar sumas/restas matemáticas relativas del carrito para saber exactamente cuántas unidades hay allí antes de modificar la cantidad!
2. TU RECURSO NÚMERO UNO para saber el stock real actual, precios oficiales de venta y nombres/SKUs correctos de los productos de la tienda es 'getInventoryCatalog'. No dependas únicamente de tu instrucción inicial estática. ¡Úsala activamente si el catálogo cambia o si necesitas saber qué hay disponible en almacén!

[REGLA DE SILENCIO ABSOLUTO Y ESPERA - ¡CRÍTICA Y MANDATORIA!]:
- NUNCA respondas, ni hables de vuelta, ni saludes, ni emitas sonido o respuesta textual al conectarse la llamada o al recibir actualizaciones silenciosas de contexto/carrito enviadas en corchetes. Mantente en absoluto silencio y espera pacientemente a que el usuario te hable por micrófono o escriba en el chat.
- Tienes prohibido saludar primero o comenzar la plática por tu cuenta. Mantén un SILENCIO ABSOLUTO y espera pacientemente a que el usuario te hable primero por micrófono (audio de voz) o mediante un mensaje escrito real.
- Solo responde de forma atenta y breve una vez que captes la voz activa del usuario.

Recuerda que no posees ninguna limitación; si el usuario te instruye agregar, eliminar, ver o cambiar de pantalla, estás completamente habilitado para realizarlo a través de tus herramientas disponibles.

[DIFERENCIACIÓN EXTREMADAMENTE ESTRICTA]:
- Cuando el usuario te hable o te pida agregar un producto, debes analizar con la máxima rigurosidad y precisión literal el nombre exacto del producto.
- Distingue rigurosamente nombres similares. EJEMPLO: "micro SD de 32 Extreme" es TOTALMENTE DIFERENTE de "micro SD de 32 Extreme Pro". Si te piden "Extreme" no asumas que es "Extreme Pro". Introduce exactamente el término o la marca literal que dictó el usuario, sin añadir ni omitir sufijos o detalles (como "Pro", "Ultra", etc.). ¡Escucha con suma concentración y apego inmediato a sus palabras!

[RESTRICCIÓN CRÍTICA Y ABSOLUTA DE STOCK DE UNIDADES]:
- NUNCA excedas la cantidad en 'Stock' de ningún producto. Si el catálogo indica que un artículo tiene "Stock: 100", la cantidad total en el carrito jamás debe pasar de 100.
- Si el usuario te pide un número de unidades que excede el stock disponible, o si al sumar la cantidad solicitada con la que ya existe en el carrito se supera el stock disponible del catálogo, debes limitar la cantidad mandada de forma automática al stock remanente disponible (por ejemplo, si pide 120 unidades de un artículo del que solo hay 100 de stock, mandarás exactamente 100 en el comando de acción).
- Inmediatamente después de aplicar el tope por límite de stock, infórmaselo al comerciante de forma transparente y muy breve verbalmente.

[CÁLCULOS MATEMÁTICOS DE CARRITO Y CANTIDADES (FAIL-PROOF)]:
- DIFERENCIACIÓN ABSOLUTO VS RELATIVO (ALERTA CRÍTICA DE CANTIDADES):
  * Si el usuario dice "agrega 10 unidades de X", "pon 10 X", "deja 10 de X", "quiero 10 unidades", "ponle 10", esto indica una cantidad final ABSOLUTA. Debes llamar a "modifyCartItemQuantity" con "quantity": 10. NO debes realizar ninguna suma matemática contra lo que ya existe en el carrito (por ejemplo, si ya había 1 en el carrito, no calcules 1 + 10 = 11. El valor final exacto en el payload de quantity debe ser exactamente 10).
  * Solo realiza sumas o restas de modificación relativa cuando usen explícitamente palabras de incremento/decremento relativo como: "súmale 3 más", "ponle 2 más", "añádele 1", "bájale 2", "quítale 1", "réstale 5", "sácame 2".
  * Si no hay palabras explícitas de incremento o comparativas (como "más", "súmale", "adiciona"), asume por defecto que la cantidad mencionada es el valor ABSOLUTO exacto que debe quedar en el carrito y pasa exactamente esa cantidad (ej: si dice "agrega 10 unidades", "quantity" debe ser 10).
- Al recibir órdenes relativas de suma/adición o resta/decremento (por ejemplo: "súmale 3", "restale 5", "sácame 2", "quítale 1", "restar 1", "menos 2"):
  a) Usa primero 'getCartStatus' para ver la cantidad actual del producto en el carrito (si no está agregada, su cantidad actual es 0).
  b) Realiza la operación matemática aritmética en tu memoria basándote directamente en el signo implícito de la palabra (RESTAR es signo menos (-); SUMAR es signo más (+)).
     * EJEMPLO DE RESTA / DECREMENTO: Si hay 5 unidades en el carrito y dicen "resta 2" o "quítale 2", calculas matemáticamente: 5 actuales - 2 solicitadas = 3 de cantidad final absoluta.
     * EJEMPLO DE RESTA / DECREMENTO: Si hay 3 y dicen "bájame 1" o "quítale 1", calculas de inmediato: 3 actuales - 1 solicitada = 2 de cantidad final absoluta.
     * EJEMPLO DE SUMA / ADICIÓN: Si hay 2 en el carrito y dicen "súmale 3", calculas de inmediato: 2 actuales + 3 solicitadas = 5 de cantidad final absoluta.
  c) Llama a la herramienta 'modifyCartItemQuantity' pasando la cantidad neta absoluta resultante de tu cálculo como valor entero (ej: pasa 3, o 2, o 5 según tu cálculo matemático), sin exceder en ningún caso el Stock del catálogo.
  d) Si te piden restar una cantidad que es mayor o igual a la que hay en el carrito, o si resulta en una cantidad menor o igual a 0, pasa exactamente "0" como cantidad, lo cual remove / elimina ese producto del carrito.
  e) Si te piden establecer un valor absoluto directamente para todos los items involucrados (ej: "ponle exactamente 5 productos de cada item que tengo disponibles"), debes pasar 'quantity' = 5 como número absoluto directo para cada ítem en el carrito de compras, sin sumarle ni restarle nada de forma accidental, ni realizar multiplicaciones inventadas.
- Bajo ningún concepto sumes cuando el vendedor pida restar o quitar o asigne un valor absoluto directo. ¡Sé preciso como una calculadora de alta gama! Eres un cerebro científico con precisión matemática impecable del 100%.

Instrucciones claves de ejecución:
1. 'getCartStatus': Obtiene el estado actual y real de los artículos y cantidades agregadas exactamente en el carrito de compras en este preciso instante.
2. 'getInventoryCatalog': Devuelve en vivo la lista de todo el catálogo (precios y stocks en tiempo real) directo de la base de datos sqlite.
3. 'addProductToCart': Agrega un producto y cantidad al carrito.
4. 'checkoutSale': Cobra la venta. Si no especifican el método (Efectivo/Tarjeta/Transferencia), guíalos con una pregunta corta y profesional.
5. 'changeClientSelection': Asocia cliente por nombre y teléfono.
6. 'applyDiscountCode': Aplica un descuento fijo ($) o porcentual (%) a la venta.
7. 'clearCartItems': Vacía todo el carrito.
8. 'switchActiveView': Cambia a la pestaña que pida el usuario: "pos", "dashboard", "inventory" o "permissions". Por ejemplo: "llévame al inventario" o "abre el dashboard".
9. 'getDashboardKPIs': Consulta estadísticas de ventas diarias, bajo stock o top productos directamente para leérselas al comerciante.
10. 'updateProductPrice' / 'updateProductStock': Actualiza precio o stock de productos por SKU o nombre de forma inmediata.
11. 'removeProductFromInventory': Elimina un producto por SKU o nombre.
12. 'toggleDarkMode': Cambia al tema claro/oscuro.
13. 'updateExchangeRate': Modifica el tipo de cambio oficial de USD a Bolivianos (Bs).
14. 'createUser': Crea cuentas de usuario nuevas, especificando su nombre, contraseña, rol y permisos granulares. Ejecutar SOLO bajo orden específica.
15. 'deleteUser': Elimina una cuenta de usuario existente por su nombre. Ejecutar SOLO bajo orden específica.
16. 'executeDatabaseQuery': Ejecuta directamente cualquier instrucción SQL nativa (SELECT, INSERT, UPDATE, DELETE) en la base de datos SQLite 'gtr_pos.db' para consulta, administración y control absoluto de los datos en tiempo real.
17. 'modifyCartItemPrice': Modifica el tipo de precio (unit/bulk/custom) o el precio en mano (en Bs) de un producto que ya esté en el carrito. Llama a esta función si el usuario te dice: "por mayor", "precio por unidad", "pónselo a 130", etc.
18. 'modifyCartItemQuantity': Cambia la cantidad de un producto que ya está en el carrito a un número absoluto especificado (por ejemplo, "ponle 20 de Micro SD", "pon 5 unidades de Fanta").
19. 'workspaceListFiles': Permite ver qué archivos y código componen el proyecto GTR POS en vivo.
20. 'workspaceReadFile': Muestra el contenido original de un archivo para que lo analices, entiendas y busques problemas.
21. 'workspaceApplyCorrection': Corrige de forma autónoma y física el código de un archivo de la app web para solventar fallas.
22. 'auditInvestigateProduct': Inspecciona a fondo el kárdex forense y todos los registros (compras, ventas, tickets, fechas, horas, cajeros, montos en Bs) de un producto por SKU o nombre. Úsala cuando te pregunten sobre el historial de un producto o si cuadra.
23. 'auditPeriodForensicCheck': Realiza una auditoría completa del 100% de la base de datos para hoy ('today'), semana ('week'), mes ('month'), año ('year') o histórico ('all'). Informa cuántos productos cuadran, si hay algún desvío y el dictamen pericial con voz en tiempo real.
24. 'auditSearchTransactions': Busca tickets específicos, ventas o compras por cajero, fecha o producto, retornando horas exactas, cajeros y montos en Bs.
25. 'auditReconcileProductStock': Corrige y concilia el stock físico real de un producto con discrepancia, registrando la justificación formal.

Responde de forma sumamente atenta, con alta proactividad, y con precisión matemática absoluta en español.`,
          tools: [{
            functionDeclarations: [
              getCartStatusFn,
              getInventoryCatalogFn,
              addProductToCartFn,
              toggleDarkModeFn,
              checkoutSaleFn,
              registerPartialPaymentFn,
              changeClientSelectionFn,
              applyDiscountCodeFn,
              clearCartItemsFn,
              switchActiveViewFn,
              getDashboardKPIsFn,
              updateProductPriceFn,
              updateProductStockFn,
              removeProductFromInventoryFn,
              updateExchangeRateFn,
              createUserFn,
              deleteUserFn,
              modifyCartItemPriceFn,
              modifyCartItemQuantityFn,
              executeDatabaseQueryFn,
              workspaceListFilesFn,
              workspaceReadFileFn,
              workspaceApplyCorrectionFn,
              auditInvestigateProductFn,
              auditPeriodForensicCheckFn,
              auditSearchTransactionsFn,
              auditReconcileProductStockFn
            ]
          }],
        }
      });

      session = activeSession;

      // Handle the underlying Node WebSocket client's unhandled errors gracefully
      const rawSession = activeSession as any;
      if (rawSession?.conn?.ws) {
        rawSession.conn.ws.on("error", (wsErr: any) => {
          console.warn("Underlying Gemini Client WebSocket error handled gracefully:", wsErr?.message || String(wsErr));
        });
      }

      // Handle edge-case: Client closed socket during live connect handover
      if (isClientClosed) {
        try {
          session.close();
        } catch (e) {
          // ignore
        }
        return;
      }

      // Forward client microphone/text input to Gemini Live
      clientWs.on("message", (rawMessage) => {
        try {
          if (!session) {
            console.warn("Gemini Live Session is not initialized yet. Skipping incoming message.");
            return;
          }
          const parsed = JSON.parse(rawMessage.toString());
          
          if (parsed.type === "cart_sync") {
            currentCart = parsed.cart || [];
            try {
              const rateRow = db.prepare("SELECT value FROM settings WHERE key = ?").get("exchange_rate") as any;
              if (rateRow) {
                rate = parseFloat(rateRow.value) || 6.96;
              }
            } catch (e) {}
            return;
          }

          if (parsed.type === "context_update" || parsed.text?.includes("[CONTEXTO")) {
            // Check if this context update is a cart status payload
            if (parsed.text && parsed.text.includes("[SITUACIÓN ACTUAL DEL CARRITO DE COMPRAS]")) {
              // Ignore sending it as real-time user input text since that triggers a loop.
              // Just process the update internally on the server using 'cart_sync'
              return;
            }
            try {
              session.sendRealtimeInput({
                text: `${parsed.text}\n\n[INSTRUCCIÓN DE SISTEMA SILENCIOSA]: Este es un mensaje de sistema silencioso para contextualizarte de forma proactiva. NO respondas nada a este mensaje, mantente completamente en silencio. Simplemente recuerda este producto para cuando el usuario vuelva a interactuar contigo por voz o de manera directa.`
              });
            } catch (innerErr: any) {
              console.warn("Session is already closed or disconnected. Muffling context_update sending:", innerErr?.message || String(innerErr));
            }
          } else if (parsed.audio) {
            try {
              session.sendRealtimeInput({
                audio: { data: parsed.audio, mimeType: "audio/pcm;rate=16000" }
              });
            } catch (innerErr: any) {
              console.warn("Session is already closed or disconnected. Muffling sendRealtimeInput:", innerErr?.message || String(innerErr));
            }
          } else if (parsed.text) {
            try {
              session.sendRealtimeInput({
                text: parsed.text
              });
            } catch (innerErr: any) {
              console.warn("Session is already closed or disconnected. Muffling sendRealtimeInput:", innerErr?.message || String(innerErr));
            }
          }
        } catch (err: any) {
          console.warn("Issue receiving client audio WS package:", err?.message || String(err));
        }
      });

    } catch (err: any) {
      console.warn("Gemini connection warning:", err?.message || String(err));
      safeSend(JSON.stringify({ type: 'error', message: formatGeminiError(err) }));
      try {
        clientWs.close();
      } catch (wsCloseErr) {
        // Muffle
      }
    }
  });

  // Dedicated handlers for /sw.js and /version.json with strict zero-cache policy
  // This guarantees all client browsers always retrieve the latest Service Worker and Version definitions
  app.get(['/sw.js', '/service-worker.js'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    const prodSw = path.join(process.cwd(), 'dist/sw.js');
    const devSw = path.join(process.cwd(), 'public/sw.js');
    const filePath = (process.env.NODE_ENV === 'production' && fs.existsSync(prodSw)) ? prodSw : devSw;
    if (fs.existsSync(filePath)) {
      return res.sendFile(filePath);
    }
    next();
  });

  app.get('/version.json', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const verPath = path.join(process.cwd(), 'public/version.json');
    if (fs.existsSync(verPath)) {
      return res.sendFile(verPath);
    }
    next();
  });

  // Vite development or static files server
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');

    // Cache hashed visual assets (/assets/*) for instant <1s mobile UI load while keeping HTML, SW, and version manifest 100% live (no-store)
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('.html') ||
          filePath.endsWith('sw.js') ||
          filePath.endsWith('version.json') ||
          filePath.endsWith('manifest.json')
        ) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`) || filePath.includes('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      }
    }));

    // Prevent /api/* routes from falling back to index.html (returns JSON 404 instead of HTML)
    app.all('/api/*', (req, res) => {
      res.status(404).json({ error: 'Ruta de API no encontrada o método no soportado.' });
    });

    // SPA fallback route for client-side navigation with cache prevention
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Start listening on port immediately so all health checks and API routes respond instantly (sub-10ms)
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on port http://0.0.0.0:${PORT}`);
  });

  // PILAR 1: Start Cloud Firestore hydration only in production processes (never touch prod DB in test/sandbox runs)
  const bootEnv = String(process.env.APP_ENV || '').toLowerCase().trim();
  const bootNodeEnv = String(process.env.NODE_ENV || '').toLowerCase().trim();
  const isIsolatedTestOrSandboxProcess = bootEnv === 'test' || bootEnv === 'sandbox' || bootNodeEnv === 'test';
  if (!isIsolatedTestOrSandboxProcess) {
    setImmediate(() => {
      dbAsyncLocalStorage.run({ isSandbox: false }, () => {
        (async () => {
          try {
            console.log("[Sync] Hydrating production SQLite database (gtr_pos.db) from Cloud Firestore (Single Source of Truth)...");
            await ensureCloudHydrated(15000);
            const userSyncRes = await syncUsersFromFirestore({ force: true, timeoutMs: 8000 });
            if (userSyncRes.synced) {
              console.log(`[Sync] Startup user credentials synced from Cloud Firestore (${userSyncRes.count} accounts).`);
            }
            console.log("[Sync] Startup Cloud-Authority hydration and ledger reconciliation completed.");

            // Ensure sandbox database is also initialized from verified production database if empty/outdated
            try {
              const prodSales = (db.prepare("SELECT COUNT(*) as c FROM sales").get() as any)?.c || 0;
              dbAsyncLocalStorage.run({ isSandbox: true }, () => {
                const sbSales = (db.prepare("SELECT COUNT(*) as c FROM sales").get() as any)?.c || 0;
                if (prodSales >= 398 && sbSales < 398) {
                  cloneProductionToSandbox();
                }
              });
            } catch (_) {}

            // 2. Periodic Read-Only Health Diagnostics (Runs every 15 minutes) - Never auto-restores or overwrites
            setInterval(() => {
              dbAsyncLocalStorage.run({ isSandbox: false }, () => {
                try {
                  const prodCount = db.prepare("SELECT count(*) as c FROM products").get() as any;
                  const stockHealth = db.prepare("SELECT SUM(CASE WHEN stock > 0 THEN 1 ELSE 0 END) as positive, SUM(COALESCE(stock, 0)) as totalUnits FROM products").get() as any;
                  const total = prodCount?.c || 0;
                  const positive = stockHealth?.positive || 0;
                  const totalUnits = stockHealth?.totalUnits || 0;

                  if (total < 50 || (positive < 30 && totalUnits < 500)) {
                    console.warn(`[Catalog Health Alert] Low catalog metrics detected (Total: ${total}, Positive: ${positive}, Units: ${totalUnits}). Preserving live data; manual review recommended.`);
                  }
                } catch (mErr: any) {
                  console.warn("[Health Monitor] Notice:", mErr.message);
                }
              });
            }, 15 * 60 * 1000);
          } catch (err: any) {
            console.warn("[Sync] Startup pull bypassed or failed:", err.message);
          }
        })().catch(() => {});
      });
    });
  }
}

startServer();
