import { useState, useMemo, useEffect, useRef } from 'react';
import { useSelector } from 'react-redux';
import axios from 'axios';
import {
  Loader2, AlertCircle, RefreshCw, ShoppingBag,
  TrendingUp, Package, Truck, CheckCircle, Users,
  BarChart3, Calendar, X, Clock, DollarSign, History, ExternalLink, Search, Pencil, Save
} from 'lucide-react';
import { formatDuration } from '../utils/formatDuration';
import { formatNepaliDate, formatNepaliDateShort, formatNepaliDateTime, bsLabelForInput } from '../utils/nepaliDate';
import { cn } from '../utils/cn';
import NepalcanOrderAudit from '../components/NepalcanOrderAudit';
import NepalcanOrderDetails from '../components/NepalcanOrderDetails';
import {
  AreaChart, Area, PieChart, Pie, Cell,
  ResponsiveContainer, XAxis, YAxis, CartesianGrid, Tooltip
} from 'recharts';

const API_URL = import.meta.env.VITE_API_URL || '/api/v1';

const STATUS_COLORS = {
  'Pending': '#fbbf24',
  'Hold': '#64748b',
  'Confirmed': '#0ea5e9',
  'Processing': '#3b82f6',
  'Shipped': '#f59e0b',
  'Delivered': '#10b981',
  'Cancelled': '#ef4444',
  'Returned': '#8b5cf6',
  'Returning': '#f97316',
  'Return Processing': '#d97706',
  'Return Delivered': '#7c3aed'
};

const NepalcanSalesPage = () => {
  const { user } = useSelector((state) => state.auth);
  const canEditOrders = user?.role === 'super_admin' || (user?.permissions || []).includes('nepalcan.orders-edit');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [orders, setOrders] = useState([]);
  const [summary, setSummary] = useState(null);
  const [pagination, setPagination] = useState({ total: 0, page: 1, limit: 50, totalPages: 0 });
  const [statusCounts, setStatusCounts] = useState({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [nepalcanStats, setNepalcanStats] = useState(null);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [orderHistory, setOrderHistory] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [syncLog, setSyncLog] = useState(null);
  const [syncHistory, setSyncHistory] = useState([]);
  const [showSyncHistory, setShowSyncHistory] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [customerOrders, setCustomerOrders] = useState([]);
  const [customerLoading, setCustomerLoading] = useState(false);
  const [orderSearch, setOrderSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [syncing, setSyncing] = useState(false);
  const [editingOrder, setEditingOrder] = useState(null);
  const [viewOrder, setViewOrder] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState(null);
  const [activeTab, setActiveTab] = useState('overview');
  const [procStart, setProcStart] = useState('');
  const [procEnd, setProcEnd] = useState('');
  // ponytail: frozen snapshot — drafts edit freely, appliedRange drives label
  const [appliedRange, setAppliedRange] = useState({ start: '', end: '' });
  const [statsLoading, setStatsLoading] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  const syncPollRef = useRef({ cancelled: false, running: false, jobId: null });

  useEffect(() => () => {
    if (syncPollRef.current) syncPollRef.current.cancelled = true;
  }, []);

  // Kick the unified resumable pipeline once, then poll /sync/status while the
  // Render worker runs in the background (orders → tracking → NCM → details → vendors).
  const triggerSync = async () => {
    if (syncPollRef.current?.running) return;
    const poll = { cancelled: false, running: true, jobId: null };
    syncPollRef.current = poll;
    setSyncing(true);
    setSyncMsg(null);
    setError(null);
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const syncBase = API_URL.replace('/v1', '');
      const startRes = await axios.post(`${syncBase}/sync/start`, { sync_type: 'full' }, { headers });
      if (poll.cancelled) return;
      const jobId = startRes.data?.jobId;
      if (!jobId) throw new Error(startRes.data?.error || 'Could not start sync');
      poll.jobId = jobId;
      setSyncMsg(startRes.data?.started ? 'Sync started — orders & tracking sync first…' : 'Sync already running — resuming…');
      const MAX_POLLS = 450; // ~15 min at 2s; cron continues in background if closed
      for (let i = 0; i < MAX_POLLS; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (poll.cancelled) return;
        const statusRes = await axios.get(`${syncBase}/sync/status`, { params: { jobId }, headers });
        if (poll.cancelled) return;
        const d = statusRes.data || {};
        const pct = d.progress != null ? `${d.progress}%` : '';
        const phase = d.phase ? ` · ${d.phase}` : '';
        const state = d.status === 'completed' ? 'Completed' : d.status === 'failed' ? 'Failed' : d.status === 'cancelled' ? 'Cancelled' : 'Syncing';
        setSyncMsg(`${state} ${pct}${phase} (${d.processed ?? 0}/${d.total ?? 0})`);
        if (d.status === 'completed') break;
        if (d.status === 'cancelled') return;
        if (d.status === 'failed') {
          const lastError = d.errors?.[d.errors.length - 1]?.message || 'Sync failed';
          throw new Error(lastError);
        }
        if (d.status === 'idle' && i > 2) break;
        if (i === MAX_POLLS - 1) setSyncMsg('Still syncing in background — progress will update next refresh');
      }
      if (poll.cancelled) return;
      await Promise.all([fetchOrders({ page }), fetchSummary(), fetchStats(), fetchSyncLog(), fetchSyncHistory()]);
    } catch (err) {
      if (!poll.cancelled) setError(err.response?.data?.error || err.response?.data?.message || err.message || 'Sync failed');
    } finally {
      poll.running = false;
      if (!poll.cancelled) setSyncing(false);
    }
  };

  const cancelSync = async () => {
    const poll = syncPollRef.current;
    if (poll) {
      poll.cancelled = true;
      poll.running = false;
    }
    setSyncing(false);
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const syncBase = API_URL.replace('/v1', '');
      await axios.post(`${syncBase}/sync/cancel`, poll?.jobId ? { jobId: poll.jobId } : {}, { headers });
      setSyncMsg('Sync cancelled — background worker stopped');
    } catch (err) {
      setError(err.response?.data?.error || err.response?.data?.message || err.message || 'Failed to cancel sync');
    }
  };

  const fetchSyncHistory = async () => {
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const res = await axios.get(`${API_URL}/nepalcan-orders/sync-logs?limit=10`, { headers });
      setSyncHistory(res.data);
    } catch (err) { console.error('Failed to fetch sync history:', err.message); }
  };

  const fetchStats = async (start = procStart, end = procEnd) => {
    setStatsLoading(true);
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const params = new URLSearchParams();
      if (start) params.append('startDate', start);
      if (end) params.append('endDate', end);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await axios.get(`${API_URL}/nepalcan-orders/stats${qs}`, { headers });
      setNepalcanStats(res.data);
    } catch (err) { console.error('Failed to fetch stats:', err.message); }
    finally { setStatsLoading(false); }
  };

  const applyProcFilter = () => {
    if (procStart && procEnd && procEnd < procStart) return;
    setAppliedRange({ start: procStart, end: procEnd });
    fetchStats(procStart, procEnd);
  };

  const clearProcFilter = () => {
    setProcStart('');
    setProcEnd('');
    setAppliedRange({ start: '', end: '' });
    fetchStats('', '');
  };

  const fetchSyncLog = async () => {
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const res = await axios.get(`${API_URL}/nepalcan-orders/sync-log/last`, { headers });
      setSyncLog(res.data);
    } catch (err) { console.error('Failed to fetch sync log:', err.message); }
  };

  const authHeaders = () => {
    const backendToken = localStorage.getItem('token');
    return backendToken ? { Authorization: `Bearer ${backendToken}` } : {};
  };

  // One page of rows + whole-dataset status counts. Search/status run in Mongo,
  // so paging never changes the dashboard numbers.
  const fetchOrders = async ({ page: targetPage = page, search = appliedSearch, status = statusFilter, limit = pageSize } = {}) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(targetPage), limit: String(limit) });
      if (search.trim()) params.set('search', search.trim());
      if (status && status !== 'All') params.set('status', status);
      const res = await axios.get(`${API_URL}/nepalcan-orders/orders?${params.toString()}`, { headers: authHeaders() });
      setOrders(res.data.orders || []);
      setStatusCounts(res.data.statusCounts || {});
      setPagination(res.data.pagination || { total: 0, page: targetPage, limit, totalPages: 0 });
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to fetch sales data');
    } finally { setLoading(false); }
  };

  // Cards/charts are precomputed server-side from running totals — independent
  // of the page size or the current search/filter.
  const fetchSummary = async () => {
    try {
      const res = await axios.get(`${API_URL}/nepalcan-orders/summary`, { headers: authHeaders() });
      setSummary(res.data);
    } catch (err) { console.error('Failed to fetch summary:', err.message); }
  };

  const fetchCustomerOrders = async (customer) => {
    setCustomerLoading(true);
    try {
      const params = new URLSearchParams({ customer, limit: '500' });
      const res = await axios.get(`${API_URL}/nepalcan-orders/orders?${params.toString()}`, { headers: authHeaders() });
      setCustomerOrders(res.data.orders || []);
    } catch (err) {
      console.error('Failed to fetch customer orders:', err.message);
      setCustomerOrders([]);
    } finally { setCustomerLoading(false); }
  };

  const openCustomer = (customer) => {
    setSelectedCustomer(customer);
    fetchCustomerOrders(customer);
  };

  useEffect(() => {
    fetchSummary();
    fetchStats();
    fetchSyncLog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Server-side paging/search/status. This is the only fetch that changes the table.
  useEffect(() => {
    fetchOrders({ page, search: appliedSearch, status: statusFilter, limit: pageSize });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, appliedSearch, statusFilter, pageSize]);

  // Debounce typing so each search is one DB query, not one per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setPage(1);
      setAppliedSearch(orderSearch);
    }, 350);
    return () => clearTimeout(timer);
  }, [orderSearch]);

  const fetchOrderHistory = async (orderId) => {
    setHistoryLoading(true);
    setSelectedOrder(orderId);
    setOrderHistory(null);
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const res = await axios.get(`${API_URL}/nepalcan-orders/order/${orderId}`, { headers });
      setOrderHistory(res.data);
    } catch (err) { setError('Failed to fetch order history'); }
    finally { setHistoryLoading(false); }
  };

  const openEditModal = (order) => {
    setEditingOrder(order);
    setEditForm({
      orderStatus: order.orderStatus || '',
      paymentStatus: order.paymentStatus || '',
      paymentMethod: order.paymentMethod || '',
      customer: order.customer || '',
      vendor: order.vendor || '',
      source: order.source || '',
      totalAmount: order.totalAmount || '',
      shippingAmount: order.shippingAmount || '',
      createdAt: order.createdAt ? new Date(order.createdAt).toISOString().slice(0, 16) : '',
    });
    setEditError(null);
  };

  const saveEdit = async () => {
    setSavingEdit(true);
    setEditError(null);
    try {
      const backendToken = localStorage.getItem('token');
      const headers = backendToken ? { 'Authorization': `Bearer ${backendToken}` } : {};
      const payload = {};
      Object.keys(editForm).forEach(k => { if (editForm[k] !== '' && editForm[k] !== null) payload[k] = editForm[k]; });
      await axios.put(`${API_URL}/nepalcan-orders/order/${editingOrder._id}`, payload, { headers });
      setEditingOrder(null);
      await Promise.all([fetchOrders({ page }), fetchSummary()]);
    } catch (err) {
      setEditError(err.response?.data?.message || 'Failed to save changes');
    } finally { setSavingEdit(false); }
  };

  // Numbers come precomputed from the server (whole dataset, incrementally
  // maintained) — never derived from the current page of rows.
  const dashboardMetrics = useMemo(() => {
    if (!summary) return null;
    return {
      ...summary,
      salesPerWeek: (summary.salesPerWeek || []).map(row => ({
        ...row,
        weekBs: formatNepaliDateShort(`${row.week}T00:00:00+05:45`)
      }))
    };
  }, [summary]);

  const STATUS_TAB_ORDER = ['Pending', 'Hold', 'Processing', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered'];
  const statusTabs = useMemo(() => {
    const known = STATUS_TAB_ORDER
      .filter(status => (statusCounts[status] || 0) > 0)
      .map(status => ({ status, count: statusCounts[status] }));
    const extras = Object.keys(statusCounts)
      .filter(status => !STATUS_TAB_ORDER.includes(status))
      .map(status => ({ status, count: statusCounts[status] }));
    const total = Object.values(statusCounts).reduce((sum, count) => sum + count, 0);
    return { total, options: [...known, ...extras] };
  }, [statusCounts]);

  const StatCard = ({ icon: Icon, label, value, color, tooltip }) => (
    <div className="bg-white p-4 lg:p-5 rounded-2xl border border-slate-100 shadow-sm hover:shadow-md transition-all group relative cursor-help">
      {tooltip && (
        <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
          <div className="bg-slate-900 text-white px-3 py-2 rounded-lg text-[10px] font-medium max-w-[220px] whitespace-normal shadow-xl text-left">
            {tooltip}
            <div className="absolute top-full left-1/2 -translate-x-1/2 -mt-1 w-2 h-2 bg-slate-900 rotate-45" />
          </div>
        </div>
      )}
      <div className="flex items-center gap-2 mb-2">
        <div className={`p-2 rounded-lg ${color}`}>
          <Icon size={16} className="text-white" />
        </div>
        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">{label}</p>
      </div>
      <p className="text-xl lg:text-2xl font-extrabold text-slate-900">{value}</p>
    </div>
  );

  if (loading && orders.length === 0) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <div className="w-10 h-10 border-4 border-red-600 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Loading Sales Data...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <div className="w-1 h-6 bg-red-600 rounded-full" />
            <span className="text-[10px] font-bold text-red-600 uppercase tracking-widest">Nepalcan Integration</span>
          </div>
          <h1 className="text-2xl lg:text-3xl font-extrabold text-slate-900 tracking-tight">Active Sellers Sales</h1>
        </div>
        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
          <button onClick={triggerSync} disabled={syncing}
            className="flex flex-1 sm:flex-none items-center justify-center gap-2 px-4 py-2.5 bg-red-600 border border-red-600 rounded-xl text-xs font-bold text-white hover:bg-red-700 transition-all disabled:opacity-50">
            <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} /> {syncing ? 'Syncing...' : 'Sync Now'}
          </button>
          {syncing && (
            <button onClick={cancelSync}
              className="flex flex-1 sm:flex-none items-center justify-center gap-2 px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 transition-all">
              <X size={14} /> Cancel
            </button>
          )}
          <button onClick={() => { fetchOrders({ page }); fetchSummary(); fetchStats(); fetchSyncLog(); }} disabled={loading}
            className="flex flex-1 sm:flex-none items-center justify-center gap-2 px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 transition-all">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          <button onClick={() => { fetchSyncHistory(); setShowSyncHistory(true); }}
            className="flex flex-1 sm:flex-none items-center justify-center gap-2 px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 transition-all">
            <Calendar size={14} /> Sync History
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 bg-red-50 text-red-600 rounded-xl text-sm font-bold border border-red-100 flex items-center gap-2">
          <AlertCircle size={16} /> {error}
        </div>
      )}
      {syncMsg && !error && (
        <div className="p-4 bg-emerald-50 text-emerald-700 rounded-xl text-sm font-bold border border-emerald-100 flex items-center gap-2">
          <RefreshCw size={16} /> {syncMsg}
        </div>
      )}

      {syncLog && (
        <div className={`p-4 rounded-xl text-sm font-bold border flex items-center justify-between ${syncLog.success ? 'bg-blue-50 text-blue-700 border-blue-100' : 'bg-red-50 text-red-700 border-red-100'}`}>
          <div className="flex items-center gap-2">
            <div className={`w-2 h-2 rounded-full ${syncLog.success ? 'bg-blue-500' : 'bg-red-500'}`} />
            Last Sync: {syncLog && (syncLog.createdAt || syncLog.timestamp) ? formatNepaliDateTime(syncLog.createdAt || syncLog.timestamp) : '—'}
          </div>
          <span className="text-xs">{syncLog.success ? 'Success' : 'Failed'} - {syncLog.ordersSynced} orders</span>
        </div>
      )}

      {/* Tabs */}
      <div className="flex border-b border-slate-200">
        {['overview', 'audit'].map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={cn(
              "flex items-center gap-2 px-5 py-3 text-sm font-bold uppercase tracking-wider border-b-2 transition-all",
              activeTab === tab
                ? "border-red-600 text-red-600"
                : "border-transparent text-slate-400 hover:text-slate-600"
            )}
          >
            {tab === 'overview' ? <BarChart3 size={14} /> : <AlertCircle size={14} />}
            {tab === 'overview' ? 'Overview' : 'Delivery Audit'}
          </button>
        ))}
      </div>

      {activeTab === 'audit' && <NepalcanOrderAudit />}

      {activeTab === 'overview' && dashboardMetrics && (
        <div className="space-y-6">
          {/* Stat Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <StatCard icon={Package} label="Total Orders" value={dashboardMetrics.totalOrders} color="bg-blue-600" tooltip="Total number of orders synced from Nepalcan marketplace across all statuses." />
            <StatCard icon={DollarSign} label="Revenue" value={`NPR ${dashboardMetrics.totalRevenue.toLocaleString()}`} color="bg-emerald-600" tooltip="Sum of totalAmount for all orders with Delivered status only." />
            <StatCard icon={BarChart3} label="AOV" value={`NPR ${dashboardMetrics.aov.toLocaleString()}`} color="bg-purple-600" tooltip="Average Order Value = Total Revenue ÷ Number of Delivered orders." />
            <StatCard icon={Truck} label="Processing" value={dashboardMetrics.processingOrders} color="bg-amber-600" tooltip="Orders currently in Pending, Confirmed, or Processing status (not yet shipped or delivered)." />
            <StatCard icon={CheckCircle} label="Delivered" value={dashboardMetrics.deliveredOrders} color="bg-emerald-600" tooltip="Orders that have been successfully delivered to the customer." />
            <StatCard icon={Users} label="Customers" value={dashboardMetrics.uniqueCustomers} color="bg-red-600" tooltip="Count of unique customers with at least one non-cancelled order." />
          </div>

          {/* Processing Times */}
          {nepalcanStats && (
            <div className="bg-white p-5 rounded-2xl border border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900 mb-3 flex items-center gap-2">
                <Clock size={16} className="text-red-600" /> Processing Times
                <span className="ml-auto text-[10px] text-slate-400 font-bold">
                  {appliedRange.start || appliedRange.end
                    ? `Filtered: ${appliedRange.start || '…'} → ${appliedRange.end || '…'} | Based on ${nepalcanStats.ordersAnalyzed || 0} orders`
                    : `All-time | Based on ${nepalcanStats.ordersAnalyzed || 0} orders`}
                </span>
              </h3>
              <div className="flex flex-wrap items-end gap-2 mb-4">
                <div>
                  <input type="date" value={procStart} max={procEnd || undefined}
                    onChange={e => setProcStart(e.target.value)}
                    className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:ring-2 focus:ring-red-100 focus:border-red-300 outline-none" />
                  {procStart && <p className="text-[10px] font-bold text-slate-400 mt-0.5">{bsLabelForInput(procStart)}</p>}
                </div>
                <span className="text-xs font-bold text-slate-400 pb-2">→</span>
                <div>
                  <input type="date" value={procEnd} min={procStart || undefined}
                    onChange={e => setProcEnd(e.target.value)}
                    className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:ring-2 focus:ring-red-100 focus:border-red-300 outline-none" />
                  {procEnd && <p className="text-[10px] font-bold text-slate-400 mt-0.5">{bsLabelForInput(procEnd)}</p>}
                </div>
                <button onClick={applyProcFilter} disabled={statsLoading || (!procStart && !procEnd) || (procStart && procEnd && procEnd < procStart)}
                  className="px-4 py-2 bg-red-600 rounded-xl text-[10px] font-bold uppercase tracking-wider text-white hover:bg-red-700 transition-all disabled:opacity-50">
                  {statsLoading ? 'Applying…' : 'Apply'}
                </button>
                {(procStart || procEnd || appliedRange.start || appliedRange.end) && (
                  <button onClick={clearProcFilter} disabled={statsLoading}
                    className="px-3 py-2 bg-slate-100 rounded-xl text-[10px] font-bold uppercase tracking-wider text-slate-500 hover:text-red-600 transition-all disabled:opacity-50">Clear</button>
                )}
              </div>
              {procStart && procEnd && procEnd < procStart && (
                <p className="text-[11px] font-bold text-red-600 mb-3">End date must be on or after start date.</p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
                {[
                  {
                    label: 'Pending → Confirmed',
                    metric: nepalcanStats.timingAverages?.pendingToConfirmed,
                    value: nepalcanStats.timingAverages?.pendingToConfirmed?.averageHours ?? nepalcanStats.averages?.pendingToConfirmed,
                    tooltip: 'Average time from first Pending (or order creation) to first Confirmed event. Orders without a Confirmed event are excluded and counted below.'
                  },
                  {
                    label: 'Confirmed → Delivered',
                    metric: nepalcanStats.timingAverages?.confirmedToDelivered,
                    value: nepalcanStats.timingAverages?.confirmedToDelivered?.averageHours ?? nepalcanStats.averages?.confirmedToDelivered,
                    tooltip: 'Average time from first Confirmed to first Delivered. Legacy orders missing a Confirmed event are excluded with sample counts surfaced below.'
                  },
                  {
                    label: 'Total Fulfillment',
                    metric: nepalcanStats.timingAverages?.pendingToDelivered,
                    value: nepalcanStats.timingAverages?.pendingToDelivered?.averageHours ?? nepalcanStats.averages?.pendingToDelivered ?? nepalcanStats.averages?.totalFulfillment,
                    tooltip: 'Average total time from first Pending (or order creation) to first Delivered. Independent of adjacent statusHistory pairs.'
                  }
                ].map((item) => (
                  <div key={item.label} className="p-4 bg-red-50 rounded-xl text-center group relative cursor-help">
                    <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
                      <div className="bg-slate-900 text-white px-3 py-2 rounded-lg text-[10px] font-medium max-w-[250px] whitespace-normal shadow-xl text-left">
                        {item.tooltip}
                        <div className="absolute top-full left-1/2 -translate-x-1/2 -mt-1 w-2 h-2 bg-slate-900 rotate-45" />
                      </div>
                    </div>
                    <p className="text-[10px] font-bold text-red-400 uppercase mb-1">{item.label}</p>
                    <p className="text-2xl font-extrabold text-red-600">{formatDuration(item.value)}</p>
                    <p className="text-[9px] font-bold text-red-400/70 mt-1">
                      n={item.metric?.sampleSize ?? 0}
                      {item.metric?.estimatedSampleSize > 0 ? ` · ${item.metric.estimatedSampleSize} estimated` : ''}
                    </p>
                  </div>
                ))}
              </div>
              {nepalcanStats.timingCoverage?.deliveredMissingConfirmed > 0 && (
                <p className="text-[10px] font-bold text-amber-600 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 mb-3">
                  {nepalcanStats.timingCoverage.deliveredMissingConfirmed} legacy delivered order(s) have no Confirmed event and are excluded from Confirmed timing metrics. Run the confirmedAt backfill to include historical rows.
                </p>
              )}
              {Object.entries(nepalcanStats.averages || {}).filter(([key]) => key.includes('_to_')).length > 0 && (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                  {Object.entries(nepalcanStats.averages)
                    .filter(([key]) => key.includes('_to_'))
                    .map(([key, value]) => {
                      const parts = key.replace(/_/g, ' ').split(' to ');
                      return (
                        <div key={key} className="p-3 bg-slate-50 rounded-xl text-center group relative cursor-help">
                          <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
                            <div className="bg-slate-900 text-white px-3 py-2 rounded-lg text-[10px] font-medium max-w-[220px] whitespace-normal shadow-xl text-left">
                              Average time from {parts[0]} to {parts[1]}. Calculated from statusHistory timestamps across all orders with this transition.
                              <div className="absolute top-full left-1/2 -translate-x-1/2 -mt-1 w-2 h-2 bg-slate-900 rotate-45" />
                            </div>
                          </div>
                          <p className="text-[10px] font-bold text-slate-400 uppercase mb-1">
                            {key.replace('_to_', ' → ').replace(/_/g, ' ')}
                          </p>
                          <p className="text-lg font-extrabold text-slate-700">{formatDuration(value)}</p>
                        </div>
                      );
                    })
                  }
                </div>
              )}
            </div>
          )}

          {/* Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white p-5 rounded-2xl border border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900 mb-1">Delivered Revenue Per Week</h3>
              <p className="text-[10px] text-slate-400 mb-4">Grouped by actual delivery date</p>
              <ResponsiveContainer width="100%" height={280}>
                <AreaChart data={dashboardMetrics.salesPerWeek}>
                  <defs>
                    <linearGradient id="redGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#dc2626" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#dc2626" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="weekBs" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 10 }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }} />
                  <Area type="monotone" dataKey="revenue" stroke="#dc2626" fill="url(#redGrad)" strokeWidth={2.5} dot={{ fill: '#dc2626', r: 3 }} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
            <div className="bg-white p-5 rounded-2xl border border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900 mb-4">Orders by Status</h3>
              <ResponsiveContainer width="100%" height={280}>
                <PieChart>
                  <Pie data={dashboardMetrics.statusData} cx="50%" cy="50%" outerRadius={90} innerRadius={50} paddingAngle={4} dataKey="value" label={({ name, value }) => `${name}: ${value}`}>
                    {dashboardMetrics.statusData.map((entry, i) => <Cell key={i} fill={STATUS_COLORS[entry.name] || '#94a3b8'} />)}
                  </Pie>
                  <Tooltip contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Top Customers */}
          <div className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center gap-2">
              <Users size={16} className="text-red-600" />
              <h3 className="text-sm font-extrabold text-slate-900">Top 5 Customers</h3>
            </div>
            <div className="divide-y divide-slate-50">
              {dashboardMetrics.topCustomers.map((c, i) => (
                <div key={c.name} onClick={() => openCustomer(c.name)} className="px-5 py-3 flex items-center justify-between hover:bg-red-50/50 transition-colors cursor-pointer group">
                  <div className="flex items-center gap-3">
                    <div className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-extrabold ${i === 0 ? 'bg-red-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{i + 1}</div>
                    <span className="font-bold text-sm text-slate-900 group-hover:text-red-600 transition-colors">{c.name}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-extrabold text-red-600">{c.count} orders</span>
                    <ExternalLink size={12} className="text-slate-300 group-hover:text-red-400 transition-colors" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Orders Table */}
          <div className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShoppingBag size={16} className="text-red-600" />
                <h3 className="text-sm font-extrabold text-slate-900">Orders</h3>
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                  Showing {orders.length} of {pagination.total}
                </span>
              </div>
              <div className="flex items-center gap-2 w-full sm:w-auto">
                <div className="relative flex-1 sm:flex-none">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10 pointer-events-none" />
                  <input type="text" placeholder="Search orders..." value={orderSearch} onChange={e => setOrderSearch(e.target.value)}
                    style={{ paddingLeft: '2.25rem', paddingRight: '2rem' }}
                    className="py-2 w-full sm:w-56 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-700 focus:ring-2 focus:ring-red-100 focus:border-red-300 outline-none transition-all" />
                  {orderSearch && <button onClick={() => setOrderSearch('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-red-500 z-10"><X size={12} /></button>}
                </div>
                <select value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}
                  className="px-2 py-2 bg-slate-50 border border-slate-200 rounded-xl text-[11px] font-bold text-slate-600 outline-none">
                  {[25, 50, 100].map(size => <option key={size} value={size}>{size} / page</option>)}
                </select>
              </div>
            </div>
            {/* Status Filter Tabs */}
            <div className="px-5 py-3 border-b border-slate-100 flex items-center gap-2 overflow-x-auto">
              {[{ status: 'All', count: statusTabs.total }, ...statusTabs.options].map(({ status, count }) => (
                <button
                  key={status}
                  onClick={() => { setStatusFilter(status); setPage(1); }}
                  className="px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all whitespace-nowrap"
                  style={statusFilter === status
                    ? { backgroundColor: status === 'All' ? '#dc2626' : (STATUS_COLORS[status] || '#64748b'), color: '#fff' }
                    : { backgroundColor: '#f1f5f9', color: '#64748b' }
                  }
                >
                  {status} ({count})
                </button>
              ))}
            </div>
            <div className="md:hidden divide-y divide-slate-100">
              {orders.length === 0 ? (
                <div className="px-4 py-12 text-center text-xs font-bold text-slate-400 uppercase tracking-wider">No orders found</div>
              ) : orders.map(order => (
                <div key={order._id || order.orderId} className="p-4 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <button className="min-w-0 text-left" onClick={() => setViewOrder(order)}>
                      <p className="text-sm font-extrabold text-red-600 truncate">{order.orderId || 'N/A'}</p>
                      <p className="text-xs font-semibold text-slate-700 truncate mt-0.5">{order.customer || 'Unknown'}</p>
                      <p className="text-[11px] text-slate-400 truncate">{order.vendor || 'No vendor'}</p>
                    </button>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-extrabold text-slate-900">NPR {order.totalAmount?.toLocaleString() || 0}</p>
                      <span className={`inline-flex mt-1 px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${order.orderStatus === 'Delivered' ? 'bg-emerald-100 text-emerald-700' : order.orderStatus === 'Confirmed' ? 'bg-sky-100 text-sky-700' : order.orderStatus === 'Processing' ? 'bg-blue-100 text-blue-700' : order.orderStatus === 'Shipped' ? 'bg-amber-100 text-amber-700' : order.orderStatus === 'Cancelled' ? 'bg-red-100 text-red-700' : order.orderStatus === 'Returned' ? 'bg-violet-100 text-violet-700' : 'bg-slate-100 text-slate-600'}`}>{order.orderStatus || 'Unknown'}</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-[10px]">
                    <div className="rounded-lg bg-slate-50 p-2"><span className="block font-bold uppercase text-slate-400">Placed</span><span className="font-semibold text-slate-700">{order.createdAt ? formatNepaliDateTime(order.createdAt) : 'Unknown'}</span></div>
                    <div className="rounded-lg bg-emerald-50 p-2"><span className="block font-bold uppercase text-emerald-500">Delivered</span><span className="font-semibold text-emerald-700">{order.deliveredAt ? formatNepaliDateTime(order.deliveredAt) : 'Not recorded'}</span></div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button onClick={() => fetchOrderHistory(order.orderId || order._id)} className="px-3 py-2 bg-slate-100 rounded-lg text-[10px] font-bold text-slate-600 flex items-center gap-1"><History size={12} /> Timeline</button>
                    {canEditOrders && <button onClick={() => openEditModal(order)} className="px-3 py-2 bg-red-50 rounded-lg text-[10px] font-bold text-red-600 flex items-center gap-1"><Pencil size={12} /> Edit</button>}
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50">
                  <tr>
                    {['', 'Order ID', 'Customer', 'Vendor', 'Status', 'Payment', 'Total', 'Duration', 'Placed Date', 'Delivered Date'].map(h => (
                      <th key={h} className="px-4 py-3 text-left text-[10px] font-bold text-slate-400 uppercase tracking-widest whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {orders.length === 0 ? (
                    <tr><td colSpan="10" className="px-4 py-12 text-center text-xs font-bold text-slate-400 uppercase tracking-wider">No orders found</td></tr>
                  ) : orders.map(order => (
                    <tr key={order._id || order.orderId} className="hover:bg-red-50/50 transition-colors">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1">
                          <button onClick={() => fetchOrderHistory(order.orderId || order._id)} className="p-1.5 hover:bg-slate-100 rounded-lg transition-colors" title="View Status History">
                            <History size={14} className="text-slate-400 hover:text-red-600" />
                          </button>
                          {canEditOrders && (
                            <button onClick={() => openEditModal(order)} className="p-1.5 hover:bg-slate-100 rounded-lg transition-colors" title="Edit Order">
                              <Pencil size={14} className="text-slate-400 hover:text-red-600" />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm font-bold text-red-600 cursor-pointer hover:underline" onClick={() => setViewOrder(order)}>{order.orderId || 'N/A'}</td>
                      <td className="px-4 py-3 text-sm text-slate-600">{order.customer || 'N/A'}</td>
                      <td className="px-4 py-3 text-sm text-slate-600">{order.vendor || 'N/A'}</td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${order.orderStatus === 'Delivered' ? 'bg-emerald-100 text-emerald-700' : order.orderStatus === 'Confirmed' ? 'bg-sky-100 text-sky-700' : order.orderStatus === 'Processing' ? 'bg-blue-100 text-blue-700' : order.orderStatus === 'Shipped' ? 'bg-amber-100 text-amber-700' : order.orderStatus === 'Cancelled' ? 'bg-red-100 text-red-700' : order.orderStatus === 'Returned' ? 'bg-violet-100 text-violet-700' : 'bg-slate-100 text-slate-600'}`}>{order.orderStatus || 'Unknown'}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${order.paymentStatus === 'Paid' || order.paymentStatus === 'Completed' ? 'bg-emerald-100 text-emerald-700' : order.paymentStatus === 'Pending' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{order.paymentStatus || 'Unknown'}</span>
                      </td>
                      <td className="px-4 py-3 text-sm font-bold text-slate-900">NPR {order.totalAmount?.toLocaleString() || 0}</td>
                      <td className="px-4 py-3 text-sm text-slate-500">
                        <span className="flex items-center gap-1">
                          <Clock size={12} className="text-slate-300" />
                          {formatDuration(order.processingDurationHours)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-500 whitespace-nowrap">{order.createdAt ? formatNepaliDate(order.createdAt) : 'N/A'}</td>
                      <td className="px-4 py-3 text-sm text-slate-500 whitespace-nowrap">{order.deliveredAt ? formatNepaliDate(order.deliveredAt) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {/* Server-side pagination — display only; cards above stay global */}
            <div className="px-5 py-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                Page {pagination.totalPages ? pagination.page : 0} of {pagination.totalPages || 0} · {pagination.total} orders
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={loading || pagination.page <= 1}
                  className="px-3 py-1.5 bg-slate-100 rounded-lg text-[10px] font-bold uppercase tracking-wider text-slate-600 hover:bg-slate-200 transition-all disabled:opacity-40"
                >Prev</button>
                <button
                  onClick={() => setPage(p => p + 1)}
                  disabled={loading || pagination.page >= (pagination.totalPages || 1)}
                  className="px-3 py-1.5 bg-slate-100 rounded-lg text-[10px] font-bold uppercase tracking-wider text-slate-600 hover:bg-slate-200 transition-all disabled:opacity-40"
                >Next</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'overview' && !loading && !dashboardMetrics && (
        <div className="bg-white rounded-2xl border border-slate-100 p-12 text-center">
          <ShoppingBag size={40} className="text-slate-200 mx-auto mb-3" />
          <p className="text-sm font-bold text-slate-400">No sales data available. Click "Refresh" to fetch.</p>
        </div>
      )}

      {/* Order History Modal */}
      {selectedOrder && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end lg:items-center justify-center p-0 lg:p-4" onClick={() => { setSelectedOrder(null); setOrderHistory(null); }}>
          <div className="bg-white rounded-t-2xl lg:rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-red-600 to-red-700 text-white rounded-t-2xl lg:rounded-t-2xl">
              <div>
                <h3 className="font-extrabold">Order Status History</h3>
                <p className="text-xs text-red-200">Order ID: {selectedOrder}</p>
              </div>
              <button onClick={() => { setSelectedOrder(null); setOrderHistory(null); }} className="p-2 hover:bg-white/10 rounded-lg"><X size={18} /></button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[60vh]">
              {historyLoading ? (
                <div className="text-center py-8"><div className="w-8 h-8 border-4 border-red-600 border-t-transparent rounded-full animate-spin mx-auto" /></div>
              ) : orderHistory ? (
                <div className="space-y-4">
                  {orderHistory.noPreviousData && <div className="p-3 bg-amber-50 text-amber-700 rounded-xl text-xs font-bold border border-amber-100">No previous status data available</div>}
                  <div className="grid grid-cols-2 gap-3 mb-4">
                    <div className="p-3 bg-slate-50 rounded-xl"><p className="text-[10px] font-bold text-slate-400 uppercase mb-1">Customer</p><p className="text-sm font-bold text-slate-900">{orderHistory.customer || 'N/A'}</p></div>
                    <div className="p-3 bg-red-50 rounded-xl"><p className="text-[10px] font-bold text-red-400 uppercase mb-1">Status</p><p className="text-sm font-bold text-red-700">{orderHistory.orderStatus || 'Unknown'}</p></div>
                  </div>
                  <div className="space-y-2">
                    {orderHistory.statusHistory?.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).map((entry, i, arr) => {
                      const nextEntry = arr[i + 1];
                      const durationHours = nextEntry
                        ? Math.round((new Date(entry.timestamp) - new Date(nextEntry.timestamp)) / (1000 * 60 * 60))
                        : null;
                      return (
                        <div key={i}>
                          <div className={`flex items-start gap-3 p-3 rounded-xl ${i === 0 ? 'bg-red-50 ring-1 ring-red-200' : 'bg-slate-50'}`}>
                            <div className={`w-3 h-3 rounded-full mt-1.5 shrink-0 ${entry.status === 'Delivered' ? 'bg-emerald-500' : entry.status === 'Confirmed' ? 'bg-sky-500' : entry.status === 'Processing' ? 'bg-blue-500' : entry.status === 'Shipped' ? 'bg-amber-500' : entry.status === 'Returned' ? 'bg-violet-500' : 'bg-slate-400'}`} />
                            <div className="flex-1">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold text-slate-900 uppercase">{entry.status}</span>
                                <span className="text-[10px] text-slate-400">{formatNepaliDateTime(entry.timestamp)}</span>
                              </div>
                            </div>
                          </div>
                          {durationHours !== null && (
                            <div className="flex items-center gap-2 pl-8 py-1">
                              <div className="w-px h-3 bg-slate-200" />
                              <span className="text-[9px] text-slate-400 font-bold">{formatDuration(durationHours)}</span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : <p className="text-sm text-slate-400 text-center py-4">Failed to load history</p>}
            </div>
          </div>
        </div>
      )}

      {/* Sync History Modal */}
      {showSyncHistory && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end lg:items-center justify-center p-0 lg:p-4" onClick={() => setShowSyncHistory(false)}>
          <div className="bg-white rounded-t-2xl lg:rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-red-600 to-red-700 text-white rounded-t-2xl">
              <div>
                <h3 className="font-extrabold">Sync History</h3>
                <p className="text-xs text-red-200">Last 10 sync attempts</p>
              </div>
              <button onClick={() => setShowSyncHistory(false)} className="p-2 hover:bg-white/10 rounded-lg"><X size={18} /></button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[60vh] space-y-2">
              {syncHistory.length === 0 ? <p className="text-sm text-slate-400 text-center py-4">No sync history</p> : syncHistory.map((log, i) => (
                <div key={i} className={`p-4 rounded-xl border ${log.success ? 'bg-emerald-50 border-emerald-100' : 'bg-red-50 border-red-100'}`}>
                  <div className="flex items-center justify-between mb-1">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${log.success ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>{log.success ? 'Success' : 'Failed'}</span>
                    <span className="text-xs text-slate-400">{formatNepaliDateTime(log.createdAt)}</span>
                  </div>
                  <p className="text-sm font-bold text-slate-900">{log.ordersSynced} orders <span className="text-[10px] font-normal text-slate-400">({log.durationMs}ms)</span></p>
                  {log.errorMessage && <p className="text-[10px] text-red-600 mt-1">{log.errorMessage}</p>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* View Order Modal */}
      {viewOrder && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end lg:items-center justify-center p-0 lg:p-4" onClick={() => setViewOrder(null)}>
          <div className="bg-white rounded-t-2xl lg:rounded-2xl max-w-5xl w-full max-h-[90vh] overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-red-600 to-red-700 text-white rounded-t-2xl shrink-0">
              <div>
                <h3 className="font-extrabold">Order Details</h3>
                <p className="text-xs text-red-200">{viewOrder.orderId}</p>
              </div>
              <button onClick={() => setViewOrder(null)} className="p-2 hover:bg-white/10 rounded-lg"><X size={18} /></button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[80vh]">
              <NepalcanOrderDetails orderId={viewOrder.orderId} />
            </div>
          </div>
        </div>
      )}

      {/* Edit Order Modal */}
      {editingOrder && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end lg:items-center justify-center p-0 lg:p-4" onClick={() => setEditingOrder(null)}>
          <div className="bg-white rounded-t-2xl lg:rounded-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-red-600 to-red-700 text-white rounded-t-2xl">
              <div>
                <h3 className="font-extrabold">Edit Order</h3>
                <p className="text-xs text-red-200">{editingOrder.orderId}</p>
              </div>
              <button onClick={() => setEditingOrder(null)} className="p-2 hover:bg-white/10 rounded-lg"><X size={18} /></button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[65vh]">
              {editError && (
                <div className="mb-4 p-3 bg-red-50 text-red-600 rounded-xl text-xs font-bold border border-red-100 flex items-center gap-2">
                  <AlertCircle size={14} /> {editError}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">Order Status</label>
                  <select
                    value={editForm.orderStatus}
                    onChange={e => setEditForm({ ...editForm, orderStatus: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-semibold text-slate-700 focus:ring-2 focus:ring-red-100 focus:border-red-300 outline-none"
                  >
                    {Object.keys(STATUS_COLORS).map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                {[
                  { key: 'customer', label: 'Customer' },
                  { key: 'vendor', label: 'Vendor' },
                  { key: 'paymentStatus', label: 'Payment Status' },
                  { key: 'paymentMethod', label: 'Payment Method' },
                  { key: 'source', label: 'Source' },
                  { key: 'totalAmount', label: 'Total Amount (NPR)', type: 'number' },
                  { key: 'shippingAmount', label: 'Shipping Amount (NPR)', type: 'number' },
                  { key: 'createdAt', label: 'Created At', type: 'datetime-local' },
                ].map(f => (
                  <div key={f.key}>
                    <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">{f.label}</label>
                    <input
                      type={f.type || 'text'}
                      value={editForm[f.key]}
                      onChange={e => setEditForm({ ...editForm, [f.key]: e.target.value })}
                      className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-semibold text-slate-700 focus:ring-2 focus:ring-red-100 focus:border-red-300 outline-none"
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2 mt-5">
                <button onClick={saveEdit} disabled={savingEdit}
                  className="flex items-center gap-2 px-4 py-2.5 bg-red-600 border border-red-600 rounded-xl text-xs font-bold text-white hover:bg-red-700 transition-all disabled:opacity-50">
                  <Save size={14} /> {savingEdit ? 'Saving...' : 'Save Changes'}
                </button>
                <button onClick={() => setEditingOrder(null)}
                  className="px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 transition-all">
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Customer Orders Modal */}
      {selectedCustomer && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end lg:items-center justify-center p-0 lg:p-4" onClick={() => setSelectedCustomer(null)}>
          <div className="bg-white rounded-t-2xl lg:rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-red-600 to-red-700 text-white rounded-t-2xl">
              <div>
                <h3 className="font-extrabold">{selectedCustomer}</h3>
                <p className="text-xs text-red-200">{customerOrders.length} order{customerOrders.length !== 1 ? 's' : ''}</p>
              </div>
              <button onClick={() => setSelectedCustomer(null)} className="p-2 hover:bg-white/10 rounded-lg"><X size={18} /></button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[65vh]">
              {customerLoading ? (
                <div className="flex items-center justify-center py-10"><Loader2 size={24} className="text-red-600 animate-spin" /></div>
              ) : customerOrders.length === 0 ? (
                <p className="text-sm text-slate-400 text-center py-8">No orders found</p>
              ) : (
                <>
                  {/* Summary */}
                  <div className="grid grid-cols-3 gap-3 mb-5">
                    <div className="p-3 bg-slate-50 rounded-xl text-center">
                      <p className="text-[10px] font-bold text-slate-400 uppercase">Total Spent</p>
                      <p className="text-sm font-extrabold text-slate-900">Rs. {customerOrders.reduce((s, o) => s + (o.totalAmount || 0), 0).toLocaleString()}</p>
                    </div>
                    <div className="p-3 bg-emerald-50 rounded-xl text-center">
                      <p className="text-[10px] font-bold text-emerald-500 uppercase">Delivered</p>
                      <p className="text-sm font-extrabold text-emerald-700">{customerOrders.filter(o => o.orderStatus === 'Delivered').length}</p>
                    </div>
                    <div className="p-3 bg-amber-50 rounded-xl text-center">
                      <p className="text-[10px] font-bold text-amber-500 uppercase">Pending/Processing</p>
                      <p className="text-sm font-extrabold text-amber-700">{customerOrders.filter(o => ['Pending', 'Processing', 'Shipped'].includes(o.orderStatus)).length}</p>
                    </div>
                  </div>

                  {/* Orders List */}
                  <div className="space-y-2">
                    {[...customerOrders].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(order => (
                      <div key={order._id || order.orderId} className="flex items-center justify-between p-3 bg-slate-50 rounded-xl hover:bg-red-50/30 transition-colors cursor-pointer" onClick={() => { setSelectedCustomer(null); fetchOrderHistory(order.orderId || order._id); }}>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-slate-900">{order.orderId || order._id}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${STATUS_COLORS[order.orderStatus] ? '' : 'bg-slate-100 text-slate-600'}`}
                              style={STATUS_COLORS[order.orderStatus] ? { backgroundColor: STATUS_COLORS[order.orderStatus] + '20', color: STATUS_COLORS[order.orderStatus] } : {}}>
                              {order.orderStatus || 'Unknown'}
                            </span>
                          </div>
                          <p className="text-[10px] text-slate-400 mt-0.5">{order.vendor || 'N/A'} &middot; {order.createdAt ? formatNepaliDateTime(order.createdAt) : 'N/A'}</p>
                        </div>
                        <div className="text-right ml-4">
                          <p className="text-sm font-extrabold text-slate-900">Rs. {(order.totalAmount || 0).toLocaleString()}</p>
                          <p className="text-[10px] text-slate-400">{order.paymentStatus || 'N/A'}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default NepalcanSalesPage;
