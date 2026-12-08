import React from 'react';
import { useApp } from '../context/AppContext';
import { Wifi, WifiOff, RefreshCw } from 'lucide-react';

interface OfflineStatusHUDProps {
    variant?: 'compact' | 'full' | 'sidebar' | 'badge';
    onOpenModal?: () => void;
}

export const OfflineStatusHUD: React.FC<OfflineStatusHUDProps> = ({ variant = 'compact', onOpenModal }) => {
    const {
        isOffline,
        isSyncing,
        networkLatency,
        networkQuality,
        setIsOfflineModalOpen,
        syncError
    } = useApp();

    const handleClick = () => {
        if (onOpenModal) {
            onOpenModal();
        } else if (setIsOfflineModalOpen) {
            setIsOfflineModalOpen(true);
        }
    };

    const isCloudDown = isOffline || networkQuality === 'offline';

    if (variant === 'sidebar') {
        return (
            <button
                type="button"
                onClick={handleClick}
                id="sidebar-offline-status-hud"
                className={`w-full text-left flex items-center justify-between p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border transition-all cursor-pointer group shadow-2xs ${
                    isCloudDown
                        ? 'border-rose-300 dark:border-rose-800/80 hover:border-rose-400'
                        : 'border-slate-200/70 dark:border-slate-800 hover:border-indigo-400 dark:hover:border-indigo-500'
                }`}
                title="Monitor En Línea y Estado Cloud Firestore"
            >
                <div className="flex items-center gap-2.5 min-w-0">
                    <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                        isSyncing
                            ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                            : isCloudDown
                                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                                : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    }`}>
                        {isSyncing ? (
                            <RefreshCw size={14} className="animate-spin" />
                        ) : isCloudDown ? (
                            <WifiOff size={14} className="animate-pulse" />
                        ) : (
                            <Wifi size={14} />
                        )}
                    </div>
                    <div className="flex flex-col min-w-0">
                        <div className="flex items-center gap-1.5">
                            <span className={`text-[11px] font-black truncate ${
                                isCloudDown
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : 'text-slate-800 dark:text-slate-200'
                            }`}>
                                {isSyncing ? 'Sincronizando Nube' : isCloudDown ? 'Sin Conexión' : 'En Línea · Nube OK'}
                            </span>
                            {networkLatency !== null && !isCloudDown && (
                                <span className="text-[9px] font-mono font-bold text-slate-400 dark:text-slate-500">
                                    {networkLatency}ms
                                </span>
                            )}
                        </div>
                        <span className="text-[9px] font-medium text-slate-500 dark:text-slate-400 truncate">
                            {isCloudDown
                                ? (syncError ? 'Nube desconectada' : 'Conexión en vivo requerida')
                                : 'Cloud Firestore al día'}
                        </span>
                    </div>
                </div>

                <span className="text-[9px] font-bold text-slate-400 group-hover:text-indigo-500 transition-colors shrink-0">
                    Estado
                </span>
            </button>
        );
    }

    return (
        <button
            type="button"
            onClick={handleClick}
            id="compact-offline-status-hud"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer shadow-2xs ${
                isSyncing
                    ? 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/25 hover:bg-blue-500/25'
                    : isCloudDown
                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/30 hover:bg-rose-500/25'
                        : networkQuality === 'unstable'
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 hover:bg-amber-500/25'
                            : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 hover:bg-emerald-500/25'
            }`}
            title="Monitor En Línea y Cloud Firestore: Haz clic para diagnosticar conexión y sincronización"
        >
            {isSyncing ? (
                <>
                    <RefreshCw size={11} className="animate-spin" />
                    <span>Sincronizando</span>
                </>
            ) : isCloudDown ? (
                <>
                    <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                    <span>Sin Conexión</span>
                </>
            ) : (
                <>
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    <span>En Línea · Nube</span>
                    {networkLatency !== null && (
                        <span className="text-[9px] font-mono opacity-80 lowercase">
                            {networkLatency}ms
                        </span>
                    )}
                </>
            )}
        </button>
    );
};

export default OfflineStatusHUD;
