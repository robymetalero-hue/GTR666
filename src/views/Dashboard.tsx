import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useAppContext } from '../context/AppContext';
import { 
    TrendingUp, AlertTriangle, RefreshCw, BarChart2, ShieldAlert, DollarSign, Wallet, 
    ArrowUpRight, ArrowDownRight, Sparkles, BrainCircuit, Loader2, Clock, Users,
    Filter, CreditCard, ShoppingBag, Layers, Percent, Zap, ChevronRight, BarChart3, PieChart as PieIcon,
    Share2, Copy, Download, Check, X, MessageSquare
} from 'lucide-react';
import { 
    AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, 
    PieChart, Pie, Cell, Legend, BarChart, Bar, LineChart, Line
} from 'recharts';
import DateRangePicker, { DateRange } from '../components/DateRangePicker';
import ThreeDHourlySalesChart from '../components/ThreeDHourlySalesChart';
import Phase3ResiliencePanel from '../components/Phase3ResiliencePanel';
import { backupDatabaseToDrive } from "../utils/driveBackup";
import { hasPermission, isAdminUser } from "../utils/permissions";

const CardSkeleton = () => (
    <div className="bg-white dark:bg-[#0c111e] p-6 rounded-[28px] border border-slate-200/60 dark:border-slate-850/40 shadow-xl shadow-slate-200/20 dark:shadow-slate-900/40 animate-pulse">
        <div className="flex items-center justify-between mb-4">
            <div className="w-10 h-10 bg-slate-200 dark:bg-slate-800 rounded-2xl"></div>
            <div className="w-8 h-8 bg-slate-200 dark:bg-slate-800 rounded-full"></div>
        </div>
        <div className="h-4 bg-slate-200 dark:bg-slate-800 rounded w-1/2 mb-2"></div>
        <div className="h-8 bg-slate-200 dark:bg-slate-800 rounded w-3/4"></div>
    </div>
);

export default function Dashboard() {
    const { user, fetchProducts, exchangeRate } = useAppContext();
    const [chartType, setChartType] = useState<'area' | 'bar' | 'line'>('area');
    const [sellerId, setSellerId] = useState<string>('all');
    const [paymentMethodFilter, setPaymentMethodFilter] = useState<string>('all');
    
    const [dateRange, setDateRange] = useState<DateRange>(() => {
        const today = new Date();
        const formatDate = (d: Date) => {
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            return `${yyyy}-${mm}-${dd}`;
        };
        const prior = new Date();
        prior.setDate(today.getDate() - 6);
        return {
            startDate: formatDate(prior),
            endDate: formatDate(today),
            preset: '7days'
        };
    });

    const [stats, setStats] = useState({
        salesToday: 0,
        profitToday: 0,
        sellers: [] as any[],
        periodSummary: {
            totalSales: 0,
            totalProfit: 0,
            positiveItemsProfitBob: 0,
            belowCostLossBob: 0,
            totalTx: 0,
            totalItems: 0,
            avgTicket: 0,
            avgItemsPerTicket: 0,
            profitMarginPct: 0,
            prevPeriodSales: 0,
            prevPeriodProfit: 0,
            prevPeriodTx: 0,
            growthSalesPct: 0,
            growthProfitPct: 0,
            growthTxPct: 0
        },
        belowCostItems: [] as any[],
        lowStock: [] as any[],
        topProducts: [] as any[],
        salesTrend: [] as any[],
        paymentDistribution: [] as any[],
        hourlySales: [] as any[]
    });

    const canSeeProfits = isAdminUser(user) || hasPermission(user, 'view_profits') || hasPermission(user, 'view_profits_admin');

    const [loading, setLoading] = useState(true);
    const [insights, setInsights] = useState<any[]>([]);
    const [loadingInsights, setLoadingInsights] = useState(false);
    const [notification, setNotification] = useState<{ message: string; type: 'success' | 'warn' | 'error' } | null>(null);

    // Profitability Report & Executive Summary states
    const [profitabilityData, setProfitabilityData] = useState<{ byCategory: any[]; bySeller: any[]; totals: any }>({
        byCategory: [],
        bySeller: [],
        totals: { unitsSold: 0, grossSalesBob: 0, discountsBob: 0, returnsBob: 0, netSalesBob: 0, cogsBob: 0, netProfitBob: 0, marginPct: 0 }
    });
    const [loadingProfitability, setLoadingProfitability] = useState(false);
    const [profitabilityTab, setProfitabilityTab] = useState<'categories' | 'sellers'>('categories');

    const [isExecSummaryOpen, setIsExecSummaryOpen] = useState(false);
    const [execSummaryDate, setExecSummaryDate] = useState<string>(() => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    });
    const [execSummaryData, setExecSummaryData] = useState<any | null>(null);
    const [loadingExecSummary, setLoadingExecSummary] = useState(false);

    const showNotification = (message: string, type: 'success' | 'warn' | 'error' = 'success') => {
        setNotification({ message, type });
        setTimeout(() => {
            setNotification(null);
        }, 5000);
    };

    const loadStats = async () => {
        setLoading(true);
        try {
            const queryParams = new URLSearchParams({
                startDate: dateRange.startDate,
                endDate: dateRange.endDate,
                compare: String(!!dateRange.compare),
                sellerId,
                paymentMethod: paymentMethodFilter
            });
            
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timeoutId = controller ? setTimeout(() => controller.abort(), 6000) : null;

            const res = await fetch(`/api/dashboard?${queryParams.toString()}`, {
                signal: controller?.signal
            }).catch(() => null);

            if (timeoutId) clearTimeout(timeoutId);

            if (res && res.ok) {
                const data = await res.json().catch(() => null);
                if (data) {
                    setStats(data);
                }
            }
        } catch {
            // Keep existing stats on transient network hiccup
        } finally {
            setLoading(false);
        }
    };

    const loadInsights = async () => {
        setLoadingInsights(true);
        try {
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timeoutId = controller ? setTimeout(() => controller.abort(), 6000) : null;
            
            const res = await fetch(`/api/dashboard/insights?startDate=${dateRange.startDate}&endDate=${dateRange.endDate}`, {
                signal: controller?.signal
            }).catch(() => null);

            if (timeoutId) clearTimeout(timeoutId);

            if (res && res.ok) {
                const data = await res.json().catch(() => null);
                if (Array.isArray(data) && data.length > 0) {
                    setInsights(data);
                    return;
                }
            }
            
            // Smart local fallback if backend or network is offline
            setInsights([
                {
                    title: "Optimización de Inventario",
                    description: "Revisa los productos próximos al umbral de alerta para planificar compras preventivas con tus proveedores."
                },
                {
                    title: "Estrategia en Horarios Pico",
                    description: "Refuerza la atención en las horas de mayor afluencia comercial para acelerar el despacho y flujo de caja."
                },
                {
                    title: "Promoción de Métodos de Pago",
                    description: "Incentiva pagos QR y transferencias para reducir los tiempos de cuadre y conteo de efectivo en caja."
                }
            ]);
        } catch {
            setInsights([
                {
                    title: "Inteligencia de Negocio",
                    description: "Monitorea continuamente tus productos estrella y mantén stock de respaldo para maximizar tus ventas diarias."
                }
            ]);
        } finally {
            setLoadingInsights(false);
        }
    };

    const loadProfitability = async () => {
        setLoadingProfitability(true);
        try {
            const res = await fetch(`/api/reports/profitability?startDate=${dateRange.startDate}&endDate=${dateRange.endDate}`);
            if (res.ok) {
                const data = await res.json();
                if (data) setProfitabilityData(data);
            }
        } catch {
            // Keep existing profitability state
        } finally {
            setLoadingProfitability(false);
        }
    };

    const loadExecutiveSummary = async (targetDate?: string) => {
        const d = targetDate || execSummaryDate;
        setLoadingExecSummary(true);
        try {
            const res = await fetch(`/api/reports/executive-summary?date=${d}`);
            if (res.ok) {
                const data = await res.json();
                setExecSummaryData(data);
            }
        } catch {
            showNotification("No se pudo cargar el resumen ejecutivo del día.", "error");
        } finally {
            setLoadingExecSummary(false);
        }
    };

    const exportProfitabilityCSV = () => {
        const isCat = profitabilityTab === 'categories';
        const rows = isCat ? profitabilityData.byCategory : profitabilityData.bySeller;
        if (!rows || rows.length === 0) {
            showNotification("No hay datos de rentabilidad para exportar en este rango.", "warn");
            return;
        }
        const headers = isCat
            ? ['Categoria', 'Unidades Vendidas', 'Ingresos Brutos (Bs)', 'Descuentos (Bs)', 'Devoluciones (Bs)', 'Ventas Netas (Bs)', 'Costo Mercaderia (Bs)', 'Utilidad Neta (Bs)', 'Margen (%)']
            : ['Vendedor', 'Transacciones', 'Unidades Vendidas', 'Ingresos Brutos (Bs)', 'Descuentos (Bs)', 'Devoluciones (Bs)', 'Ventas Netas (Bs)', 'Costo Mercaderia (Bs)', 'Utilidad Neta (Bs)', 'Margen (%)'];

        const csvLines = [
            headers.join(','),
            ...rows.map((r: any) => isCat
                ? [`"${r.category}"`, r.unitsSold ?? 0, Number(r.grossSalesBob || 0).toFixed(2), Number(r.discountsBob || 0).toFixed(2), Number(r.returnsBob || 0).toFixed(2), Number(r.netSalesBob || 0).toFixed(2), Number(r.cogsBob || 0).toFixed(2), Number(r.netProfitBob || 0).toFixed(2), Number(r.marginPct || 0).toFixed(1)].join(',')
                : [`"${r.sellerName}"`, r.transactionsCount ?? 0, r.unitsSold ?? 0, Number(r.grossSalesBob || 0).toFixed(2), Number(r.discountsBob || 0).toFixed(2), Number(r.returnsBob || 0).toFixed(2), Number(r.netSalesBob || 0).toFixed(2), Number(r.cogsBob || 0).toFixed(2), Number(r.netProfitBob || 0).toFixed(2), Number(r.marginPct || 0).toFixed(1)].join(',')
            )
        ];
        const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `rentabilidad_${isCat ? 'categorias' : 'vendedores'}_${dateRange.startDate}_a_${dateRange.endDate}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    useEffect(() => {
        loadStats();
        loadInsights();
        loadProfitability();
    }, [dateRange, sellerId, paymentMethodFilter]);

    useEffect(() => {
        if (user?.role !== 'admin' && user?.role !== 'propietario') return;

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/alerts`;

        let socket: WebSocket | null = null;
        let reconnectTimeout: any = null;

        const connect = () => {
            socket = new WebSocket(wsUrl);

            socket.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    if (data.type === 'low_stock_alert') {
                        showNotification(
                            `⚠️ ALERTA DE STOCK: "${data.product.name}" (${data.product.sku}) tiene un stock crítico de ${data.product.stock} unidades.`,
                            "warn"
                        );

                        setStats(prev => {
                            const exists = prev.lowStock.some(p => p.id === data.product.id);
                            let updatedLowStock = [...prev.lowStock];
                            if (exists) {
                                updatedLowStock = updatedLowStock.map(p =>
                                    p.id === data.product.id ? { ...p, stock: data.product.stock, stock_alarm: data.product.stock_alarm } : p
                                );
                            } else {
                                updatedLowStock.push({
                                    id: data.product.id,
                                    name: data.product.name,
                                    sku: data.product.sku,
                                    stock: data.product.stock,
                                    stock_alarm: data.product.stock_alarm
                                });
                            }
                            return { ...prev, lowStock: updatedLowStock };
                        });
                    }
                } catch (err) {
                    console.error("Error parsing alert message:", err);
                }
            };

            socket.onclose = () => {
                reconnectTimeout = setTimeout(connect, 10000);
            };

            socket.onerror = () => {};
        };

        connect();

        return () => {
            if (socket) socket.close();
            if (reconnectTimeout) clearTimeout(reconnectTimeout);
        };
    }, [user]);

    // Calculate peak sales hour
    const peakHour = React.useMemo(() => {
        if (!stats.hourlySales || stats.hourlySales.length === 0) return null;
        let max = stats.hourlySales[0];
        for (const h of stats.hourlySales) {
            if (h.total > max.total) max = h;
        }
        return max.total > 0 ? max : null;
    }, [stats.hourlySales]);

    const PIE_COLORS = ['#10b981', '#3b82f6', '#f59e0b', '#8b5cf6', '#ec4899', '#64748b'];

    return (
        <div className="p-4 md:p-6 pb-6 overflow-y-auto overscroll-contain touch-momentum h-full flex flex-col gap-6 relative select-none bg-[#f8fafc]/50 dark:bg-[#060911] text-slate-900 dark:text-slate-100">
            
            {/* Notification Toast */}
            {notification && (
                <div id="dashboard-toast" className={`fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5 rounded-2xl shadow-xl border text-xs font-bold transition-all duration-300 animate-in fade-in slide-in-from-bottom-5 ${
                    notification.type === 'success' 
                        ? 'bg-emerald-600 border-emerald-500 text-white shadow-emerald-500/10' 
                        : notification.type === 'warn'
                        ? 'bg-amber-600 border-amber-500 text-white shadow-amber-500/10'
                        : 'bg-rose-600 border-rose-500 text-white shadow-rose-500/10'
                }`}>
                    <span className="text-sm">{notification.type === 'success' ? '✓' : '⚠️'}</span>
                    <span>{notification.message}</span>
                </div>
            )}

            {/* Header with Title & Date / Filter Controls */}
            <div className="bg-white dark:bg-[#0c111e] p-5 rounded-3xl border border-slate-200/80 dark:border-slate-850/80 shadow-xs flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
                <div>
                    <div className="flex items-center gap-2.5">
                        <div className="p-2 bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-2xl">
                            <BarChart3 size={20} />
                        </div>
                        <div>
                            <h1 className="text-lg font-black tracking-tight text-slate-900 dark:text-white uppercase">Dashboard Analítico & Reportes Pro</h1>
                            <p className="text-[11px] text-slate-400 font-medium">Métricas de rendimiento, KPIs comparativos e inteligencia de caja en tiempo real.</p>
                        </div>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto">
                    {/* Executive Daily Summary Button */}
                    <button
                        type="button"
                        onClick={() => {
                            setIsExecSummaryOpen(true);
                            loadExecutiveSummary(execSummaryDate);
                        }}
                        className="px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs rounded-2xl shadow-md shadow-emerald-600/10 flex items-center gap-1.5 transition-all hover:scale-[1.02] active:scale-95 cursor-pointer shrink-0"
                        title="Generar Resumen Ejecutivo Diario listo para WhatsApp"
                    >
                        <MessageSquare size={15} />
                        <span>Resumen Diario (WhatsApp)</span>
                    </button>

                    {/* Date Range Picker */}
                    <DateRangePicker value={dateRange} onChange={setDateRange} />

                    {/* Refresh Button */}
                    <button 
                        onClick={() => {
                            loadStats();
                            loadProfitability();
                        }}
                        className="p-2.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 rounded-2xl hover:scale-105 active:scale-95 transition-all cursor-pointer shrink-0"
                        title="Actualizar Estadísticas"
                    >
                        <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
                    </button>
                </div>
            </div>

            {/* Sub-Filters Bar (Caja/Vendedor & Método de Pago) */}
            <div className="bg-white/60 dark:bg-[#0c111e]/80 p-2.5 sm:p-3 rounded-2xl border border-slate-200/60 dark:border-slate-850/60 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 text-xs">
                <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
                    <span className="col-span-2 sm:col-span-1 text-[10px] font-black uppercase text-slate-400 flex items-center gap-1.5 shrink-0">
                        <Filter size={12} className="text-blue-500" />
                        Filtros de Caja:
                    </span>

                    {/* Seller / Caja Dropdown */}
                    <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 px-2.5 sm:px-3 py-1.5 rounded-xl min-w-0">
                        <Users size={13} className="text-slate-400 shrink-0" />
                        <select
                            value={sellerId}
                            onChange={(e) => setSellerId(e.target.value)}
                            className="bg-transparent text-[11px] sm:text-xs font-extrabold text-slate-800 dark:text-slate-200 outline-none cursor-pointer w-full truncate"
                        >
                            <option value="all">Todas las Cajas / Vendedores</option>
                            {stats.sellers?.map(s => (
                                <option key={s.id} value={s.id}>
                                    {s.name || s.username} ({s.role})
                                </option>
                            ))}
                        </select>
                    </div>

                    {/* Period Selector */}
                    <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 px-2.5 sm:px-3 py-1.5 rounded-xl min-w-0">
                        <CreditCard size={13} className="text-slate-400 shrink-0" />
                        <select
                            value={paymentMethodFilter}
                            onChange={(e) => setPaymentMethodFilter(e.target.value)}
                            className="bg-transparent text-[11px] sm:text-xs font-extrabold text-slate-800 dark:text-slate-200 outline-none cursor-pointer w-full truncate"
                        >
                            <option value="all">Todos los Métodos de Pago</option>
                            <option value="Efectivo">Efectivo</option>
                            <option value="Tarjeta">Tarjeta / POS</option>
                            <option value="Transferencia">Transferencia / QR</option>
                            <option value="Mixto">Mixto (Efectivo + QR)</option>
                            <option value="Crédito">Venta a Crédito</option>
                        </select>
                    </div>
                </div>

                {/* Filter Active Badge */}
                {(sellerId !== 'all' || paymentMethodFilter !== 'all') && (
                    <button
                        onClick={() => { setSellerId('all'); setPaymentMethodFilter('all'); }}
                        className="text-[10px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                        Restablecer filtros
                    </button>
                )}
            </div>

            {/* KPIs Pro Cards Grid */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4">
                
                {/* 1. Total Sales Period */}
                <div className="bg-white dark:bg-[#0c111e] p-3.5 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200/70 dark:border-slate-850 shadow-xs relative overflow-hidden group hover:border-emerald-500/40 transition-all">
                    <div className="flex items-center justify-between mb-1.5 sm:mb-2 gap-1">
                        <span className="text-[9px] sm:text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest leading-tight">Venta Total Periodo</span>
                        <div className="w-7 h-7 sm:w-10 sm:h-10 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 rounded-xl sm:rounded-2xl flex items-center justify-center border border-emerald-500/10 shrink-0">
                            <TrendingUp size={15} className="sm:w-[18px] sm:h-[18px]" />
                        </div>
                    </div>
                    {loading ? (
                        <div className="h-7 sm:h-8 w-24 sm:w-28 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse mt-2"></div>
                    ) : (
                        <>
                            <span className="text-base sm:text-2xl font-black font-mono tabular-nums text-emerald-600 dark:text-emerald-400 tracking-tight block truncate">
                                Bs. {(stats.periodSummary?.totalSales || 0).toFixed(2)}
                            </span>
                            <div className="flex flex-wrap items-center justify-between gap-1 mt-1.5 sm:mt-2.5 text-[10px] sm:text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                                <span className="flex items-center gap-0.5 font-bold">
                                    {stats.periodSummary?.growthSalesPct >= 0 ? (
                                        <span className="text-emerald-600 dark:text-emerald-400 flex items-center font-extrabold tabular-nums">
                                            <ArrowUpRight size={12} /> +{(stats.periodSummary?.growthSalesPct || 0).toFixed(1)}%
                                        </span>
                                    ) : (
                                        <span className="text-rose-500 flex items-center font-extrabold tabular-nums">
                                            <ArrowDownRight size={12} /> {(stats.periodSummary?.growthSalesPct || 0).toFixed(1)}%
                                        </span>
                                    )}
                                    <span className="text-[9px] text-slate-400 font-normal hidden sm:inline">vs prev.</span>
                                </span>
                                <span className="bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 px-1.5 sm:px-2 py-0.5 rounded-lg text-[9px] sm:text-[10px] font-extrabold tabular-nums">
                                    {stats.periodSummary?.totalTx || 0} vent.
                                </span>
                            </div>
                        </>
                    )}
                </div>

                {/* 2. Total Net Profit & Margin */}
                {canSeeProfits ? (
                    <div className={`bg-white dark:bg-[#0c111e] p-3.5 sm:p-5 rounded-2xl sm:rounded-3xl border shadow-xs relative overflow-hidden group transition-all ${
                        (stats.periodSummary?.totalProfit || 0) < 0
                            ? 'border-rose-300/80 dark:border-rose-800/60 hover:border-rose-500/50'
                            : 'border-slate-200/70 dark:border-slate-850 hover:border-blue-500/40'
                    }`}>
                        <div className="flex items-center justify-between mb-1.5 sm:mb-2 gap-1">
                            <span className="text-[9px] sm:text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest leading-tight">Utilidad Estimada</span>
                            <div className={`w-7 h-7 sm:w-10 sm:h-10 rounded-xl sm:rounded-2xl flex items-center justify-center border shrink-0 ${
                                (stats.periodSummary?.totalProfit || 0) < 0
                                    ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
                                    : 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/10'
                            }`}>
                                <DollarSign size={15} className="sm:w-[18px] sm:h-[18px]" />
                            </div>
                        </div>
                        {loading ? (
                            <div className="h-7 sm:h-8 w-24 sm:w-28 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse mt-2"></div>
                        ) : (
                            <>
                                <span className={`text-base sm:text-2xl font-black font-mono tabular-nums tracking-tight block truncate ${
                                    (stats.periodSummary?.totalProfit || 0) < 0
                                        ? 'text-rose-600 dark:text-rose-400'
                                        : 'text-blue-600 dark:text-blue-400'
                                }`}>
                                    Bs. {(stats.periodSummary?.totalProfit || 0).toFixed(2)}
                                </span>
                                <div className="flex flex-wrap items-center justify-between gap-1 mt-1.5 sm:mt-2.5 text-[10px] sm:text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                                    <span className={`px-1.5 sm:px-2 py-0.5 rounded-lg text-[9px] sm:text-[10px] font-extrabold flex items-center gap-0.5 tabular-nums ${
                                        (stats.periodSummary?.profitMarginPct || 0) < 0
                                            ? 'bg-rose-500/10 text-rose-600 dark:text-rose-300'
                                            : 'bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                    }`}>
                                        <Percent size={10} /> {(stats.periodSummary?.profitMarginPct || 0).toFixed(1)}%
                                    </span>
                                    <span className="text-[9px] sm:text-[10px] font-extrabold text-slate-400 tabular-nums">
                                        {(stats.periodSummary?.growthProfitPct || 0) >= 0 ? '+' : ''}{(stats.periodSummary?.growthProfitPct || 0).toFixed(1)}% util.
                                    </span>
                                </div>
                            </>
                        )}
                    </div>
                ) : (
                    <div className="bg-white dark:bg-[#0c111e] p-3.5 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200/70 dark:border-slate-850 shadow-xs relative opacity-70">
                        <span className="text-[9px] sm:text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest block mb-1.5 sm:mb-2">Utilidad Estimada</span>
                        <div className="text-[11px] sm:text-xs text-slate-400 italic">Restringido a administradores</div>
                    </div>
                )}

                {/* 3. Average Ticket */}
                <div className="bg-white dark:bg-[#0c111e] p-3.5 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200/70 dark:border-slate-850 shadow-xs relative overflow-hidden group hover:border-violet-500/40 transition-all">
                    <div className="flex items-center justify-between mb-1.5 sm:mb-2 gap-1">
                        <span className="text-[9px] sm:text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest leading-tight">Ticket Promedio</span>
                        <div className="w-7 h-7 sm:w-10 sm:h-10 bg-violet-500/10 text-violet-600 dark:text-violet-400 rounded-xl sm:rounded-2xl flex items-center justify-center border border-violet-500/10 shrink-0">
                            <Wallet size={15} className="sm:w-[18px] sm:h-[18px]" />
                        </div>
                    </div>
                    {loading ? (
                        <div className="h-7 sm:h-8 w-24 sm:w-28 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse mt-2"></div>
                    ) : (
                        <>
                            <span className="text-base sm:text-2xl font-black font-mono tabular-nums text-violet-600 dark:text-violet-400 tracking-tight block truncate">
                                Bs. {(stats.periodSummary?.avgTicket || 0).toFixed(2)}
                            </span>
                            <div className="flex flex-wrap items-center justify-between gap-1 mt-1.5 sm:mt-2.5 text-[10px] sm:text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                                <span className="text-[9px] sm:text-[10px] font-bold text-slate-400 tabular-nums">
                                    {(stats.periodSummary?.avgItemsPerTicket || 0).toFixed(1)} ít./tkt
                                </span>
                                <span className="bg-violet-500/10 text-violet-700 dark:text-violet-300 px-1.5 sm:px-2 py-0.5 rounded-lg text-[9px] sm:text-[10px] font-extrabold tabular-nums">
                                    {stats.periodSummary?.totalItems || 0} uds.
                                </span>
                            </div>
                        </>
                    )}
                </div>

                {/* 4. Peak Sales Hour */}
                <div className="bg-white dark:bg-[#0c111e] p-3.5 sm:p-5 rounded-2xl sm:rounded-3xl border border-slate-200/70 dark:border-slate-850 shadow-xs relative overflow-hidden group hover:border-amber-500/40 transition-all">
                    <div className="flex items-center justify-between mb-1.5 sm:mb-2 gap-1">
                        <span className="text-[9px] sm:text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest leading-tight">Hora Pico Ventas</span>
                        <div className="w-7 h-7 sm:w-10 sm:h-10 bg-amber-500/10 text-amber-600 dark:text-amber-400 rounded-xl sm:rounded-2xl flex items-center justify-center border border-amber-500/10 shrink-0">
                            <Clock size={15} className="sm:w-[18px] sm:h-[18px]" />
                        </div>
                    </div>
                    {loading ? (
                        <div className="h-7 sm:h-8 w-24 sm:w-28 bg-slate-100 dark:bg-slate-800 rounded-xl animate-pulse mt-2"></div>
                    ) : (
                        <>
                            <span className="text-base sm:text-2xl font-black font-mono tabular-nums text-amber-600 dark:text-amber-400 tracking-tight block truncate">
                                {peakHour ? `${peakHour.hour}:00 - ${Number(peakHour.hour) + 1}:00` : 'Sin datos'}
                            </span>
                            <div className="flex flex-wrap items-center justify-between gap-1 mt-1.5 sm:mt-2.5 text-[10px] sm:text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                                <span className="text-[9px] sm:text-[10px] font-bold text-slate-400 hidden sm:inline">
                                    Venta Máx.
                                </span>
                                <span className="bg-amber-500/10 text-amber-700 dark:text-amber-300 px-1.5 sm:px-2 py-0.5 rounded-lg text-[9px] sm:text-[10px] font-extrabold tabular-nums">
                                    Bs. {(peakHour?.total || 0).toFixed(0)} ({peakHour?.count || 0} v.)
                                </span>
                            </div>
                        </>
                    )}
                </div>

            </div>

            {/* Diagnostic Alert for Items Sold Below System Cost */}
            {canSeeProfits && !loading && stats.belowCostItems && stats.belowCostItems.length > 0 && (
                <div className="bg-amber-50/90 dark:bg-amber-950/25 border border-amber-300/80 dark:border-amber-800/60 rounded-3xl p-4 sm:p-5 flex flex-col gap-3 shadow-xs">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex items-start gap-3">
                            <div className="p-2.5 bg-amber-500/15 text-amber-600 dark:text-amber-400 rounded-2xl shrink-0">
                                <ShieldAlert size={20} />
                            </div>
                            <div>
                                <span className="text-xs font-black text-amber-950 dark:text-amber-200 uppercase tracking-wide block">
                                    Alerta de Margen: {stats.belowCostItems.length} registro(s) vendidos por debajo de su costo en sistema
                                </span>
                                <p className="text-[11px] text-amber-800 dark:text-amber-300/90 font-medium mt-0.5">
                                    Las demás ventas del periodo generaron <strong className="font-mono text-emerald-700 dark:text-emerald-400">+Bs. {(stats.periodSummary?.positiveItemsProfitBob || 0).toFixed(2)}</strong>, pero los siguientes ítems restaron <strong className="font-mono text-rose-600 dark:text-rose-400">Bs. {(stats.periodSummary?.belowCostLossBob || 0).toFixed(2)}</strong> al venderse a un precio en Bs menor a su costo en dólares convertido al T.C. de la venta:
                                </p>
                            </div>
                        </div>
                    </div>
                    <div className="overflow-x-auto rounded-2xl border border-amber-200/80 dark:border-amber-900/50 bg-white/90 dark:bg-[#0c111e]/90">
                        <table className="w-full text-left border-collapse text-[11px]">
                            <thead>
                                <tr className="border-b border-amber-100 dark:border-slate-800 text-[9.5px] font-black uppercase text-slate-400">
                                    <th className="p-2.5">Ticket</th>
                                    <th className="p-2.5">Producto</th>
                                    <th className="p-2.5">Vendedor</th>
                                    <th className="p-2.5 text-right">Cant.</th>
                                    <th className="p-2.5 text-right">Precio Vendido</th>
                                    <th className="p-2.5 text-right">Costo Sistema (T.C.)</th>
                                    <th className="p-2.5 text-right">Impacto Utilidad</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-850 font-bold">
                                {stats.belowCostItems.map((it: any, idx: number) => (
                                    <tr key={`${it.sale_id}-${it.product_id}-${idx}`} className="hover:bg-amber-50/40 dark:hover:bg-slate-900/50">
                                        <td className="p-2.5 font-mono text-indigo-600 dark:text-indigo-400 whitespace-nowrap">#{it.sale_id}</td>
                                        <td className="p-2.5 text-slate-800 dark:text-slate-100">
                                            <span className="uppercase font-extrabold">{it.product_name}</span>
                                            {it.sku && <span className="ml-1.5 text-[9.5px] font-mono text-slate-400">SKU {it.sku}</span>}
                                        </td>
                                        <td className="p-2.5 uppercase text-slate-500 dark:text-slate-400">{it.seller_name}</td>
                                        <td className="p-2.5 text-right font-mono">{it.quantity} u.</td>
                                        <td className="p-2.5 text-right font-mono text-slate-800 dark:text-slate-200">Bs. {Number(it.unit_price_bob || 0).toFixed(2)}</td>
                                        <td className="p-2.5 text-right font-mono text-slate-500 dark:text-slate-400">
                                            Bs. {Number(it.unit_cost_bob || 0).toFixed(2)}
                                            <span className="block text-[9px] text-slate-400">(${Number(it.unit_cost_usd || 0).toFixed(2)} × {it.exchange_rate})</span>
                                        </td>
                                        <td className="p-2.5 text-right font-mono font-black text-rose-600 dark:text-rose-400 whitespace-nowrap">
                                            Bs. {Number(it.loss_bob || 0).toFixed(2)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* AI Insights & Alerts Banner */}
            <AnimatePresence>
                {stats.lowStock.length > 0 && (
                    <motion.div 
                        initial={{ opacity: 0, y: -10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -10 }}
                        className="bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 rounded-3xl p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-3 shadow-xs"
                    >
                        <div className="flex items-center gap-3">
                            <div className="p-2.5 bg-rose-500/10 text-rose-600 dark:text-rose-400 rounded-2xl shrink-0">
                                <AlertTriangle size={20} />
                            </div>
                            <div>
                                <span className="text-xs font-black text-rose-900 dark:text-rose-200 uppercase tracking-wide block">
                                    ⚠️ Alarma de Inventario Critico ({stats.lowStock.length} SKU)
                                </span>
                                <p className="text-[11px] text-rose-700 dark:text-rose-300 font-medium">
                                    Hay productos con existencias por debajo del mínimo de seguridad. Revisa la sección de Inventario para reabastecer.
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                            {stats.lowStock.slice(0, 3).map((p: any) => (
                                <span key={p.id} className="text-[10px] font-extrabold bg-rose-200/60 dark:bg-rose-900/80 text-rose-900 dark:text-rose-100 px-2.5 py-1 rounded-xl">
                                    {p.name} ({p.stock} uds)
                                </span>
                            ))}
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Main Interactive Charts Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                
                {/* 1. Temporal Evolution Chart (2 cols) */}
                <div className="lg:col-span-2 bg-white dark:bg-[#0c111e] p-5 md:p-6 rounded-3xl border border-slate-200/80 dark:border-slate-850 shadow-xs flex flex-col justify-between">
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 mb-6">
                        <div>
                            <h2 className="text-sm font-black text-slate-800 dark:text-white uppercase tracking-wider flex items-center gap-2">
                                <TrendingUp size={16} className="text-emerald-500" />
                                Tendencia de Ventas & Utilidad
                            </h2>
                            <p className="text-[11px] text-slate-400 mt-0.5">Evolución diaria de recaudación y ganancia en el rango seleccionado.</p>
                        </div>

                        {/* Chart Type Selector */}
                        <div className="flex items-center bg-slate-100 dark:bg-slate-900 p-1 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                            <button
                                onClick={() => setChartType('area')}
                                className={`px-3 py-1.5 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${
                                    chartType === 'area' 
                                        ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-xs' 
                                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900'
                                }`}
                            >
                                Área
                            </button>
                            <button
                                onClick={() => setChartType('bar')}
                                className={`px-3 py-1.5 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${
                                    chartType === 'bar' 
                                        ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-xs' 
                                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900'
                                }`}
                            >
                                Barras
                            </button>
                            <button
                                onClick={() => setChartType('line')}
                                className={`px-3 py-1.5 rounded-xl text-[10px] font-black uppercase transition cursor-pointer ${
                                    chartType === 'line' 
                                        ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-xs' 
                                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900'
                                }`}
                            >
                                Línea
                            </button>
                        </div>
                    </div>

                    <div className="h-[280px] w-full">
                        {loading ? (
                            <div className="h-full w-full bg-slate-100 dark:bg-slate-900/50 rounded-2xl animate-pulse flex items-center justify-center text-xs text-slate-400">
                                Cargando gráfico...
                            </div>
                        ) : stats.salesTrend && stats.salesTrend.length > 0 ? (
                            <ResponsiveContainer width="100%" height="100%">
                                {chartType === 'area' ? (
                                    <AreaChart data={stats.salesTrend} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                                        <defs>
                                            <linearGradient id="salesGrad" x1="0" y1="0" x2="0" y2="1">
                                                <stop offset="5%" stopColor="#10b981" stopOpacity={0.4}/>
                                                <stop offset="95%" stopColor="#10b981" stopOpacity={0.0}/>
                                            </linearGradient>
                                            <linearGradient id="profitGrad" x1="0" y1="0" x2="0" y2="1">
                                                <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3}/>
                                                <stop offset="95%" stopColor="#3b82f6" stopOpacity={0.0}/>
                                            </linearGradient>
                                        </defs>
                                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#334155" opacity={0.15} />
                                        <XAxis dataKey="label" stroke="#94a3b8" fontSize={10} tickLine={false} />
                                        <YAxis stroke="#94a3b8" fontSize={10} tickLine={false} tickFormatter={(v) => `Bs.${v}`} />
                                        <Tooltip 
                                            contentStyle={{ 
                                                backgroundColor: '#0f172a', 
                                                borderColor: '#1e293b', 
                                                borderRadius: '16px', 
                                                color: '#fff',
                                                fontSize: '11px',
                                                fontWeight: 'bold',
                                                boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.5)'
                                            }}
                                            formatter={(value: any) => [`Bs. ${Number(value).toFixed(2)}`, '']}
                                        />
                                        <Area type="monotone" dataKey="total" name="Ventas Total" stroke="#10b981" strokeWidth={3} fillOpacity={1} fill="url(#salesGrad)" />
                                        {canSeeProfits && (
                                            <Area type="monotone" dataKey="profit" name="Utilidad Neta" stroke="#3b82f6" strokeWidth={2} fillOpacity={1} fill="url(#profitGrad)" />
                                        )}
                                        {dateRange.compare && (
                                            <Area type="monotone" dataKey="compareTotal" name="Ventas Periodo Prev." stroke="#94a3b8" strokeDasharray="4 4" strokeWidth={2} fillOpacity={0} />
                                        )}
                                    </AreaChart>
                                ) : chartType === 'bar' ? (
                                    <BarChart data={stats.salesTrend} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#334155" opacity={0.15} />
                                        <XAxis dataKey="label" stroke="#94a3b8" fontSize={10} tickLine={false} />
                                        <YAxis stroke="#94a3b8" fontSize={10} tickLine={false} tickFormatter={(v) => `Bs.${v}`} />
                                        <Tooltip 
                                            contentStyle={{ 
                                                backgroundColor: '#0f172a', 
                                                borderColor: '#1e293b', 
                                                borderRadius: '16px', 
                                                color: '#fff',
                                                fontSize: '11px',
                                                fontWeight: 'bold'
                                            }}
                                            formatter={(value: any) => [`Bs. ${Number(value).toFixed(2)}`, '']}
                                        />
                                        <Bar dataKey="total" name="Ventas Total" fill="#10b981" radius={[8, 8, 0, 0]} />
                                        {canSeeProfits && (
                                            <Bar dataKey="profit" name="Utilidad Neta" fill="#3b82f6" radius={[8, 8, 0, 0]} />
                                        )}
                                    </BarChart>
                                ) : (
                                    <LineChart data={stats.salesTrend} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#334155" opacity={0.15} />
                                        <XAxis dataKey="label" stroke="#94a3b8" fontSize={10} tickLine={false} />
                                        <YAxis stroke="#94a3b8" fontSize={10} tickLine={false} tickFormatter={(v) => `Bs.${v}`} />
                                        <Tooltip 
                                            contentStyle={{ 
                                                backgroundColor: '#0f172a', 
                                                borderColor: '#1e293b', 
                                                borderRadius: '16px', 
                                                color: '#fff',
                                                fontSize: '11px',
                                                fontWeight: 'bold'
                                            }}
                                            formatter={(value: any) => [`Bs. ${Number(value).toFixed(2)}`, '']}
                                        />
                                        <Line type="monotone" dataKey="total" name="Ventas Total" stroke="#10b981" strokeWidth={3} dot={{ r: 4 }} />
                                        {canSeeProfits && (
                                            <Line type="monotone" dataKey="profit" name="Utilidad Neta" stroke="#3b82f6" strokeWidth={2} dot={{ r: 3 }} />
                                        )}
                                    </LineChart>
                                )}
                            </ResponsiveContainer>
                        ) : (
                            <div className="h-full w-full flex items-center justify-center text-slate-400 text-xs font-semibold">
                                No se encontraron registros de venta en el rango seleccionado.
                            </div>
                        )}
                    </div>
                </div>

                {/* 2. Payment Method Distribution (1 col) */}
                <div className="bg-white dark:bg-[#0c111e] p-5 md:p-6 rounded-3xl border border-slate-200/80 dark:border-slate-850 shadow-xs flex flex-col justify-between">
                    <div>
                        <h2 className="text-sm font-black text-slate-800 dark:text-white uppercase tracking-wider flex items-center gap-2">
                            <PieIcon size={16} className="text-violet-500" />
                            Mezcla por Métodos de Pago
                        </h2>
                        <p className="text-[11px] text-slate-400 mt-0.5">Distribución de recaudación en caja por canal.</p>
                    </div>

                    <div className="h-[200px] w-full my-2">
                        {loading ? (
                            <div className="h-full w-full bg-slate-100 dark:bg-slate-900/50 rounded-2xl animate-pulse"></div>
                        ) : stats.paymentDistribution && stats.paymentDistribution.length > 0 ? (
                            <ResponsiveContainer width="100%" height="100%">
                                <PieChart>
                                    <Pie
                                        data={stats.paymentDistribution}
                                        cx="50%"
                                        cy="50%"
                                        innerRadius={55}
                                        outerRadius={80}
                                        paddingAngle={5}
                                        dataKey="value"
                                    >
                                        {stats.paymentDistribution.map((entry, index) => (
                                            <Cell key={`cell-${index}`} fill={PIE_COLORS[index % PIE_COLORS.length]} />
                                        ))}
                                    </Pie>
                                    <Tooltip 
                                        contentStyle={{ 
                                            backgroundColor: '#0f172a', 
                                            borderColor: '#1e293b', 
                                            borderRadius: '14px', 
                                            color: '#fff',
                                            fontSize: '11px',
                                            fontWeight: 'bold'
                                        }}
                                        formatter={(value: any) => [`Bs. ${Number(value).toFixed(2)}`, 'Recaudado']}
                                    />
                                </PieChart>
                            </ResponsiveContainer>
                        ) : (
                            <div className="h-full w-full flex items-center justify-center text-slate-400 text-xs font-semibold">
                                Sin movimientos de pago
                            </div>
                        )}
                    </div>

                    {/* Custom Legend Cards */}
                    <div className="grid grid-cols-2 gap-2 mt-2">
                        {stats.paymentDistribution?.map((item, idx) => {
                            const pct = stats.periodSummary?.totalSales > 0 
                                ? ((item.value / stats.periodSummary.totalSales) * 100).toFixed(1) 
                                : '0.0';
                            return (
                                <div key={item.name} className="p-2 bg-slate-50 dark:bg-slate-900/60 rounded-xl border border-slate-200/50 dark:border-slate-800 flex items-center justify-between">
                                    <div className="flex items-center gap-1.5 overflow-hidden">
                                        <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: PIE_COLORS[idx % PIE_COLORS.length] }}></div>
                                        <span className="text-[10px] font-extrabold text-slate-700 dark:text-slate-300 truncate">{item.name}</span>
                                    </div>
                                    <span className="text-[10px] font-black text-slate-900 dark:text-white font-mono">{pct}%</span>
                                </div>
                            );
                        })}
                    </div>
                </div>

            </div>

            {/* Hourly Peak Heatmap & Top Products Row */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

                {/* 1. Peak Hours Heatmap Chart (2 cols) */}
                <div className="lg:col-span-2">
                    <ThreeDHourlySalesChart 
                        data={stats.hourlySales}
                        exchangeRate={exchangeRate}
                        isLoading={loading}
                        isAdmin={canSeeProfits}
                        title="Rendimiento de Ventas por Hora (24h)"
                        subtitle="Gráfico volumétrico 3D interactivo con rotación espacial 360°, métricas y zoom táctil"
                    />
                </div>

                {/* 2. Top Products Ranking (1 col) */}
                <div className="bg-white dark:bg-[#0c111e] p-5 md:p-6 rounded-3xl border border-slate-200/80 dark:border-slate-850 shadow-xs flex flex-col justify-between">
                    <div>
                        <h2 className="text-sm font-black text-slate-800 dark:text-white uppercase tracking-wider flex items-center gap-2">
                            <ShoppingBag size={16} className="text-emerald-500" />
                            Top Productos Más Vendidos
                        </h2>
                        <p className="text-[11px] text-slate-400 mt-0.5">Ranking por unidades desplazadas e ingresos.</p>
                    </div>

                    <div className="flex flex-col gap-2.5 my-4 overflow-y-auto max-h-[220px] pr-1">
                        {loading ? (
                            Array.from({ length: 4 }).map((_, i) => (
                                <div key={i} className="h-10 bg-slate-100 dark:bg-slate-900/60 rounded-2xl animate-pulse"></div>
                            ))
                        ) : stats.topProducts && stats.topProducts.length > 0 ? (
                            stats.topProducts.map((p, idx) => {
                                const maxQty = stats.topProducts[0]?.total_qty || 1;
                                const pct = Math.min(100, Math.round((p.total_qty / maxQty) * 100));
                                return (
                                    <div key={p.id || p.name} className="p-2.5 bg-slate-50 dark:bg-slate-900/60 rounded-2xl border border-slate-200/50 dark:border-slate-800/80">
                                        <div className="flex items-center justify-between text-xs font-bold mb-1">
                                            <div className="flex items-center gap-2 overflow-hidden">
                                                <span className="w-5 h-5 bg-blue-500/10 text-blue-600 dark:text-blue-400 font-extrabold text-[10px] rounded-lg flex items-center justify-center shrink-0">
                                                    #{idx + 1}
                                                </span>
                                                <span className="text-slate-800 dark:text-slate-200 truncate">{p.name}</span>
                                            </div>
                                            <span className="font-mono text-emerald-600 dark:text-emerald-400 font-black shrink-0">
                                                {p.total_qty} uds.
                                            </span>
                                        </div>
                                        
                                        {/* Progress Bar */}
                                        <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                                            <div className="h-full bg-gradient-to-r from-blue-500 to-emerald-500 rounded-full transition-all duration-500" style={{ width: `${pct}%` }}></div>
                                        </div>

                                        <div className="flex items-center justify-between text-[10px] font-semibold text-slate-400 mt-1">
                                            <span>Monto: Bs. {(p.total_revenue || 0).toFixed(2)}</span>
                                            {canSeeProfits && p.total_profit !== undefined && (
                                                <span className={Number(p.total_profit) < 0 ? 'text-rose-500 font-bold' : 'text-blue-500'}>
                                                    Util: Bs. {(p.total_profit || 0).toFixed(2)}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                );
                            })
                        ) : (
                            <div className="py-8 text-center text-slate-400 text-xs font-semibold">
                                Sin registros de ventas
                            </div>
                        )}
                    </div>

                    <div className="text-[10px] font-bold text-slate-400 text-right">
                        Mostrando Top 6 en el rango
                    </div>
                </div>

            </div>

            {/* Reporte de Rentabilidad Neta por Categoría y por Vendedor */}
            <div className="bg-white dark:bg-[#0c111e] p-5 md:p-6 rounded-3xl border border-slate-200/80 dark:border-slate-850/80 shadow-xs flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-850 pb-4">
                    <div className="flex items-center gap-2.5">
                        <div className="p-2.5 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 rounded-2xl">
                            <DollarSign size={20} />
                        </div>
                        <div>
                            <h2 className="text-sm font-black uppercase tracking-wider text-slate-900 dark:text-white">
                                Reporte de Rentabilidad Neta Real ({dateRange.startDate} a {dateRange.endDate})
                            </h2>
                            <p className="text-[11px] text-slate-400 font-medium">
                                Desglose auditado de ingresos brutos, descuentos prorrateados, costo real de mercadería (COGS) y margen neto.
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-900 p-1 border border-slate-200/60 dark:border-slate-800">
                            <button
                                type="button"
                                onClick={() => setProfitabilityTab('categories')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
                                    profitabilityTab === 'categories'
                                        ? 'bg-white dark:bg-[#0c111e] text-indigo-600 dark:text-indigo-400 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                                }`}
                            >
                                Por Categoría ({profitabilityData.byCategory?.length || 0})
                            </button>
                            <button
                                type="button"
                                onClick={() => setProfitabilityTab('sellers')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
                                    profitabilityTab === 'sellers'
                                        ? 'bg-white dark:bg-[#0c111e] text-indigo-600 dark:text-indigo-400 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                                }`}
                            >
                                Por Vendedor ({profitabilityData.bySeller?.length || 0})
                            </button>
                        </div>

                        <button
                            type="button"
                            onClick={exportProfitabilityCSV}
                            className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-white text-xs font-extrabold rounded-xl flex items-center gap-1.5 transition cursor-pointer"
                        >
                            <Download size={13} />
                            <span>Exportar CSV</span>
                        </button>
                    </div>
                </div>

                {/* Summary KPI Strip */}
                {profitabilityData.totals && (
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200/60 dark:border-slate-800">
                            <span className="text-[9px] font-black uppercase text-slate-400 block">Ventas Brutas</span>
                            <span className="text-sm font-black font-mono text-slate-800 dark:text-white">
                                Bs. {(Number(profitabilityData.totals.grossSalesBob) || 0).toFixed(2)}
                            </span>
                        </div>
                        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200/60 dark:border-slate-800">
                            <span className="text-[9px] font-black uppercase text-slate-400 block">Descuentos / Dev.</span>
                            <span className="text-sm font-black font-mono text-rose-500">
                                -Bs. {((Number(profitabilityData.totals.discountsBob) || 0) + (Number(profitabilityData.totals.returnsBob) || 0)).toFixed(2)}
                            </span>
                        </div>
                        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200/60 dark:border-slate-800">
                            <span className="text-[9px] font-black uppercase text-slate-400 block">Ventas Netas</span>
                            <span className="text-sm font-black font-mono text-blue-600 dark:text-blue-400">
                                Bs. {(Number(profitabilityData.totals.netSalesBob) || 0).toFixed(2)}
                            </span>
                        </div>
                        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200/60 dark:border-slate-800">
                            <span className="text-[9px] font-black uppercase text-slate-400 block">Costo Total (COGS)</span>
                            <span className="text-sm font-black font-mono text-amber-600 dark:text-amber-400">
                                Bs. {(Number(profitabilityData.totals.cogsBob) || 0).toFixed(2)}
                            </span>
                        </div>
                        <div className={`p-3 rounded-2xl border ${
                            (Number(profitabilityData.totals.netProfitBob) || 0) < 0
                                ? 'bg-rose-500/10 border-rose-500/30'
                                : 'bg-emerald-500/10 border-emerald-500/30'
                        }`}>
                            <span className={`text-[9px] font-black uppercase block ${
                                (Number(profitabilityData.totals.netProfitBob) || 0) < 0
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : 'text-emerald-600 dark:text-emerald-400'
                            }`}>Utilidad Neta Real</span>
                            <div className="flex items-baseline gap-2 flex-wrap">
                                <span className={`text-sm font-black font-mono ${
                                    (Number(profitabilityData.totals.netProfitBob) || 0) < 0
                                        ? 'text-rose-600 dark:text-rose-400'
                                        : 'text-emerald-600 dark:text-emerald-400'
                                }`}>
                                    Bs. {(Number(profitabilityData.totals.netProfitBob) || 0).toFixed(2)}
                                </span>
                                <span className={`text-[10px] font-black ${
                                    (Number(profitabilityData.totals.netProfitBob) || 0) < 0
                                        ? 'text-rose-600 dark:text-rose-300'
                                        : 'text-emerald-600 dark:text-emerald-300'
                                }`}>
                                    ({(Number(profitabilityData.totals.marginPct) || 0).toFixed(1)}%)
                                </span>
                            </div>
                        </div>
                    </div>
                )}

                <div className="overflow-x-auto">
                    {loadingProfitability ? (
                        <div className="py-8 text-center text-xs text-slate-400 font-bold flex items-center justify-center gap-2">
                            <Loader2 size={15} className="animate-spin" /> Calculando rentabilidad auditada...
                        </div>
                    ) : profitabilityTab === 'categories' ? (
                        <table className="w-full text-left border-collapse text-xs">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-black uppercase text-slate-400">
                                    <th className="p-3">Categoría / Departamento</th>
                                    <th className="p-3 text-right">Unidades</th>
                                    <th className="p-3 text-right">Ventas Brutas</th>
                                    <th className="p-3 text-right">Desc. / Dev.</th>
                                    <th className="p-3 text-right">Ventas Netas</th>
                                    <th className="p-3 text-right">Costo (COGS)</th>
                                    <th className="p-3 text-right">Utilidad Neta</th>
                                    <th className="p-3 text-right">Margen %</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-850/60 font-bold">
                                {(profitabilityData.byCategory || []).length === 0 ? (
                                    <tr>
                                        <td colSpan={8} className="p-6 text-center text-slate-400">Sin ventas registradas en este periodo.</td>
                                    </tr>
                                ) : (
                                    profitabilityData.byCategory.map((row: any, idx: number) => (
                                        <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-slate-900/40">
                                            <td className="p-3 uppercase text-slate-800 dark:text-slate-100 font-black">{row.category}</td>
                                            <td className="p-3 text-right font-mono">{row.netUnits ?? row.unitsSold ?? 0} pz</td>
                                            <td className="p-3 text-right font-mono">Bs. {Number(row.grossSalesBob || 0).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-rose-500">-Bs. {(Number(row.discountsBob || 0) + Number(row.returnsBob || 0)).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-blue-600 dark:text-blue-400">Bs. {Number(row.netSalesBob || 0).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-slate-500">Bs. {Number(row.cogsBob || 0).toFixed(2)}</td>
                                            <td className={`p-3 text-right font-mono font-black ${Number(row.netProfitBob || 0) < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                                Bs. {Number(row.netProfitBob || 0).toFixed(2)}
                                                <span className="block text-[9px] text-slate-400">(${Number(row.netProfitUsd || 0).toFixed(2)} USD)</span>
                                            </td>
                                            <td className="p-3 text-right font-mono">
                                                <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${
                                                    Number(row.marginPct || 0) < 0
                                                        ? 'bg-rose-500/10 text-rose-500'
                                                        : Number(row.marginPct || 0) >= 20
                                                        ? 'bg-emerald-500/10 text-emerald-500'
                                                        : 'bg-amber-500/10 text-amber-500'
                                                }`}>
                                                    {Number(row.marginPct || 0).toFixed(1)}%
                                                </span>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    ) : (
                        <table className="w-full text-left border-collapse text-xs">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] font-black uppercase text-slate-400">
                                    <th className="p-3">Vendedor / Cajero</th>
                                    <th className="p-3 text-right">Ventas (Tx)</th>
                                    <th className="p-3 text-right">Unidades</th>
                                    <th className="p-3 text-right">Ventas Brutas</th>
                                    <th className="p-3 text-right">Desc. / Dev.</th>
                                    <th className="p-3 text-right">Ventas Netas</th>
                                    <th className="p-3 text-right">Costo (COGS)</th>
                                    <th className="p-3 text-right">Utilidad Generada</th>
                                    <th className="p-3 text-right">Margen %</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-850/60 font-bold">
                                {(profitabilityData.bySeller || []).length === 0 ? (
                                    <tr>
                                        <td colSpan={9} className="p-6 text-center text-slate-400">Sin ventas registradas en este periodo.</td>
                                    </tr>
                                ) : (
                                    profitabilityData.bySeller.map((row: any, idx: number) => (
                                        <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-slate-900/40">
                                            <td className="p-3 uppercase text-slate-800 dark:text-slate-100 font-black">{row.sellerName}</td>
                                            <td className="p-3 text-right font-mono">{row.transactionsCount}</td>
                                            <td className="p-3 text-right font-mono">{row.unitsSold} pz</td>
                                            <td className="p-3 text-right font-mono">Bs. {Number(row.grossSalesBob || 0).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-rose-500">-Bs. {(Number(row.discountsBob || 0) + Number(row.returnsBob || 0)).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-blue-600 dark:text-blue-400">Bs. {Number(row.netSalesBob || 0).toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-slate-500">Bs. {Number(row.cogsBob || 0).toFixed(2)}</td>
                                            <td className={`p-3 text-right font-mono font-black ${Number(row.netProfitBob || 0) < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                                Bs. {Number(row.netProfitBob || 0).toFixed(2)}
                                                <span className="block text-[9px] text-slate-400">(${Number(row.netProfitUsd || 0).toFixed(2)} USD)</span>
                                            </td>
                                            <td className="p-3 text-right font-mono">
                                                <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${
                                                    Number(row.marginPct || 0) < 0
                                                        ? 'bg-rose-500/10 text-rose-500'
                                                        : Number(row.marginPct || 0) >= 20
                                                        ? 'bg-emerald-500/10 text-emerald-500'
                                                        : 'bg-amber-500/10 text-amber-500'
                                                }`}>
                                                    {Number(row.marginPct || 0).toFixed(1)}%
                                                </span>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    )}
                </div>
            </div>

            {/* Phase 3: Advanced Predictive Analytics & Operational Resilience */}
            <Phase3ResiliencePanel />

            {/* AI Strategic Insights & Recommendations (Gemini Powered) */}
            <div className="bg-gradient-to-br from-indigo-900/20 via-slate-900/40 to-blue-900/20 p-5 md:p-6 rounded-3xl border border-indigo-500/20 shadow-xs relative overflow-hidden">
                <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-2.5">
                        <div className="p-2.5 bg-indigo-500/10 text-indigo-400 rounded-2xl border border-indigo-500/20">
                            <BrainCircuit size={20} className="animate-pulse" />
                        </div>
                        <div>
                            <h2 className="text-sm font-black text-white uppercase tracking-wider flex items-center gap-2">
                                Inteligencia Comercial Gemini AI
                                <span className="bg-indigo-500/20 text-indigo-300 text-[9px] font-extrabold px-2 py-0.5 rounded-md border border-indigo-500/30">PRO</span>
                            </h2>
                            <p className="text-[11px] text-indigo-200/70 font-medium">Recomendaciones estratégicas automáticas para maximizar el flujo de caja y ventas.</p>
                        </div>
                    </div>

                    <button
                        onClick={loadInsights}
                        disabled={loadingInsights}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white text-[10px] font-extrabold rounded-xl transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                        {loadingInsights ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                        <span>Generar Insights</span>
                    </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {loadingInsights ? (
                        Array.from({ length: 3 }).map((_, i) => (
                            <div key={i} className="h-24 bg-slate-900/50 rounded-2xl border border-indigo-500/10 animate-pulse"></div>
                        ))
                    ) : insights && insights.length > 0 ? (
                        insights.map((insight: any, i: number) => (
                            <div key={i} className="p-3.5 bg-slate-900/60 rounded-2xl border border-indigo-500/20 backdrop-blur-md flex flex-col justify-between">
                                <div>
                                    <span className="text-[10px] font-black text-indigo-300 uppercase tracking-widest block mb-1">
                                        {insight.title || 'Recomendación Estratégica'}
                                    </span>
                                    <p className="text-[11px] text-slate-300 font-medium leading-snug">
                                        {insight.description || insight}
                                    </p>
                                </div>
                                <div className="mt-2 text-[10px] font-extrabold text-emerald-400 flex items-center gap-1">
                                    <Zap size={11} /> Impacto Estimado: Positivo
                                </div>
                            </div>
                        ))
                    ) : (
                        <div className="col-span-3 py-4 text-center text-indigo-200/60 text-xs font-semibold">
                            Haz clic en "Generar Insights" para obtener un análisis de inteligencia comercial sobre tus ventas.
                        </div>
                    )}
                </div>
            </div>

            {/* Modal Resumen Diario Ejecutivo para WhatsApp */}
            {isExecSummaryOpen && (
                <div className="fixed inset-0 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in duration-150">
                    <div className="bg-white dark:bg-[#0f1424] rounded-3xl w-full max-w-xl p-5 sm:p-6 shadow-2xl border border-slate-200 dark:border-slate-850 flex flex-col gap-4 max-h-[92dvh] modal-landscape-compact overflow-hidden">
                        <div className="flex justify-between items-center border-b border-slate-100 dark:border-slate-850 pb-3">
                            <div className="flex items-center gap-2.5">
                                <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-500">
                                    <MessageSquare size={18} />
                                </div>
                                <div>
                                    <h2 className="text-sm font-black uppercase tracking-wider text-slate-800 dark:text-white">
                                        Resumen Ejecutivo Diario (WhatsApp)
                                    </h2>
                                    <p className="text-[11px] text-slate-400 font-semibold">
                                        Cierre gerencial consolidado con ventas, utilidad, métodos de pago y alertas.
                                    </p>
                                </div>
                            </div>
                            <button onClick={() => setIsExecSummaryOpen(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                                <X size={18} />
                            </button>
                        </div>

                        <div className="flex items-center justify-between gap-3">
                            <label className="text-xs font-black uppercase text-slate-400">Fecha de Cierre:</label>
                            <input
                                type="date"
                                value={execSummaryDate}
                                onChange={(e) => {
                                    setExecSummaryDate(e.target.value);
                                    loadExecutiveSummary(e.target.value);
                                }}
                                className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#070b13] text-xs font-bold text-slate-800 dark:text-white"
                            />
                        </div>

                        {loadingExecSummary ? (
                            <div className="py-12 text-center text-xs font-bold text-slate-400 flex items-center justify-center gap-2">
                                <Loader2 size={16} className="animate-spin" /> Generando reporte ejecutivo...
                            </div>
                        ) : execSummaryData ? (
                            <>
                                <textarea
                                    readOnly
                                    value={execSummaryData.whatsappText || ''}
                                    rows={12}
                                    className="w-full p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#070b13] text-xs font-mono text-slate-800 dark:text-slate-200 resize-none"
                                />

                                <div className="flex flex-wrap justify-end gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-850">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (execSummaryData?.whatsappText) {
                                                navigator.clipboard.writeText(execSummaryData.whatsappText);
                                                showNotification("Resumen copiado al portapapeles.", "success");
                                            }
                                        }}
                                        className="px-4 py-2.5 rounded-xl text-xs font-black bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <Copy size={14} />
                                        <span>Copiar Resumen</span>
                                    </button>

                                    <a
                                        href={`https://wa.me/?text=${encodeURIComponent(execSummaryData?.whatsappText || '')}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="px-5 py-2.5 rounded-xl text-xs font-black bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <Share2 size={14} />
                                        <span>Enviar por WhatsApp</span>
                                    </a>
                                </div>
                            </>
                        ) : null}
                    </div>
                </div>
            )}

        </div>
    );
}
