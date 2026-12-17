import { safeDispatchEvent } from "./utils/events";
import React, { useState, useEffect, useLayoutEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { AppProvider, useAppContext } from './context/AppContext';
import { hasPermission, isMainAdmin, isAdminUser, canAccessForensicAudit } from './utils/permissions';
import { ErrorBoundary } from './components/ErrorBoundary';
import { startAutoBackupScheduler } from "./utils/driveBackupScheduler";
import { hardRefreshApp, saveHotUpdateSnapshot } from "./utils/appRefresh";
import { CLIENT_VERSION, compareClientWithServerVersion, validateVersionOnLogin, fetchCurrentServerVersion, acknowledgeServerVersion } from "./utils/versionCheck";
export { CLIENT_VERSION };
import { 
    initLocalForageCache, 
    getCachedUserProfile, 
    setCachedUserProfile, 
    getCachedMinimalProducts, 
    setCachedMinimalProducts 
} from './utils/localForageCache';
import PhysicalCountManager from './components/PhysicalCountManager';
import AudioVoice from './components/AudioVoice';
import OfflineStatusHUD from './components/OfflineStatusHUD';
import OfflineManagerModal from './components/OfflineManagerModal';
import PWAInstallModal from './components/PWAInstallModal';
import { SupervisorUnlockModal } from './components/SupervisorUnlockModal';
import { Menu, X, Home, ShoppingCart, Clock, Receipt, PackageSearch, 
    Folder, ClipboardCheck, Undo2, LayoutDashboard, TrendingUp, 
    Users, Smartphone, LogOut, Sun, Moon, Sparkles, ArrowLeftRight, User, Settings, Landmark, Activity, History, Loader2, Store, Cpu, Download, RefreshCw, Check, Zap, ShieldCheck, Maximize, Minimize, KeyRound, AlertTriangle,
    ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen
} from 'lucide-react';

const lazyWithRetries = (componentImport: () => Promise<any>) =>
  React.lazy(async () => {
    const pageHasAlreadyBeenForceRefreshed = JSON.parse(
      window.sessionStorage.getItem('page-has-been-force-refreshed') || 'false'
    );
    try {
      const component = await componentImport();
      window.sessionStorage.setItem('page-has-been-force-refreshed', 'false');
      return component;
    } catch (error) {
      if (!pageHasAlreadyBeenForceRefreshed) {
        window.sessionStorage.setItem('page-has-been-force-refreshed', 'true');
        window.location.reload();
      }
      throw error;
    }
  });

// Eagerly import primary entry views (LoginScreen & POS) so initial load renders on the very first frame (0ms extra chunk waterfall)
import POS from './views/POS';
import LoginScreen from './views/LoginScreen';

// Code Splitting with React.lazy for secondary administrative/analytical views
const Dashboard = lazyWithRetries(() => import('./views/Dashboard'));
const Inventory = lazyWithRetries(() => import('./views/Inventory'));
const PermissionsConsole = lazyWithRetries(() => import('./views/PermissionsConsole'));
const ConfiguracionesView = lazyWithRetries(() => import('./views/ConfiguracionesView'));
const CajasView = lazyWithRetries(() => import('./views/CajasView'));
const CuentasPorCobrarView = lazyWithRetries(() => import('./views/CuentasPorCobrarView'));
const DiagnosticoView = lazyWithRetries(() => import('./views/DiagnosticoView'));
const AuditoriaView = lazyWithRetries(() => import('./views/AuditoriaView'));
const AuditoriaForenseView = lazyWithRetries(() => import('./views/AuditoriaForenseView'));
const HardwareConfigView = lazyWithRetries(() => import('./views/HardwareConfigView'));

// Named exports from ExtraViews loaded dynamically
const InicioView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.InicioView })));
const HistorialVentasView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.HistorialVentasView })));
const VentasPendientesView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.VentasPendientesView })));
const DepartamentosView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.DepartamentosView })));
const DevolucionesView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.DevolucionesView })));
const AnalisisView = lazyWithRetries(() => import('./views/ExtraViews').then(m => ({ default: m.AnalisisView })));

// Elegant and professional loader fallback for dynamic components
const LoadingViewFallback = () => (
    <div className="flex flex-col items-center justify-center w-full h-full min-h-[350px] p-8 text-center bg-slate-50/30 dark:bg-black/5 backdrop-blur-sm rounded-3xl animate-fadeIn">
        <div className="relative flex items-center justify-center mb-4">
            <div className="w-12 h-12 border-4 border-indigo-500/10 border-t-indigo-600 dark:border-indigo-400/10 dark:border-t-indigo-400 rounded-full animate-spin"></div>
            <Sparkles className="absolute text-indigo-500 dark:text-indigo-400 animate-pulse" size={16} />
        </div>
        <h3 className="font-sans font-black text-xs text-slate-700 dark:text-slate-300 uppercase tracking-widest">
            Cargando Módulo
        </h3>
        <p className="font-mono text-[9px] text-slate-400 mt-1 uppercase tracking-wider">
            Preparando interfaz...
        </p>
    </div>
);

// Animated nav bar dynamic icons with custom physical micro-movements
interface AnimatedMenuIconProps {
    Icon: any;
    targetView: string;
    isActive: boolean;
}

const AnimatedMenuIcon = ({ Icon, targetView, isActive }: AnimatedMenuIconProps) => {
    if (!isActive) {
        return (
            <div className="transition-transform duration-150 ease-out flex items-center justify-center shrink-0 group-hover:scale-110">
                <Icon size={16} />
            </div>
        );
    }

    let animate: any = { scale: [1, 1.09, 1] };
    let transition: any = { duration: 2.2, repeat: Infinity, ease: [0.45, 0, 0.55, 1] };

    if (targetView === 'inicio') {
        animate = { y: [0, -2, 0], scale: [1, 1.08, 1] };
    } else if (targetView === 'pos') {
        animate = { rotate: [0, -6, 4, 0], scale: [1, 1.09, 1] };
    } else if (targetView === 'ventas_pendientes') {
        animate = { rotate: [0, -10, 10, 0] };
    } else if (targetView === 'historial_ventas') {
        animate = { y: [0, -2, 0] };
    } else if (targetView === 'cuentas_por_cobrar') {
        animate = { y: [0, -1.5, 0], scale: [1, 1.07, 1] };
    } else if (targetView === 'configuraciones') {
        animate = { rotate: [0, 90, 180] };
        transition = { duration: 6, repeat: Infinity, ease: "easeInOut" };
    }

    return (
        <motion.div
            initial={{ scale: 0.9 }}
            animate={animate}
            transition={transition}
            className="transition-colors duration-200 flex items-center justify-center shrink-0"
        >
            <Icon size={16} />
        </motion.div>
    );
};

function AppLayout() {
    const { 
        darkMode, setDarkMode, user, setUser, view, setView, isOffline, setIsOffline, isSyncing, triggerOnlineSync,
        isAutonomousTesting, setIsAutonomousTesting, autonomousStep, setAutonomousStep, autonomousLogs, setAutonomousLogs,
        products, pwaPrompt, installPWA, isPwaInstalled, isInitializing, kioskMode, theme, setTheme, syncError,
        isOfflineModalOpen, setIsOfflineModalOpen, isPwaInstallModalOpen, setIsPwaInstallModalOpen,
        hasPwaUpdate, isUpdatingPwa, pwaUpdateStepMessage, pwaVersionInfo, checkForPwaUpdates, applyPwaUpdate, handlePwaPrimaryAction,
        isSupervisorUnlocked, setIsSupervisorUnlocked, supervisorInfo, setSupervisorInfo, relockKiosk, isFullscreen, toggleFullscreen, showNotification,
        inventoryLock, isKioskLocked, requestSupervisorAuth, cart, tabs, activeTabId, clientName, clientPhone, discount, discountType, paymentMethod, pendingSalesCount, pendingActionsCount,
        fetchProducts, fetchClients, fetchExchangeRate
    } = useAppContext();
    
    const isRgb = theme === 'rgb';
    const [isSupervisorModalOpen, setIsSupervisorModalOpen] = useState(false);
    const [supervisorPendingAction, setSupervisorPendingAction] = useState<{ label: string; callback: () => void } | null>(null);

    useEffect(() => {
        const handleSupervisorAuthReq = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail) {
                setSupervisorPendingAction({ label: detail.actionLabel, callback: detail.onAuthorized });
                setIsSupervisorModalOpen(true);
            }
        };
        window.addEventListener('gtr-request-supervisor-auth', handleSupervisorAuthReq);
        return () => window.removeEventListener('gtr-request-supervisor-auth', handleSupervisorAuthReq);
    }, []);

    const handleSafeLogout = async () => {
        if (pendingSalesCount > 0 || pendingActionsCount > 0) {
            setGlobalNotification({
                message: `⚠️ Hay ${pendingSalesCount + pendingActionsCount} operación(es) offline sin sincronizar. Sincroniza antes de salir para evitar pérdida de datos.`,
                type: 'error'
            });
            setIsOfflineModalOpen(true);
            return;
        }
        if (cart && cart.length > 0) {
            const confirmCart = window.confirm("⚠️ Tienes productos en el carrito activo. Si cierras sesión ahora, el carrito quedará en espera. ¿Deseas continuar?");
            if (!confirmCart) return;
        }
        if (isKioskLocked) {
            requestSupervisorAuth("Cerrar sesión de la terminal Kiosco", () => {
                setView('inicio');
                setUser(null);
            });
            return;
        }
        const confirmClose = window.confirm("¿Seguro que deseas salir del terminal de caja fiscal?");
        if (confirmClose) {
            setView('inicio');
            await setUser(null);
        }
    };
    const lowStockCount = products ? products.filter(p => !p.stock_hidden && p.stock_alarm !== null && p.stock_alarm !== undefined && p.stock <= p.stock_alarm).length : 0;
    const [localWorkers, setLocalWorkers] = useState<any[]>([]);
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
        try {
            return localStorage.getItem('gtr_sidebar_collapsed') === 'true';
        } catch {
            return false;
        }
    });

    const toggleSidebar = () => {
        setSidebarCollapsed(prev => {
            const next = !prev;
            try { localStorage.setItem('gtr_sidebar_collapsed', String(next)); } catch {}
            return next;
        });
    };
    const [showDevicesModal, setShowDevicesModal] = useState(false);
    const [deviceLatencies, setDeviceLatencies] = useState<{ [key: string]: number }>({
        balanza: 14,
        impresora: 22,
        server: 35,
    });
    const [pingingDevices, setPingingDevices] = useState(false);
    const [globalNotification, setGlobalNotification] = useState<{message: string; type: "success"|"error"|"warn"} | null>(null);

    const isSandboxEnv = typeof window !== 'undefined' && localStorage.getItem('gtr_sandbox_mode') === 'true';
    const [cloningSandbox, setCloningSandbox] = useState(false);
    const handleCloneSandbox = async () => {
        if (!window.confirm("⚠️ ¿Deseas actualizar el Sandbox con los datos reales de Producción?\n\nEsto recargará los productos, configuraciones y usuarios desde producción hacia 'gtr_pos_sandbox.db' para que puedas hacer pruebas realistas sin tocar producción.")) {
            return;
        }
        setCloningSandbox(true);
        try {
            const res = await fetch('/api/sandbox/clone-production', { method: 'POST' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Error al clonar base de datos');
            setGlobalNotification({ message: data.message || 'Sandbox actualizado con éxito', type: 'success' });
            setTimeout(() => { window.location.reload(); }, 1200);
        } catch (err: any) {
            setGlobalNotification({ message: err.message, type: 'error' });
        } finally {
            setCloningSandbox(false);
        }
    };

    const canAccessPendingSales =
        hasPermission(user, 'create_pending_sales') ||
        hasPermission(user, 'edit_pending_sales') ||
        hasPermission(user, 'complete_pending_sales') ||
        hasPermission(user, 'view_pending_sales');
    const canAccessCredits = !isKioskLocked && hasPermission(user, 'manage_credits');

    useLayoutEffect(() => {
        const allowedKioskViews = ['pos', 'cajas', 'historial_ventas', 'conteo_fisico'];
        if (canAccessPendingSales) {
            allowedKioskViews.push('cuentas_por_cobrar', 'ventas_pendientes');
        }
        if (isKioskLocked && !allowedKioskViews.includes(view)) {
            setView('pos');
        }
    }, [isKioskLocked, view, setView, canAccessPendingSales]);
    useEffect(() => {
        if (user) {
            startAutoBackupScheduler("23:55", (msg, type) => {
                setGlobalNotification({ message: msg, type });
                setTimeout(() => setGlobalNotification(null), 7000);
            });
        }
    }, [user]);

    // localForage persistence cache layer for user profile only (products are 100% live from server)
    useEffect(() => {
        initLocalForageCache();
    }, []);

    useEffect(() => {
        if (user && (user.role as string) !== 'none' && user.username !== 'none') {
            setCachedUserProfile(user);
        }
    }, [user]);

    useEffect(() => {
        let timer: any = null;
        const handleTriggerNotification = (e: any) => {
            const { message, type } = e.detail || {};
            if (message) {
                if (timer) clearTimeout(timer);
                setGlobalNotification({ message, type: type === 'info' ? 'warn' : type || 'success' });
                timer = setTimeout(() => {
                    setGlobalNotification(null);
                }, 5000);
            }
        };
        window.addEventListener('triggerNotification', handleTriggerNotification as any);
        return () => {
            window.removeEventListener('triggerNotification', handleTriggerNotification as any);
            if (timer) clearTimeout(timer);
        };
    }, []);

    const runDevicePingTest = async () => {
        setPingingDevices(true);
        const start = performance.now();
        try {
            await fetch('/api/app-version', { method: 'HEAD', cache: 'no-store' });
            const serverLatency = Math.round(performance.now() - start);
            const baseLocal = Math.max(2, Math.floor(serverLatency * 0.35));
            setDeviceLatencies({
                balanza: Math.max(1, baseLocal + Math.floor(Math.random() * 4 - 2)),
                impresora: Math.max(3, Math.round(baseLocal * 1.5) + Math.floor(Math.random() * 6 - 3)),
                server: serverLatency,
            });
        } catch (e) {
            const mockBase = Math.floor(Math.random() * 15) + 8;
            setDeviceLatencies({
                balanza: Math.max(1, Math.round(mockBase * 0.4)),
                impresora: Math.max(3, Math.round(mockBase * 0.7)),
                server: mockBase,
            });
        } finally {
            setPingingDevices(false);
        }
    };

    useEffect(() => {
        if (!showDevicesModal) return;
        runDevicePingTest();
        const interval = setInterval(() => {
            setDeviceLatencies(prev => {
                const fluctuate = (val: number, min = 1, max = 150) => {
                    const diff = Math.floor(Math.random() * 5) - 2;
                    return Math.min(max, Math.max(min, val + diff));
                };
                return {
                    balanza: fluctuate(prev.balanza, 1, 20),
                    impresora: fluctuate(prev.impresora, 3, 35),
                    server: fluctuate(prev.server, 15, 120),
                };
            });
        }, 3000);
        return () => clearInterval(interval);
    }, [showDevicesModal]);

    // App live update push settings - AI Studio-style non-blocking Hot-Swap update bar
    const [updateAvailable, setUpdateAvailable] = useState(false);
    const [showUpdateWarning, setShowUpdateWarning] = useState(false);
    const [serverVersion, setServerVersion] = useState("");
    const [serverBuildTime, setServerBuildTime] = useState<number | undefined>(undefined);
    const [releaseNotes, setReleaseNotes] = useState("");
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [updateCountdown, setUpdateCountdown] = useState<number | null>(null);

    // Confirm Hot-Swap restoration after reload
    useEffect(() => {
        try {
            const rawRestored = localStorage.getItem('gtr_hot_update_restored');
            if (rawRestored) {
                localStorage.removeItem('gtr_hot_update_restored');
                const parsed = JSON.parse(rawRestored);
                const verLabel = parsed?.version || CLIENT_VERSION;
                const msg = parsed?.hadActiveCart
                    ? `✓ Actualizado a v${verLabel}: Tu carrito activo, pestañas y sesión se restauraron intactos.`
                    : `✓ Terminal actualizada a la versión v${verLabel} con caché optimizado.`;
                setTimeout(() => {
                    setGlobalNotification({ message: msg, type: 'success' });
                    setTimeout(() => setGlobalNotification(null), 5500);
                }, 400);
            }
        } catch {}
    }, []);

    const shouldTriggerAutoReload = (): boolean => {
        try {
            if (sessionStorage.getItem('pos_checkout_in_progress') === 'true') {
                return false;
            }
            const now = Date.now();
            const lastReloadStr = localStorage.getItem('last_auto_version_reload');
            const countStr = localStorage.getItem('auto_version_reload_count');
            const lastReload = lastReloadStr ? parseInt(lastReloadStr, 10) : 0;
            const count = countStr ? parseInt(countStr, 10) : 0;

            // If an auto-reload occurred in the last 45 seconds, prevent looping
            if (lastReload && (now - lastReload) < 45000) {
                console.warn(`[PWA Update] Auto-recarga en período de enfriamiento (${Math.round((now - lastReload) / 1000)}s atrás). Mostrando barra superior compacta.`);
                return false;
            }

            // If 2 or more consecutive auto-reloads occurred within 3 minutes, pause auto-reloads to protect user
            if (lastReload && (now - lastReload) < 180000 && count >= 2) {
                console.warn("[PWA Update] Múltiples recargas recientes registradas. Disponible en barra superior.");
                return false;
            }

            const newCount = (now - lastReload) < 180000 ? count + 1 : 1;
            localStorage.setItem('last_auto_version_reload', String(now));
            localStorage.setItem('auto_version_reload_count', String(newCount));
            return true;
        } catch {
            return false;
        }
    };

    const handleForceUpdate = async (targetVer?: string, targetBuildTime?: number) => {
        if (isRefreshing) return;
        setIsRefreshing(true);
        (window as any).__pwaIsHandlingRefresh = true;
        sessionStorage.removeItem('pending_app_reload');
        const resolvedVer = (typeof targetVer === 'string' && targetVer) ? targetVer : (serverVersion || CLIENT_VERSION);
        const resolvedBuild = targetBuildTime || serverBuildTime;

        // Snapshot live cart, tabs, client, discount, paymentMethod, and view before refreshing
        saveHotUpdateSnapshot({
            cart,
            tabs,
            activeTabId,
            clientName,
            clientPhone,
            discount,
            discountType,
            paymentMethod,
            view,
            targetVersion: resolvedVer
        });

        acknowledgeServerVersion(resolvedVer, resolvedBuild);
        if ('serviceWorker' in navigator) {
            try {
                const reg = (window as any).__pwaServiceWorkerReg || await navigator.serviceWorker.getRegistration();
                if (reg?.waiting) {
                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                }
                navigator.serviceWorker.controller?.postMessage({ type: 'SKIP_WAITING' });
                navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_CACHES' });
            } catch (_) {}
        }
        await hardRefreshApp();
    };

    // Automatic Hot-Swap countdown when update is detected
    useEffect(() => {
        if (!showUpdateWarning || updateCountdown === null || isRefreshing) return;
        if (updateCountdown <= 0) {
            handleForceUpdate(serverVersion, serverBuildTime);
            return;
        }
        const timer = setTimeout(() => {
            setUpdateCountdown(prev => (prev !== null ? prev - 1 : null));
        }, 1000);
        return () => clearTimeout(timer);
    }, [showUpdateWarning, updateCountdown, isRefreshing, serverVersion, serverBuildTime]);

    const checkAppVersion = async () => {
        try {
            const serverInfo = await fetchCurrentServerVersion();
            if (serverInfo && serverInfo.version) {
                const comparison = compareClientWithServerVersion(serverInfo.version, CLIENT_VERSION, serverInfo.buildTime);
                if (comparison.isOutdated) {
                    setUpdateAvailable(true);
                    setServerVersion(comparison.serverVersion);
                    setServerBuildTime(serverInfo.buildTime);
                    setReleaseNotes(serverInfo.releaseNotes || "");
                    setShowUpdateWarning(true);

                    // Trigger brief 3s Hot-Swap countdown only on actual semver upgrades
                    if (comparison.clientVersion !== comparison.serverVersion && shouldTriggerAutoReload()) {
                        console.log(`[PWA Update] Nueva versión detectada (${comparison.clientVersion} -> ${comparison.serverVersion}). Iniciando actualización Hot-Swap...`);
                        setUpdateCountdown(3);
                    }
                } else {
                    setUpdateAvailable(false);
                    setShowUpdateWarning(false);
                    setUpdateCountdown(null);
                    try {
                        localStorage.removeItem('auto_version_reload_count');
                    } catch {}
                }
            }
        } catch (err) {
            console.warn("Error checking app version:", err);
        }
    };

    useEffect(() => {
        const handlePushUpdate = async (e: any) => {
            const data = e.detail;
            if (data && data.version) {
                const comparison = compareClientWithServerVersion(data.version, CLIENT_VERSION, data.buildTime);
                if (comparison.isOutdated) {
                    setUpdateAvailable(true);
                    setServerVersion(comparison.serverVersion);
                    setServerBuildTime(data.buildTime);
                    setReleaseNotes(data.release_notes || "");
                    setShowUpdateWarning(true);

                    if (comparison.clientVersion !== comparison.serverVersion && shouldTriggerAutoReload()) {
                        setUpdateCountdown(3);
                    }
                }
            }
        };
        window.addEventListener('app-update-pushed', handlePushUpdate);

        const handlePwaUpdate = async (e: any) => {
            console.log("[PWA Event] Evento de actualización PWA recibido:", e?.type);
            const reg = e?.detail?.registration || (window as any).__pwaServiceWorkerReg;
            if (reg?.waiting) {
                reg.waiting.postMessage({ type: 'SKIP_WAITING' });
            }
            const targetVer = e?.detail?.version || serverVersion || CLIENT_VERSION;
            setServerVersion(targetVer);
            setUpdateAvailable(true);
            setShowUpdateWarning(true);
            if (shouldTriggerAutoReload()) {
                setUpdateCountdown(3);
            }
        };
        window.addEventListener('pwa-update-available', handlePwaUpdate);
        window.addEventListener('app-update-available', handlePwaUpdate);

        // Check version on natural visibility change (e.g. returning to app on Android)
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible' && navigator.onLine) {
                checkAppVersion();
            }
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);
        
        // Active version check on mount and every 60 seconds
        checkAppVersion();
        const updateInterval = setInterval(checkAppVersion, 60000);

        return () => {
            window.removeEventListener('app-update-pushed', handlePushUpdate);
            window.removeEventListener('pwa-update-available', handlePwaUpdate);
            window.removeEventListener('app-update-available', handlePwaUpdate);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            clearInterval(updateInterval);
        };
    }, []);

    const loadWorkers = async () => {
        if (!user || (user.role as string) === 'none' || user.username === 'none') {
            return;
        }
        try {
            const res = await fetch('/api/users');
            if (res.ok) {
                const data = await res.json();
                setLocalWorkers(data);
            }
        } catch {}
    };

    useEffect(() => {
        if (user && (user.role as string) !== 'none' && user.username !== 'none') {
            loadWorkers();
        }
        if (view === 'diagnostico' && !isAdminUser(user)) {
            setView('pos');
        }
        if (view === 'auditoria_forense' && !canAccessForensicAudit(user)) {
            setView('pos');
        }
    }, [view, user]);

    const isUpdateGateActive = Boolean(updateAvailable || showUpdateWarning || hasPwaUpdate);
    const [dismissedUpdateBanner, setDismissedUpdateBanner] = useState(false);
    const isOfflineGateActive = Boolean(isOffline);
    const [retryingConnection, setRetryingConnection] = useState(false);

    const handleRetryOnlineConnection = async () => {
        setRetryingConnection(true);
        try {
            const pingOnce = async (timeoutMs: number) => {
                const controller = new AbortController();
                const tId = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    const r = await fetch(`/api/health?_t=${Date.now()}`, {
                        cache: 'no-store',
                        signal: controller.signal
                    });
                    clearTimeout(tId);
                    if (!r.ok) return false;
                    const data = await r.json().catch(() => null);
                    return !data || data.cloudConnected !== false;
                } catch (e) {
                    clearTimeout(tId);
                    return false;
                }
            };

            // First fast attempt (2.5s), plus immediate fallback if mobile socket was stale after sleep
            let ok = await pingOnce(2500);
            if (!ok) {
                ok = await pingOnce(3500);
            }

            if (ok) {
                // Immediately dismiss the blocking modal (<300ms) so the user can operate right away
                setIsOffline(false);
                setRetryingConnection(false);

                // Refresh version, products, exchange rate, and clients (if logged in) non-blockingly in the background
                checkAppVersion().catch(() => {});
                fetchProducts(undefined, true).catch(() => {});
                fetchExchangeRate().catch(() => {});
                if (user && (user.role as string) !== 'none' && user.username !== 'none') {
                    fetchClients().catch(() => {});
                }
                return;
            }
        } catch (err) {
            console.warn("Connection check failed:", err);
        } finally {
            setRetryingConnection(false);
        }
    };

    const mandatoryGatesOverlay = (
        <>
            {/* NON-BLOCKING HOT-SWAP UPDATE BAR (Never blocks POS checkout or screen interaction) */}
            {isUpdateGateActive && !dismissedUpdateBanner && (
                <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[80] max-w-md w-[calc(100%-1.5rem)] bg-slate-900/95 backdrop-blur-md border border-indigo-500/40 rounded-2xl px-4 py-2.5 shadow-2xl text-white flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <RefreshCw size={16} className={isRefreshing ? "animate-spin text-indigo-300 shrink-0" : "text-indigo-400 shrink-0"} />
                        <div className="min-w-0">
                            <span className="block text-[10px] font-black uppercase tracking-wider text-indigo-300 truncate">
                                Actualización Disponible · v{serverVersion || pwaVersionInfo.latestVersion || CLIENT_VERSION}
                            </span>
                            <span className="block text-[11px] text-slate-300 truncate">
                                {releaseNotes || "Nueva compilación lista para aplicar sin perder tu carrito."}
                            </span>
                        </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            disabled={isRefreshing}
                            onClick={() => handleForceUpdate(serverVersion || pwaVersionInfo.latestVersion, serverBuildTime)}
                            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-[10px] font-black uppercase tracking-wider transition cursor-pointer disabled:opacity-60"
                        >
                            {isRefreshing ? "Actualizando..." : "Actualizar"}
                        </button>
                        <button
                            type="button"
                            onClick={() => setDismissedUpdateBanner(true)}
                            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-white/10 transition cursor-pointer"
                            title="Posponer aviso"
                        >
                            <X size={14} />
                        </button>
                    </div>
                </div>
            )}

            {/* FULL-SCREEN MANDATORY ONLINE CONNECTION GATE (Blocks app when offline to prevent stale cache conflicts while preserving active cart) */}
            {isOfflineGateActive && (
                <div className="fixed inset-0 z-[9998] bg-slate-950/95 backdrop-blur-xl flex items-center justify-center p-4 select-none">
                    <div className="max-w-md w-full bg-slate-900 border border-rose-500/40 rounded-3xl p-6 sm:p-8 shadow-2xl text-white flex flex-col items-center text-center gap-5">
                        <div className="w-16 h-16 rounded-2xl bg-rose-600/20 border border-rose-500/40 flex items-center justify-center text-rose-400 shadow-lg">
                            <AlertTriangle size={32} className="animate-bounce" />
                        </div>
                        <div className="space-y-2">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[11px] font-black uppercase tracking-widest bg-rose-500/20 text-rose-300 border border-rose-500/30 font-mono">
                                Conexión en Vivo Requerida
                            </span>
                            <h2 className="text-xl sm:text-2xl font-black tracking-tight text-white">
                                Sin Conexión con el Servidor Principal
                            </h2>
                            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                                <strong>GTR POS opera exclusivamente 100% en línea</strong> contra la Base de Datos Principal para evitar registros duplicados o desajustes de stock por cachés antiguos. Conecte el dispositivo a internet para continuar.
                            </p>
                        </div>

                        {cart && cart.length > 0 && (
                            <div className="w-full rounded-2xl bg-emerald-950/60 border border-emerald-500/40 px-4 py-3 text-left flex items-start gap-3">
                                <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0 mt-0.5">
                                    <ShoppingCart size={16} />
                                </div>
                                <div className="space-y-0.5">
                                    <p className="text-xs font-black uppercase tracking-wider text-emerald-300">
                                        Carrito Protegido ({cart.length} {cart.length === 1 ? 'ítem' : 'ítems'} / {cart.reduce((acc, it) => acc + Number(it?.cartQuantity || (it as any)?.quantity || 1), 0)} unid.)
                                    </p>
                                    <p className="text-[11px] text-emerald-100/90 leading-snug">
                                        Tus productos en preparación siguen intactos en pantalla. En cuanto vuelva la señal podrás cobrar sin volver a registrarlos.
                                    </p>
                                </div>
                            </div>
                        )}

                        <button
                            type="button"
                            disabled={retryingConnection}
                            onClick={handleRetryOnlineConnection}
                            className="w-full py-3.5 px-5 bg-rose-600 hover:bg-rose-500 active:scale-98 text-white rounded-2xl text-xs sm:text-sm font-black uppercase tracking-wider shadow-xl shadow-rose-600/30 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                        >
                            <RefreshCw size={16} className={retryingConnection ? "animate-spin" : ""} />
                            <span>{retryingConnection ? "Verificando Servidor..." : "Reintentar Conexión con el Servidor"}</span>
                        </button>
                    </div>
                </div>
            )}
        </>
    );

    if (!user || (user.role as string) === 'none' || user.username === 'none') {
        return (
            <>
                {mandatoryGatesOverlay}
                <React.Suspense fallback={<LoadingViewFallback />}>
                    <LoginScreen />
                </React.Suspense>
            </>
        );
    }

    // Helper to render nav items with identical styles
    const renderNavItem = (targetView: any, label: string, Icon: any, gatePermissionKey?: string) => {
        const isActive = view === targetView;
        
        // Check custom operator credentials
        if (gatePermissionKey && !hasPermission(user, gatePermissionKey)) {
            return null;
        }

        return (
            <motion.button
                whileHover={{ x: 2 }}
                whileTap={{ scale: 0.985 }}
                transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                onClick={() => {
                    setView(targetView);
                    setMobileSidebarOpen(false);
                }}
                className={`w-full flex items-center gap-3.5 px-4 py-2.5 rounded-xl font-bold text-xs tracking-wide cursor-pointer relative overflow-hidden transition-colors duration-150 group ${
                    isActive 
                        ? 'text-indigo-700 dark:text-sky-300 font-extrabold' 
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100/70 dark:hover:bg-slate-800/40 hover:text-slate-900 dark:hover:text-white'
                }`}
            >
                {/* Elastic physical sliding surface backdrop */}
                {isActive && (
                    <motion.div
                        layoutId="active-nav-indicator"
                        className="absolute inset-0 bg-indigo-500/10 dark:bg-sky-500/15 rounded-xl border border-indigo-500/15 dark:border-sky-400/20"
                        transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    />
                )}
                <span className="relative z-10 flex items-center justify-between w-full">
                    <span className="flex items-center gap-3">
                        <AnimatedMenuIcon Icon={Icon} targetView={targetView} isActive={isActive} />
                        <span className="truncate">{label}</span>
                    </span>
                    {(targetView === 'inventario' || targetView === 'productos') && user?.role === 'admin' && lowStockCount > 0 && (
                        <span className="bg-rose-500 text-white font-mono font-black text-[9px] px-1.5 py-0.5 rounded-md tracking-tight shrink-0 shadow-xs relative z-20">
                            {lowStockCount}
                        </span>
                    )}
                    {targetView === 'conteo_fisico' && inventoryLock?.activeCount?.status === 'completado' && (
                        <span className="bg-amber-500 text-slate-950 font-black text-[9px] px-1.5 py-0.5 rounded-md tracking-tight shrink-0 shadow-xs relative z-20">
                            Revisar
                        </span>
                    )}
                </span>
            </motion.button>
        );
    };

    const renderCollapsedNavItem = (targetView: any, label: string, Icon: any, gatePermissionKey?: string) => {
        const isActive = view === targetView;
        if (gatePermissionKey && !hasPermission(user, gatePermissionKey)) {
            return null;
        }
        return (
            <button
                key={targetView}
                onClick={() => setView(targetView)}
                title={label}
                aria-label={label}
                className={`w-11 h-11 mx-auto rounded-2xl flex items-center justify-center relative group transition-colors duration-150 active:scale-95 cursor-pointer touch-target shrink-0 ${
                    isActive 
                        ? 'text-white dark:text-slate-950 font-black' 
                        : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'
                }`}
            >
                {isActive && (
                    <motion.div
                        layoutId="collapsed-nav-indicator"
                        className="absolute inset-0 bg-blue-600 dark:bg-sky-400 rounded-2xl shadow-md shadow-blue-500/20"
                        transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    />
                )}
                <Icon size={18} className="relative z-10" />
                {(targetView === 'inventario' || targetView === 'productos') && user?.role === 'admin' && lowStockCount > 0 && (
                    <span className="absolute -top-1 -right-1 bg-rose-500 text-white font-mono font-black text-[9px] w-4 h-4 rounded-full flex items-center justify-center shrink-0 shadow-sm z-20">
                        {lowStockCount > 9 ? '9+' : lowStockCount}
                    </span>
                )}
                {targetView === 'conteo_fisico' && inventoryLock?.activeCount?.status === 'completado' && (
                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-amber-500 rounded-full animate-ping z-20" />
                )}
            </button>
        );
    };

    const collapsedSidebarContent = (
        <div className="flex flex-col justify-between h-full bg-white dark:bg-[#0c111e] select-none border-r border-slate-200/60 dark:border-slate-800/40 py-2.5 px-1.5 overflow-hidden">
            <div className="flex flex-col items-center gap-2 shrink-0 pb-2">
                <button
                    onClick={() => {
                        if (window.innerWidth < 1024) {
                            setMobileSidebarOpen(prev => !prev);
                        } else {
                            toggleSidebar();
                        }
                    }}
                    className="w-10 h-10 rounded-xl bg-blue-600 hover:bg-blue-700 flex items-center justify-center text-white shadow-md shadow-blue-500/20 active:scale-95 transition-all cursor-pointer shrink-0"
                    title="Expandir menú"
                    aria-label="Expandir menú"
                >
                    <PanelLeftOpen size={17} />
                </button>
                <OfflineStatusHUD variant="compact" />
                <div className="w-7 h-px bg-slate-200 dark:bg-slate-800 mt-0.5" />
            </div>

            <div className="flex-1 min-h-0 flex flex-col gap-1 w-full items-center overflow-y-auto overscroll-contain touch-momentum scrollbar-none py-1">
                {renderCollapsedNavItem('inicio', 'Inicio', Home)}
                {renderCollapsedNavItem('pos', 'Vender / Terminal POS', ShoppingCart)}
                {renderCollapsedNavItem('historial_ventas', 'Historial de Ventas', Receipt, 'view_sales')}
                {(canAccessCredits || canAccessPendingSales) && renderCollapsedNavItem('cuentas_por_cobrar', 'Ventas Pendientes / CxC', Clock)}
                {renderCollapsedNavItem('productos', 'Inventario de Productos', PackageSearch, 'view_inventory')}
                {renderCollapsedNavItem('departamentos', 'Departamentos', Folder, 'view_inventory')}
                {(hasPermission(user, 'view_inventory') || hasPermission(user, 'physical_control_checklist')) && renderCollapsedNavItem('conteo_fisico', 'Control Físico de Inventario', ClipboardCheck)}
                {renderCollapsedNavItem('devoluciones', 'Devoluciones y Mermas', Undo2, 'view_inventory')}
                {renderCollapsedNavItem('reportes', 'Dashboard y Reportes', LayoutDashboard, 'view_reports')}
                {renderCollapsedNavItem('analisis', 'Analítica y Proyecciones', TrendingUp, 'view_reports')}
                {renderCollapsedNavItem('auditoria', 'Auditoría del Sistema', History, 'view_audit')}
                {renderCollapsedNavItem('cajas', 'Cajas & Ingresos', Landmark, 'manage_caja')}
                {renderCollapsedNavItem('configuraciones', 'Configuraciones', Settings)}
                {isAdminUser(user) && renderCollapsedNavItem('diagnostico', 'Diagnósticos & IA', Activity, 'view_diagnostics')}
                {canAccessForensicAudit(user) && renderCollapsedNavItem('auditoria_forense', 'Auditoría Forense IA', ShieldCheck, 'access_forensic_audit')}
                {isAdminUser(user) && renderCollapsedNavItem('usuarios', 'Usuarios', Users)}
            </div>

            <div className="flex flex-col items-center gap-1.5 pt-2 border-t border-slate-200/60 dark:border-slate-800 shrink-0">
                <button
                    onClick={() => setDarkMode(!darkMode)}
                    className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center hover:scale-105 active:scale-95 transition cursor-pointer"
                    title={darkMode ? "Modo Claro" : "Modo Oscuro"}
                    aria-label="Cambiar tema"
                >
                    {darkMode ? <Sun size={15} className="text-amber-400" /> : <Moon size={15} />}
                </button>
                <button
                    onClick={handleSafeLogout}
                    className="w-9 h-9 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-500 flex items-center justify-center hover:scale-105 active:scale-95 transition cursor-pointer"
                    title="Cerrar sesión"
                    aria-label="Cerrar sesión"
                >
                    <LogOut size={15} />
                </button>
            </div>
        </div>
    );

    const kioskCollapsedSidebarContent = (
        <div className="flex flex-col justify-between h-full bg-white dark:bg-[#0c111e] select-none border-r border-slate-200/60 dark:border-slate-800/40 py-2.5 px-1.5 overflow-hidden">
            <div className="flex flex-col items-center gap-2 shrink-0 pb-2">
                <div className="w-9 h-9 rounded-xl bg-amber-500 flex items-center justify-center text-white shadow-md shadow-amber-500/20 shrink-0" title="Modo Kiosco">
                    <Store size={16} />
                </div>
                <OfflineStatusHUD variant="compact" />
                <div className="w-7 h-px bg-slate-200 dark:bg-slate-800 mt-0.5" />
            </div>

            <div className="flex-1 min-h-0 flex flex-col gap-1 w-full items-center overflow-y-auto overscroll-contain touch-momentum scrollbar-none py-1">
                {renderCollapsedNavItem('pos', 'Punto de Venta', ShoppingCart)}
                {canAccessPendingSales && renderCollapsedNavItem('cuentas_por_cobrar', 'Ventas Pendientes', Clock)}
                {renderCollapsedNavItem('cajas', 'Mi Caja', Landmark)}
                {renderCollapsedNavItem('historial_ventas', 'Mis Ventas de Hoy', Receipt)}
                {renderCollapsedNavItem('conteo_fisico', 'Conteo Físico', ClipboardCheck)}
            </div>

            <div className="flex flex-col items-center gap-1.5 pt-2 border-t border-slate-200/60 dark:border-slate-800 shrink-0">
                <button
                    type="button"
                    onClick={toggleFullscreen}
                    className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center hover:scale-105 active:scale-95 transition cursor-pointer"
                    title={isFullscreen ? "Salir de Pantalla Completa" : "Pantalla Completa"}
                    aria-label="Pantalla Completa"
                >
                    {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
                </button>
                <button
                    type="button"
                    onClick={() => setIsSupervisorModalOpen(true)}
                    className="w-9 h-9 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-600 dark:text-amber-400 flex items-center justify-center hover:scale-105 active:scale-95 transition cursor-pointer"
                    title="Desbloqueo de Supervisor"
                    aria-label="Desbloqueo de Supervisor"
                >
                    <ShieldCheck size={15} />
                </button>
                <button
                    type="button"
                    onClick={handleSafeLogout}
                    className="w-9 h-9 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-500 flex items-center justify-center hover:scale-105 active:scale-95 transition cursor-pointer"
                    title="Cerrar sesión"
                    aria-label="Cerrar sesión"
                >
                    <LogOut size={15} />
                </button>
            </div>
        </div>
    );

    const sidebarContent = (
        <div className="flex flex-col h-full bg-white dark:bg-[#0c111e] select-none border-r border-slate-200/60 dark:border-slate-800/40 overflow-hidden">
            <div className="shrink-0">
                {/* Header logo container */}
                <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800/60 flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-xl bg-blue-600 flex items-center justify-center text-white shadow-md shadow-blue-500/15">
                            <Store size={16} />
                        </div>
                        <div className="flex flex-col">
                            <span className="font-sans font-extrabold text-slate-800 dark:text-white text-base tracking-tight leading-none">Digital Store</span>
                            <div className="mt-1">
                                <OfflineStatusHUD variant="badge" />
                            </div>
                        </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                        {hasPermission(user, 'access_ai') && (
                            <button 
                                onClick={() => {
                                    safeDispatchEvent('open-ai-quick-commands');
                                }}
                                className="w-8 h-8 rounded-full bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/40 dark:hover:bg-indigo-900/50 flex items-center justify-center text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 cursor-pointer hover:scale-105 active:scale-95 transition-all duration-150 shadow-xs"
                                title="Llamar a la IA"
                            >
                                <Sparkles size={13} className="text-indigo-500" />
                            </button>
                        )}
                        <button
                            onClick={toggleSidebar}
                            className="hidden lg:flex w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 items-center justify-center text-slate-500 dark:text-slate-400 transition cursor-pointer"
                            title="Colapsar barra lateral"
                            aria-label="Colapsar barra lateral"
                        >
                            <PanelLeftClose size={15} />
                        </button>
                    </div>
                </div>

                {/* Exquisitely Exposed Theme Switcher */}
                <div className="px-4 py-2 mt-2">
                    <div className="relative flex p-1 bg-slate-100 dark:bg-[#070a10] rounded-2xl border border-slate-200/50 dark:border-slate-800/80 select-none">
                        <button
                            type="button"
                            onClick={() => {
                                setDarkMode(false);
                                if (theme === 'rgb') setTheme('emerald');
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                !darkMode && theme !== 'rgb' ? 'text-[#1e293b]' : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            {!darkMode && theme !== 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 bg-white shadow-sm border border-slate-200/40 rounded-xl"
                                    transition={{ type: "spring", stiffness: 350, damping: 25 }}
                                />
                            )}
                            <Sun size={12} className="relative z-10 text-amber-500" />
                            <span className="relative z-10">Claro</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setDarkMode(true);
                                if (theme === 'rgb') setTheme('emerald');
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                darkMode && theme !== 'rgb' ? 'text-white' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            {darkMode && theme !== 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 bg-[#0c111e] shadow-sm border border-slate-800 rounded-xl"
                                    transition={{ type: "spring", stiffness: 400, damping: 30 }}
                                />
                            )}
                            <Moon size={12} className="relative z-10 text-blue-400" />
                            <span className="relative z-10">Oscuro</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setTheme('rgb');
                                setDarkMode(true);
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                theme === 'rgb' ? 'text-white' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            {theme === 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 rounded-xl gamer-rgb-glow"
                                    transition={{ type: "spring", stiffness: 400, damping: 30 }}
                                />
                            )}
                            <Sparkles size={11} className={`relative z-10 ${theme === 'rgb' ? 'text-white' : 'text-pink-400'}`} />
                            <span className="relative z-10 font-black tracking-widest">Modo RGB</span>
                        </button>
                    </div>
                </div>
            </div>

            {/* Categorized menu groups — true flex-1 scrollable area so footer never clips on short screens */}
            <div className="flex-1 min-h-0 flex flex-col gap-4 p-3.5 overflow-y-auto overscroll-contain touch-momentum">
                {/* PRINCIPAL SECTION */}
                <div className="flex flex-col gap-1">
                    <span className="text-[9px] font-extrabold text-slate-400 uppercase tracking-widest px-4 mb-1 font-mono">Principal</span>
                    {renderNavItem('inicio', 'Inicio', Home)}
                    {renderNavItem('pos', 'Punto de Venta', ShoppingCart)}
                    {(canAccessCredits || canAccessPendingSales) && renderNavItem('cuentas_por_cobrar', 'Ventas Pendientes / CxC', Clock)}
                    {renderNavItem('historial_ventas', 'Historial Ventas', Receipt, 'view_sales')}
                </div>

                {/* INVENTARIO SECTION */}
                <div className="flex flex-col gap-1">
                    <span className="text-[9px] font-extrabold text-slate-400 uppercase tracking-widest px-4 mb-1 font-mono">Inventario</span>
                    {renderNavItem('productos', 'Productos', PackageSearch, 'view_inventory')}
                    {renderNavItem('departamentos', 'Departamentos', Folder, 'view_inventory')}
                    {renderNavItem('inventario', 'Inventario', ClipboardCheck, 'view_inventory')}
                    {(hasPermission(user, 'view_inventory') || hasPermission(user, 'physical_control_checklist')) && renderNavItem('conteo_fisico', 'Control Físico', ClipboardCheck)}
                    {renderNavItem('devoluciones', 'Devoluciones', Undo2, 'view_inventory')}
                </div>

                {/* ADMINISTRACION SECTION */}
                <div className="flex flex-col gap-1">
                    <span className="text-[9px] font-extrabold text-slate-400 uppercase tracking-widest px-4 mb-1 font-mono">Administración</span>
                    {renderNavItem('reportes', 'Reportes', LayoutDashboard, 'view_reports')}
                    {renderNavItem('analisis', 'Análisis Productos', TrendingUp, 'view_reports')}
                    {renderNavItem('cajas', 'Cajas & Ingresos', Landmark, 'manage_caja')}
                    {renderNavItem('auditoria', 'Registro de Actividad', History, 'view_audit')}
                    {renderNavItem('configuraciones', 'Configuraciones', Settings)}
                    {renderNavItem('hardware', 'Conexión de Hardware', Cpu)}
                    {isAdminUser(user) && renderNavItem('diagnostico', 'Diagnósticos & IA', Activity, 'view_diagnostics')}
                    {canAccessForensicAudit(user) && renderNavItem('auditoria_forense', 'Auditoría Forense IA', ShieldCheck, 'access_forensic_audit')}
                    {isAdminUser(user) && renderNavItem('usuarios', 'Usuarios', Users)}
                </div>
            </div>

            {/* User Profile module matching Image 1 */}
            <div className="p-3.5 border-t border-slate-100 dark:border-slate-800/60 bg-slate-50/50 dark:bg-black/10 flex flex-col gap-2.5 shrink-0">
                <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-indigo-50 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400 border border-indigo-550/15">
                        <span className="font-extrabold text-sm uppercase">{(user?.username || 'R')[0]}</span>
                    </div>
                    <div className="flex flex-col min-w-0 flex-1">
                        <span className="font-black text-slate-800 dark:text-white text-xs truncate leading-none">@{user?.username || 'roby'}</span>
                        <span className="bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/5 dark:text-emerald-400 text-[8px] font-black uppercase px-2 py-0.5 rounded-lg border border-emerald-500/10 w-max mt-1.5 tracking-wider">
                            Propietario
                        </span>
                    </div>
                </div>

                {/* Profile actions row */}
                <div className="grid grid-cols-2 gap-2 mt-0.5">
                    <button 
                        onClick={() => setShowDevicesModal(true)}
                        className="py-2 border border-slate-200 dark:border-slate-800 rounded-xl text-[10px] font-extrabold uppercase text-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800 transition flex items-center justify-center gap-1.5 cursor-pointer dark:text-slate-300"
                    >
                        <Smartphone size={11} />
                        Dispositivos
                    </button>
                    <button 
                        onClick={handleSafeLogout}
                        className="py-2 border border-slate-200 dark:border-slate-800 rounded-xl text-[10px] font-extrabold uppercase text-rose-500 hover:bg-rose-500/5 transition flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                        <LogOut size={11} />
                        Salir
                    </button>
                </div>

                {!isKioskLocked && hasPermission(user, 'access_ai') && (
                    <button 
                        onClick={() => {
                            safeDispatchEvent('open-ai-quick-commands');
                        }}
                        className="w-full py-2 bg-gradient-to-r from-indigo-600 to-indigo-700 hover:from-indigo-750 hover:to-indigo-850 text-white border border-indigo-500/20 rounded-xl text-[9.5px] font-extrabold uppercase transition flex items-center justify-center gap-1.5 cursor-pointer shadow-md shadow-indigo-500/10"
                    >
                        <Sparkles size={11} className="text-amber-300" />
                        Comandos Rápidos IA
                    </button>
                )}

                {/* Single Smart Adaptive PWA Button (Install / Update / Status) */}
                {hasPwaUpdate ? (
                    <button
                        onClick={handlePwaPrimaryAction}
                        disabled={isUpdatingPwa}
                        className="w-full py-2 px-2.5 bg-gradient-to-r from-amber-500 via-orange-500 to-rose-500 hover:from-amber-600 hover:to-rose-600 text-white border border-amber-400/40 rounded-xl text-[9.5px] font-black uppercase transition flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-amber-500/20 overflow-hidden"
                        title="Nueva actualización detectada. Haz clic para actualizar a la última versión."
                    >
                        {isUpdatingPwa ? (
                            <div className="flex items-center gap-1.5 max-w-full">
                                <RefreshCw size={11} className="animate-spin shrink-0" />
                                <span className="truncate tracking-tight font-mono">{pwaUpdateStepMessage || 'Limpiando caché...'}</span>
                            </div>
                        ) : (
                            <>
                                <Zap size={11} className="text-yellow-200 shrink-0" />
                                <span className="truncate">Actualizar App (v{pwaVersionInfo.latestVersion})</span>
                            </>
                        )}
                    </button>
                ) : !isPwaInstalled ? (
                    <button
                        onClick={handlePwaPrimaryAction}
                        className="w-full py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white border border-emerald-500/20 rounded-xl text-[9.5px] font-extrabold uppercase transition flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                    >
                        <Download size={11} />
                        <span>Instalar App en PC / Celular</span>
                    </button>
                ) : (
                    <button
                        onClick={handlePwaPrimaryAction}
                        className="w-full mt-2.5 py-1.5 bg-slate-100 dark:bg-slate-850/70 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200/60 dark:border-slate-800 rounded-xl text-[9px] font-bold uppercase transition flex items-center justify-center gap-1.5 cursor-pointer"
                        title="App instalada y al día. Clic para verificar si hay nuevas actualizaciones."
                    >
                        <Check size={10} className="text-emerald-500" />
                        <span>GTR POS v{pwaVersionInfo.currentVersion} al Día</span>
                    </button>
                )}

                {/* Visual Status Indicator Footer */}
                <div className="flex justify-between items-center border-t border-slate-100 dark:border-slate-800/40 pt-2 text-[10px] text-[#94a3b8] font-bold">
                    <span>Sistema Autorizado</span>
                    <span className="text-[9px] font-mono text-emerald-500 bg-emerald-500/10 px-2 py-0.5 rounded-md uppercase tracking-wider">
                        v2.0 Premium
                    </span>
                </div>
            </div>
        </div>
    );

    const kioskSidebarContent = (
        <div className="flex flex-col h-full bg-white dark:bg-[#0c111e] select-none border-r border-slate-200/60 dark:border-slate-800/40 overflow-hidden">
            <div className="shrink-0">
                {/* Header logo container */}
                <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800/60 flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-xl bg-amber-500 flex items-center justify-center text-white shadow-md shadow-amber-500/20">
                            <Store size={16} />
                        </div>
                        <div className="flex flex-col">
                            <span className="font-sans font-black text-slate-800 dark:text-white text-base tracking-tight leading-none">Digital Store</span>
                            <div className="mt-1">
                                <OfflineStatusHUD variant="badge" />
                            </div>
                        </div>
                    </div>
                    {/* Header Kiosk Tools */}
                    <div className="flex items-center gap-1">
                        <button
                            type="button"
                            onClick={toggleFullscreen}
                            className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800/80 hover:bg-slate-200 dark:hover:bg-slate-700/80 flex items-center justify-center text-slate-600 dark:text-slate-300 transition cursor-pointer"
                            title={isFullscreen ? "Salir de Pantalla Completa" : "Pantalla Completa Kiosco"}
                        >
                            {isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
                        </button>
                        <button
                            type="button"
                            onClick={() => setIsSupervisorModalOpen(true)}
                            className="w-8 h-8 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center transition cursor-pointer"
                            title="Desbloqueo de Supervisor"
                        >
                            <ShieldCheck size={14} />
                        </button>
                        <button
                            type="button"
                            onClick={toggleSidebar}
                            className="hidden lg:flex w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 items-center justify-center text-slate-500 dark:text-slate-400 transition cursor-pointer"
                            title="Colapsar barra lateral"
                            aria-label="Colapsar barra lateral"
                        >
                            <PanelLeftClose size={14} />
                        </button>
                    </div>
                </div>

                {/* Theme Switcher */}
                <div className="px-4 py-2 mt-2">
                    <div className="relative flex p-1 bg-slate-100 dark:bg-[#070a10] rounded-2xl border border-slate-200/50 dark:border-slate-800/80 select-none">
                        <button
                            type="button"
                            onClick={() => {
                                setDarkMode(false);
                                if (theme === 'rgb') setTheme('emerald');
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                !darkMode && theme !== 'rgb' ? 'text-[#1e293b]' : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            {!darkMode && theme !== 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 bg-white shadow-sm border border-slate-200/40 rounded-xl"
                                    transition={{ type: "spring", stiffness: 350, damping: 25 }}
                                />
                            )}
                            <Sun size={12} className="relative z-10 text-amber-500" />
                            <span className="relative z-10">Claro</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setDarkMode(true);
                                if (theme === 'rgb') setTheme('emerald');
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                darkMode && theme !== 'rgb' ? 'text-white' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            {darkMode && theme !== 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 bg-[#0c111e] shadow-sm border border-slate-800 rounded-xl"
                                    transition={{ type: "spring", stiffness: 350, damping: 25 }}
                                />
                            )}
                            <Moon size={12} className="relative z-10 text-blue-400" />
                            <span className="relative z-10">Oscuro</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setTheme('rgb');
                                setDarkMode(true);
                            }}
                            className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-[10px] font-black uppercase tracking-wider rounded-xl transition cursor-pointer relative ${
                                theme === 'rgb' ? 'text-white' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            {theme === 'rgb' && (
                                <motion.div
                                    layoutId="theme-active-pill"
                                    className="absolute inset-0 bg-gradient-to-r from-pink-500 via-purple-600 to-indigo-550 shadow-sm border border-pink-500 rounded-xl"
                                    transition={{ type: "spring", stiffness: 350, damping: 25 }}
                                />
                            )}
                            <Sparkles size={11} className={`relative z-10 ${theme === 'rgb' ? 'text-white' : 'text-pink-400'}`} />
                            <span className="relative z-10 font-black tracking-widest">Modo RGB</span>
                        </button>
                    </div>
                </div>
            </div>

            {/* Categorized menu groups */}
            <div className="flex-1 min-h-0 flex flex-col gap-4 p-3.5 overflow-y-auto overscroll-contain touch-momentum">
                <div className="flex flex-col gap-1">
                    <span className="text-[9px] font-extrabold text-slate-400 uppercase tracking-widest px-4 mb-1 font-mono">Funciones</span>
                    {renderNavItem('pos', 'Punto de Venta', ShoppingCart)}
                    {canAccessPendingSales && renderNavItem('cuentas_por_cobrar', 'Ventas Pendientes', Clock)}
                    {renderNavItem('cajas', 'Mi Caja', Landmark)}
                    {renderNavItem('historial_ventas', 'Mis Ventas de Hoy', Receipt)}
                    {renderNavItem('conteo_fisico', 'Conteo Físico', ClipboardCheck)}
                </div>
            </div>

            {/* User credentials log info and safe exit */}
            <div className="p-3.5 border-t border-slate-100 dark:border-slate-800/60 bg-slate-50/50 dark:bg-black/15 shrink-0">
                {hasPwaUpdate && (
                    <button
                        onClick={handlePwaPrimaryAction}
                        disabled={isUpdatingPwa}
                        className="w-full mb-3 py-2 px-2.5 bg-gradient-to-r from-amber-500 via-orange-500 to-rose-500 hover:from-amber-600 hover:to-rose-600 text-white border border-amber-400/40 rounded-xl text-[9.5px] font-black uppercase transition flex items-center justify-center gap-1.5 cursor-pointer shadow-md overflow-hidden"
                    >
                        {isUpdatingPwa ? (
                            <div className="flex items-center gap-1.5 max-w-full">
                                <RefreshCw size={11} className="animate-spin shrink-0" />
                                <span className="truncate tracking-tight font-mono">{pwaUpdateStepMessage || 'Limpiando caché...'}</span>
                            </div>
                        ) : (
                            <>
                                <Zap size={11} className="text-yellow-200 shrink-0" />
                                <span className="truncate">Actualizar a v{pwaVersionInfo.latestVersion}</span>
                            </>
                        )}
                    </button>
                )}
                <div className="flex items-center gap-3 p-2 bg-white dark:bg-[#0c111e]/50 border border-slate-200/50 dark:border-slate-800/40 rounded-2xl shadow-xs">
                    <div className="w-9 h-9 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center font-bold text-sm uppercase">
                        {user?.username ? user.username.slice(0, 2) : 'OP'}
                    </div>
                    <div className="flex-1 min-w-0">
                        <p className="text-xs font-black text-slate-800 dark:text-white truncate uppercase">{user?.username || 'Invitado'}</p>
                        <p className="text-[8.5px] font-extrabold text-amber-500 font-mono mt-0.5 uppercase tracking-wider">Cajero Kiosko</p>
                    </div>
                    <div className="flex items-center gap-1">
                        <button
                            type="button"
                            onClick={() => setIsSupervisorModalOpen(true)}
                            className="w-8 h-8 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 cursor-pointer transition hover:scale-105"
                            title="Desbloqueo de Supervisor"
                        >
                            <ShieldCheck size={14} />
                        </button>
                        <button 
                            type="button"
                            onClick={handleSafeLogout} 
                            className="w-8 h-8 rounded-xl bg-rose-500/10 hover:bg-rose-500/15 border border-rose-500/15 flex items-center justify-center text-rose-500 cursor-pointer transition hover:scale-105"
                            title={isKioskLocked ? "Autorización de Supervisor requerida para salir del Kiosco" : "Salir del Sistema"}
                        >
                            <LogOut size={13} />
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );

    
    if (isInitializing) {
        return (
            <div className="fixed inset-0 bg-[#f8fafc] dark:bg-[#070a10] z-[9999] flex flex-col items-center justify-center">
                <motion.div
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ duration: 0.5, ease: "easeOut" }}
                    className="flex flex-col items-center gap-6"
                >
                    <div className="relative">
                        <div className="absolute inset-0 bg-indigo-500 blur-xl opacity-30 rounded-full"></div>
                        <div className="w-16 h-16 rounded-3xl bg-indigo-600 flex items-center justify-center shadow-2xl relative z-10 border border-indigo-500/50">
                            <span className="text-white font-black text-2xl font-mono tracking-tighter">GTR</span>
                        </div>
                    </div>
                    <div className="flex flex-col items-center gap-2 text-center">
                        <h2 className="text-slate-800 dark:text-slate-200 font-extrabold text-xl tracking-tight uppercase">Inicializando Entorno</h2>
                        <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400 font-bold text-xs uppercase tracking-widest">
                            <Loader2 size={14} className="animate-spin text-indigo-500" />
                            <span>Cargando datos maestros</span>
                        </div>
                    </div>
                    <div className="w-48 h-1 bg-slate-200 dark:bg-slate-800 rounded-full mt-2 overflow-hidden">
                        <motion.div 
                            initial={{ x: "-100%" }}
                            animate={{ x: "100%" }}
                            transition={{ repeat: Infinity, duration: 1.2, ease: "linear" }}
                            className="h-full bg-indigo-500 w-1/2 rounded-full"
                        />
                    </div>
                </motion.div>
            </div>
        );
    }

    return (
        <div className={`flex h-[100dvh] w-full overflow-hidden select-none ${darkMode ? 'dark bg-[#070a10] text-[#cacfd2]' : 'bg-neutral-50/40 text-slate-900'}`}>
            {mandatoryGatesOverlay}

            {/* Dedicated Compact Left Rail for short Mobile Landscape (< 768px width & <= 540px height) — preserves 100% vertical height and keeps Kiosk & Normal nav accessible */}
            <div className="mobile-landscape-rail w-[58px] h-full shrink-0 z-30">
                {isKioskLocked ? kioskCollapsedSidebarContent : collapsedSidebarContent}
            </div>

            {/* Tablet / Medium Horizontal Compact Rail (768px - 1023px) so POS catalog & tables always have generous horizontal room */}
            <div className="hidden md:block lg:hidden w-[64px] h-full shrink-0 z-30">
                {isKioskLocked ? kioskCollapsedSidebarContent : collapsedSidebarContent}
            </div>
            
            {/* Desktop persistent collapsible sidebar drawer (>= 1024px) */}
            <div className={`hidden lg:block ${sidebarCollapsed ? 'w-[68px]' : 'w-[252px]'} h-full shrink-0 transition-[width] duration-200 ease-out z-30`}>
                {isKioskLocked ? (sidebarCollapsed ? kioskCollapsedSidebarContent : kioskSidebarContent) : (sidebarCollapsed ? collapsedSidebarContent : sidebarContent)}
            </div>

            {/* Mobile & Tablet Animated Menu Panel */}
            <AnimatePresence>
                {!isKioskLocked && mobileSidebarOpen && (
                    <>
                        {/* Backdrop fade overlay */}
                        <motion.div 
                            key="backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.18 }}
                            className="fixed inset-0 bg-slate-950/45 backdrop-blur-xs z-40 lg:hidden"
                            onClick={() => setMobileSidebarOpen(false)}
                        />
                        
                        {/* Dropdown panel sliding smoothly using compositor-only properties */}
                        <motion.div 
                            key="dropdown-panel"
                            initial={{ opacity: 0, y: -16, scale: 0.98 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: -12, scale: 0.98 }}
                            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                            className="fixed top-12 sm:top-14 md:top-3 md:left-[72px] md:right-auto md:w-[320px] md:rounded-2xl md:border left-0 right-0 z-40 bg-white dark:bg-[#0c111e]/98 border-b border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden lg:hidden"
                        >
                            <motion.div 
                                initial="hidden"
                                animate="visible"
                                variants={{
                                    hidden: { opacity: 0 },
                                    visible: {
                                        opacity: 1,
                                        transition: {
                                            staggerChildren: 0.035
                                        }
                                    }
                                }}
                                className="p-4 pb-6 flex flex-col gap-3.5 max-h-[calc(100dvh-7.5rem)] overflow-y-auto touch-momentum"
                            >
                                {/* PRINCIPAL SECTION */}
                                <motion.div 
                                    variants={{
                                        hidden: { opacity: 0, y: -8 },
                                        visible: { opacity: 1, y: 0 }
                                    }}
                                    className="flex flex-col gap-1"
                                >
                                    <span className="text-[9px] font-extrabold text-slate-400 dark:text-slate-500 uppercase tracking-widest px-4.5 mb-1.5 font-mono">Principal</span>
                                    {renderNavItem('inicio', 'Inicio', Home)}
                                    {renderNavItem('pos', 'Punto de Venta', ShoppingCart)}
                                    {(canAccessCredits || canAccessPendingSales) && renderNavItem('cuentas_por_cobrar', 'Ventas Pendientes / CxC', Clock)}
                                    {renderNavItem('historial_ventas', 'Historial Ventas', Receipt)}
                                </motion.div>

                                {/* INVENTARIO SECTION */}
                                <motion.div 
                                    variants={{
                                        hidden: { opacity: 0, y: -8 },
                                        visible: { opacity: 1, y: 0 }
                                    }}
                                    className="flex flex-col gap-1"
                                >
                                    <span className="text-[9px] font-extrabold text-slate-400 dark:text-slate-500 uppercase tracking-widest px-4.5 mb-1.5 font-mono">Inventario</span>
                                    {renderNavItem('productos', 'Productos', PackageSearch, 'view_inventory')}
                                    {renderNavItem('departamentos', 'Departamentos', Folder, 'view_inventory')}
                                    {renderNavItem('inventario', 'Inventario', ClipboardCheck, 'view_inventory')}
                                    {(hasPermission(user, 'view_inventory') || hasPermission(user, 'physical_control_checklist')) && renderNavItem('conteo_fisico', 'Control Físico', ClipboardCheck)}
                                    {renderNavItem('devoluciones', 'Devoluciones', Undo2, 'view_inventory')}
                                </motion.div>

                                {/* ADMINISTRACION SECTION */}
                                <motion.div 
                                    variants={{
                                        hidden: { opacity: 0, y: -8 },
                                        visible: { opacity: 1, y: 0 }
                                    }}
                                    className="flex flex-col gap-1"
                                >
                                    <span className="text-[9px] font-extrabold text-slate-400 dark:text-slate-500 uppercase tracking-widest px-4.5 mb-1.5 font-mono">Administración</span>
                                    {renderNavItem('reportes', 'Reportes', LayoutDashboard, 'view_reports')}
                                    {renderNavItem('analisis', 'Análisis Productos', TrendingUp, 'view_reports')}
                                    {renderNavItem('cajas', 'Cajas & Ingresos', Landmark, 'manage_caja')}
                                    {renderNavItem('configuraciones', 'Configuraciones', Settings)}
                                    {isAdminUser(user) && renderNavItem('diagnostico', 'Diagnósticos & IA', Activity, 'view_diagnostics')}
                                    {canAccessForensicAudit(user) && renderNavItem('auditoria_forense', 'Auditoría Forense IA', ShieldCheck, 'access_forensic_audit')}
                                    {isAdminUser(user) && renderNavItem('usuarios', 'Usuarios', Users)}
                                </motion.div>

                                {/* Profile interactive box closely integrated within the mobile dropdown */}
                                <motion.div 
                                    variants={{
                                        hidden: { opacity: 0, y: -8 },
                                        visible: { opacity: 1, y: 0 }
                                    }}
                                    className="p-3.5 border-t border-slate-100 dark:border-slate-800/60 bg-slate-50/50 dark:bg-black/15 rounded-2xl flex flex-col gap-3 mt-1"
                                >
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-3">
                                            <div className="w-8 h-8 rounded-full bg-indigo-50 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400 border border-indigo-550/15">
                                                <span className="font-extrabold text-xs uppercase">{(user?.username || 'R')[0]}</span>
                                            </div>
                                            <div className="flex flex-col">
                                                <span className="font-black text-slate-800 dark:text-white text-xs">@{user?.username || 'roby'}</span>
                                                <span className="text-[8px] font-bold text-slate-400 uppercase tracking-widest mt-0.5">Operario Activo</span>
                                            </div>
                                        </div>
                                        
                                        
                                    </div>
                                    
                                    <div className="grid grid-cols-2 gap-2 text-[9px]">
                                        <button 
                                            onClick={() => {
                                                setShowDevicesModal(true);
                                                setMobileSidebarOpen(false);
                                            }}
                                            className="py-2.5 border border-slate-200 dark:border-slate-800 rounded-xl font-bold uppercase text-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800 transition flex items-center justify-center gap-1.5 cursor-pointer dark:text-slate-300"
                                        >
                                            <Smartphone size={10} />
                                            Dispositivos
                                        </button>
                                        <button 
                                            onClick={async () => {
                                                const confirmClose = window.confirm("¿Seguro que deseas salir del terminal de caja fiscal?");
                                                if (confirmClose) {
                                                    await setUser(null);
                                                }
                                            }}
                                            className="py-2.5 border border-slate-200 dark:border-slate-800 rounded-xl font-bold uppercase text-rose-500 hover:bg-rose-500/5 transition flex items-center justify-center gap-1.5 cursor-pointer"
                                        >
                                            <LogOut size={10} />
                                            Salir
                                        </button>
                                    </div>

                                    {hasPermission(user, 'access_ai') && (
                                        <button 
                                            onClick={() => {
                                                setMobileSidebarOpen(false);
                                                safeDispatchEvent('open-ai-quick-commands');
                                            }}
                                            className="w-full mt-2 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 hover:from-indigo-700 hover:to-indigo-850 text-white border border-indigo-500/20 rounded-xl text-[9.5px] font-extrabold uppercase transition flex items-center justify-center gap-1.5 cursor-pointer shadow-md shadow-indigo-500/10"
                                        >
                                            <Sparkles size={11} className="text-amber-300 animate-pulse" />
                                            Comandos Rápidos IA
                                        </button>
                                    )}
                                </motion.div>
                            </motion.div>
                        </motion.div>
                    </>
                )}
            </AnimatePresence>

            {/* Main body wrapper */}
            <div className="flex-grow flex-1 flex flex-col h-full min-w-0 overflow-hidden relative">

                {/* Compact AI Studio-Style Non-Blocking Top Update Banner */}
                <AnimatePresence>
                    {showUpdateWarning && (
                        <motion.div
                            initial={{ opacity: 0, y: -24 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -24 }}
                            transition={{ duration: 0.22, ease: "easeOut" }}
                            className="bg-gradient-to-r from-indigo-600 via-blue-600 to-indigo-700 text-white px-3.5 py-2 flex flex-wrap items-center justify-between gap-2.5 border-b border-indigo-400/30 shadow-md z-[90] shrink-0 select-none"
                        >
                            <div className="flex items-center gap-2.5 min-w-0">
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider bg-white/20 text-white border border-white/25 shrink-0 font-mono">
                                    <Sparkles size={11} className="animate-pulse" />
                                    v{serverVersion || CLIENT_VERSION}
                                </span>
                                <span className="text-xs font-bold truncate">
                                    {isRefreshing
                                        ? "Guardando carrito activo y aplicando nueva versión sin perder tus datos..."
                                        : updateCountdown !== null && updateCountdown > 0
                                        ? `Nueva versión lista · Guardando carrito y actualizando automáticamente en ${updateCountdown}s...`
                                        : `Nueva versión de GTR POS disponible${releaseNotes ? ` (${releaseNotes})` : ''} · Tu carrito y sesión están protegidos.`}
                                </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0 ml-auto">
                                <button
                                    type="button"
                                    disabled={isRefreshing}
                                    onClick={() => handleForceUpdate(serverVersion, serverBuildTime)}
                                    className="px-3 py-1 bg-white hover:bg-indigo-50 active:scale-95 text-indigo-700 rounded-lg text-[11px] font-black uppercase tracking-wider shadow-xs transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                                >
                                    <RefreshCw size={12} className={isRefreshing ? "animate-spin" : ""} />
                                    <span>{isRefreshing ? "Actualizando..." : "Actualizar ahora"}</span>
                                </button>
                            </div>
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* Isolated Sandbox Indicator Banner */}
                {isSandboxEnv && (
                    <div className="bg-amber-500/15 dark:bg-amber-500/10 border-b border-amber-500/30 px-4 py-2 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 text-xs text-amber-800 dark:text-amber-200 z-50 shrink-0 select-none">
                        <div className="flex items-center gap-2 font-medium">
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-amber-500/25 text-amber-900 dark:text-amber-200 border border-amber-500/40 shrink-0">
                                ENTORNO SANDBOX AISLADO
                            </span>
                            <span>
                                Todo cambio, venta o prueba que realices aquí queda confinado en <strong>gtr_pos_sandbox.db</strong> y <strong>NO afecta la app en producción</strong>.
                            </span>
                        </div>
                        <button
                            onClick={handleCloneSandbox}
                            disabled={cloningSandbox}
                            className="px-2.5 py-1 bg-amber-500/20 hover:bg-amber-500/30 active:scale-95 text-amber-900 dark:text-amber-200 rounded-lg text-[11px] font-bold border border-amber-500/40 transition-all flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                            title="Clonar catálogo y datos de producción al sandbox para pruebas"
                        >
                            <RefreshCw size={12} className={cloningSandbox ? "animate-spin" : ""} />
                            {cloningSandbox ? "Copiando..." : "Clonar Producción a Sandbox"}
                        </button>
                    </div>
                )}
                
                {/* Firebase Quota Warning Banner */}
                {syncError && (syncError.toLowerCase().includes('quota') || syncError.toLowerCase().includes('resource_exhausted')) && (
                    <div className="bg-amber-500/10 dark:bg-amber-500/5 border-b border-amber-500/20 dark:border-amber-500/10 px-4 py-2.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs text-amber-700 dark:text-amber-450 z-50">
                        <div className="flex items-center gap-2.5 font-semibold">
                            <span className="flex h-2 w-2 relative shrink-0">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                                <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                            </span>
                            <span>
                                <strong>Límite de Escritura Firestore Excedido (Spark Plan):</strong> La cuota gratuita de escritura diaria se ha agotado. GTR POS seguirá funcionando normalmente guardando datos de forma local en SQLite e IndexedDB, y se sincronizará automáticamente mañana cuando la cuota se restablezca.
                            </span>
                        </div>
                        <a 
                            href="https://console.firebase.google.com/project/gen-lang-client-0566278135/firestore/databases/ai-studio-remixgtrposaisma-814bb0d3-8e73-41a4-8913-4a6a5d07dc2f/data?openUpgradeDialog=true"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="bg-amber-500/25 hover:bg-amber-500/35 dark:bg-amber-500/10 dark:hover:bg-amber-500/20 text-amber-900 dark:text-amber-300 transition-colors px-3 py-1.5 rounded-lg text-[9px] uppercase font-black tracking-wider shrink-0"
                        >
                            Ver Consola & Actualizar Plan
                        </a>
                    </div>
                )}
                
                {/* Real-time Firestore Sync Fine Progress Bar */}
                {isSyncing && (
                    <div className="absolute top-12 sm:top-14 md:top-0 left-0 right-0 h-0.5 bg-indigo-100 dark:bg-indigo-950/20 overflow-hidden z-50">
                        <motion.div 
                            className="h-full bg-gradient-to-r from-indigo-500 via-purple-500 to-indigo-600"
                            initial={{ width: "0%" }}
                            animate={{ 
                                width: ["0%", "30%", "70%", "95%"],
                                transition: {
                                    duration: 1.5,
                                    times: [0, 0.2, 0.6, 1],
                                    repeat: Infinity,
                                    repeatType: "reverse"
                                }
                            }}
                        />
                    </div>
                )}

                {/* Mobile Top bar header (portrait phones; hidden on short mobile landscape when left rail is active) */}
                {!isKioskLocked && (<header className="md:hidden mobile-landscape-hide-chrome min-h-12 sm:min-h-14 py-1 bg-white dark:bg-[#0c111e] border-b border-slate-200/60 dark:border-slate-800/60 px-3 sm:px-4 flex items-center justify-between shrink-0 select-none z-[50] relative safe-area-top">
                    <button 
                        onClick={() => setMobileSidebarOpen(!mobileSidebarOpen)}
                        className="p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl cursor-pointer transition-colors duration-150 relative z-[60] touch-target flex items-center justify-center"
                        aria-label="Abrir menú"
                    >
                        <motion.div
                            animate={{ rotate: mobileSidebarOpen ? 90 : 0 }}
                            transition={{ duration: 0.2 }}
                        >
                            {mobileSidebarOpen ? <X size={18} /> : <Menu size={18} />}
                        </motion.div>
                    </button>
                    
                    <div className="flex items-center gap-2 min-w-0">
                        <div className="w-6 h-6 rounded-lg bg-indigo-600 flex items-center justify-center text-white shadow-xs shrink-0">
                            <Sparkles size={11} />
                        </div>
                        <span className="font-sans font-black text-slate-800 dark:text-white text-sm tracking-tight leading-none uppercase truncate">GTR POS</span>
                        <OfflineStatusHUD variant="compact" />
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                        {hasPermission(user, 'access_ai') && (
                            <button 
                                onClick={() => {
                                    safeDispatchEvent('open-ai-quick-commands');
                                }}
                                className="w-9 h-9 rounded-full bg-slate-50 dark:bg-[#070b13] border border-slate-200/70 dark:border-slate-800/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400 cursor-pointer hover:scale-105 active:scale-95 transition-all shadow-xs"
                                title="Llamar a la IA"
                                aria-label="Llamar a la IA"
                            >
                                <Sparkles size={13} className="text-indigo-500" />
                            </button>
                        )}
                        <button 
                            onClick={() => setDarkMode(!darkMode)}
                            className="w-9 h-9 bg-slate-50 dark:bg-[#070b13] border border-slate-200/70 dark:border-slate-800/80 rounded-xl text-slate-600 dark:text-slate-300 cursor-pointer flex items-center justify-center active:scale-95 transition"
                            aria-label="Cambiar tema"
                        >
                            {darkMode ? <Sun size={14} className="text-amber-400" /> : <Moon size={14} />}
                        </button>
                    </div>
                </header>)}

                {/* Banner de Notificación Administrativa para Control Físico Pendiente */}
                {!isKioskLocked && (user?.role === 'admin' || user?.role === 'propietario' || user?.role === 'administrador' || user?.role === 'dueño' || user?.role === 'jefe') && inventoryLock?.activeCount?.status === 'completado' && view !== 'conteo_fisico' && (
                    <div className="bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 text-white px-4 py-2 flex items-center justify-between gap-3 shadow-md z-40 shrink-0 border-b border-amber-600/40 animate-in slide-in-from-top-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-7 h-7 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
                                <AlertTriangle size={15} className="text-white" />
                            </div>
                            <div className="truncate">
                                <p className="text-xs font-black uppercase tracking-wide truncate flex items-center gap-2">
                                    <span>Control Físico #{inventoryLock.activeCount.id} Pendiente de Aprobación</span>
                                    {inventoryLock.diffCount !== undefined && inventoryLock.diffCount > 0 && (
                                        <span className="px-1.5 py-0.5 bg-rose-900/60 text-white text-[9px] font-bold rounded">
                                            {inventoryLock.diffCount} variación(es)
                                        </span>
                                    )}
                                </p>
                                <p className="text-[10px] text-amber-100 font-medium truncate hidden sm:block">
                                    El auditor ({inventoryLock.activeCount.auditor_name || 'Personal'}) concluyó el conteo ({inventoryLock.activeCount.store_name || 'Almacén'}). Revisa las variaciones para aprobar y liberar inventario.
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                            <button
                                type="button"
                                onClick={() => setView('conteo_fisico')}
                                className="px-3 py-1.5 bg-white text-amber-900 hover:bg-amber-50 rounded-xl text-[10.5px] font-black uppercase tracking-wider shadow-sm transition active:scale-95 cursor-pointer flex items-center gap-1.5"
                            >
                                <ClipboardCheck size={13} className="text-amber-700" />
                                <span>Revisar</span>
                            </button>
                        </div>
                    </div>
                )}

                {/* Main page view content display — single clean scroll ownership per view */}
                <main className={`flex-grow flex-1 min-h-0 min-w-0 relative overflow-hidden ${isKioskLocked ? 'pb-16 md:pb-0 landscape-pb-0 mobile-landscape-main-pb' : 'pb-14 md:pb-0 landscape-pb-0 mobile-landscape-main-pb'}`}>
                    <AnimatePresence mode="wait">
                        <motion.div
                            key={view}
                            initial={{ opacity: 0, y: 6 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -4 }}
                            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                            className={`h-full w-full min-h-0 min-w-0 ${
                                ['pos', 'inicio', 'historial_ventas', 'cuentas_por_cobrar', 'ventas_pendientes', 'productos', 'inventario', 'reportes', 'cajas', 'departamentos', 'devoluciones', 'analisis'].includes(view)
                                    ? 'overflow-hidden'
                                    : 'overflow-y-auto overscroll-contain touch-momentum'
                            }`}
                        >
                            <React.Suspense fallback={<LoadingViewFallback />}>
                                {view === 'inicio' && (!isKioskLocked ? <InicioView /> : <POS />)}
                                {view === 'pos' && <POS />}
                                {view === 'ventas_pendientes' && (canAccessCredits || canAccessPendingSales) && <CuentasPorCobrarView />}
                                {view === 'historial_ventas' && (hasPermission(user, 'view_sales') || isKioskLocked) && <HistorialVentasView />}
                                {view === 'cuentas_por_cobrar' && (canAccessCredits || canAccessPendingSales) && <CuentasPorCobrarView />}
                                {(view === 'productos' || view === 'inventario') && !isKioskLocked && hasPermission(user, 'view_inventory') && <Inventory />}
                                {view === 'auditoria' && !isKioskLocked && hasPermission(user, 'view_audit') && <AuditoriaView />}
                                {view === 'departamentos' && !isKioskLocked && hasPermission(user, 'view_inventory') && <DepartamentosView />}
                                {view === 'devoluciones' && !isKioskLocked && hasPermission(user, 'view_inventory') && <DevolucionesView />}
                                {view === 'reportes' && !isKioskLocked && hasPermission(user, 'view_reports') && <Dashboard />}
                                {view === 'analisis' && !isKioskLocked && hasPermission(user, 'view_reports') && <AnalisisView />}
                                {view === 'usuarios' && !isKioskLocked && isAdminUser(user) && <PermissionsConsole />}
                                {view === 'cajas' && hasPermission(user, 'manage_caja') && <CajasView />}
                                {view === 'conteo_fisico' && <PhysicalCountManager onClose={() => setView('pos')} />}
                                {view === 'configuraciones' && (!isKioskLocked || isSupervisorUnlocked) && <ConfiguracionesView />}
                                {view === 'hardware' && (!isKioskLocked || isSupervisorUnlocked) && <HardwareConfigView />}
                                {view === 'diagnostico' && !isKioskLocked && (isAdminUser(user) ? <DiagnosticoView /> : <POS />)}
                                {view === 'auditoria_forense' && !isKioskLocked && (canAccessForensicAudit(user) ? <AuditoriaForenseView /> : <POS />)}
                            </React.Suspense>
                        </motion.div>
                    </AnimatePresence>
                </main>

                {/* Mobile Bottom Navigation Bar (Non-kiosk mobile portrait phones) */}
                {!isKioskLocked && (
                    <nav className="md:hidden landscape-hide mobile-landscape-hide-chrome fixed bottom-0 left-0 right-0 min-h-14 bg-white/95 dark:bg-[#0c111e]/95 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800/80 flex justify-around items-center z-40 px-1 pt-1 safe-area-bottom shadow-lg select-none">
                        <button
                            onClick={() => setView('inicio')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full touch-target transition-colors active:scale-95 cursor-pointer ${
                                view === 'inicio' 
                                    ? 'text-blue-600 dark:text-[#38bdf8] font-black' 
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {view === 'inicio' && (
                                <motion.div
                                    layoutId="mobile-bottom-active-bar"
                                    className="absolute top-0 inset-x-3 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <Home size={18} />
                            <span className="text-[9.5px] font-black uppercase tracking-tight">Inicio</span>
                        </button>
                        <button
                            onClick={() => setView('pos')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full touch-target transition-colors active:scale-95 cursor-pointer ${
                                view === 'pos' 
                                    ? 'text-blue-600 dark:text-[#38bdf8] font-black' 
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {view === 'pos' && (
                                <motion.div
                                    layoutId="mobile-bottom-active-bar"
                                    className="absolute top-0 inset-x-3 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <ShoppingCart size={18} />
                            <span className="text-[9.5px] font-black uppercase tracking-tight">Vender</span>
                        </button>
                        <button
                            onClick={() => {
                                if (canAccessCredits || canAccessPendingSales) {
                                    setView('cuentas_por_cobrar');
                                } else {
                                    setView('historial_ventas');
                                }
                            }}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full touch-target transition-colors active:scale-95 cursor-pointer ${
                                view === 'cuentas_por_cobrar' || view === 'ventas_pendientes' || view === 'historial_ventas'
                                    ? 'text-blue-600 dark:text-[#38bdf8] font-black' 
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {(view === 'cuentas_por_cobrar' || view === 'ventas_pendientes' || view === 'historial_ventas') && (
                                <motion.div
                                    layoutId="mobile-bottom-active-bar"
                                    className="absolute top-0 inset-x-3 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <Receipt size={18} />
                            <span className="text-[9.5px] font-black uppercase tracking-tight">Ventas/CxC</span>
                        </button>
                        <button
                            onClick={() => {
                                if (hasPermission(user, 'view_inventory')) {
                                    setView('productos');
                                } else if (hasPermission(user, 'manage_caja')) {
                                    setView('cajas');
                                } else {
                                    setView('conteo_fisico');
                                }
                            }}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full touch-target transition-colors active:scale-95 cursor-pointer ${
                                view === 'productos' || view === 'inventario' || view === 'cajas' || view === 'conteo_fisico'
                                    ? 'text-blue-600 dark:text-[#38bdf8] font-black' 
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {(view === 'productos' || view === 'inventario' || view === 'cajas' || view === 'conteo_fisico') && (
                                <motion.div
                                    layoutId="mobile-bottom-active-bar"
                                    className="absolute top-0 inset-x-3 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <PackageSearch size={18} />
                            <span className="text-[9.5px] font-black uppercase tracking-tight">Stock/Caja</span>
                        </button>
                        <button
                            onClick={() => setMobileSidebarOpen(true)}
                            className="flex flex-col items-center justify-center gap-0.5 flex-1 h-full touch-target text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors active:scale-95 cursor-pointer"
                        >
                            <Menu size={18} />
                            <span className="text-[9.5px] font-black uppercase tracking-tight">Más</span>
                        </button>
                    </nav>
                )}

                {/* Touch-optimized Bottom Navigation Bar for Kiosk Mobile Portrait */}
                {isKioskLocked && (
                    <div className="md:hidden landscape-hide mobile-landscape-hide-chrome fixed bottom-0 left-0 right-0 min-h-16 bg-white/95 dark:bg-[#0c111e]/95 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800/80 flex justify-around items-center z-50 px-1 pt-1 safe-area-bottom shadow-2xl select-none">
                        <button
                            onClick={() => setView('pos')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 transition-colors active:scale-95 touch-target ${
                                view === 'pos' 
                                    ? 'text-blue-600 dark:text-[#38bdf8]' 
                                    : 'text-slate-500 dark:text-slate-400 hover:text-blue-500'
                            }`}
                        >
                            {view === 'pos' && (
                                <motion.div
                                    layoutId="kiosk-bottom-active-bar"
                                    className="absolute top-0 inset-x-2 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <ShoppingCart size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Ventas</span>
                        </button>
                        {canAccessPendingSales && (
                            <button
                                onClick={() => setView('cuentas_por_cobrar')}
                                className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 transition-colors active:scale-95 touch-target ${
                                    view === 'cuentas_por_cobrar' || view === 'ventas_pendientes'
                                        ? 'text-blue-600 dark:text-[#38bdf8]' 
                                        : 'text-slate-500 dark:text-slate-400 hover:text-blue-500'
                                }`}
                            >
                                {(view === 'cuentas_por_cobrar' || view === 'ventas_pendientes') && (
                                    <motion.div
                                        layoutId="kiosk-bottom-active-bar"
                                        className="absolute top-0 inset-x-2 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                        transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                    />
                                )}
                                <Clock size={17} />
                                <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Pendient.</span>
                            </button>
                        )}
                        <button
                            onClick={() => setView('cajas')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 transition-colors active:scale-95 touch-target ${
                                view === 'cajas' 
                                    ? 'text-blue-600 dark:text-[#38bdf8]' 
                                    : 'text-slate-500 dark:text-slate-400 hover:text-blue-500'
                            }`}
                        >
                            {view === 'cajas' && (
                                <motion.div
                                    layoutId="kiosk-bottom-active-bar"
                                    className="absolute top-0 inset-x-2 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <Landmark size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Mi Caja</span>
                        </button>
                        <button
                            onClick={() => setView('historial_ventas')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 transition-colors active:scale-95 touch-target ${
                                view === 'historial_ventas' 
                                    ? 'text-blue-600 dark:text-[#38bdf8]' 
                                    : 'text-slate-500 dark:text-slate-400 hover:text-blue-500'
                            }`}
                        >
                            {view === 'historial_ventas' && (
                                <motion.div
                                    layoutId="kiosk-bottom-active-bar"
                                    className="absolute top-0 inset-x-2 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <Receipt size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Historial</span>
                        </button>
                        <button
                            onClick={() => setView('conteo_fisico')}
                            className={`relative flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 transition-colors active:scale-95 touch-target ${
                                view === 'conteo_fisico' 
                                    ? 'text-blue-600 dark:text-[#38bdf8]' 
                                    : 'text-slate-500 dark:text-slate-400 hover:text-blue-500'
                            }`}
                        >
                            {view === 'conteo_fisico' && (
                                <motion.div
                                    layoutId="kiosk-bottom-active-bar"
                                    className="absolute top-0 inset-x-2 h-0.5 rounded-full bg-blue-600 dark:bg-[#38bdf8]"
                                    transition={{ type: "spring", stiffness: 450, damping: 32 }}
                                />
                            )}
                            <ClipboardCheck size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Conteo</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setIsSupervisorModalOpen(true)}
                            className="flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 text-amber-500 hover:text-amber-600 active:scale-95 transition-transform cursor-pointer touch-target"
                            title="Desbloqueo de Supervisor"
                        >
                            <ShieldCheck size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Superv.</span>
                        </button>
                        <button
                            onClick={handleSafeLogout}
                            className="flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 h-full px-0.5 py-1 text-rose-500 hover:text-rose-600 active:scale-95 transition-transform cursor-pointer touch-target"
                        >
                            <LogOut size={17} />
                            <span className="text-[8px] font-black uppercase tracking-tight truncate max-w-full">Salir</span>
                        </button>
                    </div>
                )}
            </div>

            {/* Devices telemetry popup modal */}
            <AnimatePresence>
            {showDevicesModal && (
                <div key="devices-modal-root" className="fixed inset-0 z-[100] flex items-center justify-center p-4">
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.16 }}
                        className="absolute inset-0 bg-slate-950/50 backdrop-blur-xs"
                        onClick={() => setShowDevicesModal(false)}
                    />
                    <motion.div
                        initial={{ opacity: 0, scale: 0.96, y: 8 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.96, y: 6 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-white dark:bg-[#0c111e] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 max-w-sm w-full relative z-10 flex flex-col gap-4 shadow-2xl select-none"
                    >
                        <div className="flex items-center gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800/60 text-indigo-500">
                            <Smartphone size={16} />
                            <h3 className="font-extrabold text-xs uppercase tracking-wider text-slate-800 dark:text-white">Dispositivos Vinculados</h3>
                        </div>
                        <p className="text-[10.5px] font-semibold text-slate-400 leading-normal">
                            Tu licencia premium activa de **GTR POS v2.0** permite conectar terminales móviles ilimitados (smartphones o tabletas) para la toma de comandas móviles en salón.
                        </p>
                        
                        <div className="flex flex-col gap-2 border border-slate-100 dark:border-slate-800 p-2.5 rounded-2xl bg-slate-50/50 dark:bg-black/25">
                            <div className="flex items-center justify-between text-[11px] font-bold p-2 bg-white dark:bg-black/10 border border-slate-100 rounded-xl">
                                <div className="flex flex-col">
                                    <span className="text-slate-800 dark:text-slate-200">Balanza de Caja RS-232</span>
                                    <span className="text-[9px] font-medium text-slate-400 dark:text-slate-500 mt-0.5 flex items-center gap-1">
                                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                                        Latencia: {deviceLatencies.balanza} ms
                                    </span>
                                </div>
                                <span className="text-emerald-500 text-[9px] font-black uppercase tracking-wider bg-emerald-500/10 px-2 py-0.5 rounded-lg">ONLINE</span>
                            </div>
                            <div className="flex items-center justify-between text-[11px] font-bold p-2 bg-white dark:bg-black/10 border border-slate-100 rounded-xl">
                                <div className="flex flex-col">
                                    <span className="text-slate-800 dark:text-slate-200">Impresora Fiscal Térmica</span>
                                    <span className="text-[9px] font-medium text-slate-400 dark:text-slate-500 mt-0.5 flex items-center gap-1">
                                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                                        Latencia: {deviceLatencies.impresora} ms
                                    </span>
                                </div>
                                <span className="text-emerald-500 text-[9px] font-black uppercase tracking-wider bg-emerald-500/10 px-2 py-0.5 rounded-lg">ONLINE</span>
                            </div>
                        </div>

                        {/* Network and latency diagnostics footer panel */}
                        <div className="border-t border-slate-100 dark:border-slate-850/60 pt-3.5 flex flex-col gap-2.5">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400">
                                    <Activity size={13} className="animate-pulse text-indigo-500" />
                                    <span className="text-[9.5px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300">Latencia de Red / Hardware</span>
                                </div>
                                <button 
                                    onClick={runDevicePingTest}
                                    disabled={pingingDevices}
                                    className="text-[9px] font-extrabold uppercase tracking-widest text-indigo-500 hover:text-indigo-600 dark:hover:text-indigo-400 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                >
                                    {pingingDevices ? (
                                        <>
                                            <Loader2 size={9} className="animate-spin" />
                                            Midiendo...
                                        </>
                                    ) : (
                                        "Diagnosticar"
                                    )}
                                </button>
                            </div>

                            <div className="grid grid-cols-3 gap-2">
                                <div className="flex flex-col gap-0.5 p-2 bg-slate-50/40 dark:bg-black/15 rounded-xl border border-slate-100 dark:border-slate-850/40 text-center">
                                    <span className="text-[8.5px] font-black text-slate-400 uppercase tracking-tight">Balanza</span>
                                    <span className="font-mono text-[11px] font-extrabold text-emerald-500 dark:text-emerald-400">
                                        {deviceLatencies.balanza} ms
                                    </span>
                                    <span className="text-[7.5px] font-bold text-slate-450 uppercase tracking-tighter">Excelente</span>
                                </div>
                                <div className="flex flex-col gap-0.5 p-2 bg-slate-50/40 dark:bg-black/15 rounded-xl border border-slate-100 dark:border-slate-850/40 text-center">
                                    <span className="text-[8.5px] font-black text-slate-400 uppercase tracking-tight">Impresora</span>
                                    <span className="font-mono text-[11px] font-extrabold text-emerald-500 dark:text-emerald-400">
                                        {deviceLatencies.impresora} ms
                                    </span>
                                    <span className="text-[7.5px] font-bold text-slate-450 uppercase tracking-tighter">Excelente</span>
                                </div>
                                <div className="flex flex-col gap-0.5 p-2 bg-slate-50/40 dark:bg-black/15 rounded-xl border border-slate-100 dark:border-slate-850/40 text-center">
                                    <span className="text-[8.5px] font-black text-slate-400 uppercase tracking-tight">GTR Cloud</span>
                                    <span className={`font-mono text-[11px] font-extrabold ${deviceLatencies.server < 50 ? 'text-emerald-500 dark:text-emerald-400' : deviceLatencies.server < 100 ? 'text-amber-500' : 'text-rose-500'}`}>
                                        {deviceLatencies.server} ms
                                    </span>
                                    <span className={`text-[7.5px] font-bold uppercase tracking-tighter ${deviceLatencies.server < 50 ? 'text-emerald-500' : deviceLatencies.server < 100 ? 'text-amber-500' : 'text-rose-500'}`}>
                                        {deviceLatencies.server < 50 ? 'Excelente' : deviceLatencies.server < 100 ? 'Estable' : 'Lento'}
                                    </span>
                                </div>
                            </div>
                        </div>

                        <button 
                            onClick={() => setShowDevicesModal(false)}
                            className="w-full py-2.5 bg-slate-100 hover:bg-slate-200 active:scale-[0.985] text-slate-700 text-xs font-extrabold rounded-xl uppercase transition cursor-pointer dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 mt-1"
                        >
                            Cerrar
                        </button>
                    </motion.div>
                </div>
            )}
            </AnimatePresence>

            {/* S.I.T.A. Autonomous AI Test & Healing Pilot HUD */}
            <AnimatePresence>
                {isAutonomousTesting && (
                    <motion.div
                        initial={{ opacity: 0, y: 50, scale: 0.95 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 30, scale: 0.95 }}
                        className="fixed bottom-6 left-6 right-6 md:left-auto md:right-6 md:w-[420px] bg-slate-950/95 backdrop-blur-xl border border-indigo-500/35 rounded-3xl p-5 shadow-2xl z-50 text-white flex flex-col gap-3"
                        id="autonomous-hud"
                    >
                        <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                            <div className="flex items-center gap-2">
                                <div className="relative">
                                    <span className="flex h-2.5 w-2.5">
                                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75 animate-[ping_1.5s_linear_infinite]"></span>
                                        <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-indigo-500"></span>
                                    </span>
                                </div>
                                <span className="text-[10px] font-black uppercase tracking-widest text-indigo-300">Piloto Autónomo QA Integrado</span>
                            </div>
                            <span className="text-[11px] font-mono text-slate-400 font-bold">
                                Paso {autonomousStep + 1} de 5 ({Math.round(((autonomousStep + 1) / 5) * 100)}%)
                            </span>
                        </div>

                        <div className="space-y-1">
                            <h4 className="text-xs font-black uppercase text-indigo-150 flex items-center gap-1.5 leading-none">
                                <span className="text-indigo-400 animate-pulse text-[8px]">●</span>
                                {autonomousStep === 0 && "Inicializando Heurística S.I.T.A."}
                                {autonomousStep === 1 && "Verificando Latencia y Red de APIs"}
                                {autonomousStep === 2 && "Validando Vistas Principales (DOM Rendering)"}
                                {autonomousStep === 3 && "Corriendo Simulador de Redondeo Absoluto"}
                                {autonomousStep === 4 && "Generando Reporte y Propuesta GTR"}
                                {autonomousStep === 5 && "Auditoría de Integridad Completada"}
                            </h4>
                            <p className="text-[10px] text-slate-350 leading-relaxed font-normal">
                                {autonomousStep === 0 && "Estableciendo conexión en cola... Sincronizando el compilador estático local contra el entorno de pruebas."}
                                {autonomousStep === 1 && "Disparando pings REST asíncronos a productos, cuentas, configuraciones y almacenamiento SQLite."}
                                {autonomousStep === 2 && "Ejecutando recorrido visual. Conduciendo el navegador de forma remota por el terminal de ventas, inventario y dashboards."}
                                {autonomousStep === 3 && "Realizando 100 cálculos en paralelo simulando tasas bolivianas y redondeo sin residuo decimal."}
                                {autonomousStep === 4 && "Compilando descubrimientos. Invocando auditoría Gemini AI para generar soluciones."}
                                {autonomousStep === 5 && "Secuencia exitosa. Retornando al terminal de diagnóstico con soluciones en disco."}
                            </p>
                        </div>

                        {/* Interactive live log terminal inside the HUD */}
                        <div className="bg-black/40 border border-white/5 rounded-xl p-3 h-24 overflow-y-auto font-mono text-[9px] text-emerald-400 leading-normal space-y-1">
                            {autonomousLogs.slice(-6).map((log, index) => (
                                <div key={index} className="truncate select-all cursor-text text-start">
                                    {log}
                                </div>
                            ))}
                        </div>

                        {/* HUD Footer progress line */}
                        <div className="space-y-2">
                            <div className="relative w-full bg-white/10 rounded-full h-1 overflow-hidden">
                                <motion.div 
                                    className="bg-indigo-500 h-1 rounded-full absolute left-0 top-0 bottom-0"
                                    animate={{ width: `${((autonomousStep + 1) / 5) * 100}%` }}
                                    transition={{ duration: 0.3 }}
                                />
                            </div>

                            <div className="flex gap-2">
                                <button
                                    onClick={() => {
                                        setIsAutonomousTesting(false);
                                        setAutonomousStep(0);
                                        setAutonomousLogs(prev => [...prev, "[!] Secuencia interrumpida manualmente por el operador."]);
                                        setView('diagnostico');
                                    }}
                                    className="w-full py-1.5 bg-white/10 hover:bg-white/15 rounded-lg text-[9px] font-bold uppercase tracking-wider text-slate-300 transition cursor-pointer"
                                >
                                    Detener Secuencia
                                </button>
                            </div>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {globalNotification && (
                <div className={`fixed bottom-6 right-6 p-4 rounded-xl shadow-2xl z-[20000] flex items-center gap-3 text-white max-w-sm animate-in slide-in-from-bottom-5 ${
                    globalNotification.type === "success"
                        ? "bg-emerald-600"
                        : globalNotification.type === "warn" || globalNotification.type === "warning"
                            ? "bg-amber-500"
                            : globalNotification.type === "info"
                                ? "bg-indigo-600"
                                : "bg-rose-600"
                }`}>
                    <div className="flex-1 font-bold text-sm">
                        {globalNotification.message}
                    </div>
                </div>
            )}

            {/* AI Voice modality interactive assistant - hidden in Kiosk Mode */}
            {!isKioskLocked && hasPermission(user, 'access_ai') && <AudioVoice />}

            {/* Offline Control Center & Diagnostics Modal */}
            <OfflineManagerModal 
                isOpen={isOfflineModalOpen} 
                onClose={() => setIsOfflineModalOpen(false)} 
            />

            {/* PWA Direct Installation & Standalone Launcher Modal */}
            <PWAInstallModal
                isOpen={isPwaInstallModalOpen}
                onClose={() => setIsPwaInstallModalOpen(false)}
            />

            {/* Kiosk Mode Temporary Supervisor Unlock Modal */}
            <SupervisorUnlockModal
                isOpen={isSupervisorModalOpen}
                actionLabel={supervisorPendingAction?.label || null}
                onClose={() => {
                    setIsSupervisorModalOpen(false);
                    setSupervisorPendingAction(null);
                }}
                onSuccess={(sup, supToken) => {
                    if (typeof window !== 'undefined') {
                        (window as any).__gtrSupervisorToken = supToken || null;
                        (window as any).__gtrSupervisorUnlocked = true;
                        (window as any).__gtrIsKioskLocked = false;
                    }
                    setIsSupervisorUnlocked(true);
                    setSupervisorInfo(sup);
                    const pendingCb = supervisorPendingAction?.callback;
                    setSupervisorPendingAction(null);
                    if (pendingCb) {
                        pendingCb();
                    }
                    if (typeof fetchProducts === 'function') {
                        fetchProducts().catch(() => {});
                    }
                    if (showNotification) {
                        showNotification(`Terminal desbloqueada por supervisor ${sup.username} (${sup.role}).`, 'success');
                    }
                }}
            />

            {/* Persistent Supervisor Status Badge when temporarily unlocked */}
            {isSupervisorUnlocked && (
                <div className="fixed top-3 right-4 z-[90] flex items-center gap-2.5 bg-amber-500 text-slate-950 px-3.5 py-1.5 rounded-full shadow-2xl border border-amber-400 text-xs font-black animate-in fade-in slide-in-from-top-3 select-none">
                    <ShieldCheck size={16} />
                    <span>Supervisión: {supervisorInfo?.username || 'Activo'}</span>
                    <button
                        type="button"
                        onClick={() => {
                            relockKiosk();
                            if (showNotification) showNotification("Modo Kiosco rebloqueado.", "info");
                        }}
                        className="ml-1 px-2.5 py-0.5 bg-slate-950 hover:bg-slate-800 text-white rounded-full text-[10px] font-bold uppercase transition cursor-pointer"
                        title="Rebloquear Kiosco inmediatamente"
                    >
                        Bloquear
                    </button>
                </div>
            )}
        </div>
    );
}

export default function App() {
    return (
        <ErrorBoundary>
            <AppProvider>
                <AppLayout />
            </AppProvider>
        </ErrorBoundary>
    );
}
