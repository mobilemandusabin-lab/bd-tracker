// Unified BDM analytics: Sales (Nepalcan orders) + BD (leads/activities) +
// Operations (extension events), with period-over-period comparisons and
// date-by-date rows aligned against a baseline range.
//
// All day buckets are Asia/Kathmandu days. Extension data mirrors the
// Operations Analytics rollup split (raw events for the last 30 days,
// pre-aggregated ExtensionDailyStat rows for older days).
const Lead = require('../models/Lead');
const mongoose = require('mongoose');
const Activity = require('../models/Activity');
const NepalcanOrder = require('../models/NepalcanOrder');
const ExtensionEvent = require('../models/ExtensionEvent');
const ExtensionDailyStat = require('../models/ExtensionDailyStat');
const User = require('../models/User');
const { EXTENSION_RAW_DAYS, daysAgo } = require('../config/retention');

const NPT = 'Asia/Kathmandu';
const NPT_OFFSET_MS = 5.75 * 3600000;
const MAX_RANGE_DAYS = 366;
const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 80;
const cache = new Map();

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const BULK_SUM = { $ifNull: ['$bulk_count', 1] };
const ACTIVE_STATUSES = ['Activated', 'Active Seller'];
const OPS_EVENT_KEYS = {
  listing_created: 'listingsCreated',
  spec_added: 'specsAdded',
  qc_approved: 'qcApproved',
  qc_rejected: 'qcRejected',
  session_ended: 'sessions',
  product_viewed: 'productViews',
  product_updated: 'productUpdates'
};

const round = (value, digits = 1) => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const toNptYmd = (date) => new Date(date.getTime() + NPT_OFFSET_MS).toISOString().slice(0, 10);
const todayNpt = () => toNptYmd(new Date());
const ymdToUtc = (ymd) => new Date(`${ymd}T00:00:00Z`);
const utcToYmd = (d) => d.toISOString().slice(0, 10);
const addDays = (ymd, days) => utcToYmd(new Date(ymdToUtc(ymd).getTime() + days * DAY_MS));
const diffDays = (fromYmd, toYmd) => Math.round((ymdToUtc(toYmd) - ymdToUtc(fromYmd)) / DAY_MS);
const listDays = (fromYmd, toYmd) => {
  const out = [];
  const total = diffDays(fromYmd, toYmd);
  for (let i = 0; i <= total; i += 1) out.push(addDays(fromYmd, i));
  return out;
};
const nptDayStart = (ymd) => new Date(`${ymd}T00:00:00+05:45`);
const nptDayEnd = (ymd) => new Date(`${ymd}T23:59:59.999+05:45`);
const shiftMonth = (ymd, delta) => {
  const d = ymdToUtc(ymd);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + delta;
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(y, m, 1));
  const ty = target.getUTCFullYear();
  const tm = target.getUTCMonth();
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
};
const shiftYear = (ymd, delta) => {
  const d = ymdToUtc(ymd);
  const ty = d.getUTCFullYear() + delta;
  const tm = d.getUTCMonth();
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(Math.min(d.getUTCDate(), lastDay)).padStart(2, '0')}`;
};

const resolveRange = (from, to) => {
  const today = todayNpt();
  const end = to || from || today;
  const start = from || addDays(end, -29);
  if (!YMD_RE.test(start) || !YMD_RE.test(end)) {
    const err = new Error('from and to must be YYYY-MM-DD dates');
    err.status = 400;
    throw err;
  }
  if (start > end) {
    const err = new Error('from cannot be after to');
    err.status = 400;
    throw err;
  }
  const days = diffDays(start, end) + 1;
  if (days > MAX_RANGE_DAYS) {
    const err = new Error(`Date range too large (max ${MAX_RANGE_DAYS} days)`);
    err.status = 400;
    throw err;
  }
  return {
    from: start,
    to: end,
    days,
    startDate: nptDayStart(start),
    endDate: nptDayEnd(end)
  };
};

const resolveBaseline = (range, compare, compareFrom, compareTo) => {
  const mode = compare || 'prev_period';
  if (mode === 'custom') {
    if (!compareFrom || !compareTo) {
      const err = new Error('compareFrom and compareTo are required for custom comparison');
      err.status = 400;
      throw err;
    }
    const custom = resolveRange(compareFrom, compareTo);
    if (custom.days !== range.days) {
      const err = new Error('Custom comparison range must have the same number of days as the current range');
      err.status = 400;
      throw err;
    }
    return { ...custom, mode };
  }
  if (mode === 'prev_month') {
    return {
      ...resolveRange(shiftMonth(range.from, -1), shiftMonth(range.to, -1)),
      mode
    };
  }
  if (mode === 'prev_year') {
    return {
      ...resolveRange(shiftYear(range.from, -1), shiftYear(range.to, -1)),
      mode
    };
  }
  if (mode === 'prev_period') {
    const to = addDays(range.from, -1);
    const from = addDays(to, -(range.days - 1));
    return { ...resolveRange(from, to), mode };
  }
  const err = new Error('compare must be prev_period, prev_month, prev_year or custom');
  err.status = 400;
  throw err;
};

// ── Sales (Nepalcan orders) ─────────────────────────────────────────────────
const emptySalesMetrics = () => ({
  deliveredOrders: 0,
  deliveredRevenue: 0,
  ordersPlaced: 0,
  bookedRevenue: 0,
  cancelledOrders: 0,
  returnedOrders: 0,
  uniqueCustomers: 0,
  aov: 0
});

const fetchSales = async (range, bdId = null) => {
  const { startDate, endDate } = range;
  // When a single BD is selected, scope sales to orders whose vendor lead is
  // owned by that BD. Team-wide requests skip the lookup entirely.
  const scopeStages = bdId
    ? [
      {
        $lookup: {
          from: 'leads',
          localField: 'vendor_lead_id',
          foreignField: '_id',
          as: '_bdLead',
          pipeline: [{ $project: { assigned_user: 1 } }]
        }
      },
      { $unwind: '$_bdLead' },
      { $match: { '_bdLead.assigned_user': new mongoose.Types.ObjectId(bdId) } }
    ]
    : [];

  const [placed, delivered, returned, attributed] = await Promise.all([
    NepalcanOrder.aggregate([
      ...scopeStages,
      { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                ordersPlaced: { $sum: 1 },
                bookedRevenue: {
                  $sum: { $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, { $ifNull: ['$totalAmount', 0] }, 0] }
                },
                cancelledOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Cancelled'] }, 1, 0] } }
              }
            }
          ],
          customers: [
            { $match: { customer: { $nin: [null, ''] } } },
            { $group: { _id: '$customer' } },
            { $count: 'n' }
          ],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: NPT } },
                ordersPlaced: { $sum: 1 },
                bookedRevenue: {
                  $sum: { $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, { $ifNull: ['$totalAmount', 0] }, 0] }
                },
                cancelledOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Cancelled'] }, 1, 0] } }
              }
            }
          ]
        }
      }
    ]),
    NepalcanOrder.aggregate([
      ...scopeStages,
      { $match: { orderStatus: 'Delivered', deliveredAt: { $gte: startDate, $lte: endDate } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                deliveredOrders: { $sum: 1 },
                deliveredRevenue: { $sum: { $ifNull: ['$totalAmount', 0] } }
              }
            }
          ],
          customers: [
            { $match: { customer: { $nin: [null, ''] } } },
            { $group: { _id: '$customer' } },
            { $count: 'n' }
          ],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$deliveredAt', timezone: NPT } },
                deliveredOrders: { $sum: 1 },
                deliveredRevenue: { $sum: { $ifNull: ['$totalAmount', 0] } }
              }
            }
          ]
        }
      }
    ]),
    NepalcanOrder.aggregate([
      ...scopeStages,
      { $match: { orderStatus: 'Returned', returnedAt: { $gte: startDate, $lte: endDate } } },
      {
        $facet: {
          totals: [{ $group: { _id: null, returnedOrders: { $sum: 1 } } }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$returnedAt', timezone: NPT } },
                returnedOrders: { $sum: 1 }
              }
            }
          ]
        }
      }
    ]),
    // Delivered revenue attributed to the BD who owns the vendor lead.
    NepalcanOrder.aggregate([
      { $match: { orderStatus: 'Delivered', deliveredAt: { $gte: startDate, $lte: endDate } } },
      {
        $lookup: {
          from: 'leads',
          localField: 'vendor_lead_id',
          foreignField: '_id',
          as: 'vendorLead',
          pipeline: [{ $project: { assigned_user: 1 } }]
        }
      },
      { $unwind: { path: '$vendorLead', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: { $ifNull: ['$vendorLead.assigned_user', null] },
          deliveredOrders: { $sum: 1 },
          deliveredRevenue: { $sum: { $ifNull: ['$totalAmount', 0] } }
        }
      }
    ])
  ]);

  const p = placed[0] || {};
  const pTotals = (p.totals || [])[0] || {};
  const d = delivered[0] || {};
  const dTotals = (d.totals || [])[0] || {};
  const r = returned[0] || {};
  const rTotals = (r.totals || [])[0] || {};

  const deliveredOrders = dTotals.deliveredOrders || 0;
  const deliveredRevenue = dTotals.deliveredRevenue || 0;
  const metrics = {
    deliveredOrders,
    deliveredRevenue: round(deliveredRevenue, 2),
    ordersPlaced: pTotals.ordersPlaced || 0,
    bookedRevenue: round(pTotals.bookedRevenue || 0, 2),
    cancelledOrders: pTotals.cancelledOrders || 0,
    returnedOrders: rTotals.returnedOrders || 0,
    uniqueCustomers: (p.customers || [])[0]?.n || 0,
    aov: deliveredOrders ? round(deliveredRevenue / deliveredOrders, 2) : 0
  };

  const daily = new Map();
  const ensure = (date) => {
    if (!daily.has(date)) daily.set(date, { ...emptySalesMetrics(), deliveredRevenue: 0 });
    return daily.get(date);
  };
  for (const row of p.daily || []) {
    const item = ensure(row._id);
    item.ordersPlaced = row.ordersPlaced || 0;
    item.bookedRevenue = round(row.bookedRevenue || 0, 2);
    item.cancelledOrders = row.cancelledOrders || 0;
  }
  for (const row of d.daily || []) {
    const item = ensure(row._id);
    item.deliveredOrders = row.deliveredOrders || 0;
    item.deliveredRevenue = round(row.deliveredRevenue || 0, 2);
    item.aov = item.deliveredOrders ? round(item.deliveredRevenue / item.deliveredOrders, 2) : 0;
  }
  for (const row of r.daily || []) {
    ensure(row._id).returnedOrders = row.returnedOrders || 0;
  }

  return {
    metrics,
    daily,
    attributedByUser: new Map(
      attributed.map(row => [row._id ? String(row._id) : null, {
        deliveredOrders: row.deliveredOrders || 0,
        deliveredRevenue: round(row.deliveredRevenue || 0, 2)
      }])
    )
  };
};

// ── BD (leads + activities) ────────────────────────────────────────────────
const emptyBdMetrics = () => ({
  leadsCreated: 0,
  converted: 0,
  conversionRate: 0,
  lost: 0,
  activities: 0,
  activeMembers: 0
});

const fetchBd = async (range, bdId) => {
  const { startDate, endDate } = range;
  const userMatch = bdId ? { assigned_user: bdId } : {};
  const activityUserMatch = bdId ? { user_id: bdId } : {};

  const [created, converted, lost, activities] = await Promise.all([
    Lead.aggregate([
      { $match: { created_at: { $gte: startDate, $lte: endDate }, ...userMatch } },
      {
        $facet: {
          totals: [{ $group: { _id: null, leadsCreated: { $sum: 1 } } }],
          byUser: [{ $group: { _id: '$assigned_user', leadsCreated: { $sum: 1 } } }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at', timezone: NPT } },
                leadsCreated: { $sum: 1 }
              }
            }
          ]
        }
      }
    ]),
    Lead.aggregate([
      {
        $match: {
          converted_at: { $gte: startDate, $lte: endDate },
          lead_status: { $in: ACTIVE_STATUSES },
          ...userMatch
        }
      },
      {
        $facet: {
          totals: [{ $group: { _id: null, converted: { $sum: 1 } } }],
          byUser: [{ $group: { _id: '$assigned_user', converted: { $sum: 1 } } }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$converted_at', timezone: NPT } },
                converted: { $sum: 1 }
              }
            }
          ]
        }
      }
    ]),
    Lead.aggregate([
      { $match: { lead_status: 'Lost', drop_date: { $gte: startDate, $lte: endDate }, ...userMatch } },
      {
        $facet: {
          totals: [{ $group: { _id: null, lost: { $sum: 1 } } }],
          byUser: [{ $group: { _id: '$assigned_user', lost: { $sum: 1 } } }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$drop_date', timezone: NPT } },
                lost: { $sum: 1 }
              }
            }
          ]
        }
      }
    ]),
    Activity.aggregate([
      { $match: { created_at: { $gte: startDate, $lte: endDate }, ...activityUserMatch } },
      {
        $facet: {
          totals: [{ $group: { _id: null, activities: { $sum: 1 }, users: { $addToSet: '$user_id' } } }],
          byUser: [{ $group: { _id: '$user_id', activities: { $sum: 1 } } }],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at', timezone: NPT } },
                activities: { $sum: 1 },
                users: { $addToSet: '$user_id' }
              }
            }
          ]
        }
      }
    ])
  ]);

  const c = created[0] || {};
  const cv = converted[0] || {};
  const ls = lost[0] || {};
  const ac = activities[0] || {};
  const leadsCreated = (c.totals || [])[0]?.leadsCreated || 0;
  const convertedCount = (cv.totals || [])[0]?.converted || 0;
  const activityTotal = (ac.totals || [])[0] || {};
  const metrics = {
    leadsCreated,
    converted: convertedCount,
    conversionRate: leadsCreated ? round((convertedCount / leadsCreated) * 100, 1) : 0,
    lost: (ls.totals || [])[0]?.lost || 0,
    activities: activityTotal.activities || 0,
    activeMembers: (activityTotal.users || []).length
  };

  const daily = new Map();
  const ensure = (date) => {
    if (!daily.has(date)) daily.set(date, { ...emptyBdMetrics(), users: new Set() });
    return daily.get(date);
  };
  for (const row of c.daily || []) ensure(row._id).leadsCreated = row.leadsCreated || 0;
  for (const row of cv.daily || []) ensure(row._id).converted = row.converted || 0;
  for (const row of ls.daily || []) ensure(row._id).lost = row.lost || 0;
  for (const row of ac.daily || []) {
    const item = ensure(row._id);
    item.activities = row.activities || 0;
    item.activeMembers = (row.users || []).length;
  }
  for (const item of daily.values()) {
    item.conversionRate = item.leadsCreated ? round((item.converted / item.leadsCreated) * 100, 1) : 0;
  }

  const byUser = new Map();
  const ensureUser = (id) => {
    const key = id ? String(id) : 'unassigned';
    if (!byUser.has(key)) {
      byUser.set(key, { id: id ? String(id) : null, leadsCreated: 0, converted: 0, lost: 0, activities: 0 });
    }
    return byUser.get(key);
  };
  for (const row of (c.byUser || [])) ensureUser(row._id).leadsCreated = row.leadsCreated || 0;
  for (const row of (cv.byUser || [])) ensureUser(row._id).converted = row.converted || 0;
  for (const row of (ls.byUser || [])) ensureUser(row._id).lost = row.lost || 0;
  for (const row of (ac.byUser || [])) ensureUser(row._id).activities = row.activities || 0;

  return { metrics, daily, byUser };
};

// ── Operations (extension activity) ────────────────────────────────────────
const emptyOpsMetrics = () => ({
  events: 0,
  listingsCreated: 0,
  specsAdded: 0,
  qcApproved: 0,
  qcRejected: 0,
  productViews: 0,
  productUpdates: 0,
  sessions: 0,
  activeMembers: 0
});

const fetchOperations = async (range, bdId) => {
  const { startDate, endDate, from, to } = range;
  const cutoff = daysAgo(EXTENSION_RAW_DAYS);
  const rawStartDate = startDate > cutoff ? startDate : cutoff;
  const lastRollupDay = new Date(cutoff);
  lastRollupDay.setUTCDate(lastRollupDay.getUTCDate() - 1);
  // Rollups only cover UTC days before the raw-retention cutoff.
  const statsStart = from;
  const statsEnd = toNptYmd(new Date(Math.min(endDate.getTime(), lastRollupDay.getTime())));
  const useRollup = statsStart <= statsEnd;
  const userFilter = bdId ? { user_id: bdId } : {};

  const [rawByType, rawDaily, rawUsers, rollupRows] = await Promise.all([
    ExtensionEvent.aggregate([
      { $match: { created_at: { $gte: rawStartDate, $lte: endDate }, ...userFilter } },
      { $group: { _id: '$event_type', count: { $sum: BULK_SUM } } }
    ]),
    ExtensionEvent.aggregate([
      { $match: { created_at: { $gte: rawStartDate, $lte: endDate }, ...userFilter } },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$created_at', timezone: NPT } },
            event_type: '$event_type'
          },
          count: { $sum: BULK_SUM },
          users: { $addToSet: '$user_id' }
        }
      }
    ]),
    ExtensionEvent.aggregate([
      { $match: { created_at: { $gte: rawStartDate, $lte: endDate }, ...userFilter } },
      { $group: { _id: '$user_id' } }
    ]),
    useRollup
      ? ExtensionDailyStat.find({ date: { $gte: statsStart, $lte: statsEnd }, ...userFilter }).lean()
      : Promise.resolve([])
  ]);

  const metrics = emptyOpsMetrics();
  const activeUserIds = new Set(rawUsers.map(u => String(u._id)));

  const addType = (type, count) => {
    if (!type || !count) return;
    metrics.events += count;
    const key = OPS_EVENT_KEYS[type];
    if (key) metrics[key] += count;
  };
  for (const row of rawByType) addType(row._id, row.count || 0);
  for (const row of rollupRows) {
    addType(row.event_type, row.count || 0);
    if (row.user_id) activeUserIds.add(String(row.user_id));
  }
  metrics.activeMembers = activeUserIds.size;

  const daily = new Map();
  const ensure = (date) => {
    if (!daily.has(date)) daily.set(date, { ...emptyOpsMetrics(), users: new Set() });
    return daily.get(date);
  };
  for (const row of rawDaily) {
    const item = ensure(row._id.date);
    const count = row.count || 0;
    item.events += count;
    const key = OPS_EVENT_KEYS[row._id.event_type];
    if (key) item[key] += count;
    for (const u of (row.users || [])) item.users.add(String(u));
  }
  for (const row of rollupRows) {
    const item = ensure(row.date);
    const count = row.count || 0;
    item.events += count;
    const key = OPS_EVENT_KEYS[row.event_type];
    if (key) item[key] += count;
    if (row.user_id) item.users.add(String(row.user_id));
  }
  for (const item of daily.values()) item.activeMembers = item.users.size;

  return { metrics, daily };
};

const counters = new Map();
const nextCounter = (counter, key) => {
  const n = (counter.get(key) || 0) + 1;
  counter.set(key, n);
  return n;
};

const mergeDaily = (range, baseline, partsCurrent, partsBaseline) => {
  const dates = listDays(range.from, range.to);
  const baseDates = listDays(baseline.from, baseline.to);
  const pick = (map, date, keys) => {
    const row = map.get(date);
    const out = {};
    for (const key of keys) {
      out[key] = row && typeof row[key] === 'number' ? row[key] : 0;
    }
    return out;
  };
  const salesKeys = Object.keys(emptySalesMetrics());
  const bdKeys = Object.keys(emptyBdMetrics());
  const opsKeys = Object.keys(emptyOpsMetrics());
  return dates.map((date, index) => {
    const baseDate = baseDates[index];
    return {
      index,
      date,
      baselineDate: baseDate,
      current: {
        ...pick(partsCurrent.sales || new Map(), date, salesKeys),
        ...pick(partsCurrent.bd || new Map(), date, bdKeys),
        ...pick(partsCurrent.ops || new Map(), date, opsKeys)
      },
      baseline: {
        ...pick(partsBaseline.sales || new Map(), baseDate, salesKeys),
        ...pick(partsBaseline.bd || new Map(), baseDate, bdKeys),
        ...pick(partsBaseline.ops || new Map(), baseDate, opsKeys)
      }
    };
  });
};

const buildBreakdown = async (range, baseline, salesCurrent, salesBaseline, bdCurrent, bdBaseline) => {
  const ids = new Set();
  for (const key of [...bdCurrent.byUser.keys(), ...bdBaseline.byUser.keys(), ...salesCurrent.attributedByUser.keys(), ...salesBaseline.attributedByUser.keys()]) {
    if (key && key !== 'unassigned' && key !== 'null') ids.add(key);
  }
  const validIds = [...ids].filter(id => /^[a-f0-9]{24}$/i.test(id));
  const users = validIds.length
    ? await User.find({ _id: { $in: validIds } }).select('name team role').lean()
    : [];
  const names = new Map(users.map(u => [String(u._id), u.name || 'Unknown']));

  const rowFor = (bdData, salesData, key) => {
    const bdUser = bdData.byUser.get(key) || { leadsCreated: 0, converted: 0, lost: 0, activities: 0 };
    const attributed = salesData.attributedByUser.get(key) || { deliveredOrders: 0, deliveredRevenue: 0 };
    return {
      leadsCreated: bdUser.leadsCreated,
      converted: bdUser.converted,
      conversionRate: bdUser.leadsCreated ? round((bdUser.converted / bdUser.leadsCreated) * 100, 1) : 0,
      lost: bdUser.lost,
      activities: bdUser.activities,
      deliveredOrders: attributed.deliveredOrders,
      deliveredRevenue: attributed.deliveredRevenue
    };
  };

  return validIds
    .map(id => {
      const current = rowFor(bdCurrent, salesCurrent, id);
      const baselineRow = rowFor(bdBaseline, salesBaseline, id);
      return {
        id,
        name: names.get(id) || 'Unknown',
        current,
        baseline: baselineRow
      };
    })
    .filter(row => row.current.leadsCreated || row.current.activities || row.current.deliveredOrders || row.baseline.leadsCreated || row.baseline.activities || row.baseline.deliveredOrders)
    .sort((a, b) => b.current.deliveredRevenue - a.current.deliveredRevenue || b.current.leadsCreated - a.current.leadsCreated);
};

const fetchBdOptions = async () => {
  const ids = await Lead.distinct('assigned_user', { assigned_user: { $ne: null } });
  if (!ids.length) return [];
  const users = await User.find({ _id: { $in: ids } }).select('name').sort({ name: 1 }).lean();
  return users.map(u => ({ id: String(u._id), name: u.name || 'Unknown' }));
};

const buildBdmAnalytics = async (params = {}) => {
  const range = resolveRange(params.from, params.to);
  const baseline = resolveBaseline(range, params.compare, params.compareFrom, params.compareTo);

  let bdId = null;
  if (params.bd && params.bd !== 'all') {
    if (!/^[a-f0-9]{24}$/i.test(params.bd)) {
      const err = new Error('Invalid bd id');
      err.status = 400;
      throw err;
    }
    bdId = params.bd;
  }

  const cacheKey = [range.from, range.to, baseline.from, baseline.to, bdId || 'all'].join('|');
  const cached = params.refresh || params.refresh === '1' ? null : cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.data, cached: true };
  }

  const [
    salesCurrent, salesBaseline,
    bdCurrent, bdBaseline,
    opsCurrent, opsBaseline,
    bdOptions,
    bdUser
  ] = await Promise.all([
    fetchSales(range, bdId),
    fetchSales(baseline, bdId),
    fetchBd(range, bdId),
    fetchBd(baseline, bdId),
    fetchOperations(range, bdId),
    fetchOperations(baseline, bdId),
    fetchBdOptions(),
    bdId ? User.findById(bdId).select('name').lean() : Promise.resolve(null)
  ]);

  const daily = mergeDaily(range, baseline, {
    sales: salesCurrent.daily,
    bd: bdCurrent.daily,
    ops: opsCurrent.daily
  }, {
    sales: salesBaseline.daily,
    bd: bdBaseline.daily,
    ops: opsBaseline.daily
  });

  const breakdown = await buildBreakdown(range, baseline, salesCurrent, salesBaseline, bdCurrent, bdBaseline);

  const data = {
    range: { from: range.from, to: range.to, days: range.days },
    baseline: { mode: baseline.mode, from: baseline.from, to: baseline.to, days: baseline.days },
    bd: bdId ? { id: bdId, name: bdUser?.name || 'Unknown' } : { id: 'all', name: 'All BD' },
    current: {
      sales: salesCurrent.metrics,
      bd: bdCurrent.metrics,
      operations: opsCurrent.metrics
    },
    baselineData: {
      sales: salesBaseline.metrics,
      bd: bdBaseline.metrics,
      operations: opsBaseline.metrics
    },
    breakdown,
    bdOptions,
    daily,
    generatedAt: new Date().toISOString(),
    cached: false
  };

  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, { at: Date.now(), data });
  return data;
};

module.exports = {
  buildBdmAnalytics,
  resolveRange,
  resolveBaseline,
  _helpers: { shiftMonth, shiftYear, addDays, listDays }
};
