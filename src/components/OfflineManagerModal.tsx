import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { hardRefreshApp } from '../utils/appRefresh';
import {
    Wifi,
    WifiOff,
    RefreshCw,
    Database,
    X,
    ShieldCheck,
    Server,
    CheckCircle2,
    AlertTriangle,
    Cloud
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';

interface OfflineManagerModalProps {
    isOpen: boolean;
    onClose: () => void;
}

interface HealthSnapshot {
    status: string;
    environment?: string;
    database?: string;
    cloudConnected?: boolean;
    authAuthenticated?: boolean;
    quotaExceeded?: boolean;
    lastCloudLatencyMs?: number | null;
    lastCloudCommitAt?: string | null;
    lastCloudError?: string | null;
    timestamp?: string;
}

export const OfflineManagerModal: React.FC<OfflineManagerModalProps> = ({ isOpen, onClose }) => {
    const {
        user,
        isOffline,
        setIsOffline,
        isSyncing,
        triggerOnlineSync,
        networkLatency,
        showNotification,
        syncError
    } = useApp();

    const isAdmin = Boolean(
        user?.role === 'admin' ||
        user?.role === 'propietario' ||
        user?.role === 'administrador' ||
        user?.username?.toLowerCase() === 'admin' ||
        user?.username?.toLowerCase() === 'roby'
    );

    const [activeTab, setActiveTab] = useState<'cloud_status' | 'backup'>('cloud_status');
    const [health, setHealth] = useState<HealthSnapshot | null>(null);
    const [pingStatus, setPingStatus] = useState<string | null>(null);
    const [isPinging, setIsPinging] = useState(false);

    const handleManualPing = async (silent = false) => {
        setIsPinging(true);
        if (!silent) setPingStatus(null);
        const startTime = performance.now();
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);
            const res = await fetch(`/api/health?_t=${Date.now()}`, {
                method: 'GET',
                signal: controller.signal,
                cache: 'no-store'
            });
            clearTimeout(timeoutId);
            const duration = Math.round(performance.now() - startTime);
            const data: HealthSnapshot | null = await res.json().catch(() => null);
            if (res.ok && data) {
                setHealth(data);
                const cloudOk = data.cloudConnected !== false;
                setIsOffline(!cloudOk);
                if (cloudOk) {
                    setPingStatus(`✓ En Línea · Servidor y Cloud Firestore OK (${duration} ms)`);
                    if (!silent) showNotification?.(`✓ Servidor y Cloud Firestore operativos en ${duration} ms`, 'success');
                } else {
                    const reason = data.lastCloudError || (data.quotaExceeded ? 'Cuota de Firestore excedida' : 'Cloud Firestore desconectado');
                    setPingStatus(`⚠️ Servidor local OK, pero Cloud Firestore está desconectado: ${reason}`);
                    if (!silent) showNotification?.(`Cloud Firestore desconectado: ${reason}`, 'error');
                }
            } else {
                setIsOffline(true);
                setPingStatus(`❌ El servidor respondió con estado HTTP ${res.status}`);
            }
        } catch (e: any) {
            setIsOffline(true);
            setPingStatus('❌ Sin conexión con el servidor o Cloud Firestore. Modo offline deshabilitado.');
            if (!silent) showNotification?.('Sin conexión activa con el servidor o la nube.', 'error');
        } finally {
            setIsPinging(false);
        }
    };

    useEffect(() => {
        if (isOpen) {
            handleManualPing(true);
        }
    }, [isOpen]);

    const handleSyncNow = async () => {
        try {
            await triggerOnlineSync();
            await handleManualPing(true);
            showNotification?.('✓ Catálogo y estado sincronizados en vivo desde Cloud Firestore.', 'success');
        } catch (err) {
            console.error('Manual cloud sync failed:', err);
        }
    };

    if (!isOpen) return null;

    const isCloudConnected = !isOffline && (health?.cloudConnected !== false);

    return (
        <AnimatePresence>
            <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4 md:p-6 bg-black/60 backdrop-blur-xs">
                <motion.div
                    initial={{ opacity: 0, scale: 0.96, y: 10 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.96, y: 10 }}
                    transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                    id="offline-manager-modal-container"
                    className="relative w-full h-[100dvh] sm:h-[85vh] sm:max-h-[85vh] sm:max-w-3xl flex flex-col bg-white dark:bg-[#0c111e] sm:rounded-2xl border-0 sm:border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
                >
                    {/* Header */}
                    <div className="flex items-center justify-between px-3 sm:px-6 py-3 border-b border-slate-100 dark:border-slate-800/80 bg-slate-50/90 dark:bg-[#080d1a] shrink-0">
                        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                            <div className={`w-9 h-9 sm:w-10 sm:h-10 rounded-xl flex items-center justify-center shrink-0 ${
                                !isCloudConnected
                                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                                    : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            }`}>
                                {!isCloudConnected ? <WifiOff size={18} className="animate-pulse" /> : <Wifi size={18} />}
                            </div>
                            <div className="min-w-0">
                                <h2 className="text-xs sm:text-base font-black text-slate-900 dark:text-white leading-tight truncate">
                                    Monitor En Línea y Nube Firestore
                                </h2>
                                <p className="text-[10px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
                                    Operación 100% En Línea • Transacciones Atómicas Todo o Nada
                                </p>
                            </div>
                        </div>

                        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                            <button
                                type="button"
                                onClick={() => {
                                    if (window.confirm("¿Limpiar caché del navegador y recargar la última versión desde el servidor?")) {
                                        hardRefreshApp();
                                    }
                                }}
                                className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl text-[11px] sm:text-xs font-black uppercase tracking-wider bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition-all cursor-pointer shadow-xs"
                                title="Limpia la memoria del navegador/PWA y descarga el catálogo en vivo"
                            >
                                <RefreshCw size={13} />
                                <span className="hidden sm:inline">Purgar Caché</span>
                                <span className="sm:hidden">Caché</span>
                            </button>

                            <button
                                type="button"
                                onClick={handleSyncNow}
                                disabled={isSyncing || !isCloudConnected}
                                className={`flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 sm:py-2 rounded-xl text-[11px] sm:text-xs font-black uppercase tracking-wider transition-all cursor-pointer shadow-xs ${
                                    !isCloudConnected
                                        ? 'bg-slate-100 dark:bg-slate-800/60 text-slate-400 cursor-not-allowed border border-slate-200 dark:border-slate-700'
                                        : 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                }`}
                                title={!isCloudConnected ? "Se requiere conexión activa a Cloud Firestore" : "Actualizar datos en vivo desde Cloud Firestore"}
                            >
                                <RefreshCw size={13} className={isSyncing ? "animate-spin" : ""} />
                                <span className="hidden sm:inline">{isSyncing ? "Sincronizando..." : "Sincronizar Nube"}</span>
                                <span className="sm:hidden">{isSyncing ? "Sinc..." : "Nube"}</span>
                            </button>

                            <button
                                type="button"
                                onClick={onClose}
                                className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                                title="Cerrar ventana"
                            >
                                <X size={20} />
                            </button>
                        </div>
                    </div>

                    {/* Top KPI Strip */}
                    <div className="grid grid-cols-3 gap-2.5 p-3 sm:px-6 bg-slate-50/60 dark:bg-black/20 text-xs shrink-0 border-b border-slate-100 dark:border-slate-800/80">
                        <div
                            onClick={() => handleManualPing(false)}
                            className="flex flex-col justify-between p-2.5 rounded-xl bg-white dark:bg-[#070b13] border border-slate-200/80 dark:border-slate-800 hover:border-indigo-400 transition cursor-pointer shadow-2xs"
                        >
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Conexión Nube</span>
                                <span className={`w-2 h-2 rounded-full ${isCloudConnected ? 'bg-emerald-500' : 'bg-rose-500 animate-pulse'}`} />
                            </div>
                            <span className={`font-extrabold text-xs mt-1 truncate ${isCloudConnected ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                {isCloudConnected ? 'En Línea OK' : 'Desconectado'}
                            </span>
                            <span className="text-[10px] text-slate-400 mt-1 truncate">
                                {networkLatency !== null && isCloudConnected ? `Ping: ${networkLatency} ms` : 'Toca para verificar'}
                            </span>
                        </div>

                        <div className="flex flex-col justify-between p-2.5 rounded-xl bg-white dark:bg-[#070b13] border border-slate-200/80 dark:border-slate-800 shadow-2xs">
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Firestore</span>
                                <Cloud size={12} className={isCloudConnected ? "text-emerald-500" : "text-rose-500"} />
                            </div>
                            <span className="font-extrabold text-xs text-slate-800 dark:text-white mt-1 truncate">
                                {health?.lastCloudLatencyMs != null ? `${health.lastCloudLatencyMs} ms commit` : (isCloudConnected ? 'Autenticado' : 'Sin enlace')}
                            </span>
                            <span className="text-[10px] text-slate-400 mt-1 truncate">
                                {health?.environment === 'sandbox' ? 'Entorno Sandbox' : 'Base Producción'}
                            </span>
                        </div>

                        <div className="flex flex-col justify-between p-2.5 rounded-xl bg-white dark:bg-[#070b13] border border-slate-200/80 dark:border-slate-800 shadow-2xs">
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Modo Operativo</span>
                                <ShieldCheck size={12} className="text-indigo-500" />
                            </div>
                            <span className="font-extrabold text-xs text-indigo-600 dark:text-indigo-400 mt-1 truncate">
                                Atómico 100% En Línea
                            </span>
                            <span className="text-[10px] text-slate-400 mt-1 truncate">
                                0 colas diferidas / 0 desfases
                            </span>
                        </div>
                    </div>

                    {/* Tabs */}
                    <div className="flex items-center gap-2 px-3 sm:px-6 py-2 bg-white dark:bg-[#0c111e] border-b border-slate-200/90 dark:border-slate-800 shrink-0">
                        <button
                            type="button"
                            onClick={() => setActiveTab('cloud_status')}
                            className={`py-1.5 sm:py-2 px-3 text-xs font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer flex items-center gap-1.5 ${
                                activeTab === 'cloud_status'
                                    ? 'bg-indigo-600 text-white shadow-xs'
                                    : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                            }`}
                        >
                            <Server size={13} />
                            <span>Estado y Diagnóstico en Línea</span>
                        </button>

                        <button
                            type="button"
                            onClick={() => setActiveTab('backup')}
                            className={`py-1.5 sm:py-2 px-3 text-xs font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer flex items-center gap-1.5 ${
                                activeTab === 'backup'
                                    ? 'bg-indigo-600 text-white shadow-xs'
                                    : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                            }`}
                        >
                            <Database size={13} />
                            <span>Respaldo y Caché</span>
                        </button>
                    </div>

                    {/* Content */}
                    <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
                        {activeTab === 'cloud_status' && (
                            <div className="flex flex-col gap-4">
                                <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 flex flex-col gap-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex items-center gap-2">
                                            {isCloudConnected ? (
                                                <CheckCircle2 size={16} className="text-emerald-500" />
                                            ) : (
                                                <AlertTriangle size={16} className="text-rose-500" />
                                            )}
                                            <span className="text-xs font-black text-slate-800 dark:text-slate-200">
                                                Prueba de Conectividad en Tiempo Real (Servidor + Cloud Firestore)
                                            </span>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => handleManualPing(false)}
                                            disabled={isPinging}
                                            className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold transition cursor-pointer flex items-center gap-1.5"
                                        >
                                            <RefreshCw size={12} className={isPinging ? "animate-spin" : ""} />
                                            <span>Probar Conexión Nube</span>
                                        </button>
                                    </div>

                                    {pingStatus && (
                                        <div className="p-3 rounded-lg bg-slate-100 dark:bg-black/40 border border-slate-200 dark:border-slate-800 font-mono text-xs text-slate-700 dark:text-slate-300">
                                            {pingStatus}
                                        </div>
                                    )}

                                    {(syncError || health?.lastCloudError) && !isCloudConnected && (
                                        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                                            <strong>Detalle de error nube:</strong> {health?.lastCloudError || syncError}
                                        </div>
                                    )}
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                    <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
                                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Navegador y Red</span>
                                        <span className="font-bold text-slate-800 dark:text-slate-200">
                                            {navigator.onLine ? "Online (Interfaz de red activa)" : "Offline (Sin acceso a internet)"}
                                        </span>
                                        <span className="text-[10px] font-mono text-slate-400 mt-1 truncate">
                                            Base activa: {health?.database || 'gtr_pos.db'}
                                        </span>
                                    </div>

                                    <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 flex flex-col gap-1">
                                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Última Confirmación Cloud</span>
                                        <span className="font-bold text-emerald-600 dark:text-emerald-400 truncate">
                                            {health?.lastCloudCommitAt ? new Date(health.lastCloudCommitAt).toLocaleString() : 'Activa en esta sesión'}
                                        </span>
                                        <span className="text-[10px] text-slate-400 mt-1">
                                            Modo atómico síncrono: si falla la nube, se revierte localmente.
                                        </span>
                                    </div>
                                </div>

                                <div className="p-4 rounded-xl bg-emerald-50/50 dark:bg-emerald-950/15 border border-emerald-200/70 dark:border-emerald-900/40 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                                    <p className="font-black text-emerald-800 dark:text-emerald-300 mb-1.5 flex items-center gap-1.5">
                                        <ShieldCheck size={15} />
                                        Blindaje Transaccional 100% En Línea Activo
                                    </p>
                                    <ul className="list-disc pl-5 flex flex-col gap-1 text-[11.5px]">
                                        <li>Todas las ventas, ingresos de stock, conteos físicos, pedidos y ajustes de caja requieren conexión confirmada con <strong>Cloud Firestore</strong>.</li>
                                        <li>El ticket, sus ítems, el descuento de stock, el kárdex y la auditoría se confirman en un solo lote atómico indivisible. Si la nube rechaza la operación, el inventario local no sufre ningún cambio.</li>
                                        <li>Las colas offline diferidas permanecen deshabilitadas para garantizar 0 sobrescrituras y 0 registros atrasados.</li>
                                    </ul>
                                </div>
                            </div>
                        )}

                        {activeTab === 'backup' && (
                            <div className="flex flex-col gap-4">
                                <div className="p-4 sm:p-5 rounded-2xl bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200/60 dark:border-emerald-900/40 flex flex-col gap-3">
                                    <div className="flex items-start gap-3">
                                        <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                                            <Database size={20} />
                                        </div>
                                        <div>
                                            <h4 className="text-sm font-black text-slate-900 dark:text-white">
                                                Respaldo Integral de Producción
                                            </h4>
                                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
                                                Descarga una copia completa y verificada (con firma criptográfica <strong>SHA-256</strong>) de la base de datos de producción: ventas, productos, kárdex, cajas, clientes y cuentas por cobrar.
                                            </p>
                                        </div>
                                    </div>

                                    <div className="pt-2 flex flex-wrap items-center gap-2.5">
                                        <a
                                            href="/api/backup/export-verified"
                                            download
                                            onClick={() => showNotification?.("Generando y descargando respaldo JSON verificado (SHA-256)...", "success")}
                                            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black uppercase tracking-wider flex items-center gap-2 transition cursor-pointer shadow-md shadow-emerald-600/10"
                                        >
                                            <ShieldCheck size={14} />
                                            <span>Respaldo Verificado (.JSON SHA-256)</span>
                                        </a>
                                        {isAdmin && (
                                            <a
                                                href="/api/backup/download"
                                                download
                                                onClick={() => showNotification?.("Descargando base de datos SQLite completa (.db)...", "success")}
                                                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-black uppercase tracking-wider flex items-center gap-2 transition cursor-pointer shadow-md"
                                            >
                                                <Database size={14} />
                                                <span>Base SQLite Completa (.DB)</span>
                                            </a>
                                        )}
                                    </div>
                                </div>

                                <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                    <div className="flex flex-col gap-0.5">
                                        <span className="text-xs font-black text-slate-800 dark:text-slate-200">
                                            Recarga Limpia de Caché del Dispositivo
                                        </span>
                                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                            Limpia cachés temporales del navegador y recarga la última versión publicada desde el servidor.
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (window.confirm("¿Forzar limpieza de caché y recarga completa?")) {
                                                hardRefreshApp();
                                            }
                                        }}
                                        className="px-3.5 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition cursor-pointer shrink-0"
                                    >
                                        <RefreshCw size={13} />
                                        <span>Limpiar Caché del Navegador</span>
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Footer */}
                    <div className="flex items-center justify-between px-4 sm:px-6 py-3 border-t border-slate-100 dark:border-slate-800/80 bg-slate-50/80 dark:bg-[#080d1a] shrink-0">
                        <span className="text-[11px] sm:text-xs text-slate-400 font-medium truncate">
                            GTR POS • Operación 100% En Línea y Atómica con Cloud Firestore
                        </span>

                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold transition cursor-pointer"
                        >
                            Cerrar
                        </button>
                    </div>
                </motion.div>
            </div>
        </AnimatePresence>
    );
};

export default OfflineManagerModal;
