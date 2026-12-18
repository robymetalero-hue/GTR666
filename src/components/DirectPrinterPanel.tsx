import React, { useState, useEffect, useCallback } from 'react';
import {
    Printer, Download, RefreshCw, CheckCircle2, AlertCircle, Usb,
    Play, ShieldCheck, Monitor, Terminal, Plug, Sparkles
} from 'lucide-react';
import {
    DirectPrinterConfig,
    DirectPrintMode,
    EscPosCodepage,
    WindowsBridgeHealth,
    getDirectPrinterConfig,
    saveDirectPrinterConfig,
    checkWindowsBridgeHealth,
    downloadWindowsBridgeBat,
    buildEscPosTestTicketBytes,
    printViaWindowsBridge,
    pairWebSerialPrinter,
    printViaWebSerial,
    pairWebUsbPrinter,
    printViaWebUsb,
} from '../utils/directPrinter';
import { printThermalTicket } from '../utils/thermalPrint';

interface DirectPrinterPanelProps {
    onNotify?: (message: string, type?: 'success' | 'error' | 'warn' | 'info') => void;
    onLog?: (text: string, type?: 'info' | 'success' | 'warn' | 'error') => void;
    paperWidth?: 58 | 80;
}

export const DirectPrinterPanel: React.FC<DirectPrinterPanelProps> = ({
    onNotify,
    onLog,
    paperWidth = 80,
}) => {
    const [config, setConfig] = useState<DirectPrinterConfig>(() => getDirectPrinterConfig());
    const [bridgeHealth, setBridgeHealth] = useState<WindowsBridgeHealth>({ online: false });
    const [checkingBridge, setCheckingBridge] = useState(false);
    const [testingPrint, setTestingPrint] = useState(false);

    const notify = (msg: string, type: 'success' | 'error' | 'warn' | 'info' = 'info') => {
        if (onNotify) onNotify(msg, type);
    };
    const log = (msg: string, type: 'info' | 'success' | 'warn' | 'error' = 'info') => {
        if (onLog) onLog(msg, type);
    };

    const updateConfig = useCallback((partial: Partial<DirectPrinterConfig>) => {
        const next = saveDirectPrinterConfig(partial);
        setConfig(next);
        return next;
    }, []);

    const detectWindowsPrinters = useCallback(async (silent = false) => {
        setCheckingBridge(true);
        if (!silent) log('Consultando impresoras instaladas en Windows vía GTR Print Bridge (127.0.0.1:18181)...', 'info');
        const health = await checkWindowsBridgeHealth(config.bridgeUrl);
        setBridgeHealth(health);
        setCheckingBridge(false);

        if (health.online) {
            const count = health.printers?.length || 0;
            if (!silent) {
                log(`✓ Puente GTR conectado. ${count} impresoras detectadas en Windows.`, 'success');
                notify(`✓ ${count} impresora(s) de Windows detectadas.`, 'success');
            }
            // Auto-select default or thermal-looking printer if none selected yet
            if (!config.windowsPrinterName && health.printers && health.printers.length > 0) {
                const thermalGuess = health.printers.find(p =>
                    /xp-|xprinter|pos-?58|pos-?80|thermal|termic|epson|tm-t|rongta|zjiang|3nstar|star|bixolon|generic.*text/i.test(p)
                );
                const chosen = thermalGuess || health.defaultPrinter || health.printers[0];
                if (chosen) {
                    updateConfig({ windowsPrinterName: chosen });
                }
            }
        } else if (!silent) {
            log(`⚠️ ${health.error || 'Puente local no detectado.'}`, 'warn');
            notify(health.error || 'Ejecuta GTR-Print-Bridge.bat en tu PC Windows primero.', 'warn');
        }
    }, [config.bridgeUrl, config.windowsPrinterName, updateConfig]);

    useEffect(() => {
        void detectWindowsPrinters(true);
    }, []);

    const handleModeChange = (mode: DirectPrintMode) => {
        updateConfig({ mode });
        log(`Modo de impresión directa POS actualizado a: ${mode}`, 'info');
        if (mode === 'windows_bridge') {
            void detectWindowsPrinters(false);
        }
    };

    const handleDownloadBridge = () => {
        downloadWindowsBridgeBat(18181);
        log('Archivo GTR-Print-Bridge.bat descargado. Ejecútalo en tu PC Windows y luego pulsa "Detectar Impresoras".', 'success');
        notify('✓ Descargado GTR-Print-Bridge.bat. Haz doble clic en ese archivo en Windows.', 'success');
    };

    const handlePairWebSerial = async () => {
        const res = await pairWebSerialPrinter(config.webSerialBaudRate);
        if (res.ok) {
            setConfig(getDirectPrinterConfig());
            log(`✓ Puerto Serial USB autorizado: ${res.label}`, 'success');
            notify(`✓ ${res.label} listo para impresión directa.`, 'success');
        } else {
            log(`⚠️ WebSerial: ${res.error}`, 'warn');
            notify(res.error || 'No se pudo autorizar el puerto serial.', 'warn');
        }
    };

    const handlePairWebUsb = async () => {
        const res = await pairWebUsbPrinter();
        if (res.ok) {
            setConfig(getDirectPrinterConfig());
            log(`✓ Impresora WebUSB enlazada: ${res.deviceName} (IF #${res.interfaceNumber}, EP Out #${res.endpointNumber})`, 'success');
            notify(`✓ Impresora USB vinculada: ${res.deviceName}`, 'success');
        } else {
            log(`⚠️ WebUSB: ${res.error}`, 'warn');
            notify(res.error || 'No se pudo vincular por WebUSB.', 'warn');
        }
    };

    const handleRealTestPrint = async () => {
        setTestingPrint(true);
        try {
            const label =
                config.mode === 'windows_bridge'
                    ? (config.windowsPrinterName || 'Impresora Windows')
                    : config.mode === 'webserial'
                        ? (config.webSerialLabel || 'Puerto Serial USB')
                        : config.mode === 'webusb'
                            ? (config.webUsbDeviceName || 'Impresora WebUSB')
                            : 'Impresora del Navegador';

            if (config.mode === 'browser_dialog') {
                await printThermalTicket({
                    saleId: 'TEST-OK',
                    date: new Date(),
                    cashier: 'Sistema GTR',
                    currency: 'BOB',
                    items: [{ name: 'Ticket de Prueba Térmica', quantity: 1, unitPrice: 10, subtotal: 10 }],
                    subtotal: 10,
                    total: 10,
                    paymentMethod: 'Efectivo',
                    cashReceived: 10,
                    changeAmount: 0,
                }, { ticketWidth: paperWidth });
                notify('✓ Diálogo de impresión térmica abierto.', 'success');
                return;
            }

            const safePaperWidth: 58 | 80 = paperWidth <= 62 ? 58 : 80;
            const bytes = buildEscPosTestTicketBytes(label, safePaperWidth, {
                codepage: config.codepage,
                autoCut: config.autoCut,
                openDrawer: config.openDrawer,
            });

            let result;
            if (config.mode === 'windows_bridge') {
                result = await printViaWindowsBridge(config.windowsPrinterName, bytes, config.bridgeUrl, 'GTR Test Directo');
            } else if (config.mode === 'webserial') {
                result = await printViaWebSerial(bytes, config.webSerialBaudRate);
            } else {
                result = await printViaWebUsb(bytes);
            }

            if (result.ok) {
                log(`✓ Ticket ESC/POS real enviado a "${result.printerName}" (${result.bytesSent} bytes).`, 'success');
                notify(`✓ Ticket enviado directamente a ${result.printerName}`, 'success');
            } else {
                log(`❌ Error en impresión directa: ${result.error}`, 'error');
                notify(`❌ ${result.error}`, 'error');
            }
        } finally {
            setTestingPrint(false);
        }
    };

    const modes: Array<{ id: DirectPrintMode; title: string; subtitle: string; icon: any; badge?: string }> = [
        {
            id: 'windows_bridge',
            title: 'Drivers de Windows',
            subtitle: 'Detecta impresoras ya instaladas',
            icon: Monitor,
            badge: 'Recomendado',
        },
        {
            id: 'webserial',
            title: 'USB Serial (COM)',
            subtitle: 'Directo sin instalar nada',
            icon: Plug,
        },
        {
            id: 'webusb',
            title: 'USB Directo',
            subtitle: 'WebUSB nativo Chrome',
            icon: Usb,
        },
        {
            id: 'browser_dialog',
            title: 'Navegador / Sistema',
            subtitle: 'Diálogo estándar o kiosk',
            icon: Printer,
        },
    ];

    return (
        <div className="bg-white dark:bg-[#0c111e] rounded-3xl border border-indigo-500/25 dark:border-indigo-500/20 p-4 sm:p-5 md:p-6 shadow-sm flex flex-col gap-4">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3.5 border-b border-slate-100 dark:border-slate-850/60">
                <div className="flex items-start gap-3">
                    <div className="w-10 h-10 rounded-2xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 flex items-center justify-center shrink-0">
                        <Printer size={19} />
                    </div>
                    <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                            <h2 className="text-xs sm:text-sm font-black uppercase tracking-wider text-slate-850 dark:text-white">
                                Impresión Térmica Directa en POS (Real)
                            </h2>
                            <span className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-lg border ${
                                config.mode === 'windows_bridge' && bridgeHealth.online && config.windowsPrinterName
                                    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25'
                                    : config.mode === 'browser_dialog'
                                        ? 'bg-slate-100 dark:bg-slate-850 text-slate-500 border-slate-200 dark:border-slate-800'
                                        : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25'
                            }`}>
                                {config.mode === 'windows_bridge'
                                    ? (bridgeHealth.online
                                        ? (config.windowsPrinterName ? `Activa: ${config.windowsPrinterName}` : 'Puente Conectado')
                                        : 'Puente Windows Inactivo')
                                    : config.mode === 'webserial'
                                        ? (config.webSerialLabel || 'Serial sin vincular')
                                        : config.mode === 'webusb'
                                            ? (config.webUsbDeviceName || 'WebUSB sin vincular')
                                            : 'Modo Navegador'}
                            </span>
                        </div>
                        <p className="text-[10.5px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">
                            Conectado directamente al cobro del POS y reimpresiones. Si la impresora directa no responde, respalda automáticamente al navegador sin bloquear ventas.
                        </p>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={handleRealTestPrint}
                    disabled={testingPrint}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 active:scale-95 disabled:opacity-60 text-white font-black text-[10px] uppercase tracking-wider rounded-xl shadow-sm transition flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                >
                    {testingPrint ? <RefreshCw size={12} className="animate-spin" /> : <Play size={12} />}
                    <span>Imprimir Ticket de Prueba</span>
                </button>
            </div>

            {/* Mode selector */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                {modes.map((m) => {
                    const Icon = m.icon;
                    const active = config.mode === m.id;
                    return (
                        <button
                            key={m.id}
                            type="button"
                            onClick={() => handleModeChange(m.id)}
                            className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col gap-1.5 ${
                                active
                                    ? 'bg-indigo-50/80 dark:bg-indigo-950/30 border-indigo-500 ring-1 ring-indigo-500/25 shadow-xs'
                                    : 'bg-slate-50/70 dark:bg-[#070a10]/60 border-slate-200/70 dark:border-slate-850 hover:border-indigo-400/50'
                            }`}
                        >
                            <div className="flex items-center justify-between gap-1">
                                <Icon size={15} className={active ? 'text-indigo-600 dark:text-indigo-400' : 'text-slate-400'} />
                                {m.badge && (
                                    <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded bg-indigo-600 text-white">
                                        {m.badge}
                                    </span>
                                )}
                            </div>
                            <span className={`text-[11px] font-black leading-tight ${active ? 'text-indigo-700 dark:text-indigo-300' : 'text-slate-750 dark:text-slate-200'}`}>
                                {m.title}
                            </span>
                            <span className="text-[9.5px] text-slate-500 dark:text-slate-400 leading-snug">
                                {m.subtitle}
                            </span>
                        </button>
                    );
                })}
            </div>

            {/* Mode-specific configuration */}
            {config.mode === 'windows_bridge' && (
                <div className="bg-slate-50/80 dark:bg-black/20 border border-slate-200/70 dark:border-slate-850 rounded-2xl p-4 flex flex-col gap-3.5">
                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                            {bridgeHealth.online ? (
                                <CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
                            ) : (
                                <AlertCircle size={16} className="text-amber-500 shrink-0" />
                            )}
                            <span className="text-xs font-extrabold text-slate-800 dark:text-slate-100">
                                {bridgeHealth.online
                                    ? `Puente local Windows conectado (${bridgeHealth.printers?.length || 0} impresoras encontradas)`
                                    : 'Puente local Windows no detectado en esta PC'}
                            </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={handleDownloadBridge}
                                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-black text-[10px] uppercase tracking-wider rounded-xl flex items-center gap-1.5 cursor-pointer transition shadow-xs"
                            >
                                <Download size={12} />
                                <span>Descargar GTR-Print-Bridge.bat</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => void detectWindowsPrinters(false)}
                                disabled={checkingBridge}
                                className="px-3 py-1.5 bg-white dark:bg-[#0c111e] hover:bg-slate-100 dark:hover:bg-slate-850 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800 font-black text-[10px] uppercase tracking-wider rounded-xl flex items-center gap-1.5 cursor-pointer transition"
                            >
                                <RefreshCw size={12} className={checkingBridge ? 'animate-spin text-indigo-500' : ''} />
                                <span>Detectar Impresoras</span>
                            </button>
                        </div>
                    </div>

                    {/* Real Windows installed printer selector */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="flex flex-col gap-1">
                            <label className="text-[9px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                Impresora instalada en Windows (Driver oficial)
                            </label>
                            {bridgeHealth.online && bridgeHealth.printers && bridgeHealth.printers.length > 0 ? (
                                <select
                                    value={config.windowsPrinterName}
                                    onChange={(e) => {
                                        updateConfig({ windowsPrinterName: e.target.value });
                                        log(`Impresora Windows seleccionada para POS: ${e.target.value}`, 'success');
                                    }}
                                    className="p-2.5 bg-white dark:bg-[#0c111e] border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-800 dark:text-white focus:outline-none focus:border-indigo-500"
                                >
                                    <option value="">-- Selecciona tu impresora térmica --</option>
                                    {bridgeHealth.printers.map((pr) => (
                                        <option key={pr} value={pr}>
                                            {pr}{pr === bridgeHealth.defaultPrinter ? ' (Predeterminada)' : ''}
                                        </option>
                                    ))}
                                </select>
                            ) : (
                                <input
                                    type="text"
                                    value={config.windowsPrinterName}
                                    onChange={(e) => updateConfig({ windowsPrinterName: e.target.value })}
                                    placeholder="Ej: XP-80C, POS-58, EPSON TM-T20..."
                                    className="p-2.5 bg-white dark:bg-[#0c111e] border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-800 dark:text-white focus:outline-none focus:border-indigo-500"
                                />
                            )}
                        </div>

                        <div className="flex flex-col gap-1">
                            <label className="text-[9px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                Codificación de Acentos / Ñ (ESC/POS)
                            </label>
                            <select
                                value={config.codepage}
                                onChange={(e) => updateConfig({ codepage: e.target.value as EscPosCodepage })}
                                className="p-2.5 bg-white dark:bg-[#0c111e] border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-800 dark:text-white focus:outline-none focus:border-indigo-500"
                            >
                                <option value="PC850">PC850 (Español estándar — Xprinter / Epson / Rongta)</option>
                                <option value="CP1252">CP1252 (Windows Latino)</option>
                                <option value="ASCII">ASCII puro (Sin tildes — máxima compatibilidad)</option>
                            </select>
                        </div>
                    </div>

                    {/* 3-step setup guide */}
                    <div className="bg-white dark:bg-[#0c111e]/80 border border-slate-200/70 dark:border-slate-850 rounded-xl p-3 text-[10.5px] text-slate-600 dark:text-slate-400 space-y-1">
                        <p className="font-black text-indigo-600 dark:text-indigo-400 uppercase text-[9.5px] flex items-center gap-1.5">
                            <Terminal size={12} />
                            Cómo activarlo en 30 segundos (usa los drivers que ya tienes instalados):
                        </p>
                        <p>1. Pulsa <strong>Descargar GTR-Print-Bridge.bat</strong> y haz doble clic sobre el archivo en tu computadora Windows (no requiere instalar programas ni permisos de administrador).</p>
                        <p>2. Vuelve aquí, pulsa <strong>Detectar Impresoras</strong> y elige tu impresora térmica de la lista real de Windows.</p>
                        <p>3. ¡Listo! Cada vez que cobres en el POS, el ticket saldrá directo por tu impresora sin ventanas de confirmación. <em>Tip: para que inicie solo al prender la PC, copia un acceso directo de ese archivo en <code>Win + R</code> → <code>shell:startup</code>.</em></p>
                    </div>
                </div>
            )}

            {config.mode === 'webserial' && (
                <div className="bg-slate-50/80 dark:bg-black/20 border border-slate-200/70 dark:border-slate-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-1">
                        <p className="text-xs font-extrabold text-slate-800 dark:text-white">
                            Conexión Directa por Puerto Serial USB (COM / CH340 / CP2102)
                        </p>
                        <p className="text-[10.5px] text-slate-500 dark:text-slate-400">
                            {config.webSerialLabel
                                ? `Puerto vinculado: ${config.webSerialLabel} a ${config.webSerialBaudRate} bps.`
                                : 'Ideal si tu impresora aparece como puerto COM en Windows/Linux sin cambiar drivers.'}
                        </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <select
                            value={config.webSerialBaudRate}
                            onChange={(e) => updateConfig({ webSerialBaudRate: Number(e.target.value) || 9600 })}
                            className="p-2 bg-white dark:bg-[#0c111e] border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono font-bold dark:text-white"
                        >
                            <option value={9600}>9600 bps</option>
                            <option value={19200}>19200 bps</option>
                            <option value={38400}>38400 bps</option>
                            <option value={115200}>115200 bps</option>
                        </select>
                        <button
                            type="button"
                            onClick={handlePairWebSerial}
                            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-black text-[10px] uppercase tracking-wider rounded-xl cursor-pointer transition"
                        >
                            Elegir Puerto COM
                        </button>
                    </div>
                </div>
            )}

            {config.mode === 'webusb' && (
                <div className="bg-slate-50/80 dark:bg-black/20 border border-slate-200/70 dark:border-slate-850 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-1">
                        <p className="text-xs font-extrabold text-slate-800 dark:text-white">
                            Conexión Directa WebUSB (Auto-detección de Endpoint Bulk OUT)
                        </p>
                        <p className="text-[10.5px] text-slate-500 dark:text-slate-400">
                            {config.webUsbDeviceName
                                ? `Vinculada: ${config.webUsbDeviceName} (Interfaz #${config.webUsbInterface ?? 0}, Endpoint #${config.webUsbEndpointOut ?? 1}).`
                                : 'Requiere abrir la app en pestaña directa de Chrome/Edge (Android OTG / Linux / Windows con WinUSB). Si ya usas driver normal en Windows, elige "Drivers de Windows".'}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={handlePairWebUsb}
                        className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-black text-[10px] uppercase tracking-wider rounded-xl cursor-pointer transition shrink-0"
                    >
                        Vincular Impresora USB
                    </button>
                </div>
            )}

            {config.mode === 'browser_dialog' && (
                <div className="bg-slate-50/80 dark:bg-black/20 border border-slate-200/70 dark:border-slate-850 rounded-2xl p-4 text-[10.5px] text-slate-600 dark:text-slate-400 space-y-1.5">
                    <p className="font-extrabold text-slate-800 dark:text-white text-xs flex items-center gap-1.5">
                        <Sparkles size={13} className="text-indigo-500" />
                        Impresión Térmica del Navegador (58 mm / 80 mm) — Sin instalar nada
                    </p>
                    <p>
                        Usa tu impresora ya instalada en Windows/Mac mediante el sistema de impresión nativo. Si deseas eliminar la ventana de confirmación sin usar el puente local, abre Chrome con el parámetro <code>--kiosk-printing</code> en el acceso directo y deja tu impresora térmica como predeterminada en Windows.
                    </p>
                </div>
            )}

            {/* Shared hardware options */}
            <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-slate-100 dark:border-slate-850/60">
                <label className="flex items-center gap-2 text-[11px] font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                        type="checkbox"
                        checked={config.autoCut}
                        onChange={(e) => updateConfig({ autoCut: e.target.checked })}
                        className="w-4 h-4 accent-indigo-600 rounded cursor-pointer"
                    />
                    <span>Corte automático de papel</span>
                </label>

                <label className="flex items-center gap-2 text-[11px] font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                        type="checkbox"
                        checked={config.openDrawer}
                        onChange={(e) => updateConfig({ openDrawer: e.target.checked })}
                        className="w-4 h-4 accent-indigo-600 rounded cursor-pointer"
                    />
                    <span>Abrir cajón de dinero (RJ11)</span>
                </label>

                <label className="flex items-center gap-2 text-[11px] font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                        type="checkbox"
                        checked={config.fallbackToBrowser}
                        onChange={(e) => updateConfig({ fallbackToBrowser: e.target.checked })}
                        className="w-4 h-4 accent-indigo-600 rounded cursor-pointer"
                    />
                    <span className="flex items-center gap-1">
                        <ShieldCheck size={13} className="text-emerald-500" />
                        Respaldo automático al navegador si falla
                    </span>
                </label>
            </div>
        </div>
    );
};

export default DirectPrinterPanel;
