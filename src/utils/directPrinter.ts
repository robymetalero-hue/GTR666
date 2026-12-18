import type { ReceiptTemplate } from '../types';
import type { ThermalTicketData } from './thermalPrint';

export type DirectPrintMode = 'windows_bridge' | 'webserial' | 'webusb' | 'browser_dialog';
export type EscPosCodepage = 'PC850' | 'CP1252' | 'ASCII';

export interface DirectPrinterConfig {
    mode: DirectPrintMode;
    bridgeUrl: string;
    windowsPrinterName: string;
    codepage: EscPosCodepage;
    autoCut: boolean;
    openDrawer: boolean;
    fallbackToBrowser: boolean;
    // WebUSB metadata
    webUsbVendorId?: number;
    webUsbProductId?: number;
    webUsbDeviceName?: string;
    webUsbInterface?: number;
    webUsbEndpointOut?: number;
    // WebSerial metadata
    webSerialBaudRate: number;
    webSerialLabel?: string;
}

export interface DirectPrintResult {
    ok: boolean;
    method: DirectPrintMode;
    printerName?: string;
    bytesSent?: number;
    error?: string;
}

export interface WindowsBridgeHealth {
    online: boolean;
    version?: string;
    platform?: string;
    printers?: string[];
    defaultPrinter?: string;
    error?: string;
}

export const DIRECT_PRINTER_STORAGE_KEY = 'gtr_direct_printer_config';
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:18181';

const DEFAULT_DIRECT_PRINTER_CONFIG: DirectPrinterConfig = {
    mode: 'browser_dialog',
    bridgeUrl: DEFAULT_BRIDGE_URL,
    windowsPrinterName: '',
    codepage: 'PC850',
    autoCut: true,
    openDrawer: false,
    fallbackToBrowser: true,
    webSerialBaudRate: 9600,
};

export function getDirectPrinterConfig(): DirectPrinterConfig {
    if (typeof window === 'undefined') return { ...DEFAULT_DIRECT_PRINTER_CONFIG };
    try {
        const raw = localStorage.getItem(DIRECT_PRINTER_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_DIRECT_PRINTER_CONFIG };
        const parsed = JSON.parse(raw);
        return {
            ...DEFAULT_DIRECT_PRINTER_CONFIG,
            ...parsed,
            bridgeUrl: normalizeBridgeUrl(parsed?.bridgeUrl || DEFAULT_BRIDGE_URL),
            webSerialBaudRate: Number(parsed?.webSerialBaudRate) || 9600,
        };
    } catch {
        return { ...DEFAULT_DIRECT_PRINTER_CONFIG };
    }
}

export function saveDirectPrinterConfig(partial: Partial<DirectPrinterConfig>): DirectPrinterConfig {
    const next: DirectPrinterConfig = {
        ...getDirectPrinterConfig(),
        ...partial,
    };
    next.bridgeUrl = normalizeBridgeUrl(next.bridgeUrl);
    if (typeof window !== 'undefined') {
        try {
            localStorage.setItem(DIRECT_PRINTER_STORAGE_KEY, JSON.stringify(next));
        } catch {}
    }
    return next;
}

export function normalizeBridgeUrl(url: string): string {
    const trimmed = String(url || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_BRIDGE_URL;
    try {
        const parsed = new URL(trimmed);
        // Restrict strictly to local loopback addresses for security
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
            return DEFAULT_BRIDGE_URL;
        }
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return DEFAULT_BRIDGE_URL;
    }
}

// ============================================================
// REAL ESC/POS BYTE ENCODER (PC850 / CP1252 / ASCII + 58/80mm)
// ============================================================

const PC850_MAP: Record<string, number> = {
    'Ç': 0x80, 'ü': 0x81, 'é': 0x82, 'â': 0x83, 'ä': 0x84, 'à': 0x85, 'å': 0x86, 'ç': 0x87,
    'ê': 0x88, 'ë': 0x89, 'è': 0x8A, 'ï': 0x8B, 'î': 0x8C, 'ì': 0x8D, 'Ä': 0x8E, 'Å': 0x8F,
    'É': 0x90, 'æ': 0x91, 'Æ': 0x92, 'ô': 0x93, 'ö': 0x94, 'ò': 0x95, 'û': 0x96, 'ù': 0x97,
    'ÿ': 0x98, 'Ö': 0x99, 'Ü': 0x9A, 'ø': 0x9B, '£': 0x9C, 'Ø': 0x9D, '×': 0x9E, 'ƒ': 0x9F,
    'á': 0xA0, 'í': 0xA1, 'ó': 0xA2, 'ú': 0xA3, 'ñ': 0xA4, 'Ñ': 0xA5, 'ª': 0xA6, 'º': 0xA7,
    '¿': 0xA8, '®': 0xA9, '¬': 0xAA, '½': 0xAB, '¼': 0xAC, '¡': 0xAD, '«': 0xAE, '»': 0xAF,
    'Á': 0xB5, 'Â': 0xB6, 'À': 0xB7, '©': 0xB8, '¢': 0xBD, '¥': 0xBE,
    'ã': 0xC6, 'Ã': 0xC7, '¤': 0xCF, 'ð': 0xD0, 'Ð': 0xD1, 'Ê': 0xD2, 'Ë': 0xD3, 'È': 0xD4,
    'Í': 0xD6, 'Î': 0xD7, 'Ï': 0xD8, 'Ó': 0xE0, 'ß': 0xE1, 'Ô': 0xE2, 'Ò': 0xE3, 'õ': 0xE4,
    'Õ': 0xE5, 'µ': 0xE6, 'þ': 0xE7, 'Þ': 0xE8, 'Ú': 0xE9, 'Û': 0xEA, 'Ù': 0xEB, 'ý': 0xEC,
    'Ý': 0xED, '¯': 0xEE, '´': 0xEF, '±': 0xF1, '¾': 0xF3, '¶': 0xF4, '§': 0xF5, '÷': 0xF6,
    '¸': 0xF7, '°': 0xF8, '¨': 0xF9, '·': 0xFA, '¹': 0xFB, '³': 0xFC, '²': 0xFD,
    '•': 0x2D, '–': 0x2D, '—': 0x2D, '“': 0x22, '”': 0x22, '‘': 0x27, '’': 0x27,
};

function stripDiacriticsAscii(text: string): string {
    return text
        .replace(/[•–—]/g, '-')
        .replace(/[×]/g, 'x')
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'")
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\x20-\x7E\n\r\t]/g, ' ');
}

export function encodeEscPosText(text: string, codepage: EscPosCodepage = 'PC850'): number[] {
    if (codepage === 'ASCII') {
        const clean = stripDiacriticsAscii(text);
        const out: number[] = [];
        for (let i = 0; i < clean.length; i++) {
            out.push(clean.charCodeAt(i) & 0x7F);
        }
        return out;
    }

    const bytes: number[] = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const code = ch.charCodeAt(0);
        if (code === 0x0A || code === 0x0D || code === 0x09 || (code >= 0x20 && code <= 0x7E)) {
            bytes.push(code);
        } else if (codepage === 'CP1252') {
            if (code >= 0xA0 && code <= 0xFF) {
                bytes.push(code);
            } else if (ch === '•' || ch === '–' || ch === '—') {
                bytes.push(0x2D);
            } else if (ch === '×') {
                bytes.push(0x78);
            } else {
                const fallback = stripDiacriticsAscii(ch);
                bytes.push(fallback ? (fallback.charCodeAt(0) & 0x7F) : 0x20);
            }
        } else {
            // PC850 (standard multilingual thermal printers)
            const mapped = PC850_MAP[ch];
            if (mapped !== undefined) {
                bytes.push(mapped);
            } else {
                const fallback = stripDiacriticsAscii(ch);
                bytes.push(fallback ? (fallback.charCodeAt(0) & 0x7F) : 0x20);
            }
        }
    }
    return bytes;
}

function wrapLine(text: string, width: number): string[] {
    const clean = String(text || '').trim();
    if (!clean) return [''];
    const words = clean.split(/\s+/);
    const lines: string[] = [];
    let current = '';

    for (const word of words) {
        if (!current) {
            if (word.length <= width) {
                current = word;
            } else {
                for (let i = 0; i < word.length; i += width) {
                    const chunk = word.slice(i, i + width);
                    if (chunk.length === width) lines.push(chunk);
                    else current = chunk;
                }
            }
        } else if (current.length + 1 + word.length <= width) {
            current += ' ' + word;
        } else {
            lines.push(current);
            if (word.length <= width) {
                current = word;
            } else {
                current = '';
                for (let i = 0; i < word.length; i += width) {
                    const chunk = word.slice(i, i + width);
                    if (chunk.length === width) lines.push(chunk);
                    else current = chunk;
                }
            }
        }
    }
    if (current) lines.push(current);
    return lines.length > 0 ? lines : [''];
}

function formatTwoCols(left: string, right: string, width: number): string {
    const r = String(right || '').trim();
    const maxLeft = Math.max(4, width - r.length - 1);
    const l = String(left || '').trim().slice(0, maxLeft);
    const spaces = Math.max(1, width - l.length - r.length);
    return l + ' '.repeat(spaces) + r;
}

function formatMoneySimple(val: number | null | undefined, currency?: string | null): string {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return 'N/D';
    const fixed = Number(val).toFixed(2);
    const upper = String(currency || 'BOB').trim().toUpperCase();
    if (upper === 'USD') return `$ ${fixed}`;
    if (upper === 'BOB' || upper === 'BS') return `Bs. ${fixed}`;
    return fixed;
}

export function buildEscPosTicketBytes(
    data: ThermalTicketData,
    templateOverride?: Partial<ReceiptTemplate> | null,
    options?: { codepage?: EscPosCodepage; autoCut?: boolean; openDrawer?: boolean }
): Uint8Array {
    const cfg = getDirectPrinterConfig();
    const codepage = options?.codepage ?? cfg.codepage ?? 'PC850';
    const autoCut = options?.autoCut ?? cfg.autoCut ?? true;
    const openDrawer = options?.openDrawer ?? cfg.openDrawer ?? false;

    const paperWidth = Number(templateOverride?.ticketWidth || 80) <= 62 ? 58 : 80;
    const cols = paperWidth <= 62 ? 32 : 48;
    const dividerSolid = '='.repeat(cols);
    const dividerDash = '-'.repeat(cols);

    const buf: number[] = [];
    const push = (...b: number[]) => buf.push(...b);
    const line = (txt = '') => {
        push(...encodeEscPosText(txt, codepage));
        push(0x0A);
    };
    const align = (mode: 0 | 1 | 2) => push(0x1B, 0x61, mode); // 0=left, 1=center, 2=right
    const bold = (on: boolean) => push(0x1B, 0x45, on ? 1 : 0);
    const doubleSize = (on: boolean) => push(0x1D, 0x21, on ? 0x11 : 0x00);
    const doubleHeight = (on: boolean) => push(0x1D, 0x21, on ? 0x01 : 0x00);

    // Initialize printer
    push(0x1B, 0x40);
    // Select character code table (ESC t n): 2 = PC850, 16 = WPC1252, 0 = PC437
    if (codepage === 'PC850') push(0x1B, 0x74, 2);
    else if (codepage === 'CP1252') push(0x1B, 0x74, 16);
    else push(0x1B, 0x74, 0);

    // Optional cash drawer kick (RJ11 pin 2) before printing
    if (openDrawer) {
        push(0x1B, 0x70, 0x00, 0x19, 0xFA);
    }

    const showLogo = templateOverride?.showLogo !== false;
    const logoText = templateOverride?.logoText || 'GTR POS TERMINAL';
    const headerText = templateOverride?.headerText || '';
    const footerText = templateOverride?.footerText || 'Gracias por su preferencia.';

    // Header
    align(1);
    if (showLogo && logoText) {
        bold(true);
        doubleSize(cols >= 48);
        if (cols < 48) doubleHeight(true);
        for (const l of logoText.split(/\r?\n/)) {
            for (const wl of wrapLine(l, cols >= 48 ? Math.floor(cols / 2) : cols)) {
                line(wl);
            }
        }
        doubleSize(false);
        doubleHeight(false);
        bold(false);
    }

    if (headerText) {
        for (const l of headerText.split(/\r?\n/)) {
            for (const wl of wrapLine(l, cols)) line(wl);
        }
    }

    if (data.isReprint) {
        bold(true);
        line('[ COPIA / REIMPRESION ]');
        bold(false);
    }

    align(0);
    if (templateOverride?.showHeaderDivider !== false) {
        line(dividerSolid);
    }

    // Metadata
    const safeSaleId = data.saleId !== undefined && data.saleId !== null && String(data.saleId).trim() !== ''
        ? `#${String(data.saleId).trim()}`
        : 'N/D';
    bold(true);
    line(`Ticket: ${safeSaleId}`);
    bold(false);

    if (templateOverride?.showDate !== false) {
        let formattedDate = 'No disponible';
        if (data.date) {
            const parsed = data.date instanceof Date ? data.date : new Date(data.date);
            if (!isNaN(parsed.getTime())) formattedDate = parsed.toLocaleString('es-BO');
        }
        line(`Fecha: ${formattedDate}`);
    }
    if (templateOverride?.showCashier !== false && data.cashier) {
        line(`Atendio: ${data.cashier}`);
    }
    if (templateOverride?.showClientInfo !== false && data.clientName) {
        const clientText = data.clientPhone ? `${data.clientName} (${data.clientPhone})` : data.clientName;
        for (const wl of wrapLine(`Cliente: ${clientText}`, cols)) line(wl);
    }
    if (data.paymentMethod === 'Crédito' && data.destination) {
        for (const wl of wrapLine(`Destino: ${data.destination}`, cols)) line(wl);
    }
    if (data.notes && data.notes.trim()) {
        for (const wl of wrapLine(`Notas: ${data.notes.trim()}`, cols)) line(wl);
    }

    line(dividerDash);
    bold(true);
    line(formatTwoCols('CANT  PRODUCTO', 'SUBTOTAL', cols));
    bold(false);
    line(dividerDash);

    // Items
    for (const item of data.items || []) {
        const qty = Number(item.quantity || 0);
        const unitPrice = item.unitPrice !== null && item.unitPrice !== undefined ? Number(item.unitPrice) : null;
        const sub = item.subtotal !== null && item.subtotal !== undefined
            ? Number(item.subtotal)
            : (unitPrice !== null ? qty * unitPrice : null);
        const nameLines = wrapLine(`${qty}x ${item.name || 'Producto'}`, cols);
        for (const nl of nameLines) line(nl);
        if (templateOverride?.showItemSKU && item.sku) {
            line(`  SKU: ${item.sku}`);
        }
        const leftDetail = `  ${qty} x ${formatMoneySimple(unitPrice, data.currency)}`;
        const rightDetail = formatMoneySimple(sub, data.currency);
        line(formatTwoCols(leftDetail, rightDetail, cols));
    }

    line(dividerDash);

    // Totals
    if (data.subtotal !== null && data.subtotal !== undefined) {
        line(formatTwoCols('Subtotal:', formatMoneySimple(data.subtotal, data.currency), cols));
    }
    if (data.discount && Number(data.discount) > 0) {
        line(formatTwoCols('Descuento:', `-${formatMoneySimple(data.discount, data.currency)}`, cols));
    }
    if (data.pointsRedeemed && Number(data.pointsRedeemed) > 0) {
        line(formatTwoCols('Canje Puntos:', `-${data.pointsRedeemed} pts`, cols));
    }
    if (data.pointsEarned && Number(data.pointsEarned) > 0) {
        line(formatTwoCols('Puntos Ganados:', `+${data.pointsEarned} pts`, cols));
    }

    line(dividerSolid);
    bold(true);
    doubleHeight(true);
    line(formatTwoCols('TOTAL:', formatMoneySimple(data.total, data.currency), cols));
    doubleHeight(false);
    bold(false);
    line(dividerSolid);

    // Payment details
    if (templateOverride?.showPaymentMethod !== false && data.paymentMethod) {
        line(`Pago: ${data.paymentMethod} [${String(data.currency || 'BOB').toUpperCase()}]`);
        if (data.paymentMethod === 'Mixto' && data.splitPayment) {
            line(formatTwoCols('  Efectivo:', formatMoneySimple(data.splitPayment.cash_amount, data.currency), cols));
            line(formatTwoCols('  QR / Transf.:', formatMoneySimple(data.splitPayment.qr_amount, data.currency), cols));
        }
        if ((data.paymentMethod === 'Efectivo' || data.paymentMethod === 'Mixto') && data.cashReceived && Number(data.cashReceived) > 0) {
            const cashTarget = data.paymentMethod === 'Mixto' && data.splitPayment
                ? Number(data.splitPayment.cash_amount || 0)
                : Number(data.total || 0);
            const changeVal = data.changeAmount !== null && data.changeAmount !== undefined
                ? Math.max(0, Number(data.changeAmount))
                : Math.max(0, Number(data.cashReceived) - cashTarget);
            line(formatTwoCols('Entregado:', formatMoneySimple(data.cashReceived, data.currency), cols));
            bold(true);
            line(formatTwoCols('Cambio:', formatMoneySimple(changeVal, data.currency), cols));
            bold(false);
        }
    }

    if (templateOverride?.showFooterDivider !== false) {
        line(dividerDash);
    }

    align(1);
    if (footerText) {
        for (const l of footerText.split(/\r?\n/)) {
            for (const wl of wrapLine(l, cols)) line(wl);
        }
    }
    line(`Ticket ${safeSaleId}`);

    // Paper feed (4 blank lines so text clears the tear bar/cutter)
    push(0x0A, 0x0A, 0x0A, 0x0A);

    if (autoCut) {
        // GS V 66 0 (Partial cut with feed — universally supported by Epson/Xprinter/Zjiang/Rongta)
        push(0x1D, 0x56, 0x42, 0x00);
    }

    return new Uint8Array(buf);
}

export function buildEscPosTestTicketBytes(
    printerLabel: string,
    paperWidth: 58 | 80 = 80,
    options?: { codepage?: EscPosCodepage; autoCut?: boolean; openDrawer?: boolean }
): Uint8Array {
    return buildEscPosTicketBytes(
        {
            saleId: 'TEST-OK',
            date: new Date(),
            cashier: 'Sistema GTR',
            clientName: printerLabel,
            currency: 'BOB',
            items: [
                { name: 'Prueba de Impresion Directa ESC/POS', quantity: 1, unitPrice: 10.0, subtotal: 10.0 },
                { name: 'Acentos: camion, nino, pingüino, Ano', quantity: 1, unitPrice: 0.0, subtotal: 0.0 },
            ],
            subtotal: 10.0,
            total: 10.0,
            paymentMethod: 'Efectivo',
            cashReceived: 10.0,
            changeAmount: 0.0,
            notes: `Ancho ${paperWidth}mm • Conexion directa verificada`,
        },
        {
            logoText: 'GTR POS - PRUEBA REAL',
            headerText: `Impresora: ${printerLabel}`,
            footerText: 'Si lees este ticket claramente,\ntu impresora termica esta lista.',
            ticketWidth: paperWidth,
            showLogo: true,
            showDate: true,
            showCashier: true,
            showClientInfo: false,
            showHeaderDivider: true,
            showFooterDivider: true,
            showPaymentMethod: true,
        },
        options
    );
}

function uint8ToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
}

// ============================================================
// TIER 1: REAL WINDOWS INSTALLED DRIVER BRIDGE (127.0.0.1)
// ============================================================

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 2000): Promise<Response> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        window.clearTimeout(timer);
    }
}

export async function checkWindowsBridgeHealth(bridgeUrl?: string): Promise<WindowsBridgeHealth> {
    const base = normalizeBridgeUrl(bridgeUrl || getDirectPrinterConfig().bridgeUrl);
    try {
        const res = await fetchWithTimeout(`${base}/printers`, {
            method: 'GET',
            headers: { 'X-GTR-Bridge': '1' },
        }, 1800);
        if (!res.ok) {
            return { online: false, error: `Puente respondió HTTP ${res.status}` };
        }
        const json = await res.json();
        return {
            online: true,
            version: json.version || '1.0.0',
            platform: json.platform || 'windows',
            printers: Array.isArray(json.printers) ? json.printers : [],
            defaultPrinter: typeof json.defaultPrinter === 'string' ? json.defaultPrinter : '',
        };
    } catch (err: any) {
        const isAbort = err?.name === 'AbortError';
        return {
            online: false,
            error: isAbort
                ? 'Tiempo agotado buscando GTR Print Bridge en 127.0.0.1:18181.'
                : 'GTR Print Bridge no está ejecutándose en esta PC (o el navegador bloqueó acceso local).',
        };
    }
}

export async function printViaWindowsBridge(
    printerName: string,
    escposBytes: Uint8Array,
    bridgeUrl?: string,
    jobName = 'GTR POS Ticket'
): Promise<DirectPrintResult> {
    const base = normalizeBridgeUrl(bridgeUrl || getDirectPrinterConfig().bridgeUrl);
    if (!printerName || !printerName.trim()) {
        return { ok: false, method: 'windows_bridge', error: 'No hay ninguna impresora de Windows seleccionada.' };
    }
    try {
        const res = await fetchWithTimeout(
            `${base}/print-raw`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-GTR-Bridge': '1',
                },
                body: JSON.stringify({
                    printer: printerName.trim(),
                    jobName,
                    dataBase64: uint8ToBase64(escposBytes),
                }),
            },
            4000
        );
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.ok) {
            return {
                ok: false,
                method: 'windows_bridge',
                printerName,
                error: json.error || `Error de impresora Windows (HTTP ${res.status})`,
            };
        }
        return {
            ok: true,
            method: 'windows_bridge',
            printerName,
            bytesSent: json.bytesSent ?? escposBytes.length,
        };
    } catch (err: any) {
        return {
            ok: false,
            method: 'windows_bridge',
            printerName,
            error: err?.message || 'No se pudo conectar con GTR Print Bridge local.',
        };
    }
}

// ============================================================
// TIER 2A: REAL BROWSER WEBSERIAL (USB-COM CH340/CP2102/FTDI)
// ============================================================

export async function pairWebSerialPrinter(baudRate = 9600): Promise<{ ok: boolean; label?: string; error?: string }> {
    const nav = navigator as any;
    if (!nav?.serial) {
        return { ok: false, error: 'Tu navegador no soporta WebSerial (usa Chrome o Edge en PC).' };
    }
    try {
        const port = await nav.serial.requestPort();
        const info = typeof port.getInfo === 'function' ? port.getInfo() : {};
        const vid = info.usbVendorId ? `0x${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}` : 'COM';
        const pid = info.usbProductId ? `0x${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()}` : 'SERIAL';
        const label = `Puerto Serial USB (${vid}:${pid})`;
        saveDirectPrinterConfig({
            mode: 'webserial',
            webSerialBaudRate: baudRate,
            webSerialLabel: label,
        });
        return { ok: true, label };
    } catch (err: any) {
        if (err?.name === 'NotFoundError') {
            return { ok: false, error: 'Selección de puerto serial cancelada.' };
        }
        return { ok: false, error: err?.message || 'No se pudo autorizar el puerto serial.' };
    }
}

export async function printViaWebSerial(escposBytes: Uint8Array, baudRate?: number): Promise<DirectPrintResult> {
    const nav = navigator as any;
    if (!nav?.serial) {
        return { ok: false, method: 'webserial', error: 'WebSerial no disponible en este navegador.' };
    }
    const cfg = getDirectPrinterConfig();
    const rate = baudRate || cfg.webSerialBaudRate || 9600;
    try {
        const ports = await nav.serial.getPorts();
        if (!ports || ports.length === 0) {
            return { ok: false, method: 'webserial', error: 'No hay puerto serial autorizado. Vincúlalo en Configuración de Hardware.' };
        }
        const port = ports[0];
        let openedHere = false;
        if (!port.writable) {
            await port.open({ baudRate: rate });
            openedHere = true;
        }
        const writer = port.writable.getWriter();
        try {
            await writer.write(escposBytes);
        } finally {
            writer.releaseLock();
            if (openedHere) {
                try { await port.close(); } catch {}
            }
        }
        return {
            ok: true,
            method: 'webserial',
            printerName: cfg.webSerialLabel || 'Impresora Serial USB',
            bytesSent: escposBytes.length,
        };
    } catch (err: any) {
        return { ok: false, method: 'webserial', error: err?.message || 'Error escribiendo al puerto serial.' };
    }
}

// ============================================================
// TIER 2B: REAL BROWSER WEBUSB (AUTO-ENDPOINT DISCOVERY)
// ============================================================

function discoverUsbBulkOut(device: any): { interfaceNumber: number; endpointNumber: number } {
    const config = device?.configuration || device?.configurations?.[0];
    if (config && Array.isArray(config.interfaces)) {
        for (const iface of config.interfaces) {
            const alt = iface.alternate || iface.alternates?.[0];
            if (!alt || !Array.isArray(alt.endpoints)) continue;
            const outEp = alt.endpoints.find((ep: any) => ep.direction === 'out' && ep.type === 'bulk')
                || alt.endpoints.find((ep: any) => ep.direction === 'out');
            if (outEp) {
                return {
                    interfaceNumber: iface.interfaceNumber ?? 0,
                    endpointNumber: outEp.endpointNumber ?? 1,
                };
            }
        }
    }
    return { interfaceNumber: 0, endpointNumber: 1 };
}

export async function pairWebUsbPrinter(): Promise<{
    ok: boolean;
    deviceName?: string;
    vendorId?: number;
    productId?: number;
    interfaceNumber?: number;
    endpointNumber?: number;
    error?: string;
}> {
    const nav = navigator as any;
    if (!nav?.usb) {
        return { ok: false, error: 'Tu navegador no soporta WebUSB (usa Chrome o Edge bajo HTTPS).' };
    }
    try {
        const device = await nav.usb.requestDevice({ filters: [] });
        const name = device.productName || device.manufacturerName || `Impresora USB (0x${device.vendorId.toString(16).toUpperCase()})`;
        let interfaceNumber = 0;
        let endpointNumber = 1;
        try {
            await device.open();
            if (!device.configuration) {
                await device.selectConfiguration(1);
            }
            const found = discoverUsbBulkOut(device);
            interfaceNumber = found.interfaceNumber;
            endpointNumber = found.endpointNumber;
            await device.close();
        } catch {
            // Keep safe defaults if OS currently holds driver handle during pairing
        }
        saveDirectPrinterConfig({
            mode: 'webusb',
            webUsbVendorId: device.vendorId,
            webUsbProductId: device.productId,
            webUsbDeviceName: name,
            webUsbInterface: interfaceNumber,
            webUsbEndpointOut: endpointNumber,
        });
        return {
            ok: true,
            deviceName: name,
            vendorId: device.vendorId,
            productId: device.productId,
            interfaceNumber,
            endpointNumber,
        };
    } catch (err: any) {
        if (err?.name === 'NotFoundError') {
            return { ok: false, error: 'Selección de dispositivo USB cancelada.' };
        }
        if (err?.name === 'SecurityError') {
            return { ok: false, error: 'WebUSB está bloqueado en modo iframe. Abre la app en una pestaña directa de Chrome/Edge.' };
        }
        return { ok: false, error: err?.message || 'Error al enlazar impresora WebUSB.' };
    }
}

export async function printViaWebUsb(escposBytes: Uint8Array): Promise<DirectPrintResult> {
    const nav = navigator as any;
    if (!nav?.usb) {
        return { ok: false, method: 'webusb', error: 'WebUSB no disponible en este navegador.' };
    }
    const cfg = getDirectPrinterConfig();
    try {
        const devices = await nav.usb.getDevices();
        const target = devices.find((d: any) =>
            (cfg.webUsbVendorId ? d.vendorId === cfg.webUsbVendorId : true) &&
            (cfg.webUsbProductId ? d.productId === cfg.webUsbProductId : true)
        ) || devices[0];

        if (!target) {
            return { ok: false, method: 'webusb', error: 'Impresora USB no conectada o sin permiso.' };
        }

        await target.open();
        if (!target.configuration) {
            await target.selectConfiguration(1);
        }
        const discovered = discoverUsbBulkOut(target);
        const iface = cfg.webUsbInterface ?? discovered.interfaceNumber;
        const epOut = cfg.webUsbEndpointOut ?? discovered.endpointNumber;

        await target.claimInterface(iface);
        try {
            const result = await target.transferOut(epOut, escposBytes);
            if (result?.status && result.status !== 'ok') {
                return { ok: false, method: 'webusb', error: `Transferencia USB falló: ${result.status}` };
            }
        } finally {
            try { await target.releaseInterface(iface); } catch {}
            try { await target.close(); } catch {}
        }

        return {
            ok: true,
            method: 'webusb',
            printerName: target.productName || cfg.webUsbDeviceName || 'Impresora WebUSB',
            bytesSent: escposBytes.length,
        };
    } catch (err: any) {
        return {
            ok: false,
            method: 'webusb',
            error: err?.message || 'Error enviando datos ESC/POS por WebUSB (en Windows usa el Puente Local de Drivers).',
        };
    }
}

// ============================================================
// UNIFIED DIRECT PRINT ENTRYPOINT (CALLED BY thermalPrint.ts)
// ============================================================

export async function tryDirectThermalPrint(
    data: ThermalTicketData,
    templateOverride?: Partial<ReceiptTemplate> | null
): Promise<DirectPrintResult> {
    const cfg = getDirectPrinterConfig();
    if (cfg.mode === 'browser_dialog') {
        return { ok: false, method: 'browser_dialog', error: 'Modo diálogo del navegador activo.' };
    }

    const escposBytes = buildEscPosTicketBytes(data, templateOverride, {
        codepage: cfg.codepage,
        autoCut: cfg.autoCut,
        openDrawer: cfg.openDrawer,
    });

    if (cfg.mode === 'windows_bridge') {
        const jobName = data.saleId ? `GTR Ticket #${data.saleId}` : 'GTR POS Ticket';
        return printViaWindowsBridge(cfg.windowsPrinterName, escposBytes, cfg.bridgeUrl, jobName);
    }

    if (cfg.mode === 'webserial') {
        return printViaWebSerial(escposBytes, cfg.webSerialBaudRate);
    }

    if (cfg.mode === 'webusb') {
        return printViaWebUsb(escposBytes);
    }

    return { ok: false, method: 'browser_dialog' };
}

// ============================================================
// ZERO-DEPENDENCY WINDOWS PRINT BRIDGE GENERATOR (.bat)
// Uses built-in Windows PowerShell + .NET + Win32 winspool.drv
// Strictly bound to 127.0.0.1:18181 — NO Admin rights required!
// ============================================================

export function generateWindowsBridgeBat(port = 18181): string {
    const safePort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 18181;
    const lines = [
        '@echo off',
        'chcp 65001 >nul',
        `title GTR POS - Puente Directo de Impresoras Windows (127.0.0.1:${safePort})`,
        'echo ============================================================',
        'echo   GTR POS - PUENTE DIRECTO DE IMPRESORAS TERMICA (WINDOWS)',
        'echo ============================================================',
        'echo Iniciando servicio local (solo en esta PC, sin permisos Admin)...',
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-Content -LiteralPath '%~f0' -Raw -Encoding UTF8; $m = '#__GTR_PS_BRIDGE__'; $i = $c.IndexOf($m); if ($i -lt 0) { throw 'Script marker missing' }; Invoke-Expression $c.Substring($i + $m.Length)"`,
        'echo.',
        'echo El puente se detuvo. Presiona una tecla para cerrar.',
        'pause >nul',
        'exit /b',
        '#__GTR_PS_BRIDGE__',
        `$ErrorActionPreference = 'Stop'`,
        `$Port = ${safePort}`,
        'Add-Type -AssemblyName System.Drawing',
        'Add-Type -AssemblyName System.Web.Extensions',
        'Add-Type -TypeDefinition @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public static class GtrRawPrinter {',
        '    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
        '    public class DOCINFOW {',
        '        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;',
        '        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;',
        '        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;',
        '    }',
        '    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]',
        '    public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);',
        '    [DllImport("winspool.drv", SetLastError = true)]',
        '    public static extern bool ClosePrinter(IntPtr hPrinter);',
        '    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]',
        '    public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In] DOCINFOW di);',
        '    [DllImport("winspool.drv", SetLastError = true)]',
        '    public static extern bool EndDocPrinter(IntPtr hPrinter);',
        '    [DllImport("winspool.drv", SetLastError = true)]',
        '    public static extern bool StartPagePrinter(IntPtr hPrinter);',
        '    [DllImport("winspool.drv", SetLastError = true)]',
        '    public static extern bool EndPagePrinter(IntPtr hPrinter);',
        '    [DllImport("winspool.drv", SetLastError = true)]',
        '    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);',
        '    public static int SendRawBytes(string printerName, string docName, byte[] bytes) {',
        '        IntPtr hPrinter = IntPtr.Zero;',
        '        if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) {',
        '            throw new Exception("No se pudo abrir la impresora de Windows: " + printerName + " (Win32=" + Marshal.GetLastWin32Error() + ")");',
        '        }',
        '        IntPtr pUnmanaged = Marshal.AllocCoTaskMem(bytes.Length);',
        '        try {',
        '            Marshal.Copy(bytes, 0, pUnmanaged, bytes.Length);',
        '            var di = new DOCINFOW { pDocName = string.IsNullOrEmpty(docName) ? "GTR POS Ticket" : docName, pDataType = "RAW" };',
        '            if (!StartDocPrinter(hPrinter, 1, di)) throw new Exception("StartDocPrinter fallo (Win32=" + Marshal.GetLastWin32Error() + ")");',
        '            try {',
        '                if (!StartPagePrinter(hPrinter)) throw new Exception("StartPagePrinter fallo (Win32=" + Marshal.GetLastWin32Error() + ")");',
        '                try {',
        '                    int written = 0;',
        '                    if (!WritePrinter(hPrinter, pUnmanaged, bytes.Length, out written)) {',
        '                        throw new Exception("WritePrinter fallo (Win32=" + Marshal.GetLastWin32Error() + ")");',
        '                    }',
        '                    return written;',
        '                } finally { EndPagePrinter(hPrinter); }',
        '            } finally { EndDocPrinter(hPrinter); }',
        '        } finally {',
        '            Marshal.FreeCoTaskMem(pUnmanaged);',
        '            ClosePrinter(hPrinter);',
        '        }',
        '    }',
        '}',
        '"@',
        '',
        '$JsonSerializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer',
        '$JsonSerializer.MaxJsonLength = 10485760',
        '',
        'function Get-InstalledPrintersInfo {',
        '    $list = @()',
        '    foreach ($p in [System.Drawing.Printing.PrinterSettings]::InstalledPrinters) { $list += [string]$p }',
        '    $def = ""',
        '    try { $ps = New-Object System.Drawing.Printing.PrinterSettings; $def = [string]$ps.PrinterName } catch {}',
        '    return @{ ok = $true; version = "1.0.0"; platform = "windows"; defaultPrinter = $def; printers = $list }',
        '}',
        '',
        'function Write-HttpResponse([System.Net.Sockets.NetworkStream]$stream, [int]$statusCode, [string]$statusText, [string]$body, [string]$origin) {',
        '    $allowOrigin = if ([string]::IsNullOrWhiteSpace($origin)) { "*" } else { $origin }',
        '    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)',
        '    $hdr = "HTTP/1.1 $statusCode $statusText`r`n" +',
        '           "Content-Type: application/json; charset=utf-8`r`n" +',
        '           "Content-Length: $($bodyBytes.Length)`r`n" +',
        '           "Access-Control-Allow-Origin: $allowOrigin`r`n" +',
        '           "Access-Control-Allow-Methods: GET, POST, OPTIONS`r`n" +',
        '           "Access-Control-Allow-Headers: Content-Type, X-GTR-Bridge`r`n" +',
        '           "Access-Control-Allow-Private-Network: true`r`n" +',
        '           "Connection: close`r`n`r`n"',
        '    $hdrBytes = [System.Text.Encoding]::ASCII.GetBytes($hdr)',
        '    $stream.Write($hdrBytes, 0, $hdrBytes.Length)',
        '    if ($bodyBytes.Length -gt 0) { $stream.Write($bodyBytes, 0, $bodyBytes.Length) }',
        '    $stream.Flush()',
        '}',
        '',
        '$Listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)',
        '$Listener.Start()',
        '$initInfo = Get-InstalledPrintersInfo',
        'Write-Host ""',
        'Write-Host ("[OK] Puente GTR activo en http://127.0.0.1:" + $Port) -ForegroundColor Green',
        'Write-Host ("[OK] Impresoras detectadas en Windows (" + $initInfo.printers.Count + "):") -ForegroundColor Cyan',
        'foreach ($pr in $initInfo.printers) {',
        '    $tag = if ($pr -eq $initInfo.defaultPrinter) { " (Predeterminada)" } else { "" }',
        '    Write-Host ("     - " + $pr + $tag)',
        '}',
        'Write-Host ""',
        'Write-Host "Deja esta ventana minimizada mientras usas el Punto de Venta." -ForegroundColor Yellow',
        '',
        'try {',
        '    while ($true) {',
        '        $client = $Listener.AcceptTcpClient()',
        '        try {',
        '            $client.ReceiveTimeout = 5000',
        '            $client.SendTimeout = 5000',
        '            $stream = $client.GetStream()',
        '            $ms = New-Object System.IO.MemoryStream',
        '            $buf = New-Object byte[] 4096',
        '            $headerEnd = -1',
        '            $contentLength = 0',
        '            $totalRead = 0',
        '            while ($totalRead -lt 2097152) {',
        '                $n = $stream.Read($buf, 0, $buf.Length)',
        '                if ($n -le 0) { break }',
        '                $ms.Write($buf, 0, $n)',
        '                $totalRead += $n',
        '                $allBytes = $ms.ToArray()',
        '                if ($headerEnd -lt 0) {',
        '                    $rawText = [System.Text.Encoding]::ISO-8859-1.GetString($allBytes)',
        '                    $idx = $rawText.IndexOf("`r`n`r`n")',
        '                    if ($idx -ge 0) {',
        '                        $headerEnd = $idx + 4',
        '                        if ($rawText.Substring(0, $idx) -match "(?i)Content-Length:\s*(\d+)") {',
        '                            $contentLength = [int]$Matches[1]',
        '                        }',
        '                    }',
        '                }',
        '                if ($headerEnd -ge 0 -and ($allBytes.Length - $headerEnd) -ge $contentLength) { break }',
        '            }',
        '            if ($headerEnd -lt 0) { $client.Close(); continue }',
        '            $allBytes = $ms.ToArray()',
        '            $headerStr = [System.Text.Encoding]::ASCII.GetString($allBytes, 0, $headerEnd - 4)',
        '            $headerLines = $headerStr -split "`r`n"',
        '            $reqParts = $headerLines[0] -split " "',
        '            $method = if ($reqParts.Length -ge 1) { $reqParts[0].ToUpper() } else { "GET" }',
        '            $reqPath = if ($reqParts.Length -ge 2) { ($reqParts[1] -split "\?")[0] } else { "/" }',
        '            $origin = ""',
        '            foreach ($hl in $headerLines) {',
        '                if ($hl -match "(?i)^Origin:\s*(.+)$") { $origin = $Matches[1].Trim() }',
        '            }',
        '            if ($method -eq "OPTIONS") {',
        '                Write-HttpResponse $stream 204 "No Content" "" $origin',
        '            } elseif ($method -eq "GET" -and ($reqPath -eq "/health" -or $reqPath -eq "/printers")) {',
        '                $info = Get-InstalledPrintersInfo',
        '                Write-HttpResponse $stream 200 "OK" ($JsonSerializer.Serialize($info)) $origin',
        '            } elseif ($method -eq "POST" -and $reqPath -eq "/print-raw") {',
        '                $bodyLen = [Math]::Min($contentLength, $allBytes.Length - $headerEnd)',
        '                $bodyText = [System.Text.Encoding]::UTF8.GetString($allBytes, $headerEnd, $bodyLen)',
        '                try {',
        '                    $payload = $JsonSerializer.DeserializeObject($bodyText)',
        '                    $printerName = [string]$payload["printer"]',
        '                    $jobName = [string]$payload["jobName"]',
        '                    $b64 = [string]$payload["dataBase64"]',
        '                    if ([string]::IsNullOrWhiteSpace($printerName) -or [string]::IsNullOrWhiteSpace($b64)) {',
        '                        throw "Faltan campos obligatorios (printer, dataBase64)."',
        '                    }',
        '                    $rawBytes = [System.Convert]::FromBase64String($b64)',
        '                    $sent = [GtrRawPrinter]::SendRawBytes($printerName, $jobName, $rawBytes)',
        '                    Write-Host ("[" + (Get-Date -Format "HH:mm:ss") + "] Impreso en " + $printerName + " (" + $sent + " bytes)") -ForegroundColor Green',
        '                    $resp = $JsonSerializer.Serialize(@{ ok = $true; printer = $printerName; bytesSent = $sent })',
        '                    Write-HttpResponse $stream 200 "OK" $resp $origin',
        '                } catch {',
        '                    $errMsg = $_.Exception.Message',
        '                    Write-Host ("[" + (Get-Date -Format "HH:mm:ss") + "] Error de impresion: " + $errMsg) -ForegroundColor Red',
        '                    $resp = $JsonSerializer.Serialize(@{ ok = $false; error = $errMsg })',
        '                    Write-HttpResponse $stream 500 "Internal Server Error" $resp $origin',
        '                }',
        '            } else {',
        '                Write-HttpResponse $stream 404 "Not Found" ($JsonSerializer.Serialize(@{ ok = $false; error = "Ruta no encontrada" })) $origin',
        '            }',
        '        } catch {',
        '            # Ignore transient client socket errors',
        '        } finally {',
        '            try { $client.Close() } catch {}',
        '        }',
        '    }',
        '} finally {',
        '    $Listener.Stop()',
        '}',
    ];
    return lines.join('\r\n') + '\r\n';
}

export function downloadWindowsBridgeBat(port = 18181): void {
    const content = generateWindowsBridgeBat(port);
    const blob = new Blob([content], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'GTR-Print-Bridge.bat';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
