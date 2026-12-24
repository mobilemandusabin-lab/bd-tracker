import { useEffect, useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import axios from 'axios';
import {
  BarChart3, RefreshCw, AlertTriangle, ArrowUpRight, ArrowDownRight,
  ShoppingBag, Users, Activity, Calendar, DollarSign, TrendingUp,
  Layers, Package, CheckCircle2, Clock
} from 'lucide-react';
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer
} from 'recharts';
import { API_URL } from '../config/api';
import { adInputStr, bsLabelForInput, formatNepaliDate } from '../utils/nepaliDate';

const NPT_OFFSET_MS = 5.75 * 3600000;

const addDays = (ymd, days) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
const todayNpt = () => adInputStr(new Date());
const nptWallNow = () => new Date(Date.now() + NPT_OFFSET_MS);

const prevPeriodFor = (from, to) => {
  const days = Math.max(1, daysBetween(from, to));
  const end = addDays(from, -1);
  return { from: addDays(end, -(days - 1)), to: end };
};

const computePreset = (key) => {
  const today = todayNpt();
  const wall = nptWallNow();
  const y = wall.getUTCFullYear();
  const m = wall.getUTCMonth();
  const mm = String(m + 1).padStart(2, '0');
  switch (key) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const d = addDays(today, -1);
      return { from: d, to: d };
    }
    case 'this_week': {
      const dow = wall.getUTCDay();
      return { from: addDays(today, -dow), to: today };
    }
    case 'last_week': {
      const dow = wall.getUTCDay();
      const start = addDays(today, -dow - 7);
      return { from: start, to: addDays(start, 6) };
    }
    case 'this_month':
      return { from: `${y}-${mm}-01`, to: today };
    case 'last_month': {
      const first = new Date(Date.UTC(y, m - 1, 1));
      const last = new Date(Date.UTC(y, m, 0));
      return {
        from: first.toISOString().slice(0, 10),
        to: last.toISOString().slice(0, 10)
      };
    }
    case '90d':
      return { from: addDays(today, -89), to: today };
    case '30d':
    default:
      return { from: addDays(today, -29), to: today };
  }
};

const PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This Week' },
  { key: 'last_week', label: 'Last Week' },
  { key: 'this_month', label: 'This Month' },
  { key: 'last_month', label: 'Last Month' },
  { key: '30d', label: 'Last 30 Days' },
  { key: '90d', label: 'Last 90 Days' }
];

const COMPARE_OPTIONS = [
  { value: 'prev_period', label: 'Previous period (same length)' },
  { value: 'prev_month', label: 'Previous month' },
  { value: 'prev_year', label: 'Same period last year' },
  { value: 'custom', label: 'Custom range' }
];

const fmtInt = (v) => Number(v || 0).toLocaleString('en-IN');
const fmtMoney = (v) => `Rs. ${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const fmtPct = (v) => `${Number(v || 0).toFixed(1)}%`;
const fmtDecimal = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

const formatByType = (value, type) => {
  if (type === 'money') return fmtMoney(value);
  if (type === 'pct') return fmtPct(value);
  if (type === 'decimal') return fmtDecimal(value);
  return fmtInt(value);
};

const pctChange = (current, baseline) => {
  if (!Number.isFinite(current) || !Number.isFinite(baseline)) return null;
  if (baseline === 0) return current > 0 ? Infinity : 0;
  return Math.round(((current - baseline) / baseline) * 1000) / 10;
};

const DeltaBadge = ({ current, baseline, invert = false }) => {
  const pct = pctChange(Number(current) || 0, Number(baseline) || 0);
  if (pct === null) return <span className="text-[10px] font-bold text-slate-400">—</span>;
  if (!Number.isFinite(pct)) {
    return (
      <span className={`inline-flex items-center gap-0.5 text-[10px] font-bold ${invert ? 'text-red-600' : 'text-emerald-600'}`}>
        <ArrowUpRight size={11} /> New
      </span>
    );
  }
  const good = invert ? pct <= 0 : pct >= 0;
  const neutral = pct === 0;
  const cls = neutral ? 'text-slate-400' : good ? 'text-emerald-600' : 'text-red-600';
  return (
    <span className={`inline-flex items-center gap-0.5 text-[10px] font-bold ${cls}`}>
      {pct > 0 ? <ArrowUpRight size={11} /> : pct < 0 ? <ArrowDownRight size={11} /> : null}
      {pct > 0 ? '+' : ''}{pct}%
    </span>
  );
};

const CompareCard = ({ icon: Icon, label, current, baseline, type = 'int', invert = false, color }) => (
  <div className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm hover:shadow-md transition-all">
    <div className="flex items-center justify-between mb-2">
      <div className={`p-2 rounded-xl ${color}`}>
        <Icon size={16} className="text-white" />
      </div>
      <DeltaBadge current={current} baseline={baseline} invert={invert} />
    </div>
    <p className="text-xl lg:text-2xl font-extrabold text-slate-900 tracking-tight">
      {formatByType(current, type)}
    </p>
    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mt-1">{label}</p>
    <p className="text-[10px] text-slate-400 mt-1">
      Baseline {formatByType(baseline, type)}
    </p>
  </div>
);

const SectionHeader = ({ title, subtitle, icon: Icon, tone = 'red' }) => (
  <div className="flex items-center justify-between gap-3 mb-3">
    <div className="flex items-center gap-2">
      <div className={`p-1.5 rounded-lg ${tone === 'blue' ? 'bg-blue-600' : tone === 'emerald' ? 'bg-emerald-600' : 'bg-red-600'}`}>
        <Icon size={14} className="text-white" />
      </div>
      <div>
        <h2 className="text-sm font-extrabold text-slate-900">{title}</h2>
        {subtitle && <p className="text-[10px] text-slate-400 font-semibold">{subtitle}</p>}
      </div>
    </div>
  </div>
);

const ChartTooltip = ({ active, payload, label, type }) => {
  if (!active || !payload?.length) return null;
  const rows = payload.filter((entry) => entry.value !== null && entry.value !== undefined);
  if (!rows.length) return null;
  return (
    <div className="bg-white px-3 py-2 rounded-xl shadow-lg border border-slate-100">
      <p className="text-[10px] font-bold text-slate-500 mb-1">{label}</p>
      {rows.map((entry) => (
        <p key={entry.dataKey} className="text-xs font-semibold text-slate-600">
          <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: entry.color }} />
          {entry.name}: <span className="font-extrabold text-slate-900">{formatByType(entry.value, type)}</span>
        </p>
      ))}
    </div>
  );
};

const axisMoney = (v) => {
  if (v >= 100000) return `${(v / 100000).toFixed(1)}L`;
  if (v >= 1000) return `${(v / 1000).toFixed(0)}k`;
  return v;
};

const TABLE_COLUMNS = [
  { key: 'deliveredOrders', label: 'Delivered', type: 'int' },
  { key: 'deliveredRevenue', label: 'Delivered Revenue', type: 'money' },
  { key: 'ordersPlaced', label: 'Orders Placed', type: 'int' },
  { key: 'leadsCreated', label: 'Leads', type: 'int' },
  { key: 'converted', label: 'Converted', type: 'int' },
  { key: 'activities', label: 'Activities', type: 'int' },
  { key: 'listingsCreated', label: 'Listings', type: 'int' },
  { key: 'qcApproved', label: 'QC Approved', type: 'int' }
];

const baselineMetric = (data, key) => {
  const map = {
    deliveredOrders: ['sales', 'deliveredOrders'],
    deliveredRevenue: ['sales', 'deliveredRevenue'],
    ordersPlaced: ['sales', 'ordersPlaced'],
    leadsCreated: ['bd', 'leadsCreated'],
    converted: ['bd', 'converted'],
    activities: ['bd', 'activities'],
    listingsCreated: ['operations', 'listingsCreated'],
    qcApproved: ['operations', 'qcApproved']
  };
  const [domain, field] = map[key] || [];
  if (!domain) return 0;
  return Number(data.baselineData?.[domain]?.[field] || 0);
};

const totalForKey = (data, key, side) => {
  let total = 0;
  for (const row of data.daily || []) {
    total += Number(row[side]?.[key] || 0);
  }
  return total;
};

const BdmAnalyticsPage = () => {
  const { token } = useSelector((state) => state.auth);
  const initial = useMemo(() => computePreset('30d'), []);
  const [preset, setPreset] = useState('30d');
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [compare, setCompare] = useState('prev_period');
  const [compareFrom, setCompareFrom] = useState('');
  const [compareTo, setCompareTo] = useState('');
  const [bd, setBd] = useState('all');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);

  const today = todayNpt();

  useEffect(() => {
    if (!from || !to) return undefined;
    if (from > to) {
      setError('From date cannot be after To date');
      return undefined;
    }
    if (compare === 'custom' && (!compareFrom || !compareTo)) {
      return undefined;
    }
    let cancelled = false;
    if (!data) setLoading(true);
    setError(null);
    axios.get(`${API_URL}/dashboard/bdm-analytics`, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        from,
        to,
        compare,
        bd,
        ...(compare === 'custom' ? { compareFrom, compareTo } : {})
      }
    }).then((res) => {
      if (cancelled) return;
      setData(res.data.data);
      setLoading(false);
    }).catch((err) => {
      if (cancelled) return;
      setError(err.response?.data?.message || 'Failed to load BDM analytics');
      setLoading(false);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, compare, compareFrom, compareTo, bd, token, reloadTick]);

  const handlePreset = (key) => {
    const range = computePreset(key);
    setPreset(key);
    setFrom(range.from);
    setTo(range.to);
  };

  const handleFromChange = (value) => {
    setPreset('custom');
    setFrom(value);
    if (compare === 'custom' && value && to && value <= to) {
      const prev = prevPeriodFor(value, to);
      setCompareFrom(prev.from);
      setCompareTo(prev.to);
    }
  };

  const handleToChange = (value) => {
    setPreset('custom');
    setTo(value);
    if (compare === 'custom' && from && value && from <= value) {
      const prev = prevPeriodFor(from, value);
      setCompareFrom(prev.from);
      setCompareTo(prev.to);
    }
  };

  const handleCompareChange = (value) => {
    setCompare(value);
    if (value === 'custom' && from && to && from <= to) {
      const prev = prevPeriodFor(from, to);
      setCompareFrom(prev.from);
      setCompareTo(prev.to);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await axios.get(`${API_URL}/dashboard/bdm-analytics`, {
        headers: { Authorization: `Bearer ${token}` },
        params: {
          from,
          to,
          compare,
          bd,
          refresh: 1,
          ...(compare === 'custom' ? { compareFrom, compareTo } : {})
        }
      });
      setData(res.data.data);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to refresh analytics');
    } finally {
      setRefreshing(false);
    }
  };

  const chartData = useMemo(() => {
    if (!data?.daily) return [];
    return data.daily.map((row) => ({
      date: row.date,
      day: row.date.slice(5),
      baseDate: row.baselineDate,
      revenueCurrent: row.current.deliveredRevenue,
      revenueBaseline: row.baselineDate ? row.baseline.deliveredRevenue : null,
      leadsCurrent: row.current.leadsCreated,
      leadsBaseline: row.baselineDate ? row.baseline.leadsCreated : null
    }));
  }, [data]);

  const breakdown = data?.breakdown || [];
  const cur = data?.current;
  const base = data?.baselineData;
  const rangeLabel = data ? `${formatNepaliDate(`${data.range.from}T00:00:00+05:45`)} – ${formatNepaliDate(`${data.range.to}T00:00:00+05:45`)}` : '';
  const baseLabel = data ? `${formatNepaliDate(`${data.baseline.from}T00:00:00+05:45`)} – ${formatNepaliDate(`${data.baseline.to}T00:00:00+05:45`)}` : '';

  const qcApprovalRate = (ops) => {
    if (!ops) return 0;
    const total = (ops.qcApproved || 0) + (ops.qcRejected || 0);
    return total ? Math.round((ops.qcApproved / total) * 1000) / 10 : 0;
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <div className="w-1 h-6 bg-red-600 rounded-full" />
            <span className="text-[10px] font-bold text-red-600 uppercase tracking-widest">Intelligence</span>
          </div>
          <h1 className="text-2xl lg:text-3xl font-extrabold text-slate-900 tracking-tight">BDM Analytics</h1>
          <p className="text-sm text-slate-500 mt-1">
            Sales, BD and operations performance with period comparison and date-by-date breakdown
          </p>
        </div>
        <button
          onClick={handleRefresh}
          disabled={refreshing || loading}
          className="flex items-center gap-1.5 px-3 py-2 text-[10px] font-bold uppercase tracking-wider rounded-xl border border-slate-200 bg-white text-slate-500 hover:border-red-300 hover:text-red-600 disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {/* Controls */}
      <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-4 space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              onClick={() => handlePreset(p.key)}
              className={`px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all ${
                preset === p.key
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'bg-slate-50 text-slate-500 hover:bg-red-50 hover:text-red-600'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">From</label>
            <input
              type="date"
              value={from}
              max={today}
              onChange={(e) => handleFromChange(e.target.value)}
              className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 focus:outline-none focus:border-red-400"
            />
            <p className="text-[10px] font-semibold text-slate-400 mt-1">{bsLabelForInput(from)}</p>
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">To</label>
            <input
              type="date"
              value={to}
              max={today}
              onChange={(e) => handleToChange(e.target.value)}
              className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 focus:outline-none focus:border-red-400"
            />
            <p className="text-[10px] font-semibold text-slate-400 mt-1">{bsLabelForInput(to)}</p>
          </div>
          <div className="min-w-[200px]">
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">Compare To</label>
            <select
              value={compare}
              onChange={(e) => handleCompareChange(e.target.value)}
              className="w-full px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 bg-white focus:outline-none focus:border-red-400"
            >
              {COMPARE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          {compare === 'custom' && (
            <>
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">Baseline From</label>
                <input
                  type="date"
                  value={compareFrom}
                  onChange={(e) => setCompareFrom(e.target.value)}
                  className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 focus:outline-none focus:border-red-400"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">Baseline To</label>
                <input
                  type="date"
                  value={compareTo}
                  onChange={(e) => setCompareTo(e.target.value)}
                  className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 focus:outline-none focus:border-red-400"
                />
              </div>
              {from && to && from <= to && (
                <p className="text-[10px] font-semibold text-slate-400 pb-2">Baseline must be {daysBetween(from, to)} days</p>
              )}
            </>
          )}
          <div className="min-w-[170px]">
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">BD Scope</label>
            <select
              value={bd}
              onChange={(e) => setBd(e.target.value)}
              className="w-full px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-700 bg-white focus:outline-none focus:border-red-400"
            >
              <option value="all">All BD (team-wide)</option>
              {(data?.bdOptions || []).map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.name}</option>
              ))}
            </select>
          </div>
        </div>

        {data && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 border-t border-slate-50 text-[10px] font-semibold text-slate-400">
            <span className="flex items-center gap-1"><Calendar size={11} /> Current: {data.range.from} → {data.range.to} ({data.range.days}d) · {rangeLabel}</span>
            <span>Baseline: {data.baseline.from} → {data.baseline.to} ({data.baseline.days}d) · {baseLabel}</span>
            <span className="uppercase tracking-wider text-red-500">{data.baseline.mode.replace('_', ' ')}</span>
            {data.bd?.id !== 'all' && <span className="text-slate-500">Scope: {data.bd.name}</span>}
            {data.cached && <span className="text-emerald-600">Cached</span>}
          </div>
        )}
      </div>

      {error && (
        <div className="bg-red-50 border border-red-100 rounded-2xl p-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-red-600">
            <AlertTriangle size={18} />
            <span className="text-xs font-bold">{error}</span>
          </div>
          <button
            onClick={() => setReloadTick((n) => n + 1)}
            className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-[10px] font-bold uppercase tracking-wider text-red-600"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm animate-pulse">
              <div className="h-8 w-8 rounded-xl bg-slate-100 mb-3" />
              <div className="h-5 w-24 bg-slate-100 rounded mb-2" />
              <div className="h-3 w-16 bg-slate-50 rounded" />
            </div>
          ))}
        </div>
      )}

      {data && cur && base && (
        <>
          {/* Sales */}
          <section>
            <SectionHeader
              title="Sales Analytics"
              subtitle={data.bd?.id !== 'all' ? `Nepalcan orders attributed to ${data.bd.name}` : 'Nepalcan orders — all BD'}
              icon={ShoppingBag}
              tone="red"
            />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <CompareCard icon={Package} label="Delivered Orders" current={cur.sales.deliveredOrders} baseline={base.sales.deliveredOrders} color="bg-red-600" />
              <CompareCard icon={DollarSign} label="Delivered Revenue" current={cur.sales.deliveredRevenue} baseline={base.sales.deliveredRevenue} type="money" color="bg-amber-600" />
              <CompareCard icon={TrendingUp} label="Avg Order Value" current={cur.sales.aov} baseline={base.sales.aov} type="money" color="bg-purple-600" />
              <CompareCard icon={Users} label="Unique Customers" current={cur.sales.uniqueCustomers} baseline={base.sales.uniqueCustomers} color="bg-blue-600" />
              <CompareCard icon={ShoppingBag} label="Orders Placed" current={cur.sales.ordersPlaced} baseline={base.sales.ordersPlaced} color="bg-slate-700" />
              <CompareCard icon={DollarSign} label="Booked Revenue" current={cur.sales.bookedRevenue} baseline={base.sales.bookedRevenue} type="money" color="bg-emerald-600" />
              <CompareCard icon={AlertTriangle} label="Cancelled Orders" current={cur.sales.cancelledOrders} baseline={base.sales.cancelledOrders} color="bg-orange-600" invert />
              <CompareCard icon={Clock} label="Returned Orders" current={cur.sales.returnedOrders} baseline={base.sales.returnedOrders} color="bg-rose-600" invert />
            </div>
          </section>

          {/* BD */}
          <section>
            <SectionHeader
              title="BD Analytics"
              subtitle={data.bd?.id !== 'all' ? `Lead & activity metrics for ${data.bd.name}` : 'Pipeline, conversions and team activity'}
              icon={Users}
              tone="blue"
            />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <CompareCard icon={Users} label="Leads Created" current={cur.bd.leadsCreated} baseline={base.bd.leadsCreated} color="bg-blue-600" />
              <CompareCard icon={CheckCircle2} label="Converted" current={cur.bd.converted} baseline={base.bd.converted} color="bg-emerald-600" />
              <CompareCard icon={TrendingUp} label="Conversion Rate" current={cur.bd.conversionRate} baseline={base.bd.conversionRate} type="pct" color="bg-purple-600" />
              <CompareCard icon={Activity} label="Activities" current={cur.bd.activities} baseline={base.bd.activities} color="bg-amber-600" />
              <CompareCard icon={AlertTriangle} label="Lost Leads" current={cur.bd.lost} baseline={base.bd.lost} color="bg-red-600" invert />
              <CompareCard icon={Users} label="Active Members" current={cur.bd.activeMembers} baseline={base.bd.activeMembers} color="bg-indigo-600" />
            </div>
          </section>

          {/* Operations */}
          <section>
            <SectionHeader
              title="Operations Analytics"
              subtitle={data.bd?.id !== 'all' ? `Extension activity by ${data.bd.name}` : 'Marketplace listing, spec and QC activity'}
              icon={Activity}
              tone="emerald"
            />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <CompareCard icon={Layers} label="Listings Created" current={cur.operations.listingsCreated} baseline={base.operations.listingsCreated} color="bg-emerald-600" />
              <CompareCard icon={BarChart3} label="Specs Added" current={cur.operations.specsAdded} baseline={base.operations.specsAdded} color="bg-teal-600" />
              <CompareCard icon={CheckCircle2} label="QC Approved" current={cur.operations.qcApproved} baseline={base.operations.qcApproved} color="bg-green-600" />
              <CompareCard icon={AlertTriangle} label="QC Rejected" current={cur.operations.qcRejected} baseline={base.operations.qcRejected} color="bg-red-600" invert />
              <CompareCard icon={TrendingUp} label="QC Approval Rate" current={qcApprovalRate(cur.operations)} baseline={qcApprovalRate(base.operations)} type="pct" color="bg-sky-600" />
              <CompareCard icon={Clock} label="Sessions" current={cur.operations.sessions} baseline={base.operations.sessions} color="bg-indigo-600" />
              <CompareCard icon={Users} label="Active Members" current={cur.operations.activeMembers} baseline={base.operations.activeMembers} color="bg-slate-700" />
              <CompareCard icon={Activity} label="Total Events" current={cur.operations.events} baseline={base.operations.events} color="bg-slate-500" />
            </div>
          </section>

          {/* Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-5">
              <h3 className="text-sm font-extrabold text-slate-900">Daily Delivered Revenue</h3>
              <p className="text-[10px] font-semibold text-slate-400 mb-4">Current vs baseline (date-by-date aligned)</p>
              <ResponsiveContainer width="100%" height={230}>
                <ComposedChart data={chartData} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="bdmRevenueFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#dc2626" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#dc2626" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="day" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} minTickGap={20} />
                  <YAxis tickFormatter={axisMoney} tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={44} />
                  <Tooltip content={<ChartTooltip type="money" />} />
                  <Area type="monotone" dataKey="revenueCurrent" name="Current" stroke="#dc2626" strokeWidth={2} fill="url(#bdmRevenueFill)" />
                  <Line type="monotone" dataKey="revenueBaseline" name="Baseline" stroke="#94a3b8" strokeWidth={1.8} strokeDasharray="4 4" dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-5">
              <h3 className="text-sm font-extrabold text-slate-900">Daily Leads Created</h3>
              <p className="text-[10px] font-semibold text-slate-400 mb-4">Current vs baseline (date-by-date aligned)</p>
              <ResponsiveContainer width="100%" height={230}>
                <ComposedChart data={chartData} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="bdmLeadsFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2563eb" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#2563eb" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="day" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} minTickGap={20} />
                  <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={34} allowDecimals={false} />
                  <Tooltip content={<ChartTooltip type="int" />} />
                  <Area type="monotone" dataKey="leadsCurrent" name="Current" stroke="#2563eb" strokeWidth={2} fill="url(#bdmLeadsFill)" />
                  <Line type="monotone" dataKey="leadsBaseline" name="Baseline" stroke="#94a3b8" strokeWidth={1.8} strokeDasharray="4 4" dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Date-by-date table */}
          <section className="bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-50 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">Date-by-Date Breakdown</h3>
                <p className="text-[10px] font-semibold text-slate-400">
                  Current day vs aligned baseline day
                  Baseline has {data.baseline.days} days{data.baseline.days !== data.range.days ? ` vs current ${data.range.days} days; days are aligned by index` : ''}
                </p>
              </div>
              <div className="flex items-center gap-3 text-[10px] font-bold text-slate-400">
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-red-600 inline-block" /> Current</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-slate-300 inline-block" /> Baseline</span>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1000px] text-left">
                <thead>
                  <tr className="bg-slate-50/60">
                    <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider sticky left-0 bg-slate-50">Date</th>
                    <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider">Baseline Date</th>
                    {TABLE_COLUMNS.map((col) => (
                      <th key={col.key} className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">
                        {col.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.daily.map((row) => (
                    <tr key={row.date} className="border-t border-slate-50 hover:bg-slate-50/40">
                      <td className="px-4 py-2.5 sticky left-0 bg-white">
                        <p className="text-xs font-extrabold text-slate-900">{row.date}</p>
                        <p className="text-[10px] font-semibold text-slate-400">{formatNepaliDate(`${row.date}T00:00:00+05:45`)}</p>
                      </td>
                      <td className="px-4 py-2.5">
                        {row.baselineDate
                          ? <p className="text-xs font-semibold text-slate-500">{row.baselineDate}</p>
                          : <p className="text-xs font-semibold text-slate-300">—</p>}
                      </td>
                      {TABLE_COLUMNS.map((col) => {
                        const hasBase = Boolean(row.baselineDate);
                        const currentValue = Number(row.current[col.key] || 0);
                        const baseValue = Number(row.baseline[col.key] || 0);
                        const pct = hasBase ? pctChange(currentValue, baseValue) : null;
                        const good = pct === null || !Number.isFinite(pct) ? true : pct >= 0;
                        return (
                          <td key={col.key} className="px-4 py-2.5 text-right">
                            <p className="text-xs font-extrabold text-slate-900">{formatByType(currentValue, col.type)}</p>
                            <p className="text-[10px] font-semibold text-slate-400">
                              {hasBase ? (
                                <>
                                  {formatByType(baseValue, col.type)}
                                  {baseValue > 0 && currentValue !== baseValue && (
                                    <span className={`ml-1 ${good ? 'text-emerald-500' : 'text-red-500'}`}>
                                      {pct > 0 ? '+' : ''}{pct}%
                                    </span>
                                  )}
                                </>
                              ) : '—'}
                            </p>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-slate-100 bg-slate-50/70">
                    <td className="px-4 py-3 text-[10px] font-extrabold text-slate-600 uppercase tracking-wider sticky left-0 bg-slate-50">Total</td>
                    <td className="px-4 py-3 text-[10px] font-semibold text-slate-400">{data.range.days} days</td>
                    {TABLE_COLUMNS.map((col) => {
                      const currentTotal = totalForKey(data, col.key, 'current');
                      const baseTotal = baselineMetric(data, col.key);
                      return (
                        <td key={col.key} className="px-4 py-3 text-right">
                          <p className="text-xs font-extrabold text-slate-900">{formatByType(currentTotal, col.type)}</p>
                          <p className="text-[10px] font-semibold text-slate-400">{formatByType(baseTotal, col.type)} base</p>
                        </td>
                      );
                    })}
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>

          {/* BD breakdown */}
          {breakdown.length > 0 && (
            <section className="bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-50">
                <h3 className="text-sm font-extrabold text-slate-900">BD Breakdown</h3>
                <p className="text-[10px] font-semibold text-slate-400">
                  Per-BD current vs baseline (revenue attributed via vendor leads)
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] text-left">
                  <thead>
                    <tr className="bg-slate-50/60">
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider">BD</th>
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">Leads</th>
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">Converted</th>
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">Activities</th>
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">Delivered Orders</th>
                      <th className="px-4 py-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider text-right">Delivered Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {breakdown.map((row) => (
                      <tr key={row.id} className="border-t border-slate-50 hover:bg-slate-50/40">
                        <td className="px-4 py-3">
                          <p className="text-xs font-extrabold text-slate-900">{row.name}</p>
                        </td>
                        {[
                          { key: 'leadsCreated', type: 'int' },
                          { key: 'converted', type: 'int' },
                          { key: 'activities', type: 'int' },
                          { key: 'deliveredOrders', type: 'int' },
                          { key: 'deliveredRevenue', type: 'money' }
                        ].map((col) => (
                          <td key={col.key} className="px-4 py-3 text-right">
                            <p className="text-xs font-extrabold text-slate-900">{formatByType(row.current[col.key], col.type)}</p>
                            <p className="text-[10px] font-semibold text-slate-400">
                              {formatByType(row.baseline[col.key], col.type)} base
                            </p>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <p className="text-[10px] font-semibold text-slate-400 text-center pb-2">
            Generated {new Date(data.generatedAt).toLocaleString()} · Day buckets use Asia/Kathmandu (NPT)
          </p>
        </>
      )}
    </div>
  );
};

export default BdmAnalyticsPage;
