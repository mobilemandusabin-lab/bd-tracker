const NepalcanOrder = require('../models/NepalcanOrder');
const NepalcanSyncLog = require('../models/NepalcanSyncLog');
const NepalcanOperationTimingSnapshot = require('../models/NepalcanOperationTimingSnapshot');
const Lead = require('../models/Lead');
const axios = require('axios');
const {
  fetchAndSaveOrderDetail,
  normalizeItems
} = require('../services/nepalcanOrderDetailService');
const {
  lifecycleFields,
  mergeStatusHistory,
  normalizeStatusHistory,
  statusDateExpression,
  statusDateField,
  statusAt
} = require('../utils/orderLifecycle');
const { computeOrderTimings, summarizeTimings } = require('../utils/orderTiming');
const { buildOperationTimeline, computeOperationTimings, summarizeOperationTimings } = require('../utils/operationTimeline');
const { applyOrderChange, getOrderSummary, rebuildOrderStats } = require('../services/nepalcanOrderStatsService');

const API_BASE = 'https://commerce.thecanbrand.com/api';

// Compute total processing duration in hours from statusHistory
function computeProcessingDuration(statusHistory) {
  if (!statusHistory || statusHistory.length < 2) return null;
  const sorted = [...statusHistory].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const first = new Date(sorted[0].timestamp);
  const last = new Date(sorted[sorted.length - 1].timestamp);
  const diffMs = last - first;
  if (diffMs <= 0) return 0;
  return Math.round(diffMs / (1000 * 60 * 60));
}

// NPT day helpers — YYYY-MM-DD interpreted as NPT midnight (server tz varies: Vercel UTC vs local NPT)
const NPT = 'Asia/Kathmandu';
const NPT_OFFSET_MS = 5.75 * 3600000;
const nptDayStart = (ymd) => new Date(`${ymd}T00:00:00+05:45`);
const nptDayEnd = (ymd) => new Date(`${ymd}T23:59:59.999+05:45`);
const parseQueryDate = (value, endOfDay = false) => {
  if (!value) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? (endOfDay ? nptDayEnd(value) : nptDayStart(value))
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const toNptDateStr = (d) => new Date(d.getTime() + NPT_OFFSET_MS).toISOString().split('T')[0];
// ponytail: BS buckets — NepaliDate reads server tz, shift to NPT wall first
const NepaliDate = require('nepali-date-converter').default;
const toNptWall = (d) => new Date(new Date(d).toLocaleString('en-US', { timeZone: NPT }));
const bsKeyOf = (d) => { const nd = new NepaliDate(toNptWall(d)); return { y: nd.getYear(), m: nd.getMonth() + 1 }; };
const bsMonthAdRange = (y, mIdx0) => {
  const ai = (dt) => new Date(dt.getTime() + NPT_OFFSET_MS).toISOString().split('T')[0];
  const s = new NepaliDate(y, mIdx0, 1).toJsDate();
  const nm = mIdx0 === 11 ? new NepaliDate(y + 1, 0, 1).toJsDate() : new NepaliDate(y, mIdx0 + 1, 1).toJsDate();
  return { start: ai(s), end: ai(new Date(nm.getTime() - 86400000)) };
};
const bsMonthBounds = (y, mIdx0) => { const { start, end } = bsMonthAdRange(y, mIdx0); return { start: nptDayStart(start), end: nptDayEnd(end) }; };

// Sync Nepalcan orders — start/resume the unified resumable pipeline in the
// background (orders → tracking → NCM → details → vendors) and return at once.
// The Sales page polls /sync/status; external cron hits /api/cron/sync.
exports.syncNepalcanOrders = async (req, res) => {
  try {
    const { startSyncJob } = require('./syncController');
    const syncType = req.body?.sync_type || req.query?.type || 'full';
    const result = await startSyncJob(syncType, { createdBy: req.user?._id || null });
    console.log(`[Order Sync] Background sync ${result.jobId} status=${result.status} started=${result.started} phase=${result.phase}`);
    res.status(200).json({
      status: 'success',
      message: result.started
        ? 'Sync started — orders and tracking will sync first'
        : 'Sync already running — resuming',
      jobId: result.jobId,
      started: result.started,
      ...result
    });
  } catch (err) {
    console.error('[Order Sync] Error:', err);
    res.status(err.statusCode || 500).json({ status: 'fail', message: err.message });
  }
};

// Get all Nepalcan orders with filtering. Returns one page of table columns
// plus whole-dataset status counts; the browser never downloads the collection.
const ORDER_LIST_PROJECTION = [
  'orderId', 'customer', 'vendor', 'source', 'orderStatus', 'paymentStatus', 'paymentMethod',
  'totalAmount', 'shippingAmount', 'createdAt', 'confirmedAt', 'processingAt', 'shippedAt', 'deliveredAt',
  'cancelledAt', 'returnedAt', 'processingDurationHours', 'updatedAt'
].join(' ');

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ORDER_SORT_FIELDS = {
  createdAt: 'createdAt',
  confirmedAt: 'confirmedAt',
  processingAt: 'processingAt',
  shippedAt: 'shippedAt',
  deliveredAt: 'deliveredAt',
  cancelledAt: 'cancelledAt',
  returnedAt: 'returnedAt',
  totalAmount: 'totalAmount',
  orderStatus: 'orderStatus',
  orderId: 'orderId',
  customer: 'customer',
  vendor: 'vendor'
};

exports.getNepalcanOrders = async (req, res) => {
  try {
    const {
      status,
      customer,
      search,
      startDate,
      endDate,
      dateBasis = 'created',
      sort = '',
      order = 'desc',
      page = 1,
      limit = 100
    } = req.query;

    const pageNumber = Number.parseInt(page, 10);
    const limitNumber = Number.parseInt(limit, 10);
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Number.isInteger(limitNumber) || limitNumber < 1 || limitNumber > 500) {
      return res.status(400).json({ message: 'page must be a positive integer and limit must be between 1 and 500' });
    }
    if (!['created', 'confirmed', 'delivered', 'returned', 'cancelled', 'shipped', 'processing'].includes(dateBasis)) {
      return res.status(400).json({ message: 'Invalid dateBasis' });
    }

    // Base filter = everything except the explicit status tab. Status counts
    // for the tabs are computed from this so they stay global for the filter.
    const baseQuery = {};

    if (customer) baseQuery.customer = new RegExp(escapeRegex(customer), 'i');

    if (search && String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
      baseQuery.$or = [
        { orderId: rx },
        { customer: rx },
        { vendor: rx },
        { paymentStatus: rx },
        { paymentMethod: rx },
        { orderStatus: rx },
        { source: rx }
      ];
    }

    let sortField = 'createdAt';
    const basisStatus = { confirmed: 'Confirmed', delivered: 'Delivered', returned: 'Returned', cancelled: 'Cancelled', shipped: 'Shipped', processing: 'Processing' }[dateBasis];
    if (basisStatus) {
      // dateBasis selects the lifecycle event date. Do not also restrict to the
      // current orderStatus: an order confirmed or delivered earlier may have
      // moved on since, and callers that want a current-status slice pass
      // `status` explicitly.
      sortField = statusDateField(basisStatus);
    }
    if (startDate || endDate) {
      // ponytail: YYYY-MM-DD = whole NPT day; bare new Date(end) would drop the end day after 05:45 NPT
      const field = basisStatus ? statusDateField(basisStatus) : 'createdAt';
      const start = parseQueryDate(startDate);
      const end = parseQueryDate(endDate, true);
      if ((startDate && !start) || (endDate && !end)) {
        return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
      }
      if (start && end && start > end) {
        return res.status(400).json({ message: 'startDate cannot be after endDate' });
      }
      if (basisStatus) {
        const expr = statusDateExpression(basisStatus);
        baseQuery.$expr = { $and: [
          ...(start ? [{ $gte: [expr, start] }] : []),
          ...(end ? [{ $lte: [expr, end] }] : [])
        ] };
      } else {
        baseQuery[field] = {};
        if (start) baseQuery[field].$gte = start;
        if (end) baseQuery[field].$lte = end;
      }
    }

    const query = status ? { ...baseQuery, orderStatus: status } : baseQuery;
    const sortKey = ORDER_SORT_FIELDS[sort] || sortField;
    const sortDirection = String(order).toLowerCase() === 'asc' ? 1 : -1;
    const skip = (pageNumber - 1) * limitNumber;

    const [orders, statusAgg] = await Promise.all([
      NepalcanOrder.find(query, ORDER_LIST_PROJECTION)
        .sort({ [sortKey]: sortDirection, createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),
      NepalcanOrder.aggregate([
        { $match: baseQuery },
        { $group: { _id: '$orderStatus', count: { $sum: 1 } } }
      ])
    ]);

    const statusCounts = {};
    for (const counts of statusAgg) {
      if (counts._id) statusCounts[counts._id] = counts.count;
    }
    // Total for the current query is a sum/read of the status counts — avoids
    // a second full collection scan on Atlas.
    const total = status
      ? (statusCounts[status] || 0)
      : Object.values(statusCounts).reduce((sum, count) => sum + count, 0);

    res.json({
      orders,
      statusCounts,
      pagination: {
        total,
        page: pageNumber,
        limit: limitNumber,
        totalPages: Math.ceil(total / limitNumber)
      }
    });

  } catch (error) {
    console.error('Get orders error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Get order statistics and processing times
// ponytail: ?startDate&endDate filter orders by createdAt (NPT day clamp); empty = all-time
const REPORT_CACHE_TTL_MS = 60 * 1000;
const statsCache = new Map();
const analyticsCache = new Map();
const monthlyCache = new Map();
const dailyCache = new Map();
const timingsCache = new Map();
const operationTimingsCache = new Map();
const invalidateNepalcanStatsCache = () => {
  statsCache.clear();
  analyticsCache.clear();
  monthlyCache.clear();
  dailyCache.clear();
  timingsCache.clear();
  operationTimingsCache.clear();
};
exports.invalidateNepalcanCaches = invalidateNepalcanStatsCache;

const cacheBypass = (req) => req.query?.refresh === '1' || req.query?.refresh === 'true';
const cacheGet = (cache, key, bypass = false) => {
  if (bypass) return null;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < REPORT_CACHE_TTL_MS) return hit.value;
  return null;
};
const cacheSet = (cache, key, value) => {
  if (cache.size >= 100) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
  return value;
};
const queryCacheKey = (req) => {
  const query = { ...(req.query || {}) };
  delete query.refresh;
  return JSON.stringify(query);
};

exports.getNepalcanStats = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const cacheKey = `${startDate || ''}|${endDate || ''}`;
    const cachedStats = cacheGet(statsCache, cacheKey, cacheBypass(req));
    if (cachedStats) return res.json(cachedStats);
    // Get basic stats
    const totalOrders = await NepalcanOrder.countDocuments();
    const statusCounts = await NepalcanOrder.aggregate([
      { $group: { _id: '$orderStatus', count: { $sum: 1 } } }
    ]);

    const paymentStatusCounts = await NepalcanOrder.aggregate([
      { $group: { _id: '$paymentStatus', count: { $sum: 1 } } }
    ]);

    // Calculate average processing times from orders since 2026-04-24 with valid status history
    const createdAt = { $gte: new Date('2026-04-24') };
    if (startDate) createdAt.$gte = parseQueryDate(startDate);
    if (endDate) createdAt.$lte = parseQueryDate(endDate, true);
    if ((startDate && !createdAt.$gte) || (endDate && !createdAt.$lte)) {
      return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
    }
    if (createdAt.$gte && createdAt.$lte && createdAt.$gte > createdAt.$lte) {
      return res.status(400).json({ message: 'startDate cannot be after endDate' });
    }
    const allOrders = await NepalcanOrder.find({ createdAt })
      .select('statusHistory orderStatus createdAt confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at')
      .lean();

    let totals = {};
    let counts = {};
    let ordersWithNoIntervalData = 0;
    let exactTimelineOrders = 0;
    let estimatedTimelineOrders = 0;

    allOrders.forEach(order => {
      const rawHistory = normalizeStatusHistory(order.statusHistory || []);
      if (rawHistory.length >= 2) {
        if (rawHistory.every(entry => entry.accuracy === 'exact')) exactTimelineOrders++;
        else estimatedTimelineOrders++;
      }

      // Check if order has actual status interval data
      const hasIntervalData = rawHistory.length >= 2 &&
        rawHistory.some((entry, i) => {
          if (i === 0) return false;
          return rawHistory[i - 1].status !== entry.status;
        });

      if (!hasIntervalData) {
        ordersWithNoIntervalData++;
        return;
      }

      // Compute each transition pair (legacy averages preserved)
      for (let i = 0; i < rawHistory.length - 1; i++) {
        const from = rawHistory[i].status;
        const to = rawHistory[i + 1].status;
        const hours = Math.round(
          (new Date(rawHistory[i + 1].timestamp) - new Date(rawHistory[i].timestamp)) / (1000 * 60 * 60)
        );
        if (hours < 0 || hours > 720) continue;
        const key = `${from}_to_${to}`;
        totals[key] = (totals[key] || 0) + hours;
        counts[key] = (counts[key] || 0) + 1;
      }
    });

    // New lifecycle timing: Pending -> Confirmed -> Delivered, independent of
    // adjacent statusHistory pairs. Legacy orders without Confirmed are
    // excluded from Confirmed metrics and reported in timingCoverage.
    const timingsList = allOrders.map(order => computeOrderTimings(order));
    const timingSummary = summarizeTimings(timingsList);
    const roundHours = (value) => value == null ? null : Math.round(value * 100) / 100;
    const withDelivered = timingsList.filter(item => Boolean(item.deliveredAt));
    const deliveredMissingConfirmed = withDelivered.filter(item => !item.hasConfirmed).length;

    // Build averages for all transition pairs
    const averages = {};
    for (const key in totals) {
      averages[key] = Math.round(totals[key] / counts[key]);
    }

    const ordersAnalyzed = allOrders.length - ordersWithNoIntervalData;

    const stats = {
      totalOrders,
      statusCounts: statusCounts.map(s => ({ status: s._id, count: s.count })),
      paymentStatusCounts: paymentStatusCounts.map(s => ({ status: s._id, count: s.count })),
      averages: {
        ...averages,
        pendingToConfirmed: roundHours(timingSummary.pendingToConfirmed.averageHours),
        confirmedToDelivered: roundHours(timingSummary.confirmedToDelivered.averageHours),
        pendingToDelivered: roundHours(timingSummary.pendingToDelivered.averageHours),
        // Legacy fields for backward compatibility
        pendingToProcessing: averages['Pending_to_Processing'] || 0,
        processingToDelivered: averages['Processing_to_Shipped'] || averages['Processing_to_Delivered'] || 0,
        totalFulfillment: roundHours(timingSummary.pendingToDelivered.averageHours) || 0
      },
      timingAverages: {
        pendingToConfirmed: { ...timingSummary.pendingToConfirmed, averageHours: roundHours(timingSummary.pendingToConfirmed.averageHours) },
        confirmedToProcessing: { ...timingSummary.confirmedToProcessing, averageHours: roundHours(timingSummary.confirmedToProcessing.averageHours) },
        processingToDelivered: { ...timingSummary.processingToDelivered, averageHours: roundHours(timingSummary.processingToDelivered.averageHours) },
        confirmedToDelivered: { ...timingSummary.confirmedToDelivered, averageHours: roundHours(timingSummary.confirmedToDelivered.averageHours) },
        pendingToDelivered: { ...timingSummary.pendingToDelivered, averageHours: roundHours(timingSummary.pendingToDelivered.averageHours) }
      },
      timingCoverage: {
        totalOrdersInWindow: allOrders.length,
        ordersWithConfirmed: timingsList.filter(item => item.hasConfirmed).length,
        ordersWithProcessing: timingsList.filter(item => item.hasProcessing).length,
        deliveredOrders: withDelivered.length,
        deliveredMissingConfirmed,
        deliveredMissingProcessing: withDelivered.filter(item => !item.hasProcessing).length,
        legacyMissingConfirmed: allOrders.length - timingsList.filter(item => item.hasConfirmed).length
      },
      ordersAnalyzed,
      ordersWithNoIntervalData,
      dateQuality: { exactTimelineOrders, estimatedTimelineOrders }
    };

    cacheSet(statsCache, cacheKey, stats);
    res.json(stats);

  } catch (error) {
    console.error('Get stats error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Lifecycle timeline averages for a date range (orders placed in the range).
// Supports Pending -> Confirmed -> Processing -> Delivered and reports sample
// counts so legacy orders missing an event are visible instead of hidden.
exports.getNepalcanTimings = async (req, res) => {
  try {
    const { startDate, endDate, vendor } = req.query;
    const start = startDate ? parseQueryDate(startDate) : null;
    const end = endDate ? parseQueryDate(endDate, true) : null;
    if ((startDate && !start) || (endDate && !end)) {
      return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
    }
    if (start && end && start > end) {
      return res.status(400).json({ message: 'startDate cannot be after endDate' });
    }

    const cacheKey = queryCacheKey(req);
    const cached = cacheGet(timingsCache, cacheKey, cacheBypass(req));
    if (cached) return res.json(cached);

    const filter = {};
    if (start || end) {
      filter.createdAt = {};
      if (start) filter.createdAt.$gte = start;
      if (end) filter.createdAt.$lte = end;
    }
    if (vendor && String(vendor).trim()) {
      filter.vendor = new RegExp(`^${escapeRegex(String(vendor).trim())}$`, 'i');
    }

    const rows = await NepalcanOrder.find(filter)
      .select('createdAt confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt statusHistory trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at orderStatus')
      .lean();

    const timingsList = rows.map(order => computeOrderTimings(order));
    const summary = summarizeTimings(timingsList);
    const roundHours = (value) => value == null ? null : Math.round(value * 100) / 100;
    const withRoundedAverage = (span) => ({ ...span, averageHours: roundHours(span.averageHours) });
    const delivered = timingsList.filter(item => item.deliveredAt);

    const payload = {
      range: { startDate: startDate || null, endDate: endDate || null },
      totalOrders: rows.length,
      timings: {
        pendingToConfirmed: withRoundedAverage(summary.pendingToConfirmed),
        confirmedToProcessing: withRoundedAverage(summary.confirmedToProcessing),
        processingToDelivered: withRoundedAverage(summary.processingToDelivered),
        confirmedToDelivered: withRoundedAverage(summary.confirmedToDelivered),
        pendingToDelivered: withRoundedAverage(summary.pendingToDelivered)
      },
      coverage: {
        totalOrders: rows.length,
        ordersWithConfirmed: timingsList.filter(item => item.hasConfirmed).length,
        ordersWithProcessing: timingsList.filter(item => item.hasProcessing).length,
        deliveredOrders: delivered.length,
        deliveredMissingConfirmed: delivered.filter(item => !item.hasConfirmed).length,
        deliveredMissingProcessing: delivered.filter(item => !item.hasProcessing).length
      }
    };

    cacheSet(timingsCache, cacheKey, payload);
    res.json(payload);
  } catch (error) {
    console.error('Get Nepalcan timings error:', error);
    res.status(500).json({ message: 'Failed to fetch timing data', error: error.message });
  }
};

// Completed internal / external operation averages by city category.
// Optional startDate/endDate filter by order-placed date; empty = all time.
const OPERATION_CITY_KEYS = ['same_city', 'major_city', 'third_tier_city', 'na'];
const normalizeOperationCityKey = (value) => (OPERATION_CITY_KEYS.includes(value) ? value : 'na');
const OPERATION_TIMINGS_CACHE_TTL_MS = 30 * 60 * 1000;
const operationTimingsInFlight = new Map();

const buildOperationTimingsFilter = ({ start, end, vendor }) => {
  const filter = {};
  if (start || end) {
    filter.createdAt = {};
    if (start) filter.createdAt.$gte = start;
    if (end) filter.createdAt.$lte = end;
  }
  if (vendor && String(vendor).trim()) {
    filter.vendor = new RegExp(`^${escapeRegex(String(vendor).trim())}$`, 'i');
  }
  return filter;
};

const getMemoryOperationTimingCache = (key, bypass = false) => {
  if (bypass) return null;
  const hit = operationTimingsCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= OPERATION_TIMINGS_CACHE_TTL_MS) return null;
  return hit.value;
};

const setMemoryOperationTimingCache = (key, value) => {
  if (operationTimingsCache.size >= 100) operationTimingsCache.delete(operationTimingsCache.keys().next().value);
  operationTimingsCache.set(key, { at: Date.now(), value });
};

const buildOperationTimingSnapshotData = async (filter, startDate, endDate) => {
  const rows = await NepalcanOrder.find(filter)
    .select('createdAt confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt statusHistory trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at ncmStatusTimeline cityCategory orderStatus')
    .lean();

  const timingsList = rows.map(order => computeOperationTimings(order));
  const buckets = Object.fromEntries(OPERATION_CITY_KEYS.map(key => [key, []]));
  rows.forEach((order, index) => {
    buckets[normalizeOperationCityKey(order.cityCategory)].push(timingsList[index]);
  });

  const byCityCategory = {};
  for (const key of OPERATION_CITY_KEYS) {
    byCityCategory[key] = summarizeOperationTimings(buckets[key]);
  }

  return {
    range: { startDate: startDate || null, endDate: endDate || null },
    totalOrders: rows.length,
    all: summarizeOperationTimings(timingsList),
    byCityCategory
  };
};

const computeAndSaveOperationTimings = async (cacheKey, filter, startDate, endDate) => {
  if (operationTimingsInFlight.has(cacheKey)) return operationTimingsInFlight.get(cacheKey);
  const promise = (async () => {
    const startedAt = Date.now();
    const data = await buildOperationTimingSnapshotData(filter, startDate, endDate);
    const durationMs = Date.now() - startedAt;
    await NepalcanOperationTimingSnapshot.findByIdAndUpdate(
      cacheKey,
      { _id: cacheKey, data, generatedAt: new Date(), durationMs },
      { upsert: true }
    );
    setMemoryOperationTimingCache(cacheKey, data);
    return data;
  })();
  operationTimingsInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    operationTimingsInFlight.delete(cacheKey);
  }
};

exports.getNepalcanOperationTimings = async (req, res) => {
  try {
    const { startDate, endDate, vendor } = req.query;
    const start = startDate ? parseQueryDate(startDate) : null;
    const end = endDate ? parseQueryDate(endDate, true) : null;
    if ((startDate && !start) || (endDate && !end)) {
      return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
    }
    if (start && end && start > end) {
      return res.status(400).json({ message: 'startDate cannot be after endDate' });
    }

    const cleanVendor = vendor && String(vendor).trim() ? String(vendor).trim() : null;
    const cacheKey = JSON.stringify({
      startDate: startDate || null,
      endDate: endDate || null,
      vendor: cleanVendor
    });
    const filter = buildOperationTimingsFilter({ start, end, vendor: cleanVendor });
    const bypass = cacheBypass(req);

    const memoryCached = getMemoryOperationTimingCache(cacheKey, bypass);
    if (memoryCached) return res.json({ ...memoryCached, cached: true, stale: false });

    if (!bypass) {
      const snapshot = await NepalcanOperationTimingSnapshot.findById(cacheKey).lean();
      if (snapshot?.data) {
        const generatedAt = snapshot.generatedAt ? new Date(snapshot.generatedAt) : null;
        const fresh = generatedAt && (Date.now() - generatedAt.getTime() < OPERATION_TIMINGS_CACHE_TTL_MS);
        setMemoryOperationTimingCache(cacheKey, snapshot.data);
        if (!fresh) {
          // Serve cached data immediately and refresh in the background.
          computeAndSaveOperationTimings(cacheKey, filter, startDate, endDate)
            .catch(err => console.error('[Operation Timings] Background refresh failed:', err.message));
        }
        return res.json({
          ...snapshot.data,
          generatedAt: snapshot.generatedAt,
          cached: true,
          stale: !fresh
        });
      }
    }

    const data = await computeAndSaveOperationTimings(cacheKey, filter, startDate, endDate);
    const snapshot = await NepalcanOperationTimingSnapshot.findById(cacheKey).lean();
    res.json({
      ...data,
      generatedAt: snapshot?.generatedAt || new Date(),
      cached: false,
      stale: false
    });
  } catch (error) {
    console.error('Get Nepalcan operation timings error:', error);
    res.status(500).json({ message: 'Failed to fetch operation timing data', error: error.message });
  }
};

// Whole-dataset dashboard numbers, read from the running-total documents.
exports.getNepalcanOrderSummary = async (req, res) => {
  try {
    res.json(await getOrderSummary());
  } catch (error) {
    console.error('Get summary error:', error);
    res.status(500).json({ message: 'Failed to load order summary', error: error.message });
  }
};

// Repair the running totals from the orders collection (deploy, backfills, drift).
exports.rebuildNepalcanOrderStats = async (req, res) => {
  try {
    const result = await rebuildOrderStats();
    invalidateNepalcanStatsCache();
    res.json({ status: 'success', ...result });
  } catch (error) {
    console.error('Rebuild stats error:', error);
    res.status(500).json({ message: 'Failed to rebuild order stats', error: error.message });
  }
};

// Get single order by ID with status history
exports.getNepalcanOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    let query;
    
    // Check if id is a valid ObjectId (24 hex characters)
    if (/^[0-9a-fA-F]{24}$/.test(id)) {
      query = { $or: [{ orderId: id }, { _id: id }] };
    } else {
      query = { orderId: id };
    }
    
    const order = await NepalcanOrder.findOne(query);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Calculate time spent in each status
    const statusDurations = {};
    const history = normalizeStatusHistory(order.statusHistory);
    
    for (let i = 0; i < history.length - 1; i++) {
      const current = history[i];
      const next = history[i + 1];
      const hours = Math.round((new Date(next.timestamp) - new Date(current.timestamp)) / (1000 * 60 * 60));
      statusDurations[`${current.status}_to_${next.status}`] = hours;
    }

    const response = {
      ...order.toObject(),
      statusHistory: history,
      ...lifecycleFields(order.toObject()),
      timings: computeOrderTimings(order.toObject()),
      statusDurations,
      noPreviousData: order.statusHistory.length <= 1
    };

    res.json(response);
  } catch (error) {
    console.error('Get order error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Fetch orders directly from Nepalcan API
exports.fetchFromNepalcan = async (req, res) => {
  try {
    const { token } = req.body;
    
    const headers = {
      'Content-Type': 'application/json',
      'Origin': 'https://commerce.thecanbrand.com',
      'Referer': 'https://commerce.thecanbrand.com/'
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await axios.get(
      `${API_BASE}/vendor/orders/super-admin/list`,
      {
        timeout: 15000,
        params: {
          tab: 'marketplace',
          page: 1,
          limit: 100,
          unattendedOrders: '',
          status: 'Active'
        },
        headers
      }
    );

    let ordersList = [];
    const responseData = response.data;

    if (responseData?.data?.orders && Array.isArray(responseData.data.orders)) {
      ordersList = responseData.data.orders;
    } else if (responseData?.orders && Array.isArray(responseData.orders)) {
      ordersList = responseData.orders;
    } else if (Array.isArray(responseData)) {
      ordersList = responseData;
    } else if (responseData?.data && Array.isArray(responseData.data)) {
      ordersList = responseData.data;
    }

    res.json({ orders: ordersList, count: ordersList.length });

  } catch (error) {
    console.error('Fetch from Nepalcan error:', error);
    res.status(500).json({ 
      message: 'Failed to fetch from Nepalcan', 
      error: error.response?.data?.message || error.message 
    });
  }
};

// Get last sync log
exports.getLastSyncLog = async (req, res) => {
  try {
    const lastLog = await NepalcanSyncLog.findOne().sort({ createdAt: -1 });
    res.json(lastLog || { message: 'No sync logs found' });
  } catch (error) {
    console.error('Get sync log error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Get recent sync logs
exports.getSyncLogs = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const logs = await NepalcanSyncLog.find().sort({ createdAt: -1 }).limit(limit);
    res.json(logs);
  } catch (error) {
    console.error('Get sync logs error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// checkReturnedOrders removed — enrichOrdersWithTracking (called during sync) covers this.

// Get order tracking details from external logistics API
exports.getOrderTracking = async (req, res) => {
  try {
    const { orderId } = req.params;
    let order = await NepalcanOrder.findOne({ orderId });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Promote external logistics IDs from stored payloads when top-level fields are missing.
    const promotedNcm = order.ncmOrderId
      || order.rawData?.externalNonHeavyLogisticsId
      || order.detailData?.externalNonHeavyLogisticsId
      || order.trackingData?.externalNonHeavyLogisticsId
      || null;
    const promotedNcl = order.nclOrderId
      || order.rawData?.externalLogisticsOrderId
      || order.detailData?.externalLogisticsOrderId
      || order.trackingData?.externalLogisticsOrderId
      || null;
    const promoteSet = {};
    if (!order.ncmOrderId && promotedNcm) promoteSet.ncmOrderId = String(promotedNcm).trim();
    if (!order.nclOrderId && promotedNcl) promoteSet.nclOrderId = String(promotedNcl).trim();
    if (Object.keys(promoteSet).length) {
      await NepalcanOrder.updateOne({ _id: order._id }, { $set: promoteSet });
      order = await NepalcanOrder.findOne({ orderId });
    }

    // Auto-sync NCM portal logistics for Processing orders with external IDs only.
    // Never sync Delivered orders. Failures must not break the tracking response.
    const hasExternalId = Boolean(order.ncmManualOrderId || order.ncmOrderId || order.nclOrderId);
    const ncmStaleMs = 60 * 60 * 1000;
    const ncmIsStale = !order.ncmPortalSyncedAt || (Date.now() - new Date(order.ncmPortalSyncedAt).getTime() > ncmStaleMs);
    if (['Confirmed', 'Processing'].includes(order.orderStatus) && hasExternalId && ncmIsStale) {
      try {
        const { syncOrderFromPortal } = require('../services/ncmPortalService');
        await syncOrderFromPortal(order);
        invalidateNepalcanStatsCache();
        order = await NepalcanOrder.findOne({ orderId });
      } catch (err) {
        console.error(`[NCM Portal AutoSync] ${order.orderId}:`, err.message);
      }
    }

    let detailData = order.detailData;
    if (!detailData && order.nepalcanId) {
      try {
        detailData = await fetchAndSaveOrderDetail(order);
      } catch (detailError) {
        console.error(`Get Commerce order detail ${order.orderId}:`, detailError.message);
      }
    }

    const base = detailData || order.trackingData || {};
    const items = normalizeItems(
      base.items?.length ? base.items : order.rawData?.items || []
    );
    const ncmOrderId = order.ncmOrderId
      ?? base.ncmOrderId
      ?? base.externalNonHeavyLogisticsId
      ?? order.rawData?.externalNonHeavyLogisticsId
      ?? order.trackingData?.externalNonHeavyLogisticsId
      ?? null;
    const nclOrderId = order.nclOrderId
      ?? base.nclOrderId
      ?? base.externalLogisticsOrderId
      ?? order.rawData?.externalLogisticsOrderId
      ?? order.trackingData?.externalLogisticsOrderId
      ?? null;
    const ncmManualOrderId = order.ncmManualOrderId ?? null;

    // Nepalcan sync route (source of truth) - promote from detailData/base if missing on order
    const originBranch = order.originBranch ?? base.originBranch ?? null;
    const originBranchName = order.originBranchName ?? base.originBranchName ?? null;
    const destinationBranch = order.destinationBranch ?? base.destinationBranch ?? null;
    const destinationBranchName = order.destinationBranchName ?? base.destinationBranchName ?? null;
    let cityCategory = order.cityCategory ?? null;
    let ncmRouteMismatch = Boolean(order.ncmRouteMismatch);
    let ncmRouteMismatchDetails = order.ncmRouteMismatchDetails ?? null;
    const shouldClassify = (originBranch || originBranchName || destinationBranch || destinationBranchName);
    if (shouldClassify) {
      try {
        const { classifyAndGetDetails } = require('../services/cityCategoryService');
        const classification = await classifyAndGetDetails({
          originBranch, originBranchName, destinationBranch, destinationBranchName,
          ncmOriginBranch: order.ncmOriginBranch ?? base.ncmOriginBranch ?? null,
          ncmDestinationBranch: order.ncmDestinationBranch ?? base.ncmDestinationBranch ?? null,
        });
        cityCategory = classification.cityCategory;
        ncmRouteMismatch = classification.ncmRouteMismatch;
        ncmRouteMismatchDetails = classification.ncmRouteMismatchDetails;
        const setClass = {};
        if (order.originBranch !== originBranch) setClass.originBranch = originBranch;
        if (order.originBranchName !== originBranchName) setClass.originBranchName = originBranchName;
        if (order.destinationBranch !== destinationBranch) setClass.destinationBranch = destinationBranch;
        if (order.destinationBranchName !== destinationBranchName) setClass.destinationBranchName = destinationBranchName;
        if (order.cityCategory !== cityCategory) setClass.cityCategory = cityCategory;
        if (Boolean(order.ncmRouteMismatch) !== ncmRouteMismatch) setClass.ncmRouteMismatch = ncmRouteMismatch;
        if (JSON.stringify(order.ncmRouteMismatchDetails) !== JSON.stringify(ncmRouteMismatchDetails)) setClass.ncmRouteMismatchDetails = ncmRouteMismatchDetails;
        if (Object.keys(setClass).length) await NepalcanOrder.updateOne({ _id: order._id }, { $set: setClass });
      } catch (_) {}
    }

    const response = {
      ...base,
      items,
      orderId: order.orderId,
      ncmOrderId: ncmOrderId ? String(ncmOrderId).trim() : null,
      ncmManualOrderId: ncmManualOrderId ? String(ncmManualOrderId).trim() : null,
      ncmEffectiveOrderId: (ncmManualOrderId || ncmOrderId) ? String(ncmManualOrderId || ncmOrderId).trim() : null,
      nclOrderId: nclOrderId ? String(nclOrderId).trim() : null,
      ncmOriginBranch: order.ncmOriginBranch ?? base.ncmOriginBranch ?? null,
      ncmDestinationBranch: order.ncmDestinationBranch ?? base.ncmDestinationBranch ?? null,
      ncmWeight: order.ncmWeight ?? base.ncmWeight ?? null,
      ncmDeliveryCharge: order.ncmDeliveryCharge ?? base.ncmDeliveryCharge ?? null,
      ncmDeliveryType: order.ncmDeliveryType ?? base.ncmDeliveryType ?? null,
      ncmPortalStatus: order.ncmPortalStatus ?? base.ncmPortalStatus ?? null,
      ncmPriceChangeLogs: order.ncmPriceChangeLogs ?? base.ncmPriceChangeLogs ?? [],
      ncmRedirectLogs: order.ncmRedirectLogs ?? base.ncmRedirectLogs ?? [],
      ncmStatusTimeline: order.ncmStatusTimeline ?? base.ncmStatusTimeline ?? [],
      ncmPortalSyncedAt: order.ncmPortalSyncedAt ?? base.ncmPortalSyncedAt ?? null,
      ourWeight: order.ourWeight ?? base.ourWeight ?? null,
      weightMismatch: Boolean(order.weightMismatch),
      weightIssueResolved: Boolean(order.weightIssueResolved),
      weightResolutionNote: order.weightResolutionNote ?? null,
      weightResolvedByName: order.weightResolvedByName ?? null,
      weightResolvedAt: order.weightResolvedAt ?? null,
      priceIssueResolved: Boolean(order.priceIssueResolved),
      priceResolutionNote: order.priceResolutionNote ?? null,
      priceResolvedByName: order.priceResolvedByName ?? null,
      priceResolvedAt: order.priceResolvedAt ?? null,
      ncmIdChangeLogs: Array.isArray(order.ncmIdChangeLogs) ? order.ncmIdChangeLogs.slice(-20).reverse() : [],
      originBranch,
      originBranchName,
      destinationBranch,
      destinationBranchName,
      cityCategory: cityCategory || 'na',
      ncmRouteMismatch,
      ncmRouteMismatchDetails,
      isRTV: Boolean(order.isRTV ?? base.isRTV ?? false),
      externalDeliveryEvent: order.externalDeliveryEvent ?? base.externalDeliveryEvent ?? null,
      externalDeliveryCharge: order.externalDeliveryCharge ?? base.externalDeliveryCharge ?? null,
      externalCodCollected: order.externalCodCollected ?? base.externalCodCollected ?? null,
      externalPriceChanged: Boolean(order.externalPriceChanged ?? base.externalPriceChanged ?? false),
      lastStatusChangedAt: order.lastStatusChangedAt ?? base.lastStatusChangedAt ?? null,
      orderStatus: order.orderStatus || base.orderStatus,
      paymentStatus: order.paymentStatus ?? base.paymentStatus,
      paymentMethod: order.paymentMethod ?? base.paymentMethod,
      source: order.source ?? base.source,
      totalAmount: order.totalAmount ?? base.totalAmount,
      shippingAmount: order.shippingAmount ?? base.shippingAmount,
      createdAt: order.createdAt ?? base.createdAt,
      updatedAt: order.updatedAt ?? base.updatedAt,
      priceHistory: order.priceHistory || base.priceHistory || []
    };
    Object.assign(response, lifecycleFields(order.toObject()));
    response.timings = computeOrderTimings(order.toObject());

    // Keep logistics timeline when Commerce details do not include it.
    if (!response.marketplaceProcesses?.length && order.trackingData?.marketplaceProcesses?.length) {
      response.marketplaceProcesses = order.trackingData.marketplaceProcesses;
    }
    if (!response.processHistory?.length && order.trackingData?.processHistory?.length) {
      response.processHistory = order.trackingData.processHistory;
    }
    if (!response.notes?.length && order.trackingData?.notes?.length) {
      response.notes = order.trackingData.notes;
    }
    if (!response.statusHistory?.length && order.statusHistory?.length) {
      response.statusHistory = order.statusHistory;
    }

    // Keep detail vendor/customerProfile objects; fall back to DB strings only when missing
    if (typeof response.vendor === 'string') {
      response.vendor = { name: response.vendor };
    } else if (!response.vendor && order.vendor) {
      response.vendor = { name: order.vendor };
    }
    if (typeof response.customerProfile === 'string') {
      response.customerProfile = { name: response.customerProfile };
    } else if (!response.customerProfile && order.customer) {
      response.customerProfile = { name: order.customer };
    }

    res.json(response);
  } catch (error) {
    console.error('Get order tracking error:', error);
    res.status(500).json({ message: 'Failed to fetch order tracking data', error: error.message });
  }
};

// Get comprehensive analytics for Nepalcan orders
exports.getNepalcanAnalytics = async (req, res) => {
  try {
    const analyticsKey = queryCacheKey(req);
    const cachedAnalytics = cacheGet(analyticsCache, analyticsKey, cacheBypass(req));
    if (cachedAnalytics) return res.json(cachedAnalytics);
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // ponytail: BS months — current BS month to date vs previous full BS month
    const bsNow = new NepaliDate(toNptWall(now));
    const bsYear = bsNow.getYear(), bsMonthIdx = bsNow.getMonth();
    const curBounds = bsMonthBounds(bsYear, bsMonthIdx);
    const prevIdx = bsMonthIdx === 0 ? 11 : bsMonthIdx - 1;
    const prevYear = bsMonthIdx === 0 ? bsYear - 1 : bsYear;
    const prevBounds = bsMonthBounds(prevYear, prevIdx);
    const startOfMonth = curBounds.start;
    const startOfLastMonth = prevBounds.start;

    const processingThreshold = new Date(now);
    processingThreshold.setDate(processingThreshold.getDate() - 3);
    const shippedThreshold = new Date(now);
    shippedThreshold.setDate(shippedThreshold.getDate() - 5);

    let [
      revenueTrend,
      vendorPerformance,
      customerOrders,
      ordersAtRisk,
      returnAnalysis,
      currentMonth,
      lastMonth,
      dayOfWeek,
      paymentMethods,
      vendorProcessingTimeRaw,
      processingTimeDistribution,
      hourlyPattern,
      vendorGrowthTrend,
      statusFlow,
      deliveryZones
    ] = await Promise.all([
      // 1. Revenue Trend (daily NPT, last 30 days) — revenue=gross, netRevenue=Delivered only
      NepalcanOrder.aggregate([
        { $match: { createdAt: { $gte: thirtyDaysAgo } } },
        { $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: NPT } },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } },
          returnedRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, '$totalAmount', 0] } },
          orders: { $sum: 1 },
          deliveredOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, 1, 0] } },
          returnedOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, 1, 0] } }
        }},
        { $sort: { _id: 1 } },
        { $project: { date: '$_id', revenue: 1, netRevenue: 1, returnedRevenue: 1, orders: 1, deliveredOrders: 1, returnedOrders: 1, _id: 0 } }
      ]),

      // 2. Vendor Performance (top 15 by revenue)
      NepalcanOrder.aggregate([
        { $group: {
          _id: '$vendor',
          totalOrders: { $sum: 1 },
          totalRevenue: { $sum: { $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, '$totalAmount', 0] } },
          deliveredRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } },
          deliveredCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, 1, 0] } },
          returnedCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, 1, 0] } },
          avgAmount: { $avg: '$totalAmount' }
        }},
        { $sort: { totalRevenue: -1 } },
        { $limit: 15 },
        { $project: {
          vendor: { $ifNull: ['$_id', 'Unknown'] },
          totalOrders: 1, totalRevenue: 1, deliveredRevenue: 1, deliveredCount: 1, returnedCount: 1,
          avgAmount: { $round: ['$avgAmount', 0] },
          returnRate: {
            $cond: [
              { $gt: ['$totalOrders', 0] },
              { $round: [{ $multiply: [{ $divide: ['$returnedCount', '$totalOrders'] }, 100] }, 1] },
              0
            ]
          },
          _id: 0
        }}
      ]),

      // 3. Customer orders grouped (for retention calculation)
      NepalcanOrder.aggregate([
        { $match: { orderStatus: { $nin: ['Cancelled', 'Returned'] } } },
        { $group: { _id: '$customer', orderCount: { $sum: 1 }, totalSpent: { $sum: '$totalAmount' } } }
      ]),

      // 4. Orders at Risk (stuck Processing 3+ days or Shipped 5+ days)
      NepalcanOrder.aggregate([
        { $set: {
          statusSinceAt: {
            $cond: [
              { $eq: ['$orderStatus', 'Processing'] },
              statusDateExpression('Processing'),
              statusDateExpression('Shipped')
            ]
          }
        } },
        { $match: { $or: [
          { orderStatus: 'Processing', statusSinceAt: { $lte: processingThreshold } },
          { orderStatus: 'Shipped', statusSinceAt: { $lte: shippedThreshold } }
        ] } },
        { $project: { orderId: 1, customer: 1, vendor: 1, orderStatus: 1, totalAmount: 1, statusSinceAt: 1 } },
        { $sort: { statusSinceAt: 1 } },
        { $limit: 20 }
      ]),

      // 5. Return Analysis by vendor
      NepalcanOrder.aggregate([
        { $match: { orderStatus: 'Returned' } },
        { $group: {
          _id: '$vendor',
          returnCount: { $sum: 1 },
          totalReturnedAmount: { $sum: '$totalAmount' }
        }},
        { $sort: { returnCount: -1 } },
        { $project: { vendor: { $ifNull: ['$_id', 'Unknown'] }, returnCount: 1, totalReturnedAmount: 1, _id: 0 } }
      ]),

      // 6. Current month stats — revenue=gross, netRevenue=Delivered only
      NepalcanOrder.aggregate([
        { $match: { createdAt: { $gte: startOfMonth } } },
        { $group: {
          _id: null,
          orderCount: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } },
          returnedRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, '$totalAmount', 0] } },
          deliveredCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, 1, 0] } },
          returnedCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, 1, 0] } },
          customers: { $addToSet: '$customer' }
        }},
        { $project: { orderCount: 1, revenue: 1, netRevenue: 1, returnedRevenue: 1, deliveredCount: 1, returnedCount: 1, uniqueCustomers: { $size: '$customers' }, _id: 0 } }
      ]),

      // 7. Last month stats
      NepalcanOrder.aggregate([
        { $match: { createdAt: { $gte: startOfLastMonth, $lt: startOfMonth } } },
        { $group: {
          _id: null,
          orderCount: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } },
          returnedRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, '$totalAmount', 0] } },
          deliveredCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, 1, 0] } },
          returnedCount: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Returned'] }, 1, 0] } },
          customers: { $addToSet: '$customer' }
        }},
        { $project: { orderCount: 1, revenue: 1, netRevenue: 1, returnedRevenue: 1, deliveredCount: 1, returnedCount: 1, uniqueCustomers: { $size: '$customers' }, _id: 0 } }
      ]),

      // 8. Day-of-Week pattern
      NepalcanOrder.aggregate([
        { $group: {
          _id: { $dayOfWeek: '$createdAt' },
          orders: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } }
        }},
        { $sort: { _id: 1 } }
      ]),

      // 9. Payment Method breakdown
      NepalcanOrder.aggregate([
        { $match: { orderStatus: { $ne: 'Cancelled' } } },
        { $group: {
          _id: { $ifNull: ['$paymentMethod', 'Unknown'] },
          count: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } }
        }},
        { $sort: { count: -1 } },
        { $project: { method: '$_id', count: 1, revenue: 1, netRevenue: 1, _id: 0 } }
      ]),

      // 10. Vendor Processing Time — computed from lifecycle rows below with
      // the shared Pending -> Confirmed -> Delivered rules (also fetches new fields).
      Promise.resolve([]),

      // 11. Processing Time Distribution — computed from lifecycle timings below
      Promise.resolve([]),

      // 12. Hourly Order Pattern
      NepalcanOrder.aggregate([
        { $group: {
          _id: { $hour: '$createdAt' },
          orders: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } }
        }},
        { $sort: { _id: 1 } }
      ]),

      // 13. Vendor Growth Trend (per vendor per BS month, last 6 BS months) — JS bucket, ~1-2k rows
      NepalcanOrder.find({ createdAt: { $gte: bsMonthBounds(bsMonthIdx < 5 ? bsYear - 1 : bsYear, (bsMonthIdx + 12 - 5) % 12).start } })
        .select('vendor createdAt totalAmount orderStatus').lean(),

      // 14. Status Flow — rebuilt from lifecycle rows below (avoid full unwind)
      Promise.resolve([]),

      // 15. Delivery Zone / Shipping Address breakdown
      NepalcanOrder.aggregate([
        { $match: { 'rawData.shippingAddress': { $exists: true }, orderStatus: { $ne: 'Cancelled' } } },
        { $group: {
          _id: { $ifNull: ['$rawData.shippingAddress.city', '$rawData.shippingAddress.district', 'Unknown'] },
          orders: { $sum: 1 },
          revenue: { $sum: '$totalAmount' },
          netRevenue: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, '$totalAmount', 0] } }
        }},
        { $sort: { orders: -1 } },
        { $limit: 15 },
        { $project: { zone: '$_id', orders: 1, revenue: 1, netRevenue: 1, _id: 0 } }
      ])
    ]);

    // Reconcile time-based analytics using the lifecycle event dates. The
    // original aggregation grouped every metric by createdAt, which moved
    // later deliveries into the order month.
    const lifecycleRows = await NepalcanOrder.find({})
      .select('createdAt confirmedAt processingAt shippedAt deliveredAt returnedAt cancelledAt statusHistory trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at totalAmount orderStatus customer vendor').lean();
    const inWindow = (date, start, end = null) => date && new Date(date) >= start && (!end || new Date(date) <= end);
    const eventMetrics = (start, end = null) => {
      const result = { orderCount: 0, revenue: 0, netRevenue: 0, returnedRevenue: 0, deliveredCount: 0, returnedCount: 0, uniqueCustomers: 0 };
      const customers = new Set();
      lifecycleRows.forEach(order => {
        const amount = order.totalAmount || 0;
        const dates = lifecycleFields(order);
        if (inWindow(order.createdAt, start, end)) {
          result.orderCount += 1;
          if (order.orderStatus !== 'Cancelled') result.revenue += amount;
          if (order.customer) customers.add(order.customer);
        }
        if (dates.deliveredAt && inWindow(dates.deliveredAt, start, end)) {
          result.deliveredCount += 1;
          // Returned orders still count as delivery events, but their value
          // is not included in delivered net revenue.
          if (order.orderStatus === 'Delivered') result.netRevenue += amount;
        }
        if (order.orderStatus === 'Returned' && inWindow(dates.returnedAt, start, end)) {
          result.returnedCount += 1;
          result.returnedRevenue += amount;
        }
      });
      result.uniqueCustomers = customers.size;
      return result;
    };

    // Vendor rankings are based on order count, not amount. Use lifecycle
    // dates so delivered-then-returned orders retain their delivery event.
    const vendorMetrics = new Map();
    lifecycleRows.forEach(order => {
      const vendor = order.vendor || 'Unknown';
      const amount = order.totalAmount || 0;
      if (!vendorMetrics.has(vendor)) {
        vendorMetrics.set(vendor, {
          vendor, totalOrders: 0, totalRevenue: 0, deliveredRevenue: 0,
          deliveredCount: 0, returnedCount: 0
        });
      }
      const item = vendorMetrics.get(vendor);
      item.totalOrders += 1;
      if (order.orderStatus !== 'Cancelled') item.totalRevenue += amount;
      const dates = lifecycleFields(order);
      if (dates.deliveredAt) {
        item.deliveredCount += 1;
        if (order.orderStatus === 'Delivered') item.deliveredRevenue += amount;
      }
      if (order.orderStatus === 'Returned') item.returnedCount += 1;
    });
    const correctedVendorPerformance = [...vendorMetrics.values()]
      .map(item => ({
        ...item,
        avgAmount: item.totalOrders ? Math.round(item.totalRevenue / item.totalOrders) : 0,
        returnRate: item.totalOrders ? Math.round((item.returnedCount / item.totalOrders) * 1000) / 10 : 0
      }))
      .sort((a, b) => b.totalOrders - a.totalOrders || b.deliveredCount - a.deliveredCount || b.totalRevenue - a.totalRevenue)
      .slice(0, 15);
    vendorPerformance.splice(0, vendorPerformance.length, ...correctedVendorPerformance);

    const nowBound = new Date(now);
    const currentMetrics = eventMetrics(curBounds.start, nowBound);
    const lastMetrics = eventMetrics(prevBounds.start, new Date(startOfMonth.getTime() - 1));
    currentMonth.splice(0, currentMonth.length, currentMetrics);
    lastMonth.splice(0, lastMonth.length, lastMetrics);

    const trendMap = new Map();
    const trendStart = new Date(now); trendStart.setDate(trendStart.getDate() - 30);
    const trendBucket = (date) => toNptDateStr(new Date(date));
    lifecycleRows.forEach(order => {
      const amount = order.totalAmount || 0;
      if (inWindow(order.createdAt, trendStart, nowBound) && order.orderStatus !== 'Cancelled') {
        const key = trendBucket(order.createdAt);
        if (!trendMap.has(key)) trendMap.set(key, { date: key, revenue: 0, netRevenue: 0, returnedRevenue: 0, orders: 0, deliveredOrders: 0, returnedOrders: 0 });
        const item = trendMap.get(key); item.revenue += amount; item.orders += 1;
      }
      const dates = lifecycleFields(order);
      if (dates.deliveredAt && inWindow(dates.deliveredAt, trendStart, nowBound)) {
        const key = trendBucket(dates.deliveredAt);
        if (!trendMap.has(key)) trendMap.set(key, { date: key, revenue: 0, netRevenue: 0, returnedRevenue: 0, orders: 0, deliveredOrders: 0, returnedOrders: 0 });
        const item = trendMap.get(key); item.deliveredOrders += 1;
        if (order.orderStatus === 'Delivered') item.netRevenue += amount;
      }
      if (order.orderStatus === 'Returned' && inWindow(dates.returnedAt, trendStart, nowBound)) {
        const key = trendBucket(dates.returnedAt);
        if (!trendMap.has(key)) trendMap.set(key, { date: key, revenue: 0, netRevenue: 0, returnedRevenue: 0, orders: 0, deliveredOrders: 0, returnedOrders: 0 });
        const item = trendMap.get(key); item.returnedRevenue += amount; item.returnedOrders += 1;
      }
    });
    revenueTrend.splice(0, revenueTrend.length, ...[...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date)));

    // Rebuild vendor growth, weekday and hourly patterns with the same date
    // semantics. Orders are placed-date metrics; net revenue is delivery-date.
    const growthStart = bsMonthBounds(bsMonthIdx < 5 ? bsYear - 1 : bsYear, (bsMonthIdx + 12 - 5) % 12).start;
    const growthMap = new Map();
    const growthEntry = (vendor, y, m) => {
      const key = `${vendor}|${y}|${m}`;
      if (!growthMap.has(key)) growthMap.set(key, { vendor, year: y, month: m, orders: 0, revenue: 0, netRevenue: 0 });
      return growthMap.get(key);
    };
    lifecycleRows.forEach(order => {
      const vendor = order.vendor || 'Unknown';
      const amount = order.totalAmount || 0;
      if (inWindow(order.createdAt, growthStart, nowBound)) {
        const { y, m } = bsKeyOf(order.createdAt);
        const item = growthEntry(vendor, y, m);
        if (order.orderStatus !== 'Cancelled') { item.orders += 1; item.revenue += amount; }
      }
      const dates = lifecycleFields(order);
      if (order.orderStatus === 'Delivered' && inWindow(dates.deliveredAt, growthStart, nowBound)) {
        const { y, m } = bsKeyOf(dates.deliveredAt);
        growthEntry(vendor, y, m).netRevenue += amount;
      }
    });
    const growthByVendor = {};
    [...growthMap.values()].forEach(item => { (growthByVendor[item.vendor] ||= []).push(item); });
    Object.values(growthByVendor).forEach(items => items.sort((a, b) => a.year - b.year || a.month - b.month));
    const growthNames = Object.entries(growthByVendor).sort((a, b) =>
      b[1].reduce((sum, item) => sum + item.orders, 0) - a[1].reduce((sum, item) => sum + item.orders, 0)
    ).slice(0, 5).map(([vendor]) => vendor);
    vendorGrowthTrend.splice(0, vendorGrowthTrend.length, ...growthNames.flatMap(vendor => growthByVendor[vendor]));

    const nptParts = (date) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: NPT, weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(date));
      return { day: parts.find(p => p.type === 'weekday')?.value, hour: Number(parts.find(p => p.type === 'hour')?.value || 0) };
    };
    const dow = new Map(), hourly = new Map();
    lifecycleRows.forEach(order => {
      const amount = order.totalAmount || 0;
      if (order.createdAt && order.orderStatus !== 'Cancelled') {
        const { day } = nptParts(order.createdAt); const idx = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(day) + 1;
        const item = dow.get(idx) || { _id: idx, orders: 0, revenue: 0, netRevenue: 0 }; item.orders += 1; item.revenue += amount; dow.set(idx, item);
        const { hour } = nptParts(order.createdAt); const h = hourly.get(hour) || { _id: hour, orders: 0, revenue: 0, netRevenue: 0 }; h.orders += 1; h.revenue += amount; hourly.set(hour, h);
      }
      const dates = lifecycleFields(order);
      if (dates.deliveredAt) {
        const { day, hour } = nptParts(dates.deliveredAt); const idx = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(day) + 1;
        const item = dow.get(idx) || { _id: idx, orders: 0, revenue: 0, netRevenue: 0 }; if (order.orderStatus === 'Delivered') item.netRevenue += amount; dow.set(idx, item);
        const h = hourly.get(hour) || { _id: hour, orders: 0, revenue: 0, netRevenue: 0 }; if (order.orderStatus === 'Delivered') h.netRevenue += amount; hourly.set(hour, h);
      }
    });
    dayOfWeek.splice(0, dayOfWeek.length, ...[...dow.values()].sort((a, b) => a._id - b._id));
    hourlyPattern.splice(0, hourlyPattern.length, ...[...hourly.values()].sort((a, b) => a._id - b._id));

    const flow = new Map();
    lifecycleRows.forEach(order => {
      const history = normalizeStatusHistory(order.statusHistory || []);
      for (let i = 1; i < history.length; i++) {
        const key = `${history[i - 1].status}|${history[i].status}`;
        flow.set(key, (flow.get(key) || 0) + 1);
      }
    });
    statusFlow.splice(0, statusFlow.length, ...[...flow.entries()]
      .map(([key, count]) => { const [from, to] = key.split('|'); return { from, to, count }; })
      .sort((a, b) => b.count - a.count));

    // Compute customer retention
    const totalCustomers = customerOrders.length;
    const repeatCustomers = customerOrders.filter(c => c.orderCount > 1).length;
    const newCustomers = customerOrders.filter(c => c.orderCount === 1).length;
    const repeatRate = totalCustomers > 0 ? Math.round((repeatCustomers / totalCustomers) * 100) : 0;
    const avgOrdersPerCustomer = totalCustomers > 0 ? Math.round((customerOrders.reduce((s, c) => s + c.orderCount, 0) / totalCustomers) * 10) / 10 : 0;

    // Day-of-week labels
    const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayOfWeekData = dayLabels.map((label, i) => {
      const entry = dayOfWeek.find(d => d._id === i + 1);
      return { day: label, orders: entry?.orders || 0, revenue: entry?.revenue || 0, netRevenue: entry?.netRevenue || 0 };
    });

    // Vendor processing time uses the shared Pending -> Confirmed -> Delivered
    // timing rules. Legacy orders missing Confirmed are excluded from
    // Confirmed-based metrics and surfaced through sample counts instead.
    const vendorTimingMap = new Map();
    for (const order of lifecycleRows) {
      const vendor = order.vendor || 'Unknown';
      if (!vendorTimingMap.has(vendor)) vendorTimingMap.set(vendor, []);
      vendorTimingMap.get(vendor).push(computeOrderTimings(order));
    }

    const vendorProcessingTime = [...vendorTimingMap.entries()].map(([vendor, list]) => {
      const summary = summarizeTimings(list);
      const avg = (span) => span.averageHours == null ? null : Math.round(span.averageHours * 100) / 100;
      const avgPendingToConfirmedHours = avg(summary.pendingToConfirmed);
      const avgConfirmedToDeliveredHours = avg(summary.confirmedToDelivered);
      const avgPendingToDeliveredHours = avg(summary.pendingToDelivered);
      return {
        vendor,
        // Legacy keys kept for clients still reading them.
        avgProcessingHours: avgPendingToConfirmedHours,
        avgFulfillmentHours: avgPendingToDeliveredHours,
        avgPendingToConfirmedHours,
        avgConfirmedToDeliveredHours,
        avgPendingToDeliveredHours,
        ordersWithProcessingData: summary.pendingToConfirmed.sampleSize,
        ordersWithConfirmedToDeliveredData: summary.confirmedToDelivered.sampleSize,
        ordersWithFulfillmentData: summary.pendingToDelivered.sampleSize,
        estimatedSamples: {
          pendingToConfirmed: summary.pendingToConfirmed.estimatedSampleSize,
          confirmedToDelivered: summary.confirmedToDelivered.estimatedSampleSize,
          pendingToDelivered: summary.pendingToDelivered.estimatedSampleSize
        },
        ordersMissingConfirmed: list.filter(item => item.deliveredAt && !item.hasConfirmed).length
      };
    }).filter(v => v.avgPendingToConfirmedHours !== null || v.avgConfirmedToDeliveredHours !== null || v.avgPendingToDeliveredHours !== null);

    const bestVendors = [...vendorProcessingTime]
      .filter(v => v.avgPendingToConfirmedHours !== null)
      .sort((a, b) => a.avgPendingToConfirmedHours - b.avgPendingToConfirmedHours)
      .slice(0, 5);

    const worstVendors = [...vendorProcessingTime]
      .filter(v => v.avgPendingToConfirmedHours !== null)
      .sort((a, b) => b.avgPendingToConfirmedHours - a.avgPendingToConfirmedHours)
      .slice(0, 5);

    const bestConfirmedToDelivered = [...vendorProcessingTime]
      .filter(v => v.avgConfirmedToDeliveredHours !== null)
      .sort((a, b) => a.avgConfirmedToDeliveredHours - b.avgConfirmedToDeliveredHours)
      .slice(0, 5);

    const worstConfirmedToDelivered = [...vendorProcessingTime]
      .filter(v => v.avgConfirmedToDeliveredHours !== null)
      .sort((a, b) => b.avgConfirmedToDeliveredHours - a.avgConfirmedToDeliveredHours)
      .slice(0, 5);

    const bestFulfillment = [...vendorProcessingTime]
      .filter(v => v.avgFulfillmentHours !== null)
      .sort((a, b) => a.avgFulfillmentHours - b.avgFulfillmentHours)
      .slice(0, 5);

    const worstFulfillment = [...vendorProcessingTime]
      .filter(v => v.avgFulfillmentHours !== null)
      .sort((a, b) => b.avgFulfillmentHours - a.avgFulfillmentHours)
      .slice(0, 5);

    const allTimings = lifecycleRows.map(order => computeOrderTimings(order));
    const globalTiming = summarizeTimings(allTimings);
    const deliveredTimings = allTimings.filter(item => item.deliveredAt);

    // Monthly comparison with % change
    const cm = currentMonth[0] || { orderCount: 0, revenue: 0, deliveredCount: 0, returnedCount: 0, uniqueCustomers: 0 };
    const lm = lastMonth[0] || { orderCount: 0, revenue: 0, deliveredCount: 0, returnedCount: 0, uniqueCustomers: 0 };
    const pctChange = (curr, prev) => prev > 0 ? Math.round(((curr - prev) / prev) * 100) : curr > 0 ? 100 : 0;

    // Format processing time distribution from Pending -> Delivered lifecycle spans.
    const processingTimeBuckets = [
      { label: '< 1h', min: 0, max: 1 },
      { label: '1-6h', min: 1, max: 6 },
      { label: '6-24h', min: 6, max: 24 },
      { label: '1-3d', min: 24, max: 72 },
      { label: '3-7d', min: 72, max: 168 },
      { label: '7d+', min: 168, max: 720 }
    ];
    const processingTimeDist = processingTimeBuckets.map(bucket => ({
      label: bucket.label,
      count: allTimings.filter(item => item.pendingToDelivered &&
        item.pendingToDelivered.hours >= bucket.min &&
        (bucket.max === 720 ? item.pendingToDelivered.hours <= bucket.max : item.pendingToDelivered.hours < bucket.max)).length
    }));

    // Format hourly pattern
    const hourlyData = Array.from({ length: 24 }, (_, i) => {
      const entry = hourlyPattern.find(h => h._id === i);
      return { hour: i, label: `${String(i).padStart(2, '0')}:00`, orders: entry?.orders || 0, revenue: entry?.revenue || 0, netRevenue: entry?.netRevenue || 0 };
    });

    // Format vendor growth trend — bucket raw rows into BS months
    const vendorGrowth = {};
    vendorGrowthTrend.forEach(o => {
      if (o.year && o.month && !o.createdAt) {
        const key = `${o.vendor || 'Unknown'}|${o.year}|${o.month}`;
        vendorGrowth[key] = { vendor: o.vendor || 'Unknown', year: o.year, month: o.month, orders: o.orders || 0, revenue: o.revenue || 0, netRevenue: o.netRevenue || 0 };
        return;
      }
      const { y, m } = bsKeyOf(o.createdAt);
      const key = `${o.vendor || 'Unknown'}|${y}|${m}`;
      if (!vendorGrowth[key]) vendorGrowth[key] = { vendor: o.vendor || 'Unknown', year: y, month: m, orders: 0, revenue: 0, netRevenue: 0 };
      const b = vendorGrowth[key];
      b.orders += 1; b.revenue += o.totalAmount || 0;
      if (o.orderStatus === 'Delivered') b.netRevenue += o.totalAmount || 0;
    });
    const vendorGrowthByName = {};
    Object.values(vendorGrowth).forEach(entry => {
      if (!vendorGrowthByName[entry.vendor]) vendorGrowthByName[entry.vendor] = [];
      vendorGrowthByName[entry.vendor].push(entry);
    });
    Object.values(vendorGrowthByName).forEach(arr => arr.sort((a, b) => a.year - b.year || a.month - b.month));
    const topVendorNames = Object.entries(vendorGrowthByName)
      .map(([vendor, months]) => ({ vendor, total: months.reduce((s, m) => s + m.orders, 0) }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5)
      .map(v => v.vendor);
    const vendorGrowthData = topVendorNames.map(vendor => ({
      vendor,
      months: vendorGrowthByName[vendor] || []
    }));

    // Customer LTV
    const customerLTV = customerOrders
      .sort((a, b) => b.totalSpent - a.totalSpent)
      .slice(0, 20)
      .map(c => ({ customer: c._id, orderCount: c.orderCount, totalSpent: Math.round(c.totalSpent) }));

    // Return rate vs processing time scatter data
    const scatterData = vendorPerformance.map(v => {
      const pt = vendorProcessingTime.find(p => p.vendor === v.vendor);
      return {
        vendor: v.vendor,
        returnRate: v.returnRate,
        avgProcessingHours: pt?.avgPendingToConfirmedHours ?? null,
        avgConfirmedToDeliveredHours: pt?.avgConfirmedToDeliveredHours ?? null,
        avgFulfillmentHours: pt?.avgPendingToDeliveredHours ?? null,
        totalOrders: v.totalOrders,
        totalRevenue: v.totalRevenue,
        deliveredRevenue: v.deliveredRevenue || 0
      };
    }).filter(d => d.avgProcessingHours !== null);

    const analyticsPayload = {
      revenueTrend,
      vendorPerformance,
      customerRetention: { totalCustomers, repeatCustomers, newCustomers, repeatRate, avgOrdersPerCustomer },
      ordersAtRisk,
      returnAnalysis,
      monthlyComparison: {
        current: cm,
        last: lm,
        changes: {
          orders: pctChange(cm.orderCount, lm.orderCount),
          revenue: pctChange(cm.revenue, lm.revenue),
          delivered: pctChange(cm.deliveredCount, lm.deliveredCount),
          returns: pctChange(cm.returnedCount, lm.returnedCount)
        }
      },
      dayOfWeek: dayOfWeekData,
      paymentMethods,
      vendorProcessingTime: {
        bestProcessing: bestVendors,
        worstProcessing: worstVendors,
        bestConfirmedToDelivered,
        worstConfirmedToDelivered,
        bestFulfillment,
        worstFulfillment
      },
      orderTiming: {
        averages: {
          pendingToConfirmed: { ...globalTiming.pendingToConfirmed },
          confirmedToProcessing: { ...globalTiming.confirmedToProcessing },
          processingToDelivered: { ...globalTiming.processingToDelivered },
          confirmedToDelivered: { ...globalTiming.confirmedToDelivered },
          pendingToDelivered: { ...globalTiming.pendingToDelivered }
        },
        coverage: {
          totalOrders: lifecycleRows.length,
          ordersWithConfirmed: allTimings.filter(item => item.hasConfirmed).length,
          ordersWithProcessing: allTimings.filter(item => item.hasProcessing).length,
          deliveredOrders: deliveredTimings.length,
          deliveredMissingConfirmed: deliveredTimings.filter(item => !item.hasConfirmed).length,
          deliveredMissingProcessing: deliveredTimings.filter(item => !item.hasProcessing).length
        }
      },
      processingTimeDistribution: processingTimeDist,
      hourlyPattern: hourlyData,
      vendorGrowthTrend: vendorGrowthData,
      statusFlow,
      deliveryZones,
      customerLTV,
      returnVsProcessing: scatterData
    };
    cacheSet(analyticsCache, analyticsKey, analyticsPayload);
    res.json(analyticsPayload);
  } catch (error) {
    console.error('Get Nepalcan analytics error:', error);
    res.status(500).json({ message: 'Failed to fetch analytics data', error: error.message });
  }
};

// Monthly aggregates use the date of each business event:
// placed/gross -> createdAt, delivered/net -> deliveredAt, returns -> returnedAt.
exports.getMonthlyData = async (req, res) => {
  try {
    const monthlyKey = queryCacheKey(req);
    const cachedMonthly = cacheGet(monthlyCache, monthlyKey, cacheBypass(req));
    if (cachedMonthly) return res.json(cachedMonthly);
    const rows = await NepalcanOrder.find({})
      .select('createdAt confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt statusHistory trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at totalAmount orderStatus vendor customer paymentMethod').lean();
    const map = new Map();
    const get = (y, m) => {
      const k = `${y}-${m}`;
      if (!map.has(k)) map.set(k, { year: y, month: m, totalOrders: 0, totalRevenue: 0,
        deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0, returnedRevenue: 0,
        cancelledOrders: 0, cancelledRevenue: 0, pendingOrders: 0, holdOrders: 0, confirmedOrders: 0, processingOrders: 0, shippedOrders: 0,
        confirmedEventOrders: 0, processingEventOrders: 0, shippedEventOrders: 0,
        monthEndPendingOrders: 0, monthEndHoldOrders: 0, monthEndConfirmedOrders: 0, monthEndProcessingOrders: 0, monthEndShippedOrders: 0,
        monthEndDeliveredOrders: 0, monthEndReturnedOrders: 0, monthEndCancelledOrders: 0, monthEndUnknownOrders: 0,
        createdDeliveredOrders: 0, createdReturnedOrders: 0, createdCancelledOrders: 0,
        vendors: new Set(), customers: new Set(), payMethods: new Set() });
      return map.get(k);
    };
    const audit = { deliveredMissingDate: 0, returnedMissingDate: 0, estimatedDeliveryDates: 0, exactDeliveryDates: 0 };
    for (const o of rows) {
      const amt = o.totalAmount || 0;
      const dates = lifecycleFields(o);
      if (o.createdAt) {
        const { y, m } = bsKeyOf(o.createdAt);
        const b = get(y, m);
        b.totalOrders += 1;
        // Cancelled orders are not booked revenue. Their value is shown separately.
        if (o.orderStatus !== 'Cancelled') b.totalRevenue += amt;
        if (o.orderStatus === 'Pending') b.pendingOrders += 1;
        else if (o.orderStatus === 'Hold') b.holdOrders += 1;
        else if (o.orderStatus === 'Confirmed') b.confirmedOrders += 1;
        else if (o.orderStatus === 'Processing') b.processingOrders += 1;
        else if (o.orderStatus === 'Shipped') b.shippedOrders += 1;
        else if (o.orderStatus === 'Delivered') b.createdDeliveredOrders += 1;
        else if (o.orderStatus === 'Returned') b.createdReturnedOrders += 1;
        else if (o.orderStatus === 'Cancelled') b.createdCancelledOrders += 1;
        const monthEndStatus = statusAt(o, bsMonthBounds(y, m - 1).end)?.status;
        const monthEndField = {
          Pending: 'monthEndPendingOrders',
          Hold: 'monthEndHoldOrders',
          Confirmed: 'monthEndConfirmedOrders',
          Processing: 'monthEndProcessingOrders',
          Shipped: 'monthEndShippedOrders',
          Delivered: 'monthEndDeliveredOrders',
          Returned: 'monthEndReturnedOrders',
          Cancelled: 'monthEndCancelledOrders'
        }[monthEndStatus] || 'monthEndUnknownOrders';
        b[monthEndField] += 1;
        if (o.vendor) b.vendors.add(o.vendor);
        if (o.customer) b.customers.add(o.customer);
        b.payMethods.add(o.paymentMethod || 'Unknown');
      }
      if (dates.confirmedAt) {
        const { y, m } = bsKeyOf(dates.confirmedAt);
        get(y, m).confirmedEventOrders += 1;
      }
      if (dates.processingAt) {
        const { y, m } = bsKeyOf(dates.processingAt);
        get(y, m).processingEventOrders += 1;
      }
      if (dates.shippedAt) {
        const { y, m } = bsKeyOf(dates.shippedAt);
        get(y, m).shippedEventOrders += 1;
      }
      if (o.orderStatus === 'Delivered' && !dates.deliveredAt) audit.deliveredMissingDate += 1;
      if (dates.deliveredAt) {
        const { y, m } = bsKeyOf(dates.deliveredAt);
        const b = get(y, m);
        b.deliveredOrders += 1;
        if (o.orderStatus === 'Delivered') b.deliveredRevenue += amt;
        if (dates.dateQuality.delivered.accuracy === 'exact') audit.exactDeliveryDates += 1;
        else audit.estimatedDeliveryDates += 1;
      }
      if (o.orderStatus === 'Returned') {
        if (!dates.returnedAt) audit.returnedMissingDate += 1;
        else {
          const { y, m } = bsKeyOf(dates.returnedAt);
          const b = get(y, m);
          b.returnedOrders += 1;
          b.returnedRevenue += amt;
        }
      }
      if (o.orderStatus === 'Cancelled' && dates.cancelledAt) {
        const { y, m } = bsKeyOf(dates.cancelledAt);
        const b = get(y, m);
        b.cancelledOrders += 1;
        b.cancelledRevenue += amt;
      }
    }
    const monthlyData = [...map.values()]
      .sort((a, b) => b.year - a.year || b.month - a.month)
      .map(b => {
        const activeOrders = b.totalOrders - b.createdCancelledOrders;
        return { year: b.year, month: b.month, totalOrders: b.totalOrders,
          totalRevenue: Math.round(b.totalRevenue * 100) / 100,
          avgOrderValue: activeOrders ? Math.round(b.totalRevenue / activeOrders) : 0,
          deliveredOrders: b.deliveredOrders, deliveredRevenue: Math.round(b.deliveredRevenue * 100) / 100,
          returnedOrders: b.returnedOrders, returnedRevenue: Math.round(b.returnedRevenue * 100) / 100,
          cancelledOrders: b.cancelledOrders, cancelledRevenue: Math.round(b.cancelledRevenue * 100) / 100,
          pendingOrders: b.pendingOrders, holdOrders: b.holdOrders, confirmedOrders: b.confirmedOrders, processingOrders: b.processingOrders, shippedOrders: b.shippedOrders,
          confirmedEventOrders: b.confirmedEventOrders, processingEventOrders: b.processingEventOrders, shippedEventOrders: b.shippedEventOrders,
          monthEndPendingOrders: b.monthEndPendingOrders, monthEndHoldOrders: b.monthEndHoldOrders, monthEndConfirmedOrders: b.monthEndConfirmedOrders,
          monthEndProcessingOrders: b.monthEndProcessingOrders, monthEndShippedOrders: b.monthEndShippedOrders,
          monthEndDeliveredOrders: b.monthEndDeliveredOrders, monthEndReturnedOrders: b.monthEndReturnedOrders,
          monthEndCancelledOrders: b.monthEndCancelledOrders, monthEndUnknownOrders: b.monthEndUnknownOrders,
          createdDeliveredOrders: b.createdDeliveredOrders, createdReturnedOrders: b.createdReturnedOrders,
          createdCancelledOrders: b.createdCancelledOrders,
          uniqueVendors: b.vendors.size, uniqueCustomers: b.customers.size,
          returnRate: b.totalOrders ? Math.round((b.returnedOrders / b.totalOrders) * 1000) / 10 : 0,
          deliveryRate: b.totalOrders ? Math.round((b.deliveredOrders / b.totalOrders) * 1000) / 10 : 0 };
      });

    const monthlyPayload = { months: monthlyData, dateAudit: audit };
    cacheSet(monthlyCache, monthlyKey, monthlyPayload);
    res.json(monthlyPayload);
  } catch (error) {
    console.error('Get monthly data error:', error);
    res.status(500).json({ message: 'Failed to fetch monthly data', error: error.message });
  }
};

const ORDER_STATUSES = ['Pending', 'Hold', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned'];

// Daily event report. Placed orders and gross use createdAt; delivered/net and
// returns use their lifecycle timestamps so month/day boundaries stay correct.
exports.getDailySalesData = async (req, res) => {
  try {
    let { startDate, endDate, vendor } = req.query;
    const end = endDate ? parseQueryDate(endDate, true) : nptDayEnd(toNptDateStr(new Date()));
    if (endDate && !end) {
      return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
    }
    let start = startDate ? parseQueryDate(startDate)
      : new Date(end.getTime() - 29 * 86400000);
    if (startDate && !start) {
      return res.status(400).json({ message: 'startDate and endDate must be valid dates' });
    }
    if (start > end) {
      return res.status(400).json({ message: 'startDate cannot be after endDate' });
    }
    // ponytail: clamp to 92 days, bigger ranges use /monthly
    if ((end - start) / 86400000 > 92) start = new Date(end.getTime() - 91 * 86400000);

    const dailyKey = queryCacheKey(req);
    const cachedDaily = cacheGet(dailyCache, dailyKey, cacheBypass(req));
    if (cachedDaily) return res.json(cachedDaily);

    const range = { $gte: start, $lte: end };
    const query = { $or: [
      { createdAt: range }, { confirmedAt: range }, { deliveredAt: range }, { returnedAt: range }, { cancelledAt: range },
      { statusHistory: { $elemMatch: { status: { $in: ['Confirmed', 'Delivered', 'Returned', 'Cancelled'] }, timestamp: range } } }
    ] };
    if (vendor) query.vendor = new RegExp(`^${vendor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const rows = await NepalcanOrder.find(query)
      .select('createdAt confirmedAt deliveredAt returnedAt cancelledAt statusHistory trackingData rawData.createdAt rawData.updatedAt rawData.updated_at totalAmount orderStatus vendor customer').lean();
    const dayMap = new Map();
    const vendorMap = new Map();
    const hourlyMap = new Map();
    const getDay = (key) => {
      if (!dayMap.has(key)) dayMap.set(key, { orders: 0, revenue: 0, confirmedOrders: 0, confirmedEventOrders: 0,
        deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0, returnedRevenue: 0,
        cancelledOrders: 0, cancelledRevenue: 0, shippedOrders: 0, pendingOrders: 0, holdOrders: 0,
        processingOrders: 0, customers: new Set() });
      return dayMap.get(key);
    };
    const inRange = (date) => date && new Date(date) >= start && new Date(date) <= end;
    let fallbackCount = 0;
    const dateAudit = { deliveredMissingDate: 0, estimatedDeliveryDates: 0, exactDeliveryDates: 0 };
    for (const o of rows) {
      const amount = o.totalAmount || 0;
      const dates = lifecycleFields(o);
      if (inRange(o.createdAt)) {
        const key = toNptDateStr(new Date(o.createdAt));
        const d = getDay(key);
        if (o.orderStatus !== 'Cancelled') {
          d.orders += 1; d.revenue += amount; d.customers.add(o.customer || 'Unknown');
          if (o.orderStatus === 'Pending') d.pendingOrders += 1;
          else if (o.orderStatus === 'Hold') d.holdOrders += 1;
          else if (o.orderStatus === 'Confirmed') d.confirmedOrders += 1;
          else if (o.orderStatus === 'Processing') d.processingOrders += 1;
          else if (o.orderStatus === 'Shipped') d.shippedOrders += 1;
          const name = o.vendor || 'Unknown';
          if (!vendorMap.has(name)) vendorMap.set(name, { vendor: name, orders: 0, revenue: 0, deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0 });
          const v = vendorMap.get(name); v.orders += 1; v.revenue += amount;
          const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: NPT, hour: '2-digit', hourCycle: 'h23' }).format(new Date(o.createdAt)));
          if (!hourlyMap.has(hour)) hourlyMap.set(hour, { orders: 0, revenue: 0 });
          hourlyMap.get(hour).orders += 1; hourlyMap.get(hour).revenue += amount;
        }
        if (!o.rawData?.createdAt) fallbackCount += 1;
      }
      if (dates.confirmedAt && inRange(dates.confirmedAt)) {
        const d = getDay(toNptDateStr(dates.confirmedAt)); d.confirmedEventOrders += 1;
      }
      if (o.orderStatus === 'Delivered' && !dates.deliveredAt) dateAudit.deliveredMissingDate += 1;
      if (dates.deliveredAt && inRange(dates.deliveredAt)) {
        const d = getDay(toNptDateStr(dates.deliveredAt)); d.deliveredOrders += 1;
        if (o.orderStatus === 'Delivered') d.deliveredRevenue += amount;
        const name = o.vendor || 'Unknown';
        if (!vendorMap.has(name)) vendorMap.set(name, { vendor: name, orders: 0, revenue: 0, deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0 });
        const v = vendorMap.get(name);
        v.deliveredOrders += 1;
        if (o.orderStatus === 'Delivered') v.deliveredRevenue += amount;
        if (dates.dateQuality.delivered.accuracy === 'exact') dateAudit.exactDeliveryDates += 1;
        else dateAudit.estimatedDeliveryDates += 1;
      }
      if (o.orderStatus === 'Returned' && inRange(dates.returnedAt)) {
        const d = getDay(toNptDateStr(dates.returnedAt)); d.returnedOrders += 1; d.returnedRevenue += amount;
        const name = o.vendor || 'Unknown';
        if (!vendorMap.has(name)) vendorMap.set(name, { vendor: name, orders: 0, revenue: 0, deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0 });
        vendorMap.get(name).returnedOrders += 1;
      }
      if (o.orderStatus === 'Cancelled' && inRange(dates.cancelledAt)) {
        const d = getDay(toNptDateStr(dates.cancelledAt)); d.cancelledOrders += 1; d.cancelledRevenue += amount;
      }
    }

    const days = [];
    for (let t = new Date(start); t <= end; t = new Date(t.getTime() + 86400000)) {
      const key = toNptDateStr(t);
      if (days.length && days[days.length - 1].date === key) continue;
      const d = dayMap.get(key) || {};
      const orders = d.orders || 0;
      days.push({
        date: key,
        orders,
        revenue: d.revenue || 0,
        avgOrderValue: orders ? Math.round((d.revenue || 0) / orders) : 0,
        confirmedOrders: d.confirmedOrders || 0,
        confirmedEventOrders: d.confirmedEventOrders || 0,
        deliveredOrders: d.deliveredOrders || 0,
        deliveredRevenue: d.deliveredRevenue || 0,
        returnedOrders: d.returnedOrders || 0,
        cancelledOrders: d.cancelledOrders || 0,
        cancelledRevenue: d.cancelledRevenue || 0,
        shippedOrders: d.shippedOrders || 0,
        pendingOrders: d.pendingOrders || 0,
        holdOrders: d.holdOrders || 0,
        processingOrders: d.processingOrders || 0,
        uniqueCustomers: d.customers ? d.customers.size : 0,
      });
    }
    const hourly = Array.from({ length: 24 }, (_, h) => ({
      hour: h, orders: hourlyMap.get(h)?.orders || 0, revenue: hourlyMap.get(h)?.revenue || 0,
    }));
    const summary = days.reduce((s, d) => ({
      orders: s.orders + d.orders, revenue: s.revenue + d.revenue,
      confirmedOrders: s.confirmedOrders + d.confirmedOrders,
      confirmedEventOrders: s.confirmedEventOrders + d.confirmedEventOrders,
      deliveredOrders: s.deliveredOrders + d.deliveredOrders,
      deliveredRevenue: s.deliveredRevenue + d.deliveredRevenue,
      returnedOrders: s.returnedOrders + d.returnedOrders,
      cancelledOrders: s.cancelledOrders + d.cancelledOrders,
      cancelledRevenue: s.cancelledRevenue + d.cancelledRevenue,
    }), { orders: 0, revenue: 0, confirmedOrders: 0, confirmedEventOrders: 0, deliveredOrders: 0, deliveredRevenue: 0, returnedOrders: 0, cancelledOrders: 0, cancelledRevenue: 0 });

    const topVendors = [...vendorMap.values()]
      .sort((a, b) => b.orders - a.orders || b.deliveredOrders - a.deliveredOrders || b.revenue - a.revenue)
      .slice(0, 10)
      .map(v => ({ ...v, avgAmount: v.orders ? Math.round(v.revenue / v.orders) : 0 }));
    const dailyPayload = { days, hourly, topVendors, summary, fallbackCount, dateAudit,
      range: { startDate: toNptDateStr(start), endDate: toNptDateStr(end) } };
    cacheSet(dailyCache, dailyKey, dailyPayload);
    res.json(dailyPayload);
  } catch (error) {
    console.error('Get daily sales error:', error);
    res.status(500).json({ message: 'Failed to fetch daily sales', error: error.message });
  }
};

// Update a Nepalcan order manually. orderId is locked; statusHistory is preserved,
// a status change appends a new entry instead.
exports.updateNepalcanOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body;

    const order = await NepalcanOrder.findById(id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const setFields = {};
    const allowed = ['orderStatus', 'paymentStatus', 'paymentMethod', 'customer', 'vendor', 'source', 'totalAmount', 'shippingAmount', 'createdAt'];

    for (const field of allowed) {
      if (body[field] !== undefined) {
        if (field === 'orderStatus' && !ORDER_STATUSES.includes(body[field])) {
          return res.status(400).json({ message: `Invalid orderStatus: ${body[field]}` });
        }
        if ((field === 'totalAmount' || field === 'shippingAmount') && (isNaN(body[field]) || Number(body[field]) < 0)) {
          return res.status(400).json({ message: `Invalid ${field}` });
        }
        setFields[field] = field === 'totalAmount' || field === 'shippingAmount' ? Number(body[field]) : body[field];
      }
    }

    if (body.orderStatus && body.orderStatus !== order.orderStatus) {
      setFields.statusHistory = mergeStatusHistory(order.statusHistory || [], [{
        status: body.orderStatus,
        timestamp: new Date(),
        source: 'manual',
        accuracy: 'exact'
      }]);
      const lifecycle = lifecycleFields({ ...order.toObject(), statusHistory: setFields.statusHistory });
      for (const field of ['confirmedAt', 'processingAt', 'shippedAt', 'deliveredAt', 'cancelledAt', 'returnedAt']) {
        if (lifecycle[field]) setFields[field] = lifecycle[field];
      }
    }

    const now = new Date();
    const priceChanges = [];
    if (body.totalAmount !== undefined && Number(body.totalAmount) !== Number(order.totalAmount)) {
      priceChanges.push({ field: 'totalAmount', oldValue: order.totalAmount, newValue: Number(body.totalAmount), source: 'manual', timestamp: now });
    }
    if (body.shippingAmount !== undefined && Number(body.shippingAmount) !== Number(order.shippingAmount)) {
      priceChanges.push({ field: 'shippingAmount', oldValue: order.shippingAmount, newValue: Number(body.shippingAmount), source: 'manual', timestamp: now });
    }
    if (priceChanges.length > 0) {
      setFields.priceHistory = [...(order.priceHistory || []), ...priceChanges];
    }

    if (Object.keys(setFields).length === 0) {
      return res.status(400).json({ message: 'No editable fields provided' });
    }

    setFields.processingDurationHours = computeProcessingDuration(
      setFields.statusHistory || order.statusHistory || []
    );

    const updated = await NepalcanOrder.findByIdAndUpdate(id, { $set: setFields }, { new: true, runValidators: true });

    // Keep the whole-dataset running totals in sync with this manual edit.
    try {
      await applyOrderChange(order.toObject(), updated.toObject());
    } catch (statsError) {
      console.error('[Order Update] Stats update failed:', statsError.message);
    }
    invalidateNepalcanStatsCache();

    // Auto-recalculate Lead revenue when order becomes Delivered or amount changes on Delivered order
    if (updated.vendor_lead_id && (
        (body.orderStatus === 'Delivered' && order.orderStatus !== 'Delivered') ||  // status changed TO Delivered
        (order.orderStatus === 'Delivered' && (body.totalAmount !== undefined || body.shippingAmount !== undefined)) // amount changed on Delivered
      )) {
      try {
        const agg = await NepalcanOrder.aggregate([
          { $match: { orderStatus: 'Delivered', vendor_lead_id: updated.vendor_lead_id } },
          { $group: { _id: null, total: { $sum: '$totalAmount' }, count: { $sum: 1 }, lastOrder: { $max: statusDateExpression('Delivered') } } }
        ]);
        const data = agg[0] || { total: 0, count: 0, lastOrder: null };
        const lead = await Lead.findById(updated.vendor_lead_id);
        if (lead) {
          lead.total_revenue = data.total;
          lead.delivered_order_count = data.count;
          lead.last_order_date = data.lastOrder;
          lead.active_seller = data.count > 0;
          lead.lead_status = 'Active Seller';
          lead.last_nepalcan_status = 'Active Seller';
          if (!lead.converted_at) lead.converted_at = new Date();
          await lead.save();
          console.log(`[Order Update] Auto-recalculated revenue for lead ${updated.vendor_lead_id}: ${data.total}`);
        }
      } catch (err) {
        console.error('[Order Update] Revenue recalc failed:', err.message);
      }
    }

    // ponytail: normalize return variants — 5 true returns flag finance, initiated/declined heal to Delivered
    try {
      const { normalizeReturnStatus } = require('../services/nepalcanOrderSyncService');
      const Finance = require('../models/Finance');
      const normNew = body.orderStatus ? normalizeReturnStatus(body.orderStatus, body.orderStatus) : null;
      if (normNew === 'Returned' && order.orderStatus !== 'Returned') {
        await Finance.updateOne(
          { order_id: updated.orderId },
          { $set: { is_returned: true, returned_at: new Date(), return_note: 'Order marked Returned (manual update)' } }
        );
      } else if (normNew && normNew !== 'Returned' && order.orderStatus === 'Returned') {
        await Finance.updateOne(
          { order_id: updated.orderId },
          { $set: { is_returned: false }, $unset: { returned_at: '', return_note: '' } }
        );
      }
    } catch (flagErr) {
      console.error('[Order Update] Finance return flag failed:', flagErr.message);
    }

    res.json({ status: 'success', data: updated });
  } catch (error) {
    console.error('Update Nepalcan order error:', error);
    res.status(500).json({ message: 'Failed to update order', error: error.message });
  }
};

// POST /nepalcan/recalculate-revenue — bulk recalculate all vendor revenues from Delivered orders
exports.recalculateRevenue = async (req, res) => {
  try {
    const deliveredOrdersAgg = await NepalcanOrder.aggregate([
      { $match: { orderStatus: 'Delivered', vendor_lead_id: { $ne: null } } },
      { $group: {
        _id: '$vendor_lead_id',
        deliveredCount: { $sum: 1 },
        totalAmount: { $sum: '$totalAmount' },
        lastOrderDate: { $max: statusDateExpression('Delivered') }
      }}
    ]);

    if (deliveredOrdersAgg.length === 0) {
      return res.json({ status: 'success', message: 'No delivered orders with vendor_lead_id', updated: 0 });
    }

    const ops = deliveredOrdersAgg.map(v => ({
      updateOne: {
        filter: { _id: v._id },
        update: {
          $set: {
            total_revenue: v.totalAmount,
            delivered_order_count: v.deliveredCount,
            last_order_date: v.lastOrderDate,
            active_seller: v.deliveredCount > 0,
            lead_status: 'Active Seller',
            last_nepalcan_status: 'Active Seller'
          },
          $setOnInsert: { converted_at: new Date() }
        }
      }
    }));

    const result = await Lead.bulkWrite(ops, { ordered: false });
    const updatedIds = deliveredOrdersAgg.map(v => v._id);

    res.json({
      status: 'success',
      message: `Recalculated revenue for ${result.modifiedCount} vendors`,
      updated: result.modifiedCount,
      vendors: updatedIds
    });
  } catch (err) {
    console.error('[Recalc Revenue] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};

exports.syncExternalLogistics = async (req, res) => {
  try {
    const { syncProcessingOrdersFromPortal, syncOrderFromPortal } = require('../services/ncmPortalService');
    const { orderId } = req.body || {};

    if (orderId) {
      const order = await NepalcanOrder.findOne({ orderId }).select('_id orderId orderStatus ncmOrderId nclOrderId isRTV totalAmount customer originBranch originBranchName destinationBranch destinationBranchName ncmOriginBranch ncmDestinationBranch');
      if (!order) return res.status(404).json({ status: 'fail', message: 'Order not found' });
      if (order.orderStatus === 'Delivered') {
        return res.status(400).json({ status: 'fail', message: 'Delivered orders are not synced from NCM portal' });
      }
      if (!['Confirmed', 'Processing'].includes(order.orderStatus)) {
        return res.status(400).json({ status: 'fail', message: 'Only Confirmed or Processing orders are synced from NCM portal' });
      }
      if (!order.ncmOrderId && !order.nclOrderId) {
        return res.status(400).json({ status: 'fail', message: 'Order has no external logistics ID' });
      }
      const result = await syncOrderFromPortal(order);
      invalidateNepalcanStatsCache();
      return res.json({ status: 'success', data: result });
    }

    const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 50, 1), 200);
    const delayMs = Math.min(Math.max(parseInt(req.body?.delayMs, 10) || 500, 0), 5000);
    const result = await syncProcessingOrdersFromPortal({ limit, delayMs });
    invalidateNepalcanStatsCache();
    res.json({ status: 'success', data: result });
  } catch (err) {
    console.error('[NCM Portal Sync] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};

exports.getFollowUpOperations = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const skip = (page - 1) * limit;
    const tab = ['orders', 'returning', 'weight', 'price'].includes(req.query.tab) ? req.query.tab : 'orders';
    const issueStatus = ['active', 'solved', 'over2kg'].includes(req.query.issueStatus) ? req.query.issueStatus : 'active';

    const returningBase = {
      $or: [
        { isRTV: true },
        { 'rawData.isRTV': true },
        { 'detailData.isRTV': true },
        { orderStatus: { $in: ['Returning', 'Return Processing', 'Return Delivered'] } }
      ]
    };
    const ordersBase = {
      orderStatus: 'Processing',
      $nor: [
        { isRTV: true },
        { 'rawData.isRTV': true },
        { 'detailData.isRTV': true },
        { orderStatus: { $in: ['Returning', 'Return Processing', 'Return Delivered'] } }
      ]
    };
    const weightOver2kgBase = {
      weightMismatch: true,
      weightIssueResolved: { $ne: true },
      $or: [{ ourWeightKg: { $gt: 2 } }, { ncmWeightKg: { $gt: 2 } }]
    };
    const weightBase = issueStatus === 'solved'
      ? { weightMismatch: true, weightIssueResolved: true }
      : issueStatus === 'over2kg'
        ? weightOver2kgBase
        : { weightMismatch: true, weightIssueResolved: { $ne: true } };
    const priceBase = issueStatus === 'solved'
      ? { 'ncmPriceChangeLogs.0': { $exists: true }, priceIssueResolved: true }
      : { 'ncmPriceChangeLogs.0': { $exists: true }, priceIssueResolved: { $ne: true } };

    let baseFilter;
    if (tab === 'returning') baseFilter = returningBase;
    else if (tab === 'weight') baseFilter = weightBase;
    else if (tab === 'price') baseFilter = priceBase;
    else baseFilter = ordersBase;

    const filter = { ...baseFilter };
    if (req.query.showDismissed !== 'true') filter.followUpDismissed = { $ne: true };
    if (req.query.mismatchOnly === 'true') filter.ncmRouteMismatch = true;
    if (req.query.cityCategory) filter.cityCategory = req.query.cityCategory;
    if (req.query.orderStatus && String(req.query.orderStatus).trim()) {
      const allowed = ['Pending', 'Hold', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered'];
      const wanted = String(req.query.orderStatus).trim();
      if (allowed.includes(wanted)) filter.orderStatus = wanted;
    }
    if (req.query.ncmPortalStatus && String(req.query.ncmPortalStatus).trim()) {
      filter.ncmPortalStatus = String(req.query.ncmPortalStatus).trim();
    }
    if (req.query.vendor && String(req.query.vendor).trim()) {
      const v = String(req.query.vendor).trim();
      filter.$and = [...(filter.$and || []), { $or: [{ vendor: v }, { customer: v }] }];
    }
    if (req.query.search && String(req.query.search).trim()) {
      const rx = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = [...(filter.$and || []), {
        $or: [
          { orderId: rx },
          { ncmOrderId: rx },
          { ncmManualOrderId: rx },
          { nclOrderId: rx },
          { customer: rx },
          { vendor: rx },
          { 'rawData.phone': rx },
          { 'rawData.customerPhone': rx },
          { 'rawData.mobile': rx },
          { 'rawData.shippingAddress.phone': rx },
          { 'rawData.billingAddress.phone': rx },
          { 'detailData.phone': rx },
          { 'detailData.customerPhone': rx },
          { 'detailData.mobile': rx },
          { 'detailData.shippingAddress.phone': rx },
          { 'detailData.billingAddress.phone': rx },
          { 'trackingData.phone': rx },
          { 'trackingData.customerPhone': rx }
        ]
      }];
    }

    const selectFields = 'orderId orderStatus vendor customer totalAmount createdAt ncmOrderId ncmManualOrderId nclOrderId originBranch originBranchName destinationBranch destinationBranchName ncmOriginBranch ncmDestinationBranch cityCategory ncmRouteMismatch ncmRouteMismatchDetails ncmPortalStatus ncmPortalSyncedAt lastSyncedAt isRTV externalDeliveryEvent ncmWeight ourWeight ourWeightKg ncmWeightKg weightMismatch weightIssueResolved weightResolutionNote weightResolvedByName weightResolvedAt ncmPriceChangeLogs priceIssueResolved priceResolutionNote priceResolvedByName priceResolvedAt ncmIdChangeLogs confirmedAt processingAt shippedAt deliveredAt statusHistory ncmStatusTimeline detailData.externalDeliveryStatus trackingData.processHistory trackingData.externalDeliveryStatus trackingData.deliveryDate';

    const weightOver2kgCountBase = {
      weightMismatch: true,
      weightIssueResolved: { $ne: true },
      $or: [{ ourWeightKg: { $gt: 2 } }, { ncmWeightKg: { $gt: 2 } }]
    };

    const sortParam = req.query.sort === 'latest' ? 'latest' : req.query.sort === 'oldest' ? 'oldest' : '';
    let sortObj;
    if (sortParam === 'latest') sortObj = { createdAt: -1, _id: -1 };
    else if (sortParam === 'oldest') sortObj = { createdAt: 1, _id: 1 };
    else sortObj = (tab === 'weight' || tab === 'price') ? { ncmPortalSyncedAt: -1, createdAt: -1 } : { createdAt: 1, _id: 1 };

    const [orders, total, countsAgg, ordersTabCount, returningTabCount, weightActiveCount, weightSolvedCount, weightOver2kgCount, priceActiveCount, priceSolvedCount, vendorOptions, ncmStatusOptions] = await Promise.all([
      NepalcanOrder.find(filter)
        .select(selectFields)
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .lean(),
      NepalcanOrder.countDocuments(filter),
      NepalcanOrder.aggregate([
        { $match: baseFilter },
        { $group: { _id: { $ifNull: ['$cityCategory', 'na'] }, count: { $sum: 1 } } }
      ]),
      NepalcanOrder.countDocuments(ordersBase),
      NepalcanOrder.countDocuments(returningBase),
      NepalcanOrder.countDocuments({ weightMismatch: true, weightIssueResolved: { $ne: true } }),
      NepalcanOrder.countDocuments({ weightMismatch: true, weightIssueResolved: true }),
      NepalcanOrder.countDocuments(weightOver2kgCountBase),
      NepalcanOrder.countDocuments({ 'ncmPriceChangeLogs.0': { $exists: true }, priceIssueResolved: { $ne: true } }),
      NepalcanOrder.countDocuments({ 'ncmPriceChangeLogs.0': { $exists: true }, priceIssueResolved: true }),
      NepalcanOrder.distinct('vendor', { ...baseFilter, vendor: { $nin: [null, ''] } }),
      NepalcanOrder.distinct('ncmPortalStatus', { ...baseFilter, ncmPortalStatus: { $nin: [null, ''] } })
    ]);

    const cityCounts = { all: 0, same_city: 0, major_city: 0, third_tier_city: 0, na: 0 };
    for (const row of countsAgg) {
      const key = row._id || 'na';
      if (cityCounts[key] !== undefined) cityCounts[key] = row.count;
      cityCounts.all += row.count;
    }

    // Derive the internal -> external operations split server-side and strip
    // the raw timeline inputs so list payloads stay small.
    const ordersWithTimeline = orders.map((order) => {
      const operationTimeline = buildOperationTimeline(order);
      const {
        statusHistory,
        ncmStatusTimeline,
        detailData,
        trackingData,
        ...row
      } = order;
      return { ...row, operationTimeline };
    });

    res.json({
      status: 'success',
      data: {
        orders: ordersWithTimeline,
        cityCounts,
        tabCounts: {
          orders: ordersTabCount,
          returning: returningTabCount,
          weight: weightActiveCount,
          weightSolved: weightSolvedCount,
          weightOver2kg: weightOver2kgCount,
          price: priceActiveCount,
          priceSolved: priceSolvedCount
        },
        vendorOptions: (vendorOptions || []).filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
        ncmStatusOptions: (ncmStatusOptions || []).filter(Boolean).sort((a, b) => String(a).localeCompare(String(b))),
        tab,
        issueStatus,
        pagination: { total, page, limit, totalPages: Math.ceil(total / limit) }
      }
    });
  } catch (err) {
    console.error('[FollowUp Operations] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};

exports.setManualNcmOrderId = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { ncmManualOrderId } = req.body || {};
    const NepalcanOrder = require('../models/NepalcanOrder');
    const { syncOrderFromPortal } = require('../services/ncmPortalService');

    const order = await NepalcanOrder.findOne({ orderId });
    if (!order) return res.status(404).json({ status: 'fail', message: 'Order not found' });

    const newValue = ncmManualOrderId == null || String(ncmManualOrderId).trim() === '' ? null : String(ncmManualOrderId).trim();
    const oldValue = order.ncmManualOrderId || null;
    if (oldValue === newValue) {
      return res.json({ status: 'success', message: 'No change', data: { order } });
    }

    order.ncmIdChangeLogs = order.ncmIdChangeLogs || [];
    order.ncmIdChangeLogs.push({
      field: 'ncmManualOrderId',
      oldValue,
      newValue,
      changedBy: req.user?._id || null,
      changedByName: req.user?.name || req.user?.email || 'Unknown',
      changedAt: new Date()
    });
    order.ncmManualOrderId = newValue;
    await order.save();

    let syncResult = null;
    if (newValue) {
      try {
        syncResult = await syncOrderFromPortal(order.toObject(), { force: true, allowedStatuses: ['Pending', 'Hold', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered'] });
      } catch (syncErr) {
        syncResult = { error: syncErr.message };
      }
    }
    invalidateNepalcanStatsCache();

    const updated = await NepalcanOrder.findOne({ orderId }).lean();
    res.json({ status: 'success', data: { order: updated, syncResult } });
  } catch (err) {
    console.error('[Set Manual NCM ID] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};

exports.dismissFollowUpOrder = async (req, res) => {
  try {
    const role = req.user?.role;
    if (!['admin', 'super_admin'].includes(role)) {
      return res.status(403).json({ status: 'fail', message: 'Admin access required' });
    }
    const { orderId } = req.params;
    const { dismissed } = req.body || {};
    const NepalcanOrder = require('../models/NepalcanOrder');
    const order = await NepalcanOrder.findOne({ orderId });
    if (!order) return res.status(404).json({ status: 'fail', message: 'Order not found' });

    const next = dismissed === false ? false : true;
    order.followUpDismissed = next;
    order.followUpDismissedAt = next ? new Date() : null;
    order.followUpDismissedBy = next ? (req.user?._id || null) : null;
    order.followUpDismissedByName = next ? (req.user?.name || req.user?.email || 'Unknown') : null;
    await order.save();

    res.json({ status: 'success', data: { orderId: order.orderId, followUpDismissed: order.followUpDismissed } });
  } catch (err) {
    console.error('[Dismiss FollowUp Order] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};

exports.resolveFollowUpIssue = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { type, note } = req.body || {};
    if (!['weight', 'price'].includes(type)) {
      return res.status(400).json({ status: 'fail', message: 'type must be weight or price' });
    }
    if (!note || !String(note).trim()) {
      return res.status(400).json({ status: 'fail', message: 'Resolution note is required' });
    }

    const NepalcanOrder = require('../models/NepalcanOrder');
    const order = await NepalcanOrder.findOne({ orderId });
    if (!order) return res.status(404).json({ status: 'fail', message: 'Order not found' });

    const now = new Date();
    const userId = req.user?._id || null;
    const userName = req.user?.name || req.user?.email || 'Unknown';
    if (type === 'weight') {
      order.weightIssueResolved = true;
      order.weightResolutionNote = String(note).trim();
      order.weightResolvedBy = userId;
      order.weightResolvedByName = userName;
      order.weightResolvedAt = now;
    } else {
      order.priceIssueResolved = true;
      order.priceResolutionNote = String(note).trim();
      order.priceResolvedBy = userId;
      order.priceResolvedByName = userName;
      order.priceResolvedAt = now;
    }
    await order.save();
    res.json({ status: 'success', data: { order } });
  } catch (err) {
    console.error('[Resolve FollowUp Issue] Error:', err);
    res.status(500).json({ status: 'fail', message: err.message });
  }
};
