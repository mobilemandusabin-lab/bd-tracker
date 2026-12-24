import { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { useSelector } from 'react-redux';
import axios from 'axios';
import {
  BarChart3, TrendingUp, TrendingDown, Users, Target, DollarSign,
  Clock, Activity as ActivityIcon, Flame, ArrowUpRight, ArrowDownRight,
  Filter, Zap, AlertTriangle, Store, Trophy, PieChart, Camera, ShoppingBag,
  User, CheckCircle2, Calendar, ChevronDown, Search, X, ListChecks,
  RefreshCw, Lightbulb
} from 'lucide-react';
import { API_URL } from '../config/api';
import { formatNepaliDate, formatNepaliMonthYear, bsLabelForInput, NEPALI_WEEKDAYS } from '../utils/nepaliDate';
import {
  AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Cell, PieChart as RechartsPie, Pie,
  ComposedChart, Line
} from 'recharts';

// Lazy-loaded tab components
const BDLeaderboardPage = lazy(() => import('./BDLeaderboardPage'));
const DailyReportPage = lazy(() => import('./DailyReportPage'));
const NepalcanAnalyticsPage = lazy(() => import('./NepalcanAnalyticsPage'));
const VendorSnapshotsPage = lazy(() => import('./VendorSnapshotsPage'));
const ListingSnapshotsPage = lazy(() => import('./ListingSnapshotsPage'));

const ALL_TABS = [
  { key: 'overview', label: 'Overview', icon: BarChart3, permission: 'analytics.view' },
  { key: 'my-analytics', label: 'My Analytics', icon: User, permission: 'analytics.view' },
  { key: 'team-analytics', label: 'Team Analytics', icon: Users, superAdminOnly: true },
  { key: 'leaderboard', label: 'BD Leaderboard', icon: Trophy, permission: 'analytics.leaderboard' },
  { key: 'daily', label: 'Daily Report', icon: PieChart, permission: 'dashboard.daily-report' },
  { key: 'nepalcan', label: 'Nepalcan', icon: ShoppingBag, permission: 'nepalcan.view' },
  { key: 'vendors', label: 'Vendor Snapshots', icon: Camera, permission: 'vendors.snapshots' },
  { key: 'listing', label: 'Listing Snapshots', icon: ListChecks, permission: 'listing.snapshots' },
];

const DAYS = NEPALI_WEEKDAYS;
const SCORE_LABELS = ['0-20', '21-40', '41-60', '61-80', '81-100'];

// Stale-while-revalidate cache so returning to Analytics renders the last
// payload immediately while a fresh request runs in the background.
const ANALYTICS_CACHE_TTL_MS = 2 * 60 * 1000;
const analyticsCache = new Map();
const readAnalyticsCache = (key) => {
  const entry = analyticsCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > ANALYTICS_CACHE_TTL_MS) {
    analyticsCache.delete(key);
    return null;
  }
  return entry.data;
};
const writeAnalyticsCache = (key, data) => {
  if (analyticsCache.size >= 50) analyticsCache.delete(analyticsCache.keys().next().value);
  analyticsCache.set(key, { at: Date.now(), data });
};

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div className="bg-white px-4 py-3 rounded-xl shadow-lg border border-slate-100">
      <p className="font-bold text-sm text-slate-900 mb-1">{label}</p>
      {payload.map((p, i) => (
        <p key={i} className="text-xs text-slate-500">
          <span className="inline-block w-2 h-2 rounded-full mr-2" style={{ background: p.color || '#DC2626' }} />
          {p.name}: <span className="font-bold text-slate-900">{typeof p.value === 'number' ? p.value.toLocaleString() : p.value}</span>
        </p>
      ))}
    </div>
  );
};

const MetricCard = ({ icon: Icon, label, value, subValue, trend, trendUp, color }) => (
  <div className="bg-white p-5 rounded-2xl border border-slate-100 shadow-sm hover:shadow-md transition-all group">
    <div className="flex items-center justify-between mb-3">
      <div className={`p-2.5 rounded-xl ${color}`}>
        <Icon size={18} className="text-white" />
      </div>
      {trend && (
        <div className={`flex items-center gap-1 text-xs font-bold ${trendUp ? 'text-emerald-600' : 'text-red-600'}`}>
          {trendUp ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
          {trend}
        </div>
      )}
    </div>
    <p className="text-2xl lg:text-3xl font-extrabold text-slate-900">{value}</p>
    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mt-1">{label}</p>
    {subValue && <p className="text-xs text-slate-500 mt-1">{subValue}</p>}
  </div>
);

const SectionCard = ({ title, icon: Icon, children, className = '' }) => (
  <div className={`bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden ${className}`}>
    <div className="px-5 py-4 border-b border-slate-50 flex items-center gap-2">
      {Icon && <Icon size={16} className="text-red-600" />}
      <h3 className="text-sm font-extrabold text-slate-900">{title}</h3>
    </div>
    <div className="p-5">{children}</div>
  </div>
);

const TabLoading = () => (
  <div className="flex items-center justify-center h-64">
    <div className="text-center">
      <div className="w-10 h-10 border-4 border-red-600 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
      <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Loading...</p>
    </div>
  </div>
);

const ChartsLoading = () => (
  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
    {[0, 1, 2, 3].map((i) => (
      <div key={i} className="bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-50">
          <div className="h-3 w-32 bg-slate-100 rounded animate-pulse" />
        </div>
        <div className="p-5">
          <div className="h-[220px] rounded-xl bg-slate-50 animate-pulse flex items-center justify-center">
            <span className="text-[10px] font-bold text-slate-300 uppercase tracking-widest">Loading chart data...</span>
          </div>
        </div>
      </div>
    ))}
  </div>
);

const OVERVIEW_CACHE_SUFFIX = 'overview:all';
const OVERVIEW_SUMMARY_CACHE_SUFFIX = 'overview-summary:all';
const INSIGHT_STYLES = {
  positive: { icon: CheckCircle2, className: 'text-emerald-600 bg-emerald-50 border-emerald-100' },
  warning: { icon: AlertTriangle, className: 'text-red-600 bg-red-50 border-red-100' },
  info: { icon: TrendingUp, className: 'text-blue-600 bg-blue-50 border-blue-100' },
  neutral: { icon: ActivityIcon, className: 'text-slate-600 bg-slate-50 border-slate-100' }
};

const OverviewTab = () => {
  const token = useSelector((state) => state.auth.token);
  const user = useSelector((state) => state.auth.user);
  // Scope the client cache by session so logging in as another user in the
  // same tab never shows the previous user's cached analytics.
  const sessionKey = token ? token.slice(-16) : 'anon';
  const OVERVIEW_CACHE_KEY = `${OVERVIEW_CACHE_SUFFIX}:${sessionKey}`;
  const OVERVIEW_SUMMARY_CACHE_KEY = `${OVERVIEW_SUMMARY_CACHE_SUFFIX}:${sessionKey}`;
  const [data, setData] = useState(() => readAnalyticsCache(OVERVIEW_CACHE_KEY));
  const [summaryData, setSummaryData] = useState(() => readAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY));
  const [loading, setLoading] = useState(() => !readAnalyticsCache(OVERVIEW_CACHE_KEY) && !readAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY));
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const cachedFull = readAnalyticsCache(OVERVIEW_CACHE_KEY);
    const cachedSummary = readAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY);
    if (cachedFull) {
      setData(cachedFull);
      setLoading(false);
    } else if (cachedSummary) {
      setSummaryData(cachedSummary);
      setLoading(false);
    } else {
      setLoading(true);
    }

    const fetchAll = async () => {
      // Step 1: lightweight summary so cards render immediately on a cold cache.
      if (!cachedFull) {
        try {
          const res = await axios.get(`${API_URL}/dashboard/analytics/summary?period=all`, {
            headers: { Authorization: `Bearer ${token}` }
          });
          if (!cancelled) {
            writeAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY, res.data.data);
            setSummaryData(res.data.data);
            setLoading(false);
          }
        } catch (err) {
          console.error('Error fetching analytics summary:', err);
        }
      }
      // Step 2: full analytics payload (served from precomputed snapshot).
      try {
        const res = await axios.get(`${API_URL}/dashboard/analytics?period=all`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (cancelled) return;
        writeAnalyticsCache(OVERVIEW_CACHE_KEY, res.data.data);
        writeAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY, {
          summary: res.data.data.summary,
          kpis: res.data.data.kpis,
          insights: res.data.data.insights,
          dataCoverage: res.data.data.dataCoverage,
          generatedAt: res.data.data.generatedAt,
          partial: false
        });
        setData(res.data.data);
        setSummaryData(null);
      } catch (err) {
        console.error('Error fetching analytics:', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchAll();
    return () => { cancelled = true; };
  }, [token]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await axios.get(`${API_URL}/dashboard/analytics?period=all&refresh=1`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      writeAnalyticsCache(OVERVIEW_CACHE_KEY, res.data.data);
      writeAnalyticsCache(OVERVIEW_SUMMARY_CACHE_KEY, {
        summary: res.data.data.summary,
        kpis: res.data.data.kpis,
        insights: res.data.data.insights,
        dataCoverage: res.data.data.dataCoverage,
        generatedAt: res.data.data.generatedAt,
        partial: false
      });
      setData(res.data.data);
      setSummaryData(null);
    } catch (err) {
      console.error('Error refreshing analytics:', err);
    } finally {
      setRefreshing(false);
    }
  };

  const funnelOrder = ['New', 'Contacted', 'Interested', 'Meeting Scheduled', 'Negotiation', 'Document Pending', 'Verification', 'Onboarding', 'Activated', 'Active Seller'];

  const funnelData = useMemo(() => {
    if (!data?.funnel) return [];
    const map = {};
    data.funnel.forEach(f => { map[f._id] = f.count; });
    return funnelOrder.map(name => ({ name, count: map[name] || 0 })).filter(f => f.count > 0);
  }, [data]);

  const trendData = useMemo(() => {
    if (!data?.monthlyTrends) return [];
    return data.monthlyTrends.map(t => ({ month: formatNepaliMonthYear(t._id.year, t._id.month), created: t.created, converted: t.converted }));
  }, [data]);

  const sourceData = useMemo(() => {
    if (!data?.sourceConversion) return [];
    return data.sourceConversion.filter(s => s._id).map(s => ({
      name: s._id, total: s.total, converted: s.converted,
      rate: s.total > 0 ? ((s.converted / s.total) * 100).toFixed(1) : 0
    }));
  }, [data]);

  const categoryData = useMemo(() => {
    if (!data?.categoryConversion) return [];
    return data.categoryConversion.filter(c => c._id).map(c => ({
      name: c._id, total: c.total, converted: c.converted,
      rate: c.total > 0 ? ((c.converted / c.total) * 100).toFixed(1) : 0
    }));
  }, [data]);

  const dropData = useMemo(() => {
    if (!data?.dropReasons) return [];
    return data.dropReasons.filter(d => d._id).map(d => ({ name: d._id, count: d.count }));
  }, [data]);

  const heatmapData = useMemo(() => {
    if (!data?.activityHeatmap) return [];
    const grid = [];
    for (let day = 1; day <= 7; day++) {
      for (let hour = 6; hour <= 22; hour++) {
        const entry = data.activityHeatmap.find(h => h._id.day === day && h._id.hour === hour);
        grid.push({ day: DAYS[day - 1], hour: `${hour}:00`, count: entry?.count || 0 });
      }
    }
    return grid;
  }, [data]);

  const maxHeatmap = useMemo(() => Math.max(...heatmapData.map(h => h.count), 1), [heatmapData]);

  const revenueData = useMemo(() => {
    if (!data?.revenueTrend) return [];
    return data.revenueTrend.map(r => ({ month: formatNepaliMonthYear(r._id.year, r._id.month), revenue: r.revenue, orders: r.orders }));
  }, [data]);

  const vendorTrendData = useMemo(() => {
    if (!data?.vendorTrends) return [];
    return data.vendorTrends.map(t => ({
      month: formatNepaliMonthYear(t._id.year, t._id.month), total: t.total, verified: t.verified, activeSellers: t.activeSellers
    }));
  }, [data]);

  const scoreData = useMemo(() => {
    if (!data?.scoreDistribution) return [];
    return data.scoreDistribution.map((s, i) => ({ range: SCORE_LABELS[i] || s._id, count: s.count }));
  }, [data]);

  if (loading) return <TabLoading />;
  if (!data && !summaryData) return (
    <div className="bg-white rounded-2xl border border-slate-100 p-12 text-center">
      <AlertTriangle size={40} className="text-slate-200 mx-auto mb-3" />
      <p className="text-sm font-bold text-slate-400">Failed to load analytics data</p>
    </div>
  );

  const summary = data?.summary || summaryData?.summary;
  const kpis = data?.kpis || summaryData?.kpis || {};
  const insights = data?.insights || summaryData?.insights || [];
  const coverage = data?.dataCoverage || summaryData?.dataCoverage;
  const generatedAt = data?.generatedAt || summaryData?.generatedAt;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[10px] font-bold text-slate-400 uppercase tracking-widest">
          <ActivityIcon size={12} className="text-red-500" />
          {generatedAt ? `Snapshot updated ${new Date(generatedAt).toLocaleString()}` : 'Loading analytics'}
          {data?.cached && <span className="text-emerald-600">· cached</span>}
          {data?.stale && <span className="text-amber-600">· refreshing in background</span>}
        </div>
        <button
          onClick={handleRefresh}
          disabled={refreshing}
          className="flex items-center gap-1.5 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider rounded-lg border border-slate-200 text-slate-500 hover:border-red-300 hover:text-red-600 disabled:opacity-50"
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard icon={Users} label="Total Leads" value={summary.totalLeads} color="bg-blue-600" />
        <MetricCard icon={Store} label="Total Vendors" value={summary.totalVendors || 0} subValue={`${summary.activeVendors || 0} active sellers`} color="bg-red-600" />
        <MetricCard icon={Target} label="Converted" value={summary.totalConverted} color="bg-emerald-600" />
        <MetricCard icon={TrendingUp} label="Conv. Rate" value={`${summary.conversionRate}%`} color="bg-purple-600" />
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard icon={AlertTriangle} label="Lost" value={summary.totalLost} color="bg-red-600" />
        <MetricCard icon={DollarSign} label="Revenue" value={`Rs. ${(summary.totalRevenue || 0).toLocaleString()}`} subValue={`${summary.totalOrders || 0} delivered orders`} color="bg-amber-600" />
        <MetricCard icon={Clock} label="Avg Conv. Time" value={`${summary.avgConversionDays}d`} color="bg-indigo-600" />
        <MetricCard icon={Flame} label="Active Rate" value={summary.totalVendors > 0 ? `${((summary.activeVendors / summary.totalVendors) * 100).toFixed(0)}%` : '0%'} color="bg-orange-600" />
      </div>

      {Object.keys(kpis).length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: 'Avg Order Value', value: `Rs. ${(kpis.avgOrderValue || 0).toLocaleString()}` },
            { label: 'Revenue / Conversion', value: `Rs. ${(kpis.revenuePerConversion || 0).toLocaleString()}` },
            { label: 'Revenue / Lead', value: `Rs. ${(kpis.revenuePerLead || 0).toLocaleString()}` },
            { label: 'Repeat Customer Rate', value: `${kpis.repeatCustomerRate ?? 0}%` },
            { label: 'Active Seller Rate', value: `${kpis.activeSellerRate ?? 0}%` },
            { label: 'Lead Growth (MoM)', value: kpis.leadGrowthPct == null ? '—' : `${kpis.leadGrowthPct > 0 ? '+' : ''}${kpis.leadGrowthPct}%` },
            { label: 'Revenue Growth (MoM)', value: kpis.revenueGrowthPct == null ? '—' : `${kpis.revenueGrowthPct > 0 ? '+' : ''}${kpis.revenueGrowthPct}%` },
            { label: 'Sync Success Rate', value: `${kpis.syncSuccessRate ?? 0}%` }
          ].map((item) => (
            <div key={item.label} className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">{item.label}</p>
              <p className="text-lg font-extrabold text-slate-900 mt-1">{item.value}</p>
            </div>
          ))}
        </div>
      )}

      {insights.length > 0 && (
        <SectionCard title="Data Analyst Insights" icon={Lightbulb}>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {insights.map((insight, idx) => {
              const style = INSIGHT_STYLES[insight.type] || INSIGHT_STYLES.neutral;
              const Icon = style.icon;
              return (
                <div key={idx} className={`flex items-start gap-3 p-3 rounded-xl border ${style.className}`}>
                  <Icon size={16} className="mt-0.5 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-extrabold">{insight.title}</p>
                      {insight.metric && <span className="text-xs font-extrabold shrink-0">{insight.metric}</span>}
                    </div>
                    <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">{insight.description}</p>
                  </div>
                </div>
              );
            })}
          </div>
          {coverage && (
            <p className="text-[10px] text-slate-400 mt-4">
              Data coverage: {(coverage.leads ?? 0).toLocaleString()} leads · {(coverage.vendors ?? 0).toLocaleString()} vendors · {(coverage.deliveredOrders ?? 0).toLocaleString()} delivered orders · {(coverage.activities ?? 0).toLocaleString()} activities · {(coverage.activeUsers ?? 0).toLocaleString()} active users
            </p>
          )}
        </SectionCard>
      )}

      {data ? (
        <>
      {data.salesComparison?.metrics?.length > 0 && (
        <SectionCard
          title={`Sales Comparison — ${data.salesComparison.currentMonth ? formatNepaliMonthYear(data.salesComparison.currentMonth.year, data.salesComparison.currentMonth.month) : 'This Month'} vs ${data.salesComparison.previousMonth ? formatNepaliMonthYear(data.salesComparison.previousMonth.year, data.salesComparison.previousMonth.month) : 'Last Month'}`}
          icon={TrendingUp}
        >
          <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
            {data.salesComparison.metrics.map((m) => {
              const formatVal = (v) => m.format === 'currency'
                ? `Rs. ${Math.round(v || 0).toLocaleString()}`
                : m.format === 'percent' ? `${v ?? 0}%` : (v ?? 0).toLocaleString();
              const up = (m.changePct ?? 0) >= 0;
              return (
                <div key={m.key} className="p-3 rounded-xl bg-slate-50 border border-slate-100">
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">{m.label}</p>
                  <div className="flex items-end justify-between gap-2 mt-1">
                    <p className="text-lg font-extrabold text-slate-900">{formatVal(m.current)}</p>
                    {m.changePct != null && (
                      <span className={`flex items-center gap-1 text-[11px] font-extrabold ${up ? 'text-emerald-600' : 'text-red-600'}`}>
                        {up ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
                        {up ? '+' : ''}{m.changePct}%
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-slate-400 mt-1">Previous: <span className="font-bold text-slate-500">{formatVal(m.previous)}</span></p>
                </div>
              );
            })}
          </div>
          <p className="text-[10px] text-slate-400 mt-3">Compares the latest calendar month with the previous calendar month for each sales metric.</p>
        </SectionCard>
      )}

      {data.salesComparison?.months?.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <SectionCard title="Revenue vs Orders Trend" icon={DollarSign}>
            <p className="text-[10px] text-slate-400 mb-3">Bars = delivered revenue (left axis) · line = delivered orders (right axis)</p>
            <div className="h-[280px]">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={data.salesComparison.months.map(m => ({
                  name: formatNepaliMonthYear(m.year, m.month),
                  revenue: m.revenue,
                  orders: m.orders,
                  aov: m.avgOrderValue
                }))}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="name" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="rev" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={v => `${(v / 1000).toFixed(0)}K`} />
                  <YAxis yAxisId="ord" orientation="right" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} allowDecimals={false} />
                  <Tooltip content={<CustomTooltip />} />
                  <Bar yAxisId="rev" dataKey="revenue" name="Revenue (Rs.)" fill="#DC2626" radius={[4, 4, 0, 0]} barSize={22} />
                  <Line yAxisId="ord" type="monotone" dataKey="orders" name="Orders" stroke="#2563EB" strokeWidth={2.5} dot={{ fill: '#2563EB', r: 3 }} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </SectionCard>

          <SectionCard title="Revenue by Category" icon={ShoppingBag}>
            <p className="text-[10px] text-slate-400 mb-3">Delivered revenue compared across lead categories</p>
            {data.salesComparison.byCategory?.some(c => c.revenue > 0) ? (
              <div className="h-[280px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.salesComparison.byCategory.filter(c => c.revenue > 0).slice(0, 8)} layout="vertical" barSize={18}>
                    <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
                    <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={v => `${(v / 1000).toFixed(0)}K`} />
                    <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} width={100} />
                    <Tooltip content={<CustomTooltip />} />
                    <Bar dataKey="revenue" name="Revenue (Rs.)" fill="#F59E0B" radius={[0, 4, 4, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : <p className="text-xs text-slate-400 text-center py-10">No category revenue yet</p>}
          </SectionCard>
        </div>
      )}

      {data.salesComparison?.byCategory?.length > 0 && (
        <SectionCard title="Category Sales Comparison" icon={BarChart3}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50">
                  <th className="px-3 py-2 text-left text-[10px] font-bold text-slate-400 uppercase">Category</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Leads</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Converted</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Conv Rate</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Orders</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Revenue</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Avg Order</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.salesComparison.byCategory.map((c) => (
                  <tr key={c.name} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-bold text-slate-900">{c.name}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{c.leads}</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-600">{c.converted}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-900">{c.conversionRate}%</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{c.orders}</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-700">Rs. {Math.round(c.revenue || 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">Rs. {c.orders > 0 ? Math.round(c.revenue / c.orders).toLocaleString() : 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      {funnelData.length > 0 && (
        <SectionCard title="Lead Funnel" icon={Filter}>
          <div className="space-y-2">
            {funnelData.map((stage) => {
              const maxCount = funnelData[0]?.count || 1;
              const pct = (stage.count / maxCount) * 100;
              return (
                <div key={stage.name} className="flex items-center gap-3">
                  <span className="text-xs font-bold text-slate-500 w-32 text-right truncate">{stage.name}</span>
                  <div className="flex-1 h-8 bg-slate-50 rounded-lg overflow-hidden relative">
                    <div className="h-full bg-gradient-to-r from-red-500 to-red-600 rounded-lg transition-all duration-700" style={{ width: `${pct}%` }} />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-extrabold text-slate-700">{stage.count}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </SectionCard>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SectionCard title="Monthly Trends" icon={TrendingUp}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendData}>
                <defs>
                  <linearGradient id="createdGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#DC2626" stopOpacity={0.15} /><stop offset="95%" stopColor="#DC2626" stopOpacity={0} /></linearGradient>
                  <linearGradient id="convGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#10B981" stopOpacity={0.15} /><stop offset="95%" stopColor="#10B981" stopOpacity={0} /></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Area type="monotone" dataKey="created" name="Created" stroke="#DC2626" strokeWidth={2.5} fill="url(#createdGrad)" dot={{ fill: '#DC2626', r: 3 }} />
                <Area type="monotone" dataKey="converted" name="Converted" stroke="#10B981" strokeWidth={2.5} fill="url(#convGrad)" dot={{ fill: '#10B981', r: 3 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>

        <SectionCard title="Revenue Trend" icon={DollarSign}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={revenueData}>
                <defs>
                  <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#F59E0B" stopOpacity={0.2} /><stop offset="95%" stopColor="#F59E0B" stopOpacity={0} /></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={v => `${(v / 1000).toFixed(0)}K`} />
                <Tooltip content={<CustomTooltip />} />
                <Area type="monotone" dataKey="revenue" name="Revenue (Rs.)" stroke="#F59E0B" strokeWidth={2.5} fill="url(#revGrad)" dot={{ fill: '#F59E0B', r: 3 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>
      </div>

      {vendorTrendData.length > 0 && (
        <SectionCard title="Vendor Growth — Monthly Comparison" icon={Store}>
          <div className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={vendorTrendData} barSize={20} barGap={4}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="total" name="Total Vendors" fill="#FEE2E2" radius={[4, 4, 0, 0]} />
                <Bar dataKey="verified" name="Verified" fill="#DC2626" radius={[4, 4, 0, 0]} />
                <Bar dataKey="activeSellers" name="Active Sellers" fill="#991B1B" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SectionCard title="Conversion by Source" icon={Zap}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={sourceData} layout="vertical" barSize={20}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
                <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} width={80} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="total" name="Total" fill="#FEE2E2" radius={[0, 4, 4, 0]} />
                <Bar dataKey="converted" name="Converted" fill="#DC2626" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>

        <SectionCard title="Conversion by Category" icon={BarChart3}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={categoryData} layout="vertical" barSize={20}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
                <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="name" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} width={100} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="total" name="Total" fill="#DBEAFE" radius={[0, 4, 4, 0]} />
                <Bar dataKey="converted" name="Converted" fill="#2563EB" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <SectionCard title="Drop Reasons" icon={AlertTriangle}>
          {dropData.length > 0 ? (
            <div className="space-y-3">
              {dropData.map((d) => {
                const maxDrop = dropData[0]?.count || 1;
                const pct = (d.count / maxDrop) * 100;
                return (
                  <div key={d.name}>
                    <div className="flex justify-between text-xs mb-1">
                      <span className="font-bold text-slate-700 truncate mr-2">{d.name}</span>
                      <span className="font-extrabold text-red-600 shrink-0">{d.count}</span>
                    </div>
                    <div className="h-2 bg-slate-50 rounded-full overflow-hidden">
                      <div className="h-full bg-gradient-to-r from-red-400 to-red-600 rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : <p className="text-xs text-slate-400 text-center py-8">No drop data</p>}
        </SectionCard>

        <SectionCard title="Lead Score Distribution" icon={Flame}>
          <div className="h-[220px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={scoreData} barSize={36}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                <XAxis dataKey="range" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="count" name="Leads" radius={[6, 6, 0, 0]}>
                  {scoreData.map((_, i) => <Cell key={i} fill={['#EF4444', '#F59E0B', '#F59E0B', '#10B981', '#059669'][i] || '#DC2626'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>

        <SectionCard title="Activity Heatmap" icon={ActivityIcon}>
          <div className="grid grid-cols-7 gap-1">
            {DAYS.map(d => <div key={d} className="text-[9px] font-bold text-slate-400 text-center uppercase">{d}</div>)}
            {heatmapData.map((cell, i) => {
              const intensity = cell.count / maxHeatmap;
              return (
                <div key={i} className="aspect-square rounded-md flex items-center justify-center text-[11px] font-extrabold transition-colors"
                  style={{ backgroundColor: intensity > 0 ? `rgba(220, 38, 38, ${0.1 + intensity * 0.7})` : '#f8fafc', color: intensity > 0.5 ? 'white' : intensity > 0 ? '#DC2626' : '#cbd5e1' }}
                  title={`${cell.day} ${cell.hour}: ${cell.count} activities`}>
                  {cell.count > 0 ? cell.count : ''}
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-center gap-2 mt-3">
            <span className="text-[9px] text-slate-400 font-bold">Less</span>
            {[0.1, 0.3, 0.5, 0.8].map(v => <div key={v} className="w-3 h-3 rounded-sm" style={{ backgroundColor: `rgba(220, 38, 38, ${v})` }} />)}
            <span className="text-[9px] text-slate-400 font-bold">More</span>
          </div>
        </SectionCard>
      </div>

      {/* Goal vs Achieved (Admin only) */}
      {(user?.role === 'super_admin' || user?.role === 'admin') && data.goals?.length > 0 && (
        <SectionCard title="Goal vs Achieved — All Users" icon={Target}>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {data.goals.map((goal) => {
              const unitIcons = { leads: Users, conversions: CheckCircle2, revenue: DollarSign, activated_vendors: Store, activities: ActivityIcon, calls: ActivityIcon };
              const UnitIcon = unitIcons[goal.unit] || Target;
              const unitLabels = { leads: 'Leads', conversions: 'Conversions', revenue: 'Revenue', activated_vendors: 'Activated Vendors', activities: 'Activities', calls: 'Calls' };
              const formatValue = (val) => goal.unit === 'revenue' ? `Rs. ${val.toLocaleString()}` : val.toLocaleString();
              return (
                <div key={goal._id} className="p-4 bg-slate-50 rounded-xl">
                  <div className="flex items-center gap-3 mb-3">
                    <div className={`w-9 h-9 rounded-lg flex items-center justify-center ${goal.progress >= 100 ? 'bg-emerald-100' : 'bg-red-100'}`}>
                      <UnitIcon size={16} className={goal.progress >= 100 ? 'text-emerald-600' : 'text-red-600'} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h4 className="text-sm font-bold text-slate-900 truncate">{goal.title}</h4>
                      <p className="text-[10px] text-slate-400">{goal.assigned_to?.name || 'Unknown'} · {goal.period} · {unitLabels[goal.unit] || goal.unit}</p>
                    </div>
                    <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${goal.progress >= 100 ? 'bg-emerald-100 text-emerald-700' : goal.progress >= 50 ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'}`}>
                      {goal.progress}%
                    </span>
                  </div>
                  <div className="flex items-end justify-between mb-2">
                    <div>
                      <p className="text-[10px] font-bold text-slate-400 uppercase mb-0.5">Achieved</p>
                      <p className="text-lg font-extrabold text-slate-900">{formatValue(goal.currentValue)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] font-bold text-slate-400 uppercase mb-0.5">Target</p>
                      <p className="text-sm font-bold text-slate-500">{formatValue(goal.target_value)}</p>
                    </div>
                  </div>
                  <div className="h-2.5 bg-white rounded-full overflow-hidden mb-1.5">
                    <div className={`h-full rounded-full transition-all duration-700 ${goal.progress >= 100 ? 'bg-emerald-500' : goal.progress >= 50 ? 'bg-amber-500' : 'bg-red-500'}`}
                      style={{ width: `${Math.min(goal.progress, 100)}%` }} />
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-semibold text-slate-400">{formatValue(goal.remaining)} remaining</span>
                    {goal.end_date && (
                      <span className="text-[10px] text-slate-400 flex items-center gap-1">
                        <Calendar size={10} />
                        Due: {formatNepaliDate(goal.end_date)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </SectionCard>
      )}

      {/* Pipeline Stage Velocity */}
      {data.stageVelocity?.length > 0 && (
        <SectionCard title="Pipeline Stage Velocity" icon={Clock}>
          <p className="text-[10px] text-slate-400 mb-4">Avg days leads spend in each stage (created → last updated)</p>
          <div className="space-y-2">
            {data.stageVelocity.map((s) => {
              const days = Math.round(s.avgDaysInStage || 0);
              const maxDays = Math.max(...data.stageVelocity.map(v => v.avgDaysInStage || 0), 1);
              const barWidth = Math.min(((s.avgDaysInStage || 0) / maxDays) * 100, 100);
              return (
                <div key={s._id} className="flex items-center gap-3">
                  <span className="text-xs font-bold text-slate-600 w-32 truncate">{s._id}</span>
                  <div className="flex-1 bg-slate-100 rounded-full h-6 relative overflow-hidden">
                    <div className="h-full rounded-full bg-gradient-to-r from-red-500 to-red-400 transition-all" style={{ width: `${barWidth}%` }} />
                    <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold text-slate-700">{days}d avg</span>
                  </div>
                  <span className="text-xs font-bold text-slate-400 w-12 text-right">{s.count}</span>
                </div>
              );
            })}
          </div>
          {data.stageVelocityConverted?.length > 0 && (
            <div className="mt-4 pt-4 border-t border-slate-100">
              <p className="text-[10px] font-bold text-slate-500 mb-2">Conversion Time Distribution (leads that converted)</p>
              <div className="flex gap-1 items-end h-16">
                {data.stageVelocityConverted.map((b, i) => {
                  const maxBucket = Math.max(...data.stageVelocityConverted.map(x => x.count), 1);
                  const h = Math.max((b.count / maxBucket) * 100, 8);
                  const labels = ['<7d', '7-14d', '14-30d', '30-60d', '60-90d', '90-180d', '180-365d', '1y+'];
                  return (
                    <div key={i} className="flex-1 flex flex-col items-center">
                      <span className="text-[9px] font-bold text-slate-500">{b.count}</span>
                      <div className="w-full bg-emerald-400 rounded-t" style={{ height: `${h}%` }} />
                      <span className="text-[8px] text-slate-400 mt-1 truncate w-full text-center">{labels[i] || ''}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </SectionCard>
      )}

      {/* Loss Analysis Deep Dive */}
      {data.lossAnalysis && (
        <SectionCard title="Loss Analysis Deep Dive" icon={AlertTriangle}>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Loss by BD */}
            {data.lossAnalysis.byBD?.length > 0 && (
              <div>
                <p className="text-[10px] font-bold text-slate-500 mb-2">Lost Leads by BD</p>
                <div className="space-y-1.5">
                  {data.lossAnalysis.byBD.slice(0, 5).map((b) => {
                    const maxLoss = data.lossAnalysis.byBD[0]?.count || 1;
                    return (
                      <div key={b._id} className="flex items-center gap-2">
                        <span className="text-[10px] font-bold text-slate-600 w-24 truncate">{b.name || 'Unknown'}</span>
                        <div className="flex-1 bg-red-50 rounded-full h-5 overflow-hidden">
                          <div className="h-full bg-red-400 rounded-full" style={{ width: `${(b.count / maxLoss) * 100}%` }} />
                        </div>
                        <span className="text-[10px] font-bold text-red-600 w-8 text-right">{b.count}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {/* Loss by Source */}
            {data.lossAnalysis.bySource?.length > 0 && (
              <div>
                <p className="text-[10px] font-bold text-slate-500 mb-2">Lost Leads by Source</p>
                <div className="space-y-1.5">
                  {data.lossAnalysis.bySource.slice(0, 5).map((s) => {
                    const maxLoss = data.lossAnalysis.bySource[0]?.count || 1;
                    return (
                      <div key={s._id} className="flex items-center gap-2">
                        <span className="text-[10px] font-bold text-slate-600 w-24 truncate">{s._id || 'Unknown'}</span>
                        <div className="flex-1 bg-amber-50 rounded-full h-5 overflow-hidden">
                          <div className="h-full bg-amber-400 rounded-full" style={{ width: `${(s.count / maxLoss) * 100}%` }} />
                        </div>
                        <span className="text-[10px] font-bold text-amber-600 w-8 text-right">{s.count}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {/* Loss by Category */}
            {data.lossAnalysis.byCategory?.length > 0 && (
              <div>
                <p className="text-[10px] font-bold text-slate-500 mb-2">Lost Leads by Category</p>
                <div className="space-y-1.5">
                  {data.lossAnalysis.byCategory.slice(0, 5).map((c) => {
                    const maxLoss = data.lossAnalysis.byCategory[0]?.count || 1;
                    return (
                      <div key={c._id} className="flex items-center gap-2">
                        <span className="text-[10px] font-bold text-slate-600 w-24 truncate">{c._id}</span>
                        <div className="flex-1 bg-violet-50 rounded-full h-5 overflow-hidden">
                          <div className="h-full bg-violet-400 rounded-full" style={{ width: `${(c.count / maxLoss) * 100}%` }} />
                        </div>
                        <span className="text-[10px] font-bold text-violet-600 w-8 text-right">{c.count}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {/* Time to Loss */}
            {data.lossAnalysis.timeline?.length > 0 && (
              <div>
                <p className="text-[10px] font-bold text-slate-500 mb-2">Time to Loss Distribution</p>
                <div className="flex gap-1 items-end h-16">
                  {data.lossAnalysis.timeline.map((b, i) => {
                    const maxB = Math.max(...data.lossAnalysis.timeline.map(x => x.count), 1);
                    const h = Math.max((b.count / maxB) * 100, 8);
                    const labels = ['<7d', '7-14d', '14-30d', '30-60d', '60-90d', '90-180d', '180-365d', '1y+'];
                    return (
                      <div key={i} className="flex-1 flex flex-col items-center">
                        <span className="text-[9px] font-bold text-slate-500">{b.count}</span>
                        <div className="w-full bg-red-300 rounded-t" style={{ height: `${h}%` }} />
                        <span className="text-[8px] text-slate-400 mt-1 truncate w-full text-center">{labels[i] || ''}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </SectionCard>
      )}

      {/* Lead Source ROI */}
      {data.sourceROI?.length > 0 && (
        <SectionCard title="Lead Source ROI" icon={DollarSign}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50">
                  <th className="px-3 py-2 text-left text-[10px] font-bold text-slate-400 uppercase">Source</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Total</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Converted</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Lost</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Conv Rate</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Revenue</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Orders</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Avg Score</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.sourceROI.map((s) => (
                  <tr key={s._id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-bold text-slate-900">{s._id || 'Unknown'}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{s.total}</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-600">{s.converted}</td>
                    <td className="px-3 py-2 text-center font-bold text-red-600">{s.lost}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-900">{s.conversionRate?.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-700">Rs. {(s.revenue || 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{s.orders || 0}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{Math.round(s.avgLeadScore || 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      {/* Sync Health */}
      {data.syncHealth && data.syncHealth.total > 0 && (
        <SectionCard title="Sync Health" icon={ActivityIcon}>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
            <div className="text-center">
              <p className="text-2xl font-extrabold text-slate-900">{data.syncHealth.total}</p>
              <p className="text-[10px] font-bold text-slate-400 uppercase">Total Syncs</p>
            </div>
            <div className="text-center">
              <p className="text-2xl font-extrabold text-emerald-600">{data.syncHealth.successful}</p>
              <p className="text-[10px] font-bold text-slate-400 uppercase">Successful</p>
            </div>
            <div className="text-center">
              <p className="text-2xl font-extrabold text-red-600">{data.syncHealth.failed}</p>
              <p className="text-[10px] font-bold text-slate-400 uppercase">Failed</p>
            </div>
            <div className="text-center">
              <p className="text-2xl font-extrabold text-blue-600">{Math.round((data.syncHealth.avgDurationMs || 0) / 1000)}s</p>
              <p className="text-[10px] font-bold text-slate-400 uppercase">Avg Duration</p>
            </div>
          </div>
          {data.syncTimeline?.length > 0 && (
            <div>
              <p className="text-[10px] font-bold text-slate-500 mb-2">Sync Success Rate Over Time</p>
              <ResponsiveContainer width="100%" height={120}>
                <AreaChart data={data.syncTimeline.map(t => ({ ...t, rate: t.total > 0 ? Math.round((t.successful / t.total) * 100) : 0 }))}>
                  <defs>
                    <linearGradient id="syncGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#10B981" stopOpacity={0.3} />
                      <stop offset="100%" stopColor="#10B981" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="_id" tick={{ fontSize: 9 }} />
                  <YAxis domain={[0, 100]} tick={{ fontSize: 9 }} />
                  <Tooltip content={<CustomTooltip />} />
                  <Area type="monotone" dataKey="rate" stroke="#10B981" fill="url(#syncGrad)" name="Success %" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>
      )}

      {/* BD Self-Comparison (super_admin only) */}
      {user?.role === 'super_admin' && data.bdComparison?.users?.length > 0 && data.bdComparison?.teamAvg && (
        <SectionCard title="BD Performance Comparison" icon={Users}>
          <p className="text-[10px] text-slate-400 mb-4">Each BD vs team average — values normalized to radar chart</p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Team Average Card */}
            <div className="p-4 bg-slate-50 rounded-xl">
              <p className="text-xs font-bold text-slate-700 mb-3">Team Average</p>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div><span className="text-slate-400">Leads:</span> <span className="font-bold">{data.bdComparison.teamAvg.totalLeads}</span></div>
                <div><span className="text-slate-400">Converted:</span> <span className="font-bold">{data.bdComparison.teamAvg.converted}</span></div>
                <div><span className="text-slate-400">Conv Rate:</span> <span className="font-bold">{data.bdComparison.teamAvg.conversionRate}%</span></div>
                <div><span className="text-slate-400">Activities:</span> <span className="font-bold">{data.bdComparison.teamAvg.activities}</span></div>
                <div><span className="text-slate-400">Revenue:</span> <span className="font-bold">Rs. {data.bdComparison.teamAvg.revenue?.toLocaleString()}</span></div>
                <div><span className="text-slate-400">Avg Score:</span> <span className="font-bold">{data.bdComparison.teamAvg.avgLeadScore}</span></div>
              </div>
            </div>
            {/* BD Rankings */}
            <div>
              <p className="text-xs font-bold text-slate-700 mb-2">BD Rankings</p>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {[...data.bdComparison.users].sort((a, b) => b.conversionRate - a.conversionRate).map((bd, i) => (
                  <div key={bd.user_id} className="flex items-center gap-2 p-2 bg-white border border-slate-100 rounded-lg">
                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold ${i === 0 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-500'}`}>{i + 1}</span>
                    <span className="text-xs font-bold text-slate-700 flex-1 truncate">{bd.user_name || 'User'}</span>
                    <span className="text-[10px] font-bold text-emerald-600">{bd.conversionRate}%</span>
                    <span className="text-[10px] text-slate-400">{bd.converted}/{bd.totalLeads}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          {/* Per-BD Comparison Table */}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50">
                  <th className="px-3 py-2 text-left text-[10px] font-bold text-slate-400 uppercase">BD</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Leads</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Conv</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Rate</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Activities</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Revenue</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">vs Avg</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.bdComparison.users.map((bd) => {
                  const diff = bd.conversionRate - data.bdComparison.teamAvg.conversionRate;
                  return (
                    <tr key={bd.user_id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-bold text-slate-900">{bd.user_name}</td>
                      <td className="px-3 py-2 text-center font-bold text-slate-600">{bd.totalLeads}</td>
                      <td className="px-3 py-2 text-center font-bold text-emerald-600">{bd.converted}</td>
                      <td className="px-3 py-2 text-center font-bold text-slate-900">{bd.conversionRate}%</td>
                      <td className="px-3 py-2 text-center font-bold text-blue-600">{bd.activities}</td>
                      <td className="px-3 py-2 text-center font-bold text-emerald-700">Rs. {bd.revenue?.toLocaleString()}</td>
                      <td className={`px-3 py-2 text-center font-bold ${diff > 0 ? 'text-emerald-600' : diff < 0 ? 'text-red-600' : 'text-slate-400'}`}>
                        {diff > 0 ? '+' : ''}{diff.toFixed(1)}%
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      {/* Customer Cohort Retention */}
      {data.customerCohorts?.length > 0 && (
        <SectionCard title="Customer Cohort Retention" icon={TrendingUp}>
          <p className="text-[10px] text-slate-400 mb-4">First order month → repeat purchase rate</p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50">
                  <th className="px-3 py-2 text-left text-[10px] font-bold text-slate-400 uppercase">Cohort</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Customers</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Repeat</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Retention</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Avg Orders</th>
                  <th className="px-3 py-2 text-center text-[10px] font-bold text-slate-400 uppercase">Avg Spent</th>
                  <th className="px-3 py-2 text-[10px] font-bold text-slate-400 uppercase">Visual</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.customerCohorts.map((c) => (
                  <tr key={c._id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-bold text-slate-900">{c._id}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{c.totalCustomers}</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-600">{c.repeatCustomers}</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-900">{c.retentionRate?.toFixed(0)}%</td>
                    <td className="px-3 py-2 text-center font-bold text-slate-600">{c.avgOrders?.toFixed(1)}</td>
                    <td className="px-3 py-2 text-center font-bold text-emerald-700">Rs. {Math.round(c.avgSpent || 0).toLocaleString()}</td>
                    <td className="px-3 py-2">
                      <div className="w-full bg-slate-100 rounded-full h-4 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-emerald-500"
                          style={{ width: `${Math.min(c.retentionRate || 0, 100)}%` }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}
        </>
      ) : (
        <ChartsLoading />
      )}
    </div>
  );
};

const MyAnalyticsTab = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState('all');
  const [selectedStage, setSelectedStage] = useState(null);
  const [stageLeads, setStageLeads] = useState([]);
  const [stageLoading, setStageLoading] = useState(false);
  const token = useSelector((state) => state.auth.token);
  const user = useSelector((state) => state.auth.user);

  useEffect(() => {
    let cancelled = false;
    const sessionKey = token ? token.slice(-16) : 'anon';
    const cacheKey = `my:${sessionKey}:${period}`;
    const cached = readAnalyticsCache(cacheKey);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    const fetchMyAnalytics = async () => {
      try {
        const res = await axios.get(`${API_URL}/dashboard/my-analytics?period=${period}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (cancelled) return;
        writeAnalyticsCache(cacheKey, res.data.data);
        setData(res.data.data);
      } catch (err) {
        console.error('Error fetching my analytics:', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchMyAnalytics();
    return () => { cancelled = true; };
  }, [token, period]);

  const funnelOrder = ['New', 'Contacted', 'Interested', 'Meeting Scheduled', 'Negotiation', 'Document Pending', 'Verification', 'Onboarding', 'Activated', 'Active Seller'];

  const funnelData = useMemo(() => {
    if (!data?.funnel) return [];
    const map = {};
    data.funnel.forEach(f => { map[f._id] = f.count; });
    return funnelOrder.map(name => ({ name, count: map[name] || 0 })).filter(f => f.count > 0);
  }, [data]);

  const trendData = useMemo(() => {
    if (!data?.monthlyTrends) return [];
    return data.monthlyTrends.map(t => ({ month: formatNepaliMonthYear(t._id.year, t._id.month), created: t.created, converted: t.converted }));
  }, [data]);

  const revenueTrendData = useMemo(() => {
    if (!data?.revenueTrend) return [];
    return data.revenueTrend.map(r => ({ month: formatNepaliMonthYear(r._id.year, r._id.month), revenue: r.revenue, orders: r.orders }));
  }, [data]);

  const fetchStageLeads = async (stageName) => {
    setSelectedStage(stageName);
    setStageLoading(true);
    try {
      const params = new URLSearchParams({ type: 'lead', lead_status: stageName, limit: '50' });
      const res = await axios.get(`${API_URL}/leads?${params}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      setStageLeads(res.data.data?.leads || res.data.data || []);
    } catch (err) {
      console.error('Error fetching stage leads:', err);
      setStageLeads([]);
    } finally {
      setStageLoading(false);
    }
  };

  const heatmapData = useMemo(() => {
    if (!data?.activityHeatmap) return [];
    const grid = [];
    for (let day = 1; day <= 7; day++) {
      for (let hour = 6; hour <= 22; hour++) {
        const entry = data.activityHeatmap.find(h => h._id.day === day && h._id.hour === hour);
        grid.push({ day: DAYS[day - 1], hour: `${hour}:00`, count: entry?.count || 0 });
      }
    }
    return grid;
  }, [data]);

  const maxHeatmap = useMemo(() => Math.max(...heatmapData.map(h => h.count), 1), [heatmapData]);

  if (loading) return <TabLoading />;
  if (!data) return (
    <div className="bg-white rounded-2xl border border-slate-100 p-12 text-center">
      <AlertTriangle size={40} className="text-slate-200 mx-auto mb-3" />
      <p className="text-sm font-bold text-slate-400">Failed to load your analytics</p>
    </div>
  );

  const { summary } = data;

  return (
    <div className="space-y-6">
      {/* Period Filter */}
      <div className="flex items-center gap-2">
        {['all', '30d', '90d', '6m', '1y'].map(p => (
          <button key={p} onClick={() => setPeriod(p)}
            className={`px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all
              ${period === p ? 'bg-red-600 text-white' : 'bg-white border border-slate-200 text-slate-500 hover:border-red-300'}`}>
            {p === 'all' ? 'All Time' : p}
          </button>
        ))}
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard icon={Users} label="My Leads" value={summary.totalLeads} color="bg-blue-600" />
        <MetricCard icon={CheckCircle2} label="Converted" value={summary.totalConverted} color="bg-emerald-600" />
        <MetricCard icon={TrendingUp} label="Conv. Rate" value={`${summary.conversionRate}%`} color="bg-purple-600" />
        <MetricCard icon={DollarSign} label="Revenue" value={`Rs. ${summary.totalRevenue.toLocaleString()}`} subValue={`${summary.totalOrders} delivered orders`} color="bg-amber-600" />
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard icon={AlertTriangle} label="Lost" value={summary.totalLost} color="bg-red-600" />
        <MetricCard icon={Clock} label="Avg Conv. Time" value={`${summary.avgConversionDays}d`} color="bg-indigo-600" />
        <MetricCard icon={ActivityIcon} label="Activities" value={summary.totalActivities} color="bg-orange-600" />
        <MetricCard icon={Target} label="Active Goals" value={data.goals?.length || 0} color="bg-teal-600" />
      </div>

      {/* Goal vs Achieved */}
      {data.goals?.length > 0 && (
        <SectionCard title="Goal vs Achieved" icon={Target}>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {data.goals.map((goal) => {
              const unitIcons = { leads: Users, conversions: CheckCircle2, revenue: DollarSign, activated_vendors: Store, activities: ActivityIcon, calls: ActivityIcon };
              const UnitIcon = unitIcons[goal.unit] || Target;
              const unitLabels = { leads: 'Leads', conversions: 'Conversions', revenue: 'Revenue', activated_vendors: 'Activated Vendors', activities: 'Activities', calls: 'Calls' };
              const formatValue = (val) => goal.unit === 'revenue' ? `Rs. ${val.toLocaleString()}` : val.toLocaleString();
              return (
                <div key={goal._id} className="p-4 bg-slate-50 rounded-xl">
                  <div className="flex items-center gap-3 mb-3">
                    <div className={`w-9 h-9 rounded-lg flex items-center justify-center ${goal.progress >= 100 ? 'bg-emerald-100' : 'bg-red-100'}`}>
                      <UnitIcon size={16} className={goal.progress >= 100 ? 'text-emerald-600' : 'text-red-600'} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h4 className="text-sm font-bold text-slate-900 truncate">{goal.title}</h4>
                      <p className="text-[10px] text-slate-400 capitalize">{goal.period} · {unitLabels[goal.unit] || goal.unit} · {goal.priority}</p>
                    </div>
                    <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${goal.progress >= 100 ? 'bg-emerald-100 text-emerald-700' : goal.progress >= 50 ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'}`}>
                      {goal.progress}%
                    </span>
                  </div>
                  <div className="flex items-end justify-between mb-2">
                    <div>
                      <p className="text-[10px] font-bold text-slate-400 uppercase mb-0.5">Achieved</p>
                      <p className="text-lg font-extrabold text-slate-900">{formatValue(goal.currentValue)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] font-bold text-slate-400 uppercase mb-0.5">Target</p>
                      <p className="text-sm font-bold text-slate-500">{formatValue(goal.target_value)}</p>
                    </div>
                  </div>
                  <div className="h-2.5 bg-white rounded-full overflow-hidden mb-1.5">
                    <div className={`h-full rounded-full transition-all duration-700 ${goal.progress >= 100 ? 'bg-emerald-500' : goal.progress >= 50 ? 'bg-amber-500' : 'bg-red-500'}`}
                      style={{ width: `${Math.min(goal.progress, 100)}%` }} />
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-semibold text-slate-400">{formatValue(goal.remaining)} remaining</span>
                    {goal.end_date && (
                      <span className="text-[10px] text-slate-400 flex items-center gap-1">
                        <Calendar size={10} />
                        Due: {formatNepaliDate(goal.end_date)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </SectionCard>
      )}

      {/* Lead Funnel */}
      {funnelData.length > 0 && (
        <SectionCard title="My Lead Funnel" icon={Filter}>
          <div className="space-y-2">
            {funnelData.map((stage) => {
              const maxCount = funnelData[0]?.count || 1;
              const pct = (stage.count / maxCount) * 100;
              return (
                <button key={stage.name} onClick={() => fetchStageLeads(stage.name)}
                  className="w-full flex items-center gap-3 group">
                  <span className="text-xs font-bold text-slate-500 w-32 text-right truncate group-hover:text-red-600 transition-colors">{stage.name}</span>
                  <div className="flex-1 h-8 bg-slate-50 rounded-lg overflow-hidden relative">
                    <div className="h-full bg-gradient-to-r from-red-500 to-red-600 rounded-lg transition-all duration-700" style={{ width: `${pct}%` }} />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-extrabold text-slate-700">{stage.count}</span>
                  </div>
                </button>
              );
            })}
          </div>
          <p className="text-[10px] text-slate-300 mt-3 text-center">Click any stage to see leads</p>
        </SectionCard>
      )}

      {/* Stage Leads Modal */}
      {selectedStage && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={() => { setSelectedStage(null); setStageLeads([]); }}>
          <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[80vh] overflow-hidden shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">{selectedStage}</h3>
                <p className="text-[10px] text-slate-400">{stageLeads.length} leads in this stage</p>
              </div>
              <button onClick={() => { setSelectedStage(null); setStageLeads([]); }} className="p-2 hover:bg-slate-100 rounded-xl transition-colors">
                <X size={18} className="text-slate-400" />
              </button>
            </div>
            <div className="overflow-y-auto max-h-[60vh] p-4">
              {stageLoading ? (
                <div className="flex items-center justify-center py-12">
                  <div className="w-8 h-8 border-3 border-red-600 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : stageLeads.length === 0 ? (
                <div className="text-center py-12">
                  <Users size={32} className="text-slate-200 mx-auto mb-2" />
                  <p className="text-sm text-slate-400">No leads in this stage</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {stageLeads.map((lead) => (
                    <div key={lead._id} className="flex items-center justify-between p-3 bg-slate-50 rounded-xl hover:bg-red-50/40 transition-colors">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-slate-900 truncate">{lead.business_name || lead.name}</p>
                        <p className="text-[10px] text-slate-400">{lead.email || lead.phone || '-'}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                          lead.lead_status === 'Active Seller' ? 'bg-emerald-100 text-emerald-700' :
                          lead.lead_status === 'Activated' ? 'bg-red-100 text-red-700' :
                          'bg-slate-100 text-slate-600'
                        }`}>{lead.lead_status}</span>
                        {lead.lead_source && <span className="text-[10px] text-slate-400">{lead.lead_source}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SectionCard title="My Monthly Trends" icon={TrendingUp}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendData}>
                <defs>
                  <linearGradient id="myCreatedGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#DC2626" stopOpacity={0.15} /><stop offset="95%" stopColor="#DC2626" stopOpacity={0} /></linearGradient>
                  <linearGradient id="myConvGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#10B981" stopOpacity={0.15} /><stop offset="95%" stopColor="#10B981" stopOpacity={0} /></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Area type="monotone" dataKey="created" name="Created" stroke="#DC2626" strokeWidth={2.5} fill="url(#myCreatedGrad)" dot={{ fill: '#DC2626', r: 3 }} />
                <Area type="monotone" dataKey="converted" name="Converted" stroke="#10B981" strokeWidth={2.5} fill="url(#myConvGrad)" dot={{ fill: '#10B981', r: 3 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>

        <SectionCard title="My Revenue Trend" icon={DollarSign}>
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={revenueTrendData}>
                <defs>
                  <linearGradient id="myRevGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#F59E0B" stopOpacity={0.2} /><stop offset="95%" stopColor="#F59E0B" stopOpacity={0} /></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fontWeight: 600 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={v => `${(v / 1000).toFixed(0)}K`} />
                <Tooltip content={<CustomTooltip />} />
                <Area type="monotone" dataKey="revenue" name="Revenue (Rs.)" stroke="#F59E0B" strokeWidth={2.5} fill="url(#myRevGrad)" dot={{ fill: '#F59E0B', r: 3 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>
      </div>

      {/* Activity Heatmap */}
      <SectionCard title="My Activity Heatmap" icon={ActivityIcon}>
        <div className="grid grid-cols-7 gap-1">
          {DAYS.map(d => <div key={d} className="text-[9px] font-bold text-slate-400 text-center uppercase">{d}</div>)}
          {heatmapData.map((cell, i) => {
            const intensity = cell.count / maxHeatmap;
            return (
              <div key={i} className="aspect-square rounded-md flex items-center justify-center text-[11px] font-extrabold transition-colors"
                style={{ backgroundColor: intensity > 0 ? `rgba(220, 38, 38, ${0.1 + intensity * 0.7})` : '#f8fafc', color: intensity > 0.5 ? 'white' : intensity > 0 ? '#DC2626' : '#cbd5e1' }}
                title={`${cell.day} ${cell.hour}: ${cell.count} activities`}>
                {cell.count > 0 ? cell.count : ''}
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-center gap-2 mt-3">
          <span className="text-[9px] text-slate-400 font-bold">Less</span>
          {[0.1, 0.3, 0.5, 0.8].map(v => <div key={v} className="w-3 h-3 rounded-sm" style={{ backgroundColor: `rgba(220, 38, 38, ${v})` }} />)}
          <span className="text-[9px] text-slate-400 font-bold">More</span>
        </div>
      </SectionCard>
    </div>
  );
};

// ─── Team Analytics Tab (super_admin only) ───────────────────────────────
const FUNNEL_ORDER = ['New', 'Contacted', 'Interested', 'Meeting Scheduled', 'Negotiation', 'Document Pending', 'Verification', 'Onboarding', 'Activated', 'Active Seller', 'Self Registered', 'Nepalcan', 'Lost'];

const TeamAnalyticsTab = () => {
  const { token } = useSelector((state) => state.auth);
  const [users, setUsers] = useState([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [period, setPeriod] = useState('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [selectedStage, setSelectedStage] = useState(null);
  const [stageLeads, setStageLeads] = useState([]);
  const [stageLoading, setStageLoading] = useState(false);

  // Fetch user list on mount
  useEffect(() => {
    const fetchUsers = async () => {
      try {
        const res = await axios.get(`${API_URL}/users`, { headers: { Authorization: `Bearer ${token}` } });
        setUsers(res.data.data.users || []);
      } catch (err) {
        console.error('Failed to fetch users:', err);
      }
    };
    if (token) fetchUsers();
  }, [token]);

  // Fetch analytics when user or period changes
  useEffect(() => {
    if (!selectedUserId) { setData(null); return; }
    const fetchAnalytics = async () => {
      setLoading(true);
      try {
        const params = new URLSearchParams();
        if (customStart && customEnd) {
          params.append('startDate', customStart);
          params.append('endDate', customEnd);
        } else {
          params.append('period', period);
        }
        params.append('userId', selectedUserId);
        const res = await axios.get(`${API_URL}/dashboard/my-analytics?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        setData(res.data.data);
      } catch (err) {
        console.error('Failed to fetch team analytics:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchAnalytics();
  }, [token, selectedUserId, period, customStart, customEnd]);

  const handleUserChange = (userId) => {
    setSelectedUserId(userId);
    setCustomStart('');
    setCustomEnd('');
    setPeriod('all');
  };

  const handlePeriodChange = (p) => {
    setPeriod(p);
    setCustomStart('');
    setCustomEnd('');
  };

  const handleCustomDateApply = () => {
    if (customStart && customEnd) {
      setPeriod('custom');
    }
  };

  const fetchStageLeads = async (stageName) => {
    setSelectedStage(stageName);
    setStageLoading(true);
    try {
      const params = new URLSearchParams({ type: 'lead', lead_status: stageName, assigned_user: selectedUserId });
      const res = await axios.get(`${API_URL}/leads?${params.toString()}`, { headers: { Authorization: `Bearer ${token}` } });
      setStageLeads(res.data.data.leads || []);
    } catch { setStageLeads([]); }
    finally { setStageLoading(false); }
  };

  const funnelData = useMemo(() => {
    if (!data?.funnel) return [];
    const funnelMap = {};
    data.funnel.forEach(f => { funnelMap[f._id] = f.count; });
    return FUNNEL_ORDER.map(s => ({ name: s, count: funnelMap[s] || 0 })).filter(d => d.count > 0);
  }, [data?.funnel]);

  const trendData = useMemo(() => {
    if (!data?.monthlyTrends) return [];
    return data.monthlyTrends.map(t => ({ name: formatNepaliMonthYear(t._id.year, t._id.month), created: t.created, converted: t.converted }));
  }, [data?.monthlyTrends]);

  const revenueTrendData = useMemo(() => {
    if (!data?.revenueTrend) return [];
    return data.revenueTrend.map(r => ({ name: formatNepaliMonthYear(r._id.year, r._id.month), revenue: r.revenue, orders: r.orders }));
  }, [data?.revenueTrend]);

  const heatmapData = useMemo(() => {
    if (!data?.activityHeatmap) return [];
    const grid = Array.from({ length: 7 }, () => Array(17).fill(0));
    data.activityHeatmap.forEach(h => {
      const day = h._id.day - 1;
      const hour = h._id.hour - 6;
      if (day >= 0 && day < 7 && hour >= 0 && hour < 17) grid[day][hour] = h.count;
    });
    return grid;
  }, [data?.activityHeatmap]);

  const selectedUser = users.find(u => u._id === selectedUserId);

  return (
    <div className="space-y-6">
      {/* User Selector + Date Filters */}
      <div className="bg-white rounded-2xl border border-slate-100 p-5 shadow-sm">
        <div className="flex flex-col lg:flex-row gap-4">
          {/* User Dropdown */}
          <div className="flex-1">
            <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Select User</label>
            <div className="relative">
              <select
                value={selectedUserId}
                onChange={(e) => handleUserChange(e.target.value)}
                className="w-full appearance-none bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-red-500 pr-10"
              >
                <option value="">Choose a team member...</option>
                {users.map(u => (
                  <option key={u._id} value={u._id}>{u.name} ({u.role})</option>
                ))}
              </select>
              <ChevronDown size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </div>
          </div>

          {/* Period Buttons */}
          <div>
            <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Period</label>
            <div className="flex gap-1 flex-wrap">
              {[['all', 'All Time'], ['30d', '30d'], ['90d', '90d'], ['6m', '6m'], ['1y', '1y']].map(([val, label]) => (
                <button key={val} onClick={() => handlePeriodChange(val)}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all ${period === val && !customStart ? 'bg-red-600 text-white' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Custom Date Range */}
          <div>
            <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Custom Range</label>
            <div className="flex gap-2 items-start">
              <div className="flex flex-col gap-0.5">
                <input type="date" value={customStart} onChange={(e) => { setCustomStart(e.target.value); setPeriod('custom'); }}
                  className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500" />
                <span className="text-[10px] font-bold text-red-600 px-1">{bsLabelForInput(customStart)}</span>
              </div>
              <span className="text-slate-400 text-xs pt-1.5">to</span>
              <div className="flex flex-col gap-0.5">
                <input type="date" value={customEnd} onChange={(e) => { setCustomEnd(e.target.value); setPeriod('custom'); }}
                  className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500" />
                <span className="text-[10px] font-bold text-red-600 px-1">{bsLabelForInput(customEnd)}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* No User Selected */}
      {!selectedUserId && (
        <div className="bg-white rounded-2xl border border-slate-100 p-12 shadow-sm text-center">
          <Users size={48} className="mx-auto text-slate-300 mb-4" />
          <h3 className="text-lg font-bold text-slate-900 mb-2">Select a Team Member</h3>
          <p className="text-sm text-slate-500">Choose a user from the dropdown above to view their analytics</p>
        </div>
      )}

      {/* Loading */}
      {loading && selectedUserId && (
        <div className="bg-white rounded-2xl border border-slate-100 p-12 shadow-sm text-center">
          <div className="animate-spin w-8 h-8 border-4 border-red-600 border-t-transparent rounded-full mx-auto mb-4" />
          <p className="text-sm text-slate-500">Loading analytics...</p>
        </div>
      )}

      {/* Analytics Content */}
      {!loading && data && selectedUserId && (
        <>
          {/* User Info Header */}
          {data.targetUser && (
            <div className="flex items-center gap-3 bg-red-50 rounded-xl px-5 py-3 border border-red-100">
              <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center">
                <User size={20} className="text-red-600" />
              </div>
              <div>
                <p className="font-bold text-sm text-slate-900">{data.targetUser.name}</p>
                <p className="text-xs text-slate-500">{data.targetUser.email} &middot; {data.targetUser.role}</p>
              </div>
            </div>
          )}

          {/* Summary Cards Row 1 */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricCard label="Total Leads" value={data.summary.totalLeads} icon={Users} color="blue" />
            <MetricCard label="Converted" value={data.summary.totalConverted} icon={Target} color="green" />
            <MetricCard label="Conv. Rate" value={`${data.summary.conversionRate}%`} icon={TrendingUp} color="purple" />
            <MetricCard label="Revenue" value={`Rs. ${Number(data.summary.totalRevenue || 0).toLocaleString()}`} icon={DollarSign} color="yellow" />
          </div>

          {/* Summary Cards Row 2 */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricCard label="Lost" value={data.summary.totalLost} icon={AlertTriangle} color="red" />
            <MetricCard label="Avg Conv. Time" value={`${data.summary.avgConversionDays || 0}d`} icon={Clock} color="slate" />
            <MetricCard label="Total Activities" value={data.summary.totalActivities} icon={ActivityIcon} color="orange" />
            <MetricCard label="Active Goals" value={data.goals?.length || 0} icon={Flame} color="pink" />
          </div>

          {/* Goals vs Achieved */}
          {data.goals?.length > 0 && (
            <div className="bg-white rounded-2xl border border-slate-100 shadow-sm">
              <div className="px-6 py-4 border-b border-slate-100">
                <h3 className="font-bold text-sm text-slate-900 flex items-center gap-2"><Flame size={16} className="text-red-500" /> Goals vs Achieved</h3>
              </div>
              <div className="p-6 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {data.goals.map((goal) => (
                  <div key={goal._id} className="bg-slate-50 rounded-xl p-4">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-sm font-bold text-slate-900">{goal.title}</span>
                      <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${goal.progress >= 100 ? 'bg-green-100 text-green-700' : goal.progress >= 50 ? 'bg-yellow-100 text-yellow-700' : 'bg-red-100 text-red-700'}`}>
                        {goal.progress}%
                      </span>
                    </div>
                    <div className="w-full bg-slate-200 rounded-full h-2 mb-2">
                      <div className="bg-red-600 h-2 rounded-full transition-all" style={{ width: `${goal.progress}%` }} />
                    </div>
                    <div className="flex justify-between text-xs text-slate-500">
                      <span>Achieved: <span className="font-bold text-slate-900">{goal.currentValue?.toLocaleString()}</span></span>
                      <span>Target: <span className="font-bold text-slate-900">{goal.target_value?.toLocaleString()}</span></span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Lead Funnel */}
          {funnelData.length > 0 && (
            <div className="bg-white rounded-2xl border border-slate-100 shadow-sm">
              <div className="px-6 py-4 border-b border-slate-100">
                <h3 className="font-bold text-sm text-slate-900 flex items-center gap-2"><Flame size={16} className="text-red-500" /> Lead Funnel</h3>
              </div>
              <div className="p-6 space-y-3">
                {funnelData.map((stage, i) => {
                  const maxCount = Math.max(...funnelData.map(s => s.count));
                  const pct = maxCount > 0 ? (stage.count / maxCount) * 100 : 0;
                  return (
                    <button key={stage.name} onClick={() => fetchStageLeads(stage.name)}
                      className="w-full flex items-center gap-4 p-3 rounded-xl hover:bg-slate-50 transition-all group text-left">
                      <div className="w-36 text-xs font-bold text-slate-600 truncate">{stage.name}</div>
                      <div className="flex-1 bg-slate-100 rounded-full h-6 overflow-hidden">
                        <div className="bg-gradient-to-r from-red-500 to-red-600 h-6 rounded-full flex items-center justify-end pr-3 transition-all"
                          style={{ width: `${Math.max(pct, 5)}%` }}>
                          <span className="text-[11px] font-bold text-white">{stage.count}</span>
                        </div>
                      </div>
                      <ArrowUpRight size={14} className="text-slate-400 group-hover:text-red-600 transition-colors" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Stage Leads Modal */}
          {selectedStage && (
            <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => { setSelectedStage(null); setStageLeads([]); }}>
              <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[80vh] overflow-hidden" onClick={e => e.stopPropagation()}>
                <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
                  <div>
                    <h3 className="font-bold text-slate-900">{selectedStage}</h3>
                    <p className="text-xs text-slate-500">{stageLeads.length} leads</p>
                  </div>
                  <button onClick={() => { setSelectedStage(null); setStageLeads([]); }} className="p-2 hover:bg-slate-100 rounded-lg"><X size={16} /></button>
                </div>
                <div className="overflow-y-auto max-h-[60vh] p-6">
                  {stageLoading ? <p className="text-center text-slate-500 text-sm py-8">Loading...</p> : stageLeads.length === 0 ? (
                    <p className="text-center text-slate-500 text-sm py-8">No leads in this stage</p>
                  ) : (
                    <div className="space-y-2">
                      {stageLeads.map(lead => (
                        <div key={lead._id} className="flex items-center justify-between p-3 bg-slate-50 rounded-xl">
                          <div>
                            <p className="text-sm font-bold text-slate-900">{lead.business_name || lead.contact_person || 'Unnamed'}</p>
                            <p className="text-xs text-slate-500">{lead.lead_source} &middot; {lead.category || 'N/A'}</p>
                          </div>
                          <span className="text-xs font-bold text-slate-500">{lead.lead_status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Charts Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Monthly Trends */}
            {trendData.length > 0 && (
              <SectionCard title="Monthly Trends" icon={TrendingUp}>
                <ResponsiveContainer width="100%" height={300}>
                  <AreaChart data={trendData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip content={<CustomTooltip />} />
                    <Area type="monotone" dataKey="created" stroke="#DC2626" fill="#FEE2E2" strokeWidth={2} name="Created" />
                    <Area type="monotone" dataKey="converted" stroke="#16A34A" fill="#DCFCE7" strokeWidth={2} name="Converted" />
                  </AreaChart>
                </ResponsiveContainer>
              </SectionCard>
            )}

            {/* Revenue Trend */}
            {revenueTrendData.length > 0 && (
              <SectionCard title="Revenue Trend" icon={DollarSign}>
                <ResponsiveContainer width="100%" height={300}>
                  <AreaChart data={revenueTrendData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip content={<CustomTooltip />} />
                    <Area type="monotone" dataKey="revenue" stroke="#D97706" fill="#FEF3C7" strokeWidth={2} name="Revenue (Rs.)" />
                  </AreaChart>
                </ResponsiveContainer>
              </SectionCard>
            )}
          </div>

          {/* Activity Heatmap */}
          {heatmapData.some(day => day.some(v => v > 0)) && (
            <SectionCard title="Activity Heatmap" icon={ActivityIcon}>
              <div className="overflow-x-auto">
                <div className="grid grid-cols-[60px_repeat(17,1fr)] gap-1 text-center min-w-[600px]">
                  <div />
                  {Array.from({ length: 17 }, (_, i) => (
                    <div key={i} className="text-[10px] font-bold text-slate-400">{i + 6}</div>
                  ))}
                  {heatmapData.map((day, dayIdx) => (
                    <React.Fragment key={dayIdx}>
                      <div className="text-[10px] font-bold text-slate-400 flex items-center justify-end pr-2">{DAYS[dayIdx]}</div>
                      {day.map((count, hourIdx) => {
                        const maxVal = Math.max(...heatmapData.flat());
                        const intensity = maxVal > 0 ? count / maxVal : 0;
                        return (
                          <div key={hourIdx}
                            className="aspect-square rounded-sm flex items-center justify-center text-[9px] font-bold transition-all"
                            style={{
                              backgroundColor: count > 0 ? `rgba(220, 38, 38, ${0.1 + intensity * 0.9})` : '#F8FAFC',
                              color: intensity > 0.5 ? '#fff' : '#94A3B8'
                            }}
                            title={`${DAYS[dayIdx]} ${hourIdx + 6}:00 — ${count} activities`}>
                            {count > 0 ? count : ''}
                          </div>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </SectionCard>
          )}
        </>
      )}
    </div>
  );
};

const AnalyticsPage = () => {
  const { user } = useSelector((state) => state.auth);

  const tabs = useMemo(() => {
    const perms = user?.permissions || [];
    return ALL_TABS.filter(t => {
      if (t.superAdminOnly && user?.role !== 'super_admin') return false;
      if (t.permission && user?.role !== 'super_admin' && !perms.includes(t.permission)) return false;
      return true;
    });
  }, [user?.role, user?.permissions]);

  const [activeTab, setActiveTab] = useState(() => {
    const hash = window.location.hash.replace('#', '');
    return tabs.find(t => t.key === hash)?.key || 'overview';
  });

  // Reset tab if it becomes inaccessible (e.g. role change)
  useEffect(() => {
    if (!tabs.find(t => t.key === activeTab)) {
      setActiveTab('overview');
      window.location.hash = 'overview';
    }
  }, [tabs, activeTab]);

  const handleTabChange = (key) => {
    setActiveTab(key);
    window.location.hash = key;
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <div className="w-1 h-6 bg-red-600 rounded-full" />
            <span className="text-[10px] font-bold text-red-600 uppercase tracking-widest">Intelligence</span>
          </div>
          <h1 className="text-2xl lg:text-3xl font-extrabold text-slate-900 tracking-tight">Analytics</h1>
          <p className="text-sm text-slate-500 mt-1">All analytics & reports in one place</p>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="flex gap-1 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide">
        {tabs.map(tab => {
          const Icon = tab.icon;
          return (
            <button key={tab.key} onClick={() => handleTabChange(tab.key)}
              className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold uppercase tracking-wider rounded-xl whitespace-nowrap transition-all
                ${activeTab === tab.key
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'bg-white border border-slate-200 text-slate-500 hover:border-red-300 hover:text-red-600'}`}>
              <Icon size={14} />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      {activeTab === 'overview' && <OverviewTab />}
      {activeTab === 'my-analytics' && <MyAnalyticsTab />}
      {activeTab === 'team-analytics' && <TeamAnalyticsTab />}
      {activeTab !== 'overview' && activeTab !== 'my-analytics' && activeTab !== 'team-analytics' && (
        <Suspense fallback={<TabLoading />}>
          {activeTab === 'leaderboard' && <BDLeaderboardPage embedded />}
          {activeTab === 'daily' && <DailyReportPage embedded />}
          {activeTab === 'nepalcan' && <NepalcanAnalyticsPage embedded />}
          {activeTab === 'vendors' && <VendorSnapshotsPage embedded />}
          {activeTab === 'listing' && <ListingSnapshotsPage embedded />}
        </Suspense>
      )}
    </div>
  );
};

export default AnalyticsPage;
