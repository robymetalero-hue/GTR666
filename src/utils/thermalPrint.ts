import type { ReceiptTemplate } from '../types';

export interface ThermalTicketItem {
    name: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    sku?: string;
}

export interface ThermalTicketData {
    saleId?: number | string;
    date?: string | Date;
    cashier?: string;
    clientName?: string;
    clientPhone?: string;
    destination?: string;
    notes?: string;
    currency: 'BOB' | 'USD';
    items: ThermalTicketItem[];
    subtotal: number;
    discount?: number;
    pointsRedeemed?: number;
    pointsEarned?: number;
    pointsBalance?: number;
    total: number;
    paymentMethod?: string;
    splitPayment?: { cash_amount: number; qr_amount: number };
    cashReceived?: number;
    changeAmount?: number;
    isReprint?: boolean;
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

function formatMoney(amount: number, currency: 'BOB' | 'USD'): string {
    const sym = currency === 'USD' ? '$' : 'Bs.';
    return `${sym} ${Number(amount || 0).toFixed(2)}`;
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

function buildBarcodeSvg(seedId: string): string {
    const pattern = '101100110101110010110110110011101011110011010101';
    const totalWidth = 144;
    const step = totalWidth / pattern.length;
    const bars: string[] = [];

    for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '1') {
            const w = i % 3 === 0 ? 2.2 : 1.05;
            const x = (i * step).toFixed(2);
            bars.push(`<rect x="${x}" y="0" width="${w}" height="18" fill="#000000" />`);
        }
    }

    const safeCode = escapeHtml(`*GTR-${seedId}*`);
    return `
        <div class="barcode-wrap">
            <div class="barcode-caption">SCAN DE AUDITORIA DIGITAL GTR-POS</div>
            <svg class="barcode-svg" viewBox="0 0 ${totalWidth} 18" width="136" height="18" aria-hidden="true">
                ${bars.join('')}
            </svg>
            <div class="barcode-code">${safeCode}</div>
        </div>
    `;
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
    const currSym = data.currency === 'USD' ? '$' : 'Bs.';
    const currCode = data.currency === 'USD' ? 'USD' : 'BOB';

    const formattedDate = data.date
        ? new Date(data.date).toLocaleString()
        : new Date().toLocaleString();

    const safeSaleId = data.saleId !== undefined && data.saleId !== null && String(data.saleId).trim() !== ''
        ? String(data.saleId).trim()
        : String(Date.now()).slice(-7);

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
        ? `<div class="reprint-badge">COPIA • REIMPRESIÓN</div>`
        : '';

    const clientDisplay = data.clientName
        ? (data.clientPhone ? `${data.clientName} (${data.clientPhone})` : data.clientName)
        : '';

    const metaLines: string[] = [];
    if (data.saleId !== undefined && data.saleId !== null) {
        metaLines.push(`<div class="meta-row"><span class="meta-label">Ticket:</span> #${escapeHtml(safeSaleId)}</div>`);
    }
    if (tpl.showDate) {
        metaLines.push(`<div class="meta-row"><span class="meta-label">Fecha:</span> ${escapeHtml(formattedDate)}</div>`);
    }
    if (tpl.showCashier) {
        metaLines.push(`<div class="meta-row"><span class="meta-label">Atendió:</span> ${escapeHtml(data.cashier || 'Cajero')}</div>`);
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

    const itemsHtml = (data.items || []).map((item) => {
        const qty = Number(item.quantity || 0);
        const unitPrice = Number(item.unitPrice || 0);
        const sub = Number(item.subtotal || qty * unitPrice);
        const skuHtml = tpl.showItemSKU && item.sku
            ? `<div class="item-sku">SKU: ${escapeHtml(item.sku)}</div>`
            : '';

        if (is58mm) {
            return `
                <div class="item-58">
                    <div class="item-name-58">${escapeHtml(item.name || 'Producto')}</div>
                    ${skuHtml}
                    <div class="item-row-58">
                        <span>${qty} × ${escapeHtml(formatMoney(unitPrice, data.currency))}</span>
                        <span class="item-sub">${escapeHtml(formatMoney(sub, data.currency))}</span>
                    </div>
                </div>
            `;
        }

        return `
            <div class="item-80">
                <div class="item-qty-80">${qty}x</div>
                <div class="item-desc-80">
                    <div class="item-name-80">${escapeHtml(item.name || 'Producto')}</div>
                    ${skuHtml}
                </div>
                <div class="item-sub-80">${escapeHtml(formatMoney(sub, data.currency))}</div>
            </div>
        `;
    }).join('');

    const discountVal = Number(data.discount || 0);
    const pointsRedeemed = Number(data.pointsRedeemed || 0);
    const pointsEarned = Number(data.pointsEarned || 0);

    const totalsRows: string[] = [
        `<div class="sum-row"><span>Subtotal:</span><span>${escapeHtml(formatMoney(data.subtotal, data.currency))}</span></div>`
    ];

    if (discountVal > 0) {
        totalsRows.push(
            `<div class="sum-row sum-bold"><span>Desc:</span><span>-${escapeHtml(formatMoney(discountVal, data.currency))}</span></div>`
        );
    }
    if (pointsRedeemed > 0) {
        totalsRows.push(
            `<div class="sum-row sum-bold"><span>Canje Puntos:</span><span>-${pointsRedeemed} pts</span></div>`
        );
    }
    if (pointsEarned > 0) {
        totalsRows.push(
            `<div class="sum-row"><span>Puntos Ganados hoy:</span><span class="sum-bold">+${pointsEarned} pts</span></div>`
        );
    }
    if (typeof data.pointsBalance === 'number') {
        totalsRows.push(
            `<div class="sum-row small-row"><span>Saldo Total Puntos:</span><span>${Math.max(0, data.pointsBalance)} pts</span></div>`
        );
    }

    const totalFormatted = data.currency === 'USD'
        ? `$ ${Number(data.total || 0).toFixed(2)} USD`
        : `Bs. ${Number(data.total || 0).toFixed(2)}`;

    const paymentRows: string[] = [];
    if (tpl.showPaymentMethod) {
        const method = data.paymentMethod || 'Efectivo';
        paymentRows.push(
            `<div class="pay-row">Pago: ${escapeHtml(method)} [${currCode}]</div>`
        );

        if (method === 'Mixto' && data.splitPayment) {
            paymentRows.push(
                `<div class="sum-row small-row"><span>• Efectivo:</span><span>${currSym} ${Number(data.splitPayment.cash_amount || 0).toFixed(2)}</span></div>`,
                `<div class="sum-row small-row"><span>• QR / Transf.:</span><span>${currSym} ${Number(data.splitPayment.qr_amount || 0).toFixed(2)}</span></div>`
            );
        }

        if ((method === 'Efectivo' || method === 'Mixto') && typeof data.cashReceived === 'number' && data.cashReceived > 0) {
            const cashTarget = method === 'Mixto' && data.splitPayment
                ? Number(data.splitPayment.cash_amount || 0)
                : Number(data.total || 0);
            const changeVal = typeof data.changeAmount === 'number'
                ? Math.max(0, data.changeAmount)
                : Math.max(0, data.cashReceived - cashTarget);

            paymentRows.push(
                `<div class="sum-row"><span>Entregado (Efec.):</span><span>${escapeHtml(formatMoney(data.cashReceived, data.currency))}</span></div>`,
                `<div class="sum-row sum-bold"><span>Cambio:</span><span>${escapeHtml(formatMoney(changeVal, data.currency))}</span></div>`
            );
        }
    }

    const footerBlock = tpl.footerText
        ? `<div class="footer-text">${formatMultilineHtml(tpl.footerText)}</div>`
        : '';

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8" />
<title>Ticket #${escapeHtml(safeSaleId)}</title>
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
        margin-bottom: 1.2mm;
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
    }
    .item-name-80 {
        font-weight: 500;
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
    .footer-text {
        text-align: center;
        font-size: ${bodyPt}pt;
        line-height: 1.35;
        margin-top: 1mm;
        margin-bottom: 1.5mm;
        word-break: break-word;
    }
    .barcode-wrap {
        text-align: center;
        margin-top: 2mm;
    }
    .barcode-caption {
        font-size: 5.5pt;
        letter-spacing: 0.05em;
        margin-bottom: 0.8mm;
    }
    .barcode-svg {
        display: block;
        margin: 0 auto;
    }
    .barcode-code {
        font-size: 6.5pt;
        font-weight: 700;
        margin-top: 0.8mm;
        letter-spacing: 0.06em;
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
            <span>${is58mm ? 'PRODUCTO / CANTIDAD' : 'CANT &nbsp; PRODUCTO'}</span>
            <span>${is58mm ? `TOTAL (${currSym})` : `SUB (${currSym})`}</span>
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
        ${tpl.showFooterDivider ? '<div class="divider-dashed"></div>' : ''}
        ${footerBlock}
        ${buildBarcodeSvg(safeSaleId)}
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

export function printThermalTicket(
    data: ThermalTicketData,
    templateOverride?: Partial<ReceiptTemplate> | null
): Promise<boolean> {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return Promise.resolve(false);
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
                if (!win) {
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
                console.error('Error al enviar orden de impresión térmica:', err);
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
