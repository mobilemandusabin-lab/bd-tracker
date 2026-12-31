import { useEffect, useState } from 'react';
import axios from 'axios';
import { useSelector } from 'react-redux';
import { AlertTriangle, Clock, Loader2, RefreshCw, Route, MapPin, Package, RotateCcw, Scale, ReceiptText, Plus, CheckCircle2, X, Trash2, Timer, Truck } from 'lucide-react';
import { API_URL } from '../config/api';
import { formatNepaliDateTime } from '../utils/nepaliDate';
import OperationTimingByCity from '../components/OperationTimingByCity';

const CITY_TABS = [
  { key: 'all', label: 'All' },
  { key: 'same_city', label: 'Same City' },
  { key: 'major_city', label: 'Major City' },
  { key: 'third_tier_city', label: 'Third Tier' },
  { key: 'na', label: 'N/A City' },
];

const CITY_LABELS = {
  same_city: 'Same City',
  major_city: 'Major City',
  third_tier_city: 'Third Tier City',
  na: 'N/A City',
};

const cityBadgeClass = (cat) => {
  if (cat === 'same_city') return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  if (cat === 'major_city') return 'bg-blue-50 text-blue-700 border-blue-200';
  if (cat === 'third_tier_city') return 'bg-amber-50 text-amber-700 border-amber-200';
  return 'bg-slate-50 text-slate-600 border-slate-200';
};

const tabActiveClass = (key) => {
  if (key === 'same_city') return 'bg-emerald-600 text-white border-emerald-600';
  if (key === 'major_city') return 'bg-blue-600 text-white border-blue-600';
  if (key === 'third_tier_city') return 'bg-amber-500 text-white border-amber-500';
  if (key === 'na') return 'bg-slate-700 text-white border-slate-700';
  return 'bg-red-600 text-white border-red-600';
};

const statusBadge = (status) => {
  if (status === 'Returning') return 'bg-orange-50 text-orange-700 border-orange-200';
  if (status === 'Return Processing') return 'bg-amber-50 text-amber-700 border-amber-200';
  if (status === 'Return Delivered') return 'bg-violet-50 text-violet-700 border-violet-200';
  if (status === 'Delivered') return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  return 'bg-blue-50 text-blue-700 border-blue-200';
};

const ageDays = (dateStr) => {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24)));
};

const ageBadge = (days) => {
  if (days == null) return { label: '-', cls: 'bg-slate-50 text-slate-400 border-slate-200' };
  if (days >= 7) return { label: `${days}d`, cls: 'bg-red-50 text-red-700 border-red-200' };
  if (days >= 3) return { label: `${days}d`, cls: 'bg-amber-50 text-amber-700 border-amber-200' };
  return { label: `${days}d`, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
};

const Modal = ({ title, onClose, children, wide }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
    <div className={`bg-white rounded-2xl shadow-xl w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} max-h-[90vh] overflow-y-auto border border-slate-100`} onClick={(e) => e.stopPropagation()}>
      <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between sticky top-0 bg-white z-10">
        <h3 className="text-sm font-bold text-slate-900">{title}</h3>
        <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400"><X size={16} /></button>
      </div>
      <div className="p-5">{children}</div>
    </div>
  </div>
);

const PHASE_META = {
  internal: { label: 'Internal ops', modalTitle: 'Internal operations', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  external: { label: 'External logistics', modalTitle: 'External logistics', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  delivered: { label: 'Delivered', modalTitle: 'Delivered', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
};

const formatTimelineTime = (event) => {
  if (!event) return '-';
  if (event.timestamp) return formatNepaliDateTime(event.timestamp);
  return event.rawAt || '-';
};

const formatDurationHours = (hours) => {
  if (hours == null) return null;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${Math.round(hours * 10) / 10}h`;
  const days = Math.floor(hours / 24);
  const rem = Math.round((hours % 24) * 10) / 10;
  return rem > 0 ? `${days}d ${rem}h` : `${days}d`;
};

const TimelineItems = ({ events, tone }) => {
  const dot = tone === 'internal' ? 'bg-amber-500' : tone === 'external' ? 'bg-blue-500' : 'bg-emerald-500';
  return (
    <ol className="relative">
      {events.map((event, i) => (
        <li key={`${event.label}-${event.timestamp || i}`} className="relative pl-4">
          <span className={`absolute left-0 top-1.5 w-2 h-2 rounded-full ${dot} ring-2 ring-white`} />
          {i < events.length - 1 && <span className="absolute left-[3px] top-3.5 bottom-[-2px] w-0.5 bg-slate-200" />}
          <div className="flex items-start justify-between gap-3 pb-3">
            <span className="text-xs font-semibold text-slate-700">{event.label}</span>
            <span className="text-[10px] text-slate-400 whitespace-nowrap">{formatTimelineTime(event)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
};

const OperationTimelineContent = ({ order }) => {
  const timeline = order.operationTimeline || {
    phase: 'internal',
    handover: null,
    waitingFor: 'Drop-off or pickup collection',
    internal: [],
    external: [],
    internalHours: null,
    externalHours: null,
    hasNcmTimeline: false
  };
  const meta = PHASE_META[timeline.phase] || PHASE_META.internal;
  const internalDuration = formatDurationHours(timeline.internalHours);
  const externalDuration = formatDurationHours(timeline.externalHours);
  const externalPending = timeline.phase === 'external' && timeline.external.length > 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex px-2 py-1 rounded-md text-[10px] font-bold border ${meta.cls}`}>{meta.label}</span>
        {timeline.handover && (
          <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold border bg-slate-50 text-slate-600 border-slate-200">
            <Truck size={11} /> Handover: {timeline.handover.label}
          </span>
        )}
        {timeline.waitingFor && (
          <span className="inline-flex px-2 py-1 rounded-md text-[10px] font-bold border bg-amber-50 text-amber-700 border-amber-200">
            Waiting for {timeline.waitingFor.toLowerCase()}
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4">
          <div className="flex items-center justify-between gap-2 mb-1">
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-amber-700">Internal Operations</p>
            {internalDuration && (
              <span className="text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-200 rounded-md px-1.5 py-0.5">
                {internalDuration}{timeline.phase === 'internal' ? ' and counting' : ''}
              </span>
            )}
          </div>
          <p className="text-[10px] text-slate-400 mb-3">Order placed → processing → until drop-off / pickup collection</p>
          <TimelineItems events={timeline.internal} tone="internal" />
          {timeline.phase === 'internal' && (
            <div className="mt-1 flex items-start gap-2 rounded-lg border border-dashed border-amber-300 bg-white/70 px-3 py-2">
              <Clock size={12} className="text-amber-500 mt-0.5 shrink-0" />
              <div>
                <p className="text-xs font-bold text-amber-700">Waiting for {timeline.waitingFor || 'collection'}</p>
                <p className="text-[10px] text-slate-500 mt-0.5">Parcel has not been handed to external logistics yet.</p>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-4">
          <div className="flex items-center justify-between gap-2 mb-1">
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-blue-700">External Logistics</p>
            {externalDuration && (
              <span className="text-[10px] font-bold text-blue-700 bg-blue-100 border border-blue-200 rounded-md px-1.5 py-0.5">
                {externalDuration}{timeline.phase === 'external' ? ' and counting' : ''}
              </span>
            )}
          </div>
          <p className="text-[10px] text-slate-400 mb-3">From collection (drop-off / pickup) through delivery</p>
          {timeline.external.length > 0 ? (
            <>
              <TimelineItems events={timeline.external} tone={timeline.phase === 'delivered' ? 'delivered' : 'external'} />
              {externalPending && (
                <div className="mt-1 flex items-start gap-2 rounded-lg border border-dashed border-blue-300 bg-white/70 px-3 py-2">
                  <Truck size={12} className="text-blue-500 mt-0.5 shrink-0" />
                  <div>
                    <p className="text-xs font-bold text-blue-700">In external logistics — not yet delivered</p>
                    <p className="text-[10px] text-slate-500 mt-0.5">Latest status: {timeline.external[timeline.external.length - 1]?.label || '-'}</p>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex items-start gap-2 rounded-lg border border-dashed border-slate-300 bg-white/70 px-3 py-3">
              <Truck size={13} className="text-slate-400 mt-0.5 shrink-0" />
              <div>
                <p className="text-xs font-bold text-slate-600">Not started</p>
                <p className="text-[10px] text-slate-500 mt-0.5">Parcel not yet collected by external logistics (drop-off / pickup).</p>
                {!timeline.hasNcmTimeline && (
                  <p className="text-[10px] text-slate-400 mt-1">NCM portal timeline not synced yet — showing internal lifecycle only.</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const FollowUpOperationsPage = () => {
  const token = localStorage.getItem('token');
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const { user } = useSelector((state) => state.auth || {});
  const isAdmin = ['admin', 'super_admin'].includes(user?.role);
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [page, setPage] = useState(1);
  const [mainTab, setMainTab] = useState('orders');
  const [issueStatus, setIssueStatus] = useState('active');
  const [cityCategory, setCityCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [ncmStatusFilter, setNcmStatusFilter] = useState('');
  const [vendorFilter, setVendorFilter] = useState('');
  const [sortBy, setSortBy] = useState('oldest');
  const [vendorOptions, setVendorOptions] = useState([]);
  const [ncmStatusOptions, setNcmStatusOptions] = useState([]);
  const [cityCounts, setCityCounts] = useState({ all: 0, same_city: 0, major_city: 0, third_tier_city: 0, na: 0 });
  const [tabCounts, setTabCounts] = useState({ orders: 0, returning: 0, weight: 0, weightSolved: 0, weightOver2kg: 0, price: 0, priceSolved: 0 });
  const [pagination, setPagination] = useState({ total: 0, page: 1, totalPages: 1 });

  const [idModal, setIdModal] = useState(null); // { order }
  const [idValue, setIdValue] = useState('');
  const [idSaving, setIdSaving] = useState(false);
  const [timelineModal, setTimelineModal] = useState(null); // { order }
  const [resolveModal, setResolveModal] = useState(null); // { order, type }
  const [resolveNote, setResolveNote] = useState('');
  const [resolveSaving, setResolveSaving] = useState(false);
  const [dismissingId, setDismissingId] = useState(null);

  const fetchData = async (p = 1, cat = cityCategory, tab = mainTab, iStatus = issueStatus, q = search, ncmStatus = ncmStatusFilter, sort = sortBy, vendor = vendorFilter) => {
    try {
      setLoading(true);
      setError(null);
      const params = { page: p, limit: 50, tab, issueStatus: iStatus, sort };
      if ((tab === 'orders' || tab === 'returning') && cat && cat !== 'all') params.cityCategory = cat;
      if (q && q.trim()) params.search = q.trim();
      if (ncmStatus && ncmStatus.trim()) params.ncmPortalStatus = ncmStatus.trim();
      if (vendor && vendor.trim()) params.vendor = vendor.trim();
      const res = await axios.get(`${API_URL}/nepalcan-orders/follow-ups`, { params, ...auth });
      setOrders(res.data.data?.orders || []);
      setCityCounts(res.data.data?.cityCounts || { all: 0, same_city: 0, major_city: 0, third_tier_city: 0, na: 0 });
      setTabCounts(res.data.data?.tabCounts || { orders: 0, returning: 0, weight: 0, weightSolved: 0, weightOver2kg: 0, price: 0, priceSolved: 0 });
      setVendorOptions(res.data.data?.vendorOptions || []);
      setNcmStatusOptions(res.data.data?.ncmStatusOptions || []);
      setPagination(res.data.data?.pagination || { total: 0, page: p, totalPages: 1 });
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load follow-up operations');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchData(1, 'all', 'orders', 'active', '', '', 'oldest', ''); }, []);

  const onMainTab = (tab) => {
    setMainTab(tab);
    setCityCategory('all');
    setIssueStatus('active');
    setNcmStatusFilter('');
    setVendorFilter('');
    setPage(1);
    const nextSort = sortBy || ((tab === 'weight' || tab === 'price') ? 'latest' : 'oldest');
    fetchData(1, 'all', tab, 'active', search, '', nextSort, '');
  };
  const onIssueStatus = (status) => {
    setIssueStatus(status);
    setPage(1);
    fetchData(1, cityCategory, mainTab, status, search, ncmStatusFilter, sortBy, vendorFilter);
  };
  const onCityTab = (key) => { setCityCategory(key); setPage(1); fetchData(1, key, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter); };

  const openIdModal = (order) => {
    setIdModal(order);
    setIdValue(order.ncmManualOrderId || '');
  };

  const saveManualId = async () => {
    if (!idModal) return;
    try {
      setIdSaving(true);
      await axios.patch(`${API_URL}/nepalcan-orders/follow-ups/${idModal.orderId}/manual-ncm-id`, { ncmManualOrderId: idValue.trim() || null }, auth);
      setIdModal(null);
      setIdValue('');
      fetchData(page, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter);
    } catch (err) {
      alert(err.response?.data?.message || 'Failed to save NCM ID');
    } finally {
      setIdSaving(false);
    }
  };

  const saveResolve = async () => {
    if (!resolveModal || !resolveNote.trim()) return;
    try {
      setResolveSaving(true);
      await axios.patch(`${API_URL}/nepalcan-orders/follow-ups/${resolveModal.order.orderId}/resolve-issue`, { type: resolveModal.type, note: resolveNote.trim() }, auth);
      setResolveModal(null);
      setResolveNote('');
      fetchData(page, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter);
    } catch (err) {
      alert(err.response?.data?.message || 'Failed to resolve issue');
    } finally {
      setResolveSaving(false);
    }
  };

  const dismissOrder = async (order) => {
    if (!order?.orderId) return;
    const ok = window.confirm(`Remove ${order.orderId} from Follow Up Operations? (Admin only, can be restored later)`);
    if (!ok) return;
    const wasLastOnPage = orders.length === 1 && page > 1;
    try {
      setDismissingId(order.orderId);
      await axios.patch(`${API_URL}/nepalcan-orders/follow-ups/${order.orderId}/dismiss`, { dismissed: true }, auth);

      if (wasLastOnPage) {
        const prevPage = page - 1;
        setPage(prevPage);
        await fetchData(prevPage, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter);
        return;
      }

      setOrders((prev) => prev.filter((x) => x.orderId !== order.orderId));
      setPagination((prev) => ({ ...prev, total: Math.max(0, (prev.total || 0) - 1) }));

      if (mainTab === 'orders' || mainTab === 'returning') {
        const cat = order.cityCategory || 'na';
        setCityCounts((prev) => ({
          ...prev,
          all: Math.max(0, (prev.all || 0) - 1),
          [cat]: Math.max(0, (prev[cat] || 0) - 1),
        }));
        setTabCounts((prev) => ({ ...prev, [mainTab]: Math.max(0, (prev[mainTab] || 0) - 1) }));
      } else if (mainTab === 'weight') {
        setTabCounts((prev) => ({
          ...prev,
          weight: issueStatus === 'active' ? Math.max(0, (prev.weight || 0) - 1) : prev.weight,
          weightSolved: issueStatus === 'solved' ? Math.max(0, (prev.weightSolved || 0) - 1) : prev.weightSolved,
          weightOver2kg: issueStatus === 'over2kg' ? Math.max(0, (prev.weightOver2kg || 0) - 1) : prev.weightOver2kg,
        }));
      } else if (mainTab === 'price') {
        setTabCounts((prev) => ({
          ...prev,
          price: issueStatus === 'active' ? Math.max(0, (prev.price || 0) - 1) : prev.price,
          priceSolved: issueStatus === 'solved' ? Math.max(0, (prev.priceSolved || 0) - 1) : prev.priceSolved,
        }));
      }
    } catch (err) {
      alert(err.response?.data?.message || 'Failed to remove order');
    } finally {
      setDismissingId(null);
    }
  };

  const isIssueTab = mainTab === 'weight' || mainTab === 'price';
  const showCityTabs = mainTab === 'orders' || mainTab === 'returning';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <div className="w-1 h-6 bg-red-600 rounded-full" />
            <span className="text-[10px] font-bold text-red-600 uppercase tracking-widest">Internal Operations</span>
          </div>
          <h1 className="text-2xl lg:text-3xl font-extrabold text-slate-900 tracking-tight">Follow Up Operations</h1>
          <p className="text-sm text-slate-500 mt-1">Process orders by age. Track returns, weight mismatches, and price change logs.</p>
        </div>
        <div className="flex flex-col gap-2 w-full lg:w-auto">
          <form onSubmit={(e) => { e.preventDefault(); const q = searchInput.trim(); setSearch(q); setPage(1); fetchData(1, cityCategory, mainTab, issueStatus, q, ncmStatusFilter, sortBy, vendorFilter); }} className="flex flex-wrap items-center gap-2">
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search order / NCM / name / contact..."
              className="w-full sm:w-64 px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-300 shadow-sm"
            />
            <select
              value={vendorFilter}
              onChange={(e) => { const v = e.target.value; const q = searchInput.trim(); setSearch(q); setVendorFilter(v); setPage(1); fetchData(1, cityCategory, mainTab, issueStatus, q, ncmStatusFilter, sortBy, v); }}
              className="w-full sm:w-52 px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-300 shadow-sm"
            >
              <option value="">All Vendors</option>
              {vendorOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            <select
              value={ncmStatusFilter}
              onChange={(e) => { const v = e.target.value; const q = searchInput.trim(); setSearch(q); setNcmStatusFilter(v); setPage(1); fetchData(1, cityCategory, mainTab, issueStatus, q, v, sortBy, vendorFilter); }}
              className="px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-300 shadow-sm"
            >
              <option value="">All NCM Statuses</option>
              {ncmStatusOptions.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              value={sortBy}
              onChange={(e) => { const v = e.target.value; const q = searchInput.trim(); setSearch(q); setSortBy(v); setPage(1); fetchData(1, cityCategory, mainTab, issueStatus, q, ncmStatusFilter, v, vendorFilter); }}
              className="px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-300 shadow-sm"
            >
              <option value="oldest">Oldest first</option>
              <option value="latest">Latest first</option>
            </select>
            <button type="submit" className="px-4 py-2.5 bg-slate-900 text-white rounded-xl text-xs font-bold hover:bg-slate-800 shadow-sm shrink-0">Search</button>
            {(search || vendorFilter || ncmStatusFilter) && (
              <button type="button" onClick={() => { setSearchInput(''); setSearch(''); setVendorFilter(''); setNcmStatusFilter(''); setPage(1); fetchData(1, cityCategory, mainTab, issueStatus, '', '', sortBy, ''); }} className="px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 shadow-sm shrink-0">Clear</button>
            )}
            <button type="button" onClick={() => fetchData(page, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter)} className="flex items-center justify-center gap-2 px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-50 shadow-sm shrink-0">
              <RefreshCw size={14} /> Refresh
            </button>
          </form>
        </div>
      </div>

      <OperationTimingByCity token={token} />

      <div className="flex gap-2 p-1 bg-slate-100 rounded-2xl w-full sm:w-fit overflow-x-auto">
        {[
          { key: 'orders', label: 'Orders', icon: Package, count: tabCounts.orders, activeCls: 'bg-white text-slate-900 shadow-sm', countCls: 'bg-red-100 text-red-700' },
          { key: 'returning', label: 'Returning Orders', icon: RotateCcw, count: tabCounts.returning, activeCls: 'bg-white text-slate-900 shadow-sm', countCls: 'bg-orange-100 text-orange-700' },
          { key: 'weight', label: 'Weight Changes', icon: Scale, count: tabCounts.weight, activeCls: 'bg-white text-slate-900 shadow-sm', countCls: 'bg-amber-100 text-amber-700' },
          { key: 'price', label: 'Price Change Logs', icon: ReceiptText, count: tabCounts.price, activeCls: 'bg-white text-slate-900 shadow-sm', countCls: 'bg-violet-100 text-violet-700' },
        ].map((t) => {
          const Icon = t.icon;
          const active = mainTab === t.key;
          return (
            <button key={t.key} onClick={() => onMainTab(t.key)} className={`px-4 py-2.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 shrink-0 ${active ? t.activeCls : 'text-slate-500 hover:text-slate-700'}`}>
              <Icon size={14} /> {t.label}
              <span className={`px-1.5 py-0.5 rounded-md text-[10px] ${active ? t.countCls : 'bg-slate-200 text-slate-600'}`}>{t.count}</span>
            </button>
          );
        })}
      </div>

      {isIssueTab && (
        <div className="flex gap-2 flex-wrap">
          <button onClick={() => onIssueStatus('active')} className={`px-4 py-2 rounded-xl text-xs font-bold border transition-all ${issueStatus === 'active' ? 'bg-red-600 text-white border-red-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
            Active {mainTab === 'weight' ? `(${tabCounts.weight})` : `(${tabCounts.price})`}
          </button>
          {mainTab === 'weight' && (
            <button onClick={() => onIssueStatus('over2kg')} className={`px-4 py-2 rounded-xl text-xs font-bold border transition-all ${issueStatus === 'over2kg' ? 'bg-amber-600 text-white border-amber-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
              Over 2kg ({tabCounts.weightOver2kg || 0})
            </button>
          )}
          <button onClick={() => onIssueStatus('solved')} className={`px-4 py-2 rounded-xl text-xs font-bold border transition-all ${issueStatus === 'solved' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>
            Solved {mainTab === 'weight' ? `(${tabCounts.weightSolved})` : `(${tabCounts.priceSolved})`}
          </button>
        </div>
      )}

      {showCityTabs && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {CITY_TABS.map((tab) => {
            const active = cityCategory === tab.key;
            const count = cityCounts[tab.key] ?? 0;
            return (
              <button key={tab.key} onClick={() => onCityTab(tab.key)} className={`rounded-2xl border p-4 text-left transition-all ${active ? tabActiveClass(tab.key) + ' shadow-md' : 'bg-white border-slate-100 hover:border-slate-200 shadow-sm'}`}>
                <p className={`text-[10px] font-bold uppercase tracking-wider ${active ? 'text-white/80' : 'text-slate-400'}`}>{tab.label}</p>
                <p className={`text-2xl font-extrabold mt-1 ${active ? 'text-white' : 'text-slate-900'}`}>{count}</p>
                <p className={`text-[10px] font-semibold mt-1 ${active ? 'text-white/80' : 'text-slate-400'}`}>{mainTab === 'returning' ? 'Returning orders' : 'Processing orders'}</p>
              </button>
            );
          })}
        </div>
      )}

      <div className="bg-white rounded-2xl border border-slate-100 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <Clock size={16} className="text-red-600" />
            <span className="text-sm font-bold text-slate-700">
              {isIssueTab ? (issueStatus === 'solved' ? 'Solved Issues' : 'Active Issues') : (sortBy === 'latest' ? 'Latest First' : 'Oldest First')}
            </span>
            <span className="text-xs text-slate-400">
              {mainTab === 'returning' ? 'RTV / return-flow orders' : mainTab === 'weight' ? 'Our weight vs NCM weight mismatch' : mainTab === 'price' ? 'Orders with NCM price change logs' : 'Urgent aged processing orders'}
            </span>
          </div>
          <span className="text-xs font-bold text-slate-400">{pagination.total} order{pagination.total !== 1 ? 's' : ''}</span>
        </div>

        {loading ? (
          <div className="p-16 flex justify-center"><Loader2 size={24} className="animate-spin text-red-600" /></div>
        ) : error ? (
          <div className="p-8 text-sm text-red-600 font-semibold">{error}</div>
        ) : orders.length === 0 ? (
          <div className="p-16 text-center">
            <Package size={32} className="text-slate-200 mx-auto mb-3" />
            <p className="text-sm font-bold text-slate-400">No orders found.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[1180px]">
              <thead className="bg-slate-50/80">
                <tr className="text-left text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">S.N</th>
                  <th className="px-4 py-3">Age</th>
                  <th className="px-4 py-3">Order</th>
                  <th className="px-4 py-3">Vendor</th>
                  <th className="px-4 py-3">NCM IDs</th>
                  <th className="px-4 py-3">Nepalcan / NCM Route</th>
                  <th className="px-4 py-3">City / Status</th>
                  {mainTab === 'weight' && <th className="px-4 py-3">Weight</th>}
                  {mainTab === 'price' && <th className="px-4 py-3">Price Change Logs</th>}
                  <th className="px-4 py-3">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {orders.map((o, idx) => {
                  const days = ageDays(o.createdAt);
                  const age = ageBadge(days);
                  const nepalcanRoute = (o.originBranchName || o.originBranch || o.destinationBranchName || o.destinationBranch)
                    ? `${o.originBranchName || o.originBranch || '?'} → ${o.destinationBranchName || o.destinationBranch || '?'}`
                    : '-';
                  const ncmRoute = (o.ncmOriginBranch || o.ncmDestinationBranch)
                    ? `${o.ncmOriginBranch || '?'} → ${o.ncmDestinationBranch || '?'}`
                    : '-';
                  const syncId = o.ncmOrderId || '';
                  const sn = ((pagination.page || page || 1) - 1) * 50 + idx + 1;
                  return (
                    <tr key={o._id || o.orderId} className="hover:bg-slate-50/50 align-top">
                      <td className="px-4 py-3 text-xs font-semibold text-slate-500">{sn}</td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex px-2 py-1 rounded-md text-[10px] font-bold border ${age.cls}`}>{age.label}</span>
                        <div className="text-[10px] text-slate-400 mt-1">{o.createdAt ? formatNepaliDateTime(o.createdAt) : '-'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-slate-900">{o.orderId}</div>
                        <div className="text-xs text-slate-500">{o.customer || '-'}</div>
                        {o.totalAmount != null && <div className="text-[10px] text-slate-400 mt-0.5">Rs. {Number(o.totalAmount).toLocaleString()}</div>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-xs font-semibold text-slate-800 max-w-[180px] truncate" title={o.vendor || ''}>{o.vendor || '-'}</div>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">
                        <div>Sync: <span className={`font-semibold ${syncId ? 'text-slate-800' : 'text-slate-400'}`}>{syncId || '-'}</span></div>
                        <div>Manual: <span className={`font-semibold ${o.ncmManualOrderId ? 'text-indigo-700' : 'text-slate-400'}`}>{o.ncmManualOrderId || '-'}</span></div>
                        {o.nclOrderId && <div>NCL: <span className="font-semibold text-slate-800">{o.nclOrderId}</span></div>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700"><Route size={12} className="text-slate-400 shrink-0" /> <span>{nepalcanRoute}</span></div>
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 mt-1"><MapPin size={12} className="text-slate-400 shrink-0" /> <span>{ncmRoute}</span></div>
                        {o.ncmRouteMismatch && <span className="inline-flex mt-1.5 px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200"><AlertTriangle size={10} className="mr-1" /> Route Mismatch</span>}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex px-2 py-1 rounded-md text-[10px] font-bold border ${cityBadgeClass(o.cityCategory)}`}>{CITY_LABELS[o.cityCategory] || 'N/A City'}</span>
                        <div className="mt-1.5"><span className={`inline-flex px-2 py-1 rounded-md text-[10px] font-bold border ${statusBadge(o.orderStatus)}`}>{o.orderStatus || '-'}</span></div>
                        {o.operationTimeline && (() => {
                          const meta = PHASE_META[o.operationTimeline.phase] || PHASE_META.internal;
                          return (
                            <div className="mt-1.5">
                              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[9px] font-bold border ${meta.cls}`}>
                                {o.operationTimeline.phase === 'internal' ? <Clock size={9} /> : <Truck size={9} />}
                                {meta.label}
                              </span>
                            </div>
                          );
                        })()}
                        <div className="mt-1.5 text-[10px] text-slate-500">
                          <span className="font-semibold text-slate-400">NCM:</span>{' '}
                          <span className={`font-semibold ${o.ncmPortalStatus ? 'text-slate-700' : 'text-slate-400'}`}>{o.ncmPortalStatus || 'Not synced'}</span>
                        </div>
                        {o.ncmPortalSyncedAt && <div className="text-[9px] text-slate-400 mt-0.5">Synced {formatNepaliDateTime(o.ncmPortalSyncedAt)}</div>}
                        {o.isRTV && <div className="mt-1"><span className="inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold bg-orange-50 text-orange-700 border border-orange-200">RTV</span></div>}
                        {o.weightMismatch && !o.weightIssueResolved && <div className="mt-1"><span className="inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">Weight Issue</span></div>}
                        {Array.isArray(o.ncmPriceChangeLogs) && o.ncmPriceChangeLogs.length > 0 && !o.priceIssueResolved && <div className="mt-1"><span className="inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold bg-violet-50 text-violet-700 border border-violet-200">Price Logs</span></div>}
                      </td>
                      {mainTab === 'weight' && (
                        <td className="px-4 py-3 text-xs">
                          <div>Our: <span className="font-semibold text-slate-800">{o.ourWeight || '-'}</span></div>
                          <div>NCM: <span className="font-semibold text-slate-800">{o.ncmWeight || '-'}</span></div>
                          {o.weightIssueResolved ? (
                            <div className="mt-1.5 text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md p-2">
                              <div className="font-bold">Solved by {o.weightResolvedByName || '-'}</div>
                              <div>{o.weightResolutionNote}</div>
                            </div>
                          ) : (
                            <span className="inline-flex mt-1.5 px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">Mismatch</span>
                          )}
                        </td>
                      )}
                      {mainTab === 'price' && (
                        <td className="px-4 py-3 text-xs max-w-[320px]">
                          {Array.isArray(o.ncmPriceChangeLogs) && o.ncmPriceChangeLogs.length > 0 ? (
                            <div className="space-y-1">
                              {o.ncmPriceChangeLogs.slice(0, 3).map((l, i) => {
                                const text = typeof l === 'string' ? l : (l?.text || '');
                                const logs = Array.isArray(l?.logs) ? l.logs : [];
                                return (
                                  <div key={i} className="text-[10px] bg-slate-50 border border-slate-200 rounded p-1.5 text-slate-600 whitespace-pre-line break-words">
                                    {text && <div>{text}</div>}
                                    {logs.slice(0, 2).map((x, j) => <div key={j}>{x.field}: {x.old} → {x.new}</div>)}
                                    {!text && logs.length === 0 && l != null && (
                                      <div>{typeof l === 'object' ? JSON.stringify(l) : String(l)}</div>
                                    )}
                                    {l?.updatedAt && <div className="text-slate-400 mt-0.5">{l.updatedAt}</div>}
                                  </div>
                                );
                              })}
                              {o.ncmPriceChangeLogs.length > 3 && <div className="text-[10px] text-slate-400">+{o.ncmPriceChangeLogs.length - 3} more</div>}
                            </div>
                          ) : <span className="text-slate-400">-</span>}
                          {o.priceIssueResolved && (
                            <div className="mt-1.5 text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md p-2">
                              <div className="font-bold">Solved by {o.priceResolvedByName || '-'}</div>
                              <div>{o.priceResolutionNote}</div>
                            </div>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1.5">
                          <button onClick={() => setTimelineModal(o)} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100">
                            <Timer size={11} /> Timeline
                          </button>
                          <button onClick={() => openIdModal(o)} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100">
                            <Plus size={11} /> {o.ncmManualOrderId ? 'Edit NCM ID' : 'Add NCM ID'}
                          </button>
                          {mainTab === 'weight' && !o.weightIssueResolved && (
                            <button onClick={() => { setResolveModal({ order: o, type: 'weight' }); setResolveNote(''); }} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100">
                              <CheckCircle2 size={11} /> Solved
                            </button>
                          )}
                          {mainTab === 'price' && !o.priceIssueResolved && (
                            <button onClick={() => { setResolveModal({ order: o, type: 'price' }); setResolveNote(''); }} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100">
                              <CheckCircle2 size={11} /> Solved
                            </button>
                          )}
                          {isAdmin && (
                            <button onClick={() => dismissOrder(o)} disabled={dismissingId === o.orderId} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 disabled:opacity-40">
                              {dismissingId === o.orderId ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />} Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {pagination.totalPages > 1 && (
          <div className="px-5 py-4 border-t border-slate-100 flex items-center justify-between">
            <span className="text-xs text-slate-400">Page {pagination.page} of {pagination.totalPages}</span>
            <div className="flex gap-2">
              <button disabled={page <= 1} onClick={() => { const p = page - 1; setPage(p); fetchData(p, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter); }} className="px-3 py-1.5 text-xs font-bold rounded-lg border border-slate-200 disabled:opacity-40 hover:bg-slate-50">Prev</button>
              <button disabled={page >= pagination.totalPages} onClick={() => { const p = page + 1; setPage(p); fetchData(p, cityCategory, mainTab, issueStatus, search, ncmStatusFilter, sortBy, vendorFilter); }} className="px-3 py-1.5 text-xs font-bold rounded-lg border border-slate-200 disabled:opacity-40 hover:bg-slate-50">Next</button>
            </div>
          </div>
        )}
      </div>

      {timelineModal && (
        <Modal title={`Operations Timeline — ${timelineModal.orderId}`} onClose={() => setTimelineModal(null)} wide>
          <OperationTimelineContent order={timelineModal} />
        </Modal>
      )}

      {idModal && (
        <Modal title={`NCM Process ID — ${idModal.orderId}`} onClose={() => !idSaving && setIdModal(null)}>
          <div className="space-y-4">
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Sync ID (from Commerce, read-only)</label>
              <input value={idModal.ncmOrderId || ''} disabled className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-sm text-slate-500" placeholder="No synced ID" />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Manual NCM Process/Order ID</label>
              <input value={idValue} onChange={(e) => setIdValue(e.target.value)} className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400" placeholder="Enter NCM process/order ID" />
              <p className="text-[10px] text-slate-400 mt-1">Saving will log the change and sync this order from NCM portal in real time.</p>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setIdModal(null)} disabled={idSaving} className="px-4 py-2 rounded-xl text-xs font-bold border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40">Cancel</button>
              <button onClick={saveManualId} disabled={idSaving} className="px-4 py-2 rounded-xl text-xs font-bold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 inline-flex items-center gap-2">
                {idSaving ? <Loader2 size={14} className="animate-spin" /> : null} Save & Sync
              </button>
            </div>
          </div>
        </Modal>
      )}

      {resolveModal && (
        <Modal title={`Mark ${resolveModal.type === 'weight' ? 'Weight' : 'Price'} Issue Solved`} onClose={() => !resolveSaving && setResolveModal(null)}>
          <div className="space-y-4">
            <p className="text-xs text-slate-500">Order <span className="font-bold text-slate-700">{resolveModal.order.orderId}</span></p>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">How was this solved?</label>
              <textarea value={resolveNote} onChange={(e) => setResolveNote(e.target.value)} rows={4} className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-400" placeholder="Describe the resolution..." />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setResolveModal(null)} disabled={resolveSaving} className="px-4 py-2 rounded-xl text-xs font-bold border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40">Cancel</button>
              <button onClick={saveResolve} disabled={resolveSaving || !resolveNote.trim()} className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 inline-flex items-center gap-2">
                {resolveSaving ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} Mark Solved
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default FollowUpOperationsPage;
