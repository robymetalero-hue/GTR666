import type { ReceiptTemplate } from '../types';
import { getDirectPrinterConfig, tryDirectThermalPrint } from './directPrinter';

export type TicketCurrency = 'BOB' | 'USD' | 'UNSPECIFIED';

export interface ThermalTicketItem {
    name: string;
    quantity: number;
    unitPrice: number | null;
    subtotal: number | null;
    sku?: string;
}

export interface ThermalTicketData {
    saleId?: number | string | null;
    date?: string | Date | null;
    cashier?: string | null;
    clientName?: string | null;
    clientPhone?: string | null;
    destination?: string | null;
    notes?: string | null;
    currency?: TicketCurrency | string | null;
    items: ThermalTicketItem[];
    subtotal?: number | null;
    discount?: number | null;
    pointsRedeemed?: number | null;
    pointsEarned?: number | null;
    pointsBalance?: number | null;
    total?: number | null;
    paymentMethod?: string | null;
    splitPayment?: { cash_amount: number; qr_amount: number } | null;
    cashReceived?: number | null;
    changeAmount?: number | null;
    isReprint?: boolean;
    missingFields?: string[];
}

const DEFAULT_TEMPLATE: ReceiptTemplate = {
    logoText: 'GTR POS TERMINAL',
    showLogo: true,
    headerText: 'Cochabamba - Bolivia\nTelf: 444-XXXXX\nNIT: 382910023',
    footerText: '¡Gracias por su preferencia!\nConserve su recibo para cualquier reclamo.',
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
    ticketWidth: 80,
    logoImage: null,
};

function isFiniteNumber(val: unknown): val is number {
    return typeof val === 'number' && Number.isFinite(val);
}

function toFiniteNumber(val: unknown): number | null {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
}

function normalizeCurrency(raw: unknown): TicketCurrency {
    if (typeof raw !== 'string') return 'UNSPECIFIED';
    const upper = raw.trim().toUpperCase();
    if (upper === 'USD') return 'USD';
    if (upper === 'BOB' || upper === 'BS') return 'BOB';
    return 'UNSPECIFIED';
}

function escapeHtml(raw: unknown): string {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatMultilineHtml(raw: string): string {
    return escapeHtml(raw).replace(/\r?\n/g, '<br/>');
}

function formatMoney(amount: number, currency: TicketCurrency): string {
    const fixed = Number(amount).toFixed(2);
    if (currency === 'USD') return `$ ${fixed}`;
    if (currency === 'BOB') return `Bs. ${fixed}`;
    return fixed;
}

function getFontStack(fontFamily?: ReceiptTemplate['fontFamily']): string {
    switch (fontFamily) {
        case 'Courier':
            return 'ui-monospace, "Courier New", Courier, monospace';
        case 'Times':
            return '"Times New Roman", Times, Georgia, serif';
        case 'Helvetica':
        default:
            return 'Arial, Helvetica, sans-serif';
    }
}

function parseSplitPaymentFromNotes(notes: unknown): { cash_amount: number; qr_amount: number } | null {
    if (typeof notes !== 'string' || !notes) return null;
    const match = notes.match(/\[Pago Mixto:\s*Efectivo\s*(?:Bs\.|\$)\s*([0-9]+(?:\.[0-9]+)?)\s*\+\s*QR\s*(?:Bs\.|\$)\s*([0-9]+(?:\.[0-9]+)?)\]/i);
    if (!match) return null;
    const cash = Number(match[1]);
    const qr = Number(match[2]);
    if (!Number.isFinite(cash) || !Number.isFinite(qr)) return null;
    return { cash_amount: cash, qr_amount: qr };
}

/**
 * Construye datos verificables para impresión/reimpresión desde una venta histórica guardada.
 * No usa precios de catálogo, no usa el tipo de cambio actual y no inventa importes faltantes.
 */
export function buildHistoricalThermalTicketData(
    sale: any,
    items: any[],
    options?: { isReprint?: boolean }
): ThermalTicketData {
    const missingFields: string[] = [];

    const saleId = sale?.id !== undefined && sale?.id !== null && String(sale.id).trim() !== ''
        ? sale.id
        : null;
    if (saleId === null) {
        missingFields.push('número de ticket');
    }

    const rawDate = sale?.created_at ?? sale?.date ?? null;
    let validDate: string | Date | null = null;
    if (rawDate !== undefined && rawDate !== null && String(rawDate).trim() !== '') {
        const parsed = rawDate instanceof Date ? rawDate : new Date(rawDate);
        if (!isNaN(parsed.getTime())) {
            validDate = rawDate;
        }
    }
    if (!validDate) {
        missingFields.push('fecha de venta');
    }

    const cashier = typeof sale?.user_name === 'string' && sale.user_name.trim() !== ''
        ? sale.user_name.trim()
        : null;
    if (!cashier) {
        missingFields.push('vendedor');
    }

    const currency = normalizeCurrency(sale?.currency);
    if (currency === 'UNSPECIFIED') {
        missingFields.push('moneda');
    }

    let allItemsHavePrices = Array.isArray(items) && items.length > 0;
    const mappedItems: ThermalTicketItem[] = (items || []).map((it: any) => {
        const qtyNum = toFiniteNumber(it?.quantity);
        const qty = qtyNum !== null ? qtyNum : 0;
        const unitPrice = toFiniteNumber(it?.price);
        if (qtyNum === null || unitPrice === null) {
            allItemsHavePrices = false;
        }
        return {
            name: String(it?.product_name || it?.name || 'Producto'),
            quantity: qty,
            unitPrice,
            subtotal: qtyNum !== null && unitPrice !== null ? qty * unitPrice : null,
            sku: it?.sku || it?.product_sku || undefined,
        };
    });

    if (mappedItems.length === 0) {
        missingFields.push('detalle de ítems');
    } else if (!allItemsHavePrices) {
        missingFields.push('precio unitario histórico');
    }

    // Usar subtotal guardado si existe; si no, calcularlo solo desde los ítems históricos guardados (nunca total + descuento)
    const storedSubtotal = toFiniteNumber(sale?.subtotal);
    let subtotal: number | null = null;
    if (storedSubtotal !== null) {
        subtotal = storedSubtotal;
    } else if (allItemsHavePrices) {
        subtotal = mappedItems.reduce((sum, it) => sum + (it.subtotal ?? 0), 0);
    } else {
        missingFields.push('subtotal');
    }

    const discount = toFiniteNumber(sale?.discount);
    const total = toFiniteNumber(sale?.total);
    if (total === null) {
        missingFields.push('total');
    }

    const paymentMethod = typeof sale?.payment_method === 'string' && sale.payment_method.trim() !== ''
        ? sale.payment_method.trim()
        : null;
    if (!paymentMethod) {
        missingFields.push('método de pago');
    }

    let splitPayment: { cash_amount: number; qr_amount: number } | null = null;
    if (sale?.split_payment && typeof sale.split_payment === 'object') {
        const cashAmt = toFiniteNumber(sale.split_payment.cash_amount);
        const qrAmt = toFiniteNumber(sale.split_payment.qr_amount);
        if (cashAmt !== null && qrAmt !== null) {
            splitPayment = { cash_amount: cashAmt, qr_amount: qrAmt };
        }
    } else if (paymentMethod === 'Mixto') {
        splitPayment = parseSplitPaymentFromNotes(sale?.notes);
        if (!splitPayment) {
            missingFields.push('desglose de pago mixto');
        }
    }

    const cashReceived = toFiniteNumber(sale?.cash_received);
    const changeAmount = toFiniteNumber(sale?.change_amount);
    if ((paymentMethod === 'Efectivo' || paymentMethod === 'Mixto') && cashReceived === null) {
        missingFields.push('efectivo entregado / cambio');
    }

    const pointsRedeemed = toFiniteNumber(sale?.redeemed_points);

    return {
        saleId,
        date: validDate,
        cashier,
        clientName: sale?.client_name || null,
        clientPhone: sale?.client_phone || null,
        destination: sale?.destination || null,
        notes: sale?.notes || null,
        currency,
        items: mappedItems,
        subtotal,
        discount,
        pointsRedeemed,
        total,
        paymentMethod,
        splitPayment,
        cashReceived,
        changeAmount,
        isReprint: options?.isReprint ?? true,
        missingFields,
    };
}

export function buildThermalTicketHtml(
    data: ThermalTicketData,
    templateOverride?: Partial<ReceiptTemplate> | null
): string {
    const tpl: ReceiptTemplate = {
        ...DEFAULT_TEMPLATE,
        ...(templateOverride || {}),
    };

    const paperWidth = Number(tpl.ticketWidth || 80) <= 62 ? 58 : 80;
    const is58mm = paperWidth <= 62;
    const fontStack = getFontStack(tpl.fontFamily);
    const bodyPt = Math.max(7, Math.min(11, Number(tpl.fontSizeBody || (is58mm ? 8 : 8.5))));
    const headerPt = Math.max(11, Math.min(18, Number(tpl.fontSizeHeader || 13)));
    const currencyMode = normalizeCurrency(data.currency);
    const currLabel = currencyMode === 'USD' ? '$' : (currencyMode === 'BOB' ? 'Bs.' : '');
    const currCode = currencyMode === 'USD' ? 'USD' : (currencyMode === 'BOB' ? 'BOB' : 'Moneda no registrada');

    let formattedDate: string | null = null;
    if (data.date !== undefined && data.date !== null && String(data.date).trim() !== '') {
        const parsedDate = data.date instanceof Date ? data.date : new Date(data.date);
        if (!isNaN(parsedDate.getTime())) {
            formattedDate = parsedDate.toLocaleString();
        }
    }

    const safeSaleId = data.saleId !== undefined && data.saleId !== null && String(data.saleId).trim() !== ''
        ? String(data.saleId).trim()
        : null;

    const logoBlock = tpl.showLogo
        ? `
            ${tpl.logoImage ? `<div class="logo-img-wrap"><img src="${escapeHtml(tpl.logoImage)}" alt="Logo" class="logo-img" /></div>` : ''}
            ${tpl.logoText ? `<div class="logo-text">${formatMultilineHtml(tpl.logoText)}</div>` : ''}
        `
        : '';

    const headerTextBlock = tpl.headerText
        ? `<div class="header-sub">${formatMultilineHtml(tpl.headerText)}</div>`
        : '';

    const reprintBadge = data.isReprint
        ? `<div class="reprint-badge">COPIA / REIMPRESIÓN</div>`
        : '';

    const clientDisplay = data.clientName
        ? (data.clientPhone ? `${data.clientName} (${data.clientPhone})` : data.clientName)
        : '';

    const metaLines: string[] = [];
    metaLines.push(
        `<div class="meta-row meta-bold"><span class="meta-label">Ticket:</span> ${safeSaleId ? `#${escapeHtml(safeSaleId)}` : 'No disponible'}</div>`
    );
    if (tpl.showDate) {
        metaLines.push(
            `<div class="meta-row"><span class="meta-label">Fecha:</span> ${formattedDate ? escapeHtml(formattedDate) : 'Fecha no disponible'}</div>`
        );
    }
    if (tpl.showCashier) {
        const cashierText = data.cashier && String(data.cashier).trim() !== ''
            ? escapeHtml(String(data.cashier).trim())
            : 'No registrado';
        metaLines.push(`<div class="meta-row"><span class="meta-label">Atendió:</span> ${cashierText}</div>`);
    }
    if (tpl.showClientInfo && clientDisplay) {
        metaLines.push(`<div class="meta-row meta-bold"><span class="meta-label">Cliente:</span> ${escapeHtml(clientDisplay)}</div>`);
    }
    if (data.paymentMethod === 'Crédito' && data.destination) {
        metaLines.push(`<div class="meta-row meta-bold"><span class="meta-label">Destino:</span> ${escapeHtml(data.destination)}</div>`);
    }
    if (data.notes && data.notes.trim() !== '') {
        metaLines.push(
            `<div class="meta-notes"><span class="meta-bold">Notas:</span> ${formatMultilineHtml(data.notes.trim())}</div>`
        );
    }

    const itemsHtml = (data.items || []).length > 0
        ? (data.items || []).map((item) => {
            const qty = Number(item.quantity || 0);
            const unitPrice = toFiniteNumber(item.unitPrice);
            const sub = toFiniteNumber(item.subtotal) ?? (unitPrice !== null ? qty * unitPrice : null);
            const unitPriceText = unitPrice !== null ? formatMoney(unitPrice, currencyMode) : 'No registrado';
            const subText = sub !== null ? formatMoney(sub, currencyMode) : 'No reg.';

            if (is58mm) {
                const skuHtml = tpl.showItemSKU && item.sku
                    ? `<div class="item-sku">SKU: ${escapeHtml(item.sku)}</div>`
                    : '';
                return `
                    <div class="item-58">
                        <div class="item-name-58">${escapeHtml(item.name || 'Producto')}</div>
                        ${skuHtml}
                        <div class="item-row-58">
                            <span>${qty} × ${escapeHtml(unitPriceText)}</span>
                            <span class="item-sub">${escapeHtml(subText)}</span>
                        </div>
                    </div>
                `;
            }

            const detailParts = [`P.U.: ${escapeHtml(unitPriceText)}`];
            if (tpl.showItemSKU && item.sku) {
                detailParts.push(`SKU: ${escapeHtml(item.sku)}`);
            }

            return `
                <div class="item-80">
                    <div class="item-qty-80">${qty}x</div>
                    <div class="item-desc-80">
                        <div class="item-name-80">${escapeHtml(item.name || 'Producto')}</div>
                        <div class="item-unit-80">${detailParts.join(' • ')}</div>
                    </div>
                    <div class="item-sub-80">${escapeHtml(subText)}</div>
                </div>
            `;
        }).join('')
        : `<div class="meta-row">Detalle de ítems: No registrado</div>`;

    const subtotalVal = toFiniteNumber(data.subtotal);
    const discountVal = toFiniteNumber(data.discount);
    const pointsRedeemed = toFiniteNumber(data.pointsRedeemed);
    const pointsEarned = toFiniteNumber(data.pointsEarned);
    const totalVal = toFiniteNumber(data.total);

    const totalsRows: string[] = [
        `<div class="sum-row"><span>Subtotal:</span><span>${subtotalVal !== null ? escapeHtml(formatMoney(subtotalVal, currencyMode)) : 'No registrado'}</span></div>`
    ];

    if (discountVal !== null && discountVal > 0) {
        totalsRows.push(
            `<div class="sum-row sum-bold"><span>Desc:</span><span>-${escapeHtml(formatMoney(discountVal, currencyMode))}</span></div>`
        );
    }
    if (pointsRedeemed !== null && pointsRedeemed > 0) {
        totalsRows.push(
            `<div class="sum-row sum-bold"><span>Canje Puntos:</span><span>-${pointsRedeemed} pts</span></div>`
        );
    }
    if (pointsEarned !== null && pointsEarned > 0) {
        totalsRows.push(
            `<div class="sum-row"><span>Puntos Ganados hoy:</span><span class="sum-bold">+${pointsEarned} pts</span></div>`
        );
    }
    if (isFiniteNumber(data.pointsBalance)) {
        totalsRows.push(
            `<div class="sum-row small-row"><span>Saldo Total Puntos:</span><span>${Math.max(0, data.pointsBalance)} pts</span></div>`
        );
    }

    const totalFormatted = totalVal === null
        ? 'No registrado'
        : currencyMode === 'USD'
            ? `$ ${totalVal.toFixed(2)} USD`
            : currencyMode === 'BOB'
                ? `Bs. ${totalVal.toFixed(2)}`
                : totalVal.toFixed(2);

    const paymentRows: string[] = [];
    if (tpl.showPaymentMethod) {
        const method = data.paymentMethod && String(data.paymentMethod).trim() !== ''
            ? String(data.paymentMethod).trim()
            : null;

        paymentRows.push(
            `<div class="pay-row">Pago: ${method ? escapeHtml(method) : 'No registrado'} [${escapeHtml(currCode)}]</div>`
        );

        if (method === 'Mixto') {
            if (data.splitPayment) {
                paymentRows.push(
                    `<div class="sum-row small-row"><span>• Efectivo:</span><span>${escapeHtml(formatMoney(data.splitPayment.cash_amount, currencyMode))}</span></div>`,
                    `<div class="sum-row small-row"><span>• QR / Transf.:</span><span>${escapeHtml(formatMoney(data.splitPayment.qr_amount, currencyMode))}</span></div>`
                );
            } else {
                paymentRows.push(
                    `<div class="sum-row small-row"><span>• Desglose Mixto:</span><span>No registrado</span></div>`
                );
            }
        }

        if (method === 'Efectivo' || method === 'Mixto') {
            const cashReceived = toFiniteNumber(data.cashReceived);
            if (cashReceived !== null && cashReceived > 0) {
                const cashTarget = method === 'Mixto' && data.splitPayment
                    ? Number(data.splitPayment.cash_amount || 0)
                    : Number(totalVal ?? 0);
                const recordedChange = toFiniteNumber(data.changeAmount);
                const changeVal = recordedChange !== null
                    ? Math.max(0, recordedChange)
                    : (totalVal !== null || (method === 'Mixto' && data.splitPayment)
                        ? Math.max(0, cashReceived - cashTarget)
                        : null);

                paymentRows.push(
                    `<div class="sum-row"><span>Entregado (Efec.):</span><span>${escapeHtml(formatMoney(cashReceived, currencyMode))}</span></div>`,
                    `<div class="sum-row sum-bold"><span>Cambio:</span><span>${changeVal !== null ? escapeHtml(formatMoney(changeVal, currencyMode)) : 'No registrado'}</span></div>`
                );
            } else if (data.isReprint && cashReceived === null) {
                paymentRows.push(
                    `<div class="sum-row small-row"><span>Entregado / Cambio:</span><span>No registrado</span></div>`
                );
            }
        }
    }

    const missingNotice = data.missingFields && data.missingFields.length > 0
        ? `<div class="missing-notice">Datos históricos no registrados: ${escapeHtml(data.missingFields.join(', '))}</div>`
        : '';

    const footerBlock = tpl.footerText
        ? `<div class="footer-text">${formatMultilineHtml(tpl.footerText)}</div>`
        : '';

    const ticketIdFooter = `<div class="ticket-footer-id">${safeSaleId ? `Ticket #${escapeHtml(safeSaleId)}` : 'Ticket # No disponible'}</div>`;

    const headSubTitle = is58mm
        ? `TOTAL${currLabel ? ` (${currLabel})` : ''}`
        : `SUB${currLabel ? ` (${currLabel})` : ''}`;

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8" />
<title>${safeSaleId ? `Ticket #${escapeHtml(safeSaleId)}` : 'Ticket'}</title>
<style>
    @page {
        size: ${paperWidth}mm auto;
        margin: 0;
    }
    * {
        box-sizing: border-box;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
    }
    html, body {
        margin: 0;
        padding: 0;
        width: ${paperWidth}mm;
        background: #ffffff;
        color: #000000;
        font-family: ${fontStack};
        font-size: ${bodyPt}pt;
        line-height: 1.32;
        font-variant-numeric: tabular-nums;
    }
    .ticket {
        width: 100%;
        padding: ${is58mm ? '3mm 2.5mm 6mm' : '3.5mm 3.5mm 7mm'};
    }
    .logo-img-wrap {
        text-align: center;
        margin-bottom: 1.5mm;
    }
    .logo-img {
        width: 14mm;
        height: 14mm;
        object-fit: contain;
        display: inline-block;
    }
    .logo-text {
        text-align: center;
        font-weight: 800;
        font-size: ${headerPt}pt;
        line-height: 1.18;
        margin-bottom: 1mm;
        word-break: break-word;
    }
    .header-sub {
        text-align: center;
        font-size: ${Math.max(7, bodyPt - 0.5)}pt;
        line-height: 1.3;
        margin-bottom: 1.5mm;
        word-break: break-word;
    }
    .reprint-badge {
        text-align: center;
        font-size: ${Math.max(6.5, bodyPt - 1)}pt;
        font-weight: 800;
        letter-spacing: 0.08em;
        border: 1px dashed #000000;
        padding: 0.6mm 1.5mm;
        margin: 1mm auto 1.5mm;
        width: fit-content;
    }
    .divider {
        border-top: 1px solid #000000;
        margin: 1.8mm 0;
    }
    .divider-dashed {
        border-top: 1px dashed #000000;
        margin: 1.8mm 0;
    }
    .meta-wrap {
        margin-bottom: 1.5mm;
        font-size: ${bodyPt}pt;
    }
    .meta-row {
        margin-bottom: 0.6mm;
        word-break: break-word;
    }
    .meta-bold {
        font-weight: 700;
    }
    .meta-notes {
        margin-top: 0.8mm;
        word-break: break-word;
    }
    .table-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-weight: 800;
        font-size: ${bodyPt}pt;
        padding-bottom: 1mm;
        border-bottom: 1px solid #000000;
        margin-bottom: 1.4mm;
    }
    .item-58 {
        margin-bottom: 1.4mm;
    }
    .item-name-58 {
        font-weight: 700;
        word-break: break-word;
        overflow-wrap: anywhere;
    }
    .item-row-58 {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        padding-left: 1.5mm;
        font-size: ${Math.max(6.8, bodyPt - 0.5)}pt;
    }
    .item-80 {
        display: flex;
        align-items: flex-start;
        gap: 1.5mm;
        margin-bottom: 1.3mm;
    }
    .item-qty-80 {
        font-weight: 700;
        min-width: 7mm;
        flex-shrink: 0;
    }
    .item-desc-80 {
        flex: 1;
        min-width: 0;
        word-break: break-word;
        overflow-wrap: anywhere;
    }
    .item-name-80 {
        font-weight: 600;
    }
    .item-unit-80 {
        font-size: ${Math.max(6.8, bodyPt - 0.6)}pt;
        margin-top: 0.3mm;
    }
    .item-sub-80, .item-sub {
        font-weight: 700;
        text-align: right;
        white-space: nowrap;
        flex-shrink: 0;
    }
    .item-sku {
        font-size: ${Math.max(6.5, bodyPt - 1)}pt;
        opacity: 0.85;
    }
    .totals-wrap {
        margin-top: 1mm;
    }
    .sum-row {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 2mm;
        margin-bottom: 0.8mm;
    }
    .sum-bold {
        font-weight: 700;
    }
    .small-row {
        font-size: ${Math.max(6.8, bodyPt - 0.5)}pt;
    }
    .grand-total {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 2mm;
        border-top: 1.5px solid #000000;
        padding-top: 1.2mm;
        margin-top: 1mm;
        margin-bottom: 1.4mm;
        font-weight: 800;
        font-size: ${bodyPt + 1.5}pt;
    }
    .pay-wrap {
        margin-bottom: 1.2mm;
    }
    .pay-row {
        margin-bottom: 0.8mm;
        font-weight: 600;
    }
    .missing-notice {
        font-size: ${Math.max(6.3, bodyPt - 1)}pt;
        border-top: 1px dotted #000000;
        padding-top: 1mm;
        margin-top: 1mm;
        word-break: break-word;
    }
    .footer-text {
        text-align: center;
        font-size: ${bodyPt}pt;
        line-height: 1.35;
        margin-top: 1mm;
        margin-bottom: 1.5mm;
        word-break: break-word;
    }
    .ticket-footer-id {
        text-align: center;
        font-size: ${Math.max(7, bodyPt - 0.5)}pt;
        font-weight: 700;
        letter-spacing: 0.04em;
        margin-top: 1.5mm;
    }
    @media print {
        html, body {
            width: ${paperWidth}mm !important;
        }
    }
</style>
</head>
<body>
    <div class="ticket">
        ${logoBlock}
        ${headerTextBlock}
        ${reprintBadge}
        ${tpl.showHeaderDivider ? '<div class="divider"></div>' : ''}
        <div class="meta-wrap">
            ${metaLines.join('')}
        </div>
        <div class="table-head">
            <span>${is58mm ? 'PRODUCTO / CANTIDAD' : 'CANT &nbsp; PRODUCTO / P.U.'}</span>
            <span>${escapeHtml(headSubTitle)}</span>
        </div>
        <div class="items-wrap">
            ${itemsHtml}
        </div>
        <div class="divider"></div>
        <div class="totals-wrap">
            ${totalsRows.join('')}
        </div>
        <div class="grand-total">
            <span>TOTAL GENERAL:</span>
            <span>${escapeHtml(totalFormatted)}</span>
        </div>
        ${paymentRows.length > 0 ? `<div class="pay-wrap">${paymentRows.join('')}</div>` : ''}
        ${missingNotice}
        ${tpl.showFooterDivider ? '<div class="divider-dashed"></div>' : ''}
        ${footerBlock}
        ${ticketIdFooter}
    </div>
</body>
</html>`;
}

function waitForImages(doc: Document | null, maxWaitMs = 450): Promise<void> {
    if (!doc) return Promise.resolve();
    const imgs = Array.from(doc.querySelectorAll('img')).filter((img) => !img.complete);
    if (imgs.length === 0) return Promise.resolve();

    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
        };

        const timer = window.setTimeout(finish, maxWaitMs);
        let remaining = imgs.length;

        const onDone = () => {
            remaining -= 1;
            if (remaining <= 0) {
                window.clearTimeout(timer);
                finish();
            }
        };

        imgs.forEach((img) => {
            img.addEventListener('load', onDone, { once: true });
            img.addEventListener('error', onDone, { once: true });
        });
    });
}

export async function printThermalTicket(
    data: ThermalTicketData,
    templateOverride?: Partial<ReceiptTemplate> | null
): Promise<boolean> {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return false;
    }

    // Attempt direct ESC/POS thermal printing (Windows installed driver bridge, WebSerial, or WebUSB) if configured
    const directCfg = getDirectPrinterConfig();
    if (directCfg.mode !== 'browser_dialog') {
        try {
            const directRes = await tryDirectThermalPrint(data, templateOverride);
            if (directRes.ok) {
                return true;
            }
            if (!directCfg.fallbackToBrowser) {
                console.warn('Impresión directa falló y el respaldo del navegador está desactivado:', directRes.error);
                return false;
            }
            console.warn('Impresión directa no disponible; usando respaldo térmico del navegador:', directRes.error);
        } catch (err) {
            if (!directCfg.fallbackToBrowser) {
                return false;
            }
            console.warn('Excepción en impresión directa; usando respaldo térmico del navegador:', err);
        }
    }

    const html = buildThermalTicketHtml(data, templateOverride);

    return new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.tabIndex = -1;
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.style.opacity = '0';
        iframe.style.pointerEvents = 'none';

        let cleaned = false;
        let fallbackCleanupTimer: number | undefined;

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            if (fallbackCleanupTimer !== undefined) {
                window.clearTimeout(fallbackCleanupTimer);
            }
            if (iframe.parentNode) {
                iframe.parentNode.removeChild(iframe);
            }
        };

        const triggerPrint = async () => {
            try {
                const win = iframe.contentWindow;
                if (!win || typeof win.print !== 'function') {
                    cleanup();
                    resolve(false);
                    return;
                }

                await waitForImages(iframe.contentDocument);

                win.addEventListener('afterprint', cleanup, { once: true });
                fallbackCleanupTimer = window.setTimeout(cleanup, 60000);

                win.focus();
                win.print();
                resolve(true);
            } catch (err) {
                console.error('Error al abrir diálogo de impresión térmica:', err);
                cleanup();
                resolve(false);
            }
        };

        iframe.onload = () => {
            void triggerPrint();
        };

        iframe.srcdoc = html;
        document.body.appendChild(iframe);
    });
}
