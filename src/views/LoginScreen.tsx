import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
    Lock, Eye, EyeOff, ShieldAlert, 
    RefreshCw, UserCheck, KeySquare, Store, Zap
} from 'lucide-react';
import { useAppContext } from '../context/AppContext';
import { validateVersionOnLogin, CLIENT_VERSION } from '../utils/versionCheck';
import { hardRefreshApp } from '../utils/appRefresh';
import { 
    setCachedUserProfile, 
    setCachedAuthToken, 
    clearAuthCache 
} from '../utils/localForageCache';
import {
    getBoliviaDateString,
    performDailyDeepDeviceWipe
} from '../utils/offlineStorage';

export default function LoginScreen() {
    const { setUser, fetchProducts, fetchClients, fetchExchangeRate, fetchDepartments } = useAppContext();
    const [username, setUsername] = useState(() => {
        return localStorage.getItem('last_logged_username') || '';
    });
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    
    // Status states
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(() => {
        const savedErr = sessionStorage.getItem('gtr_login_last_error');
        if (savedErr) {
            sessionStorage.removeItem('gtr_login_last_error');
            return savedErr;
        }
        return null;
    });

    useEffect(() => {
        const lastUser = localStorage.getItem('last_logged_username');
        if (lastUser && !username) {
            setUsername(lastUser);
        }
    }, []);

    const handleLogin = async (e: React.FormEvent) => {
        e.preventDefault();
        const cleanUsername = username.trim();
        const cleanPassword = password.trim();

        if (!cleanUsername || !cleanPassword) {
            setError("Por favor, rellene todos los campos de acceso.");
            return;
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
            setError("Conexión a internet requerida: Conecte su dispositivo para iniciar sesión contra la Base de Datos Principal.");
            return;
        }

        setLoading(true);
        setError(null);
        sessionStorage.removeItem('gtr_login_last_error');

        try {
            // 1. Deep wipe all old device storage, caches, and queues before authenticating online
            await performDailyDeepDeviceWipe(false);
            localStorage.setItem('last_logged_username', cleanUsername);

            // 2. Authoritative 100% Online Authentication against the main server database
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-cache, no-store, must-revalidate'
                },
                cache: 'no-store',
                body: JSON.stringify({ username: cleanUsername, password: cleanPassword })
            });

            const contentType = res.headers.get("content-type") || "";
            let data: any = null;

            if (contentType.includes("application/json")) {
                try {
                    data = await res.json();
                } catch {
                    data = null;
                }
            }

            if (res.ok && data && data.user) {
                const todayBolivia = data.session_date || getBoliviaDateString();
                localStorage.setItem('gtr_session_date', todayBolivia);
                localStorage.setItem('last_logged_username', cleanUsername);

                if (data.token) {
                    await setCachedAuthToken(data.token);
                }

                await setCachedUserProfile(data.user);

                // Check server version before entering
                const versionCheck = await validateVersionOnLogin(data, {
                    clientVersionOverride: CLIENT_VERSION,
                    onVersionMismatch: (result) => {
                        console.warn(`[Login] Client is outdated: local v${result.clientVersion} vs server v${result.serverVersion}`);
                    }
                });

                if (versionCheck.isOutdated) {
                    sessionStorage.setItem('gtr_login_last_error', `Nueva versión disponible (v${versionCheck.serverVersion}). Actualizando terminal...`);
                    await hardRefreshApp();
                    return;
                }

                setUser(data.user);

                // Immediately pull fresh live catalog and data from the main database
                Promise.allSettled([
                    fetchProducts(undefined, true),
                    fetchClients(),
                    fetchExchangeRate(),
                    fetchDepartments()
                ]);
            } else {
                await clearAuthCache();
                setUser(null);

                let errMsg = "Credenciales inválidas de terminal de caja.";
                if (data && data.error) {
                    errMsg = data.error;
                } else if (res.status === 502 || res.status === 503 || res.status === 504) {
                    errMsg = "El servidor fiscal se está actualizando o reiniciando. Reintente en unos segundos.";
                } else if (res.status === 404) {
                    errMsg = "Servicio fiscal no disponible temporalmente.";
                }
                setError(errMsg);
            }
        } catch (err: any) {
            await clearAuthCache();
            setUser(null);
            const errMsg = "Error de conexión en vivo con el servidor principal: Verifique su acceso a internet e intente nuevamente.";
            setError(errMsg);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div id="login-container" className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-50 dark:bg-[#070a10] select-none text-slate-900 overflow-y-auto">
            
            {/* Ambient Background Glow matching POS style */}
            <div className="absolute top-1/4 left-1/4 w-80 h-80 bg-indigo-500/5 dark:bg-indigo-500/5 rounded-full blur-[110px] pointer-events-none" />
            <div className="absolute bottom-1/4 right-1/4 w-80 h-80 bg-[#6366f1]/5 dark:bg-[#6366f1]/5 rounded-full blur-[110px] pointer-events-none" />

            <motion.div 
                initial={{ opacity: 0, y: 12, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                className="w-full max-w-[420px] bg-white dark:bg-[#0c111e] rounded-[28px] border border-slate-200/80 dark:border-slate-800/80 shadow-2xl shadow-slate-900/10 dark:shadow-black/40 p-7 md:p-8 relative z-10"
            >
                {/* Brand Identity */}
                <div className="flex flex-col items-center text-center gap-3 mb-7">
                    <div className="w-13 h-13 rounded-2xl bg-indigo-600 flex items-center justify-center text-white shadow-lg shadow-indigo-600/20">
                        <Store size={24} className="text-white" />
                    </div>
                    <div>
                        <h2 className="font-sans font-extrabold text-2xl tracking-tight text-slate-900 dark:text-white leading-tight uppercase">
                            DIGITAL STORE
                        </h2>
                        <div className="flex items-center justify-center gap-1.5 mt-1.5 text-slate-500 dark:text-slate-400">
                            <Zap size={11} className="text-emerald-500 shrink-0" />
                            <p className="text-[11px] font-semibold tracking-wide">
                                Conexión 100% en Línea · Sesión Diaria Verificada
                            </p>
                        </div>
                    </div>
                </div>

                {/* Main Error Alert */}
                <AnimatePresence mode="wait">
                    {error && (
                        <motion.div 
                            key={error}
                            initial={{ opacity: 0, y: -4 }}
                            animate={{ opacity: 1, y: 0, x: [0, -5, 5, -3, 3, 0] }}
                            exit={{ opacity: 0, y: -4 }}
                            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
                            className="p-3 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 rounded-2xl flex items-start gap-2.5 text-rose-700 dark:text-rose-300 text-xs font-semibold leading-normal mb-5"
                        >
                            <ShieldAlert className="shrink-0 mt-0.5 text-rose-500" size={15} />
                            <span>{error}</span>
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* Login Form */}
                <form 
                    onSubmit={handleLogin}
                    className="flex flex-col gap-4"
                >
                    {/* Username input */}
                    <div className="flex flex-col gap-1.5">
                        <label className="text-[11px] font-bold tracking-wide text-slate-500 dark:text-slate-400 px-1">
                            Usuario de Licencia
                        </label>
                        <div className="relative group">
                            <input 
                                type="text"
                                placeholder="Ej. admin o roby"
                                className="w-full py-3.5 pl-10 pr-4 bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 rounded-2xl text-xs font-semibold leading-normal focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-slate-900 dark:text-white transition-all duration-150"
                                value={username}
                                onChange={e => setUsername(e.target.value)}
                                disabled={loading}
                                autoFocus={!username}
                            />
                            <UserCheck size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 group-focus-within:text-indigo-500 transition-colors" />
                        </div>
                    </div>

                    {/* Password input with visual toggle */}
                    <div className="flex flex-col gap-1.5">
                        <div className="flex justify-between items-center px-1">
                            <label className="text-[11px] font-bold tracking-wide text-slate-500 dark:text-slate-400">
                                Contraseña
                            </label>
                        </div>
                        <div className="relative group">
                            <input 
                                type={showPassword ? "text" : "password"}
                                placeholder="Ingrese contraseña de caja"
                                className="w-full py-3.5 pl-10 pr-11 bg-slate-50 dark:bg-[#070b13] border border-slate-200 dark:border-slate-800 rounded-2xl text-xs font-semibold leading-normal focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-slate-900 dark:text-white transition-all duration-150 font-mono tracking-wide"
                                value={password}
                                onChange={e => setPassword(e.target.value)}
                                disabled={loading}
                                autoFocus={!!username}
                            />
                            <Lock size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 group-focus-within:text-indigo-500 transition-colors" />
                            
                            {/* Small eye preview switcher */}
                            <button
                                type="button"
                                onClick={() => setShowPassword(!showPassword)}
                                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer p-1.5 rounded-lg hover:bg-slate-200/60 dark:hover:bg-slate-800 transition select-none active:scale-95"
                                title={showPassword ? "Ocultar Contraseña" : "Mostrar Contraseña"}
                                aria-label={showPassword ? "Ocultar Contraseña" : "Mostrar Contraseña"}
                            >
                                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                            </button>
                        </div>
                    </div>

                    {/* Submit Login Button */}
                    <button 
                        type="submit"
                        disabled={loading}
                        className="w-full py-3.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-2xl text-xs font-extrabold uppercase tracking-wider transition-all duration-150 flex items-center justify-center gap-2 shadow-lg shadow-indigo-600/20 hover:shadow-indigo-600/30 cursor-pointer disabled:opacity-50 select-none mt-2 active:scale-[0.985]"
                    >
                        {loading ? (
                            <>
                                <RefreshCw size={14} className="animate-spin" />
                                <span>Validando en Servidor...</span>
                            </>
                        ) : (
                            <>
                                <KeySquare size={14} />
                                <span>Ingresar al Sistema</span>
                            </>
                        )}
                    </button>
                </form>

                {/* Footer terms / secure notice */}
                <div className="mt-7 pt-4 border-t border-slate-100 dark:border-slate-800/70 text-center flex flex-col gap-1 pointer-events-none">
                    <span className="text-[10px] font-mono font-bold text-slate-400 dark:text-slate-500 tracking-wider leading-none">
                        GTR POS v{CLIENT_VERSION}
                    </span>
                    <span className="text-[10px] font-medium text-slate-400 dark:text-slate-500 leading-none">
                        Fuente Única de Verdad en Servidor Principal
                    </span>
                </div>
            </motion.div>
        </div>
    );
}
