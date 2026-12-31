import { useEffect, useState } from 'react';
import axios from 'axios';
import { AlertCircle, Truck } from 'lucide-react';
import { API_URL } from '../config/api';
import { adInputStr, bsLabelForInput, formatNepaliDateShort } from '../utils/nepaliDate';

const OPERATION_CITY_ROWS = [
  { key: 'same_city', label: 'Same City', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  { key: 'major_city', label: 'Major City', badge: 'bg-blue-50 text-blue-700 border-blue-200' },
  { key: 'third_tier_city', label: 'Third Tier City', badge: 'bg-amber-50 text-amber-700 border-amber-200' },
  { key: 'na', label: 'N/A City', badge: 'bg-slate-50 text-slate-600 border-slate-200' }
];

const formatHours = (hours) => {
  if (hours === null || hours === undefined) return '-';
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 24) return `${Math.round(hours * 10) / 10}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = Math.round((hours % 24) * 10) / 10;
  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
};

const OperationAverage = ({ metric, color = 'text-slate-900' }) => {
  const hasSamples = (metric?.sampleSize || 0) > 0 && metric?.averageHours != null;
  return (
    <div>
      <p className={`text-sm font-extrabold ${hasSamples ? color : 'text-slate-300'}`}>
        {hasSamples ? formatHours(metric.averageHours) : '-'}
      </p>
      <p className="text-[10px] text-slate-400 mt-0.5">
        {hasSamples ? `${metric.sampleSize} order${metric.sampleSize === 1 ? '' : 's'}` : 'No samples'}
        {metric?.estimatedSampleSize > 0 ? ` · ${metric.estimatedSampleSize} est.` : ''}
      </p>
    </div>
  );
};

const formatRangeDate = (value) => (value ? formatNepaliDateShort(`${value}T00:00:00+05:45`) : '');

// Client-side cache so remounting the card (tab switches / page navigation)
// paints instantly and only revalidates in the background after the TTL.
const FRONTEND_CACHE_TTL_MS = 5 * 60 * 1000;
const timingCache = new Map();
const timingCacheKey = (start, end) => `${start || ''}|${end || ''}`;
const readTimingCache = (key) => {
  const memory = timingCache.get(key);
  if (memory) return memory;
  try {
    const raw = window.sessionStorage.getItem(`operation-timings:v1:${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.data) {
      timingCache.set(key, parsed);
      return parsed;
    }
  } catch (_) {}
  return null;
};
const writeTimingCache = (key, data) => {
  const entry = { at: Date.now(), data };
  timingCache.set(key, entry);
  try {
    window.sessionStorage.setItem(`operation-timings:v1:${key}`, JSON.stringify(entry));
  } catch (_) {}
};

const CITY_TAB_ACTIVE = {
  all: 'bg-red-600 text-white border-red-600',
  same_city: 'bg-emerald-600 text-white border-emerald-600',
  major_city: 'bg-blue-600 text-white border-blue-600',
  third_tier_city: 'bg-amber-500 text-white border-amber-500',
  na: 'bg-slate-700 text-white border-slate-700'
};

export default function OperationTimingByCity({ token }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [selectedCity, setSelectedCity] = useState('all');
  const todayStr = adInputStr(new Date());

  const fetchTimings = async (start = startDate, end = endDate) => {
    const cacheKey = timingCacheKey(start, end);
    const cached = readTimingCache(cacheKey);
    if (cached) setData(cached.data);
    if (cached && (Date.now() - cached.at) < FRONTEND_CACHE_TTL_MS) {
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(!cached);
    setError(null);
    try {
      const params = {};
      if (start) params.startDate = start;
      if (end) params.endDate = end;
      const res = await axios.get(`${API_URL}/nepalcan-orders/operation-timings`, {
        params,
        headers: { Authorization: `Bearer ${token}` }
      });
      setData(res.data);
      writeTimingCache(cacheKey, res.data);
    } catch (err) {
      if (!cached) setError(err.response?.data?.message || 'Failed to load operation timings');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchTimings('', ''); }, [token]); // eslint-disable-line

  const range = data?.range || {};
  const rangeLabel = range.startDate || range.endDate
    ? `${range.startDate ? formatRangeDate(range.startDate) : 'Start'} → ${range.endDate ? formatRangeDate(range.endDate) : 'Today'}`
    : 'All time';
  const activeSummary = selectedCity === 'all' ? data?.all : data?.byCityCategory?.[selectedCity];
  const visibleCityRows = selectedCity === 'all'
    ? OPERATION_CITY_ROWS
    : OPERATION_CITY_ROWS.filter((row) => row.key === selectedCity);

  return (
    <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Truck size={15} className="text-red-600" />
          <h3 className="text-[13px] font-extrabold text-slate-900">Average Operation Timeline by City</h3>
          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-red-50 text-red-600">{rangeLabel}</span>
        </div>
        <span className="text-[10px] text-slate-400 hidden sm:block">Internal = Pending → Drop-off/Pickup created · Gap = Created → Collected · External = Collected → Delivered</span>
      </div>

      <div className="flex gap-2 p-1 bg-slate-100 rounded-2xl w-full sm:w-fit overflow-x-auto mb-4">
        {[{ key: 'all', label: 'All' }, ...OPERATION_CITY_ROWS].map((tab) => {
          const count = tab.key === 'all'
            ? (data?.totalOrders || 0)
            : (data?.byCityCategory?.[tab.key]?.coverage?.orders || 0);
          const active = selectedCity === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setSelectedCity(tab.key)}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all flex items-center gap-1.5 shrink-0 ${
                active ? CITY_TAB_ACTIVE[tab.key] : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {tab.label}
              <span className={`px-1.5 py-0.5 rounded-md text-[10px] ${active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>{count}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-end gap-2 mb-4">
        <div className="flex flex-col gap-0.5">
          <label className="text-[9px] font-bold uppercase tracking-widest text-slate-400">From (placed)</label>
          <input
            type="date"
            value={startDate}
            max={endDate || todayStr}
            onChange={(e) => setStartDate(e.target.value)}
            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
          />
          {startDate && <span className="text-[10px] font-bold text-red-600 px-1">{bsLabelForInput(startDate)}</span>}
        </div>
        <div className="flex flex-col gap-0.5">
          <label className="text-[9px] font-bold uppercase tracking-widest text-slate-400">To (placed)</label>
          <input
            type="date"
            value={endDate}
            min={startDate || undefined}
            max={todayStr}
            onChange={(e) => setEndDate(e.target.value)}
            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
          />
          {endDate && <span className="text-[10px] font-bold text-red-600 px-1">{bsLabelForInput(endDate)}</span>}
        </div>
        <button
          type="button"
          onClick={() => fetchTimings(startDate, endDate)}
          disabled={loading}
          className="px-4 py-2 bg-red-600 text-white text-xs font-bold rounded-xl hover:bg-red-700 transition-colors disabled:opacity-50"
        >
          {loading ? 'Loading…' : 'Apply'}
        </button>
        <button
          type="button"
          onClick={() => { setStartDate(''); setEndDate(''); fetchTimings('', ''); }}
          disabled={loading || (!startDate && !endDate)}
          className="px-4 py-2 bg-white border border-slate-200 text-slate-600 text-xs font-bold rounded-xl hover:bg-slate-50 transition-colors disabled:opacity-40"
        >
          All Time
        </button>
        <p className="text-[10px] text-slate-400 ml-auto">Empty range = average across all orders till now</p>
      </div>

      {loading && !data ? (
        <div className="flex items-center justify-center py-8">
          <div className="w-7 h-7 border-4 border-red-600 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 text-xs font-bold text-red-600 bg-red-50 border border-red-100 rounded-xl px-3 py-2">
          <AlertCircle size={14} /> {error}
        </div>
      ) : data ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { key: 'internal', label: 'Internal: Pending → Created', color: 'text-amber-600', cls: 'border-amber-200 bg-amber-50/40' },
              { key: 'awaitingCollection', label: 'Gap: Created → Collected', color: 'text-slate-700', cls: 'border-slate-200 bg-slate-50/60' },
              { key: 'external', label: 'External: Collected → Delivered', color: 'text-blue-600', cls: 'border-blue-200 bg-blue-50/40' },
              { key: 'total', label: 'Total: Pending → Delivered', color: 'text-emerald-600', cls: 'border-emerald-200 bg-emerald-50/40' }
            ].map((item) => (
              <div key={item.key} className={`rounded-xl border p-3.5 ${item.cls}`}>
                <p className="text-[9px] font-extrabold uppercase tracking-widest text-slate-400 mb-1.5">{item.label}</p>
                <OperationAverage metric={activeSummary?.[item.key]} color={item.color} />
              </div>
            ))}
          </div>

          <div className="overflow-x-auto border border-slate-100 rounded-xl">
            <table className="w-full min-w-[760px]">
              <thead className="bg-slate-50">
                <tr className="border-b border-slate-100">
                  <th className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest">City Category</th>
                  <th className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest">Internal<br />Pending → Created</th>
                  <th className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest">Gap<br />Created → Collected</th>
                  <th className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest">External<br />Collected → Delivered</th>
                  <th className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest">Total<br />Pending → Delivered</th>
                  <th className="px-4 py-3 text-right text-[10px] font-bold text-slate-400 uppercase tracking-widest">Orders</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {visibleCityRows.map((row) => {
                  const summary = data.byCityCategory?.[row.key];
                  if (!summary) return null;
                  return (
                    <tr key={row.key} className="hover:bg-slate-50/40 transition-colors">
                      <td className="px-4 py-3">
                        <span className={`inline-flex px-2 py-1 rounded-md text-[10px] font-bold border ${row.badge}`}>{row.label}</span>
                      </td>
                      <td className="px-4 py-3"><OperationAverage metric={summary.internal} color="text-amber-700" /></td>
                      <td className="px-4 py-3"><OperationAverage metric={summary.awaitingCollection} /></td>
                      <td className="px-4 py-3"><OperationAverage metric={summary.external} color="text-blue-700" /></td>
                      <td className="px-4 py-3"><OperationAverage metric={summary.total} color="text-emerald-700" /></td>
                      <td className="px-4 py-3 text-right">
                        <p className="text-xs font-extrabold text-slate-700">{summary.coverage?.orders || 0}</p>
                        <p className="text-[9px] text-slate-400 mt-0.5">{summary.coverage?.deliveredOrders || 0} delivered</p>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <p className="text-[10px] text-slate-400">
            {data.totalOrders || 0} orders placed in range · {data.all?.coverage?.withCreated || 0} with pickup/drop-off created · {data.all?.coverage?.withCollected || 0} collected · {data.all?.coverage?.deliveredOrders || 0} delivered.
            Averages include only completed spans with both timestamps (30-day outlier cap); orders missing a step are excluded from that average and shown in coverage.
          </p>
        </div>
      ) : null}
    </div>
  );
}
