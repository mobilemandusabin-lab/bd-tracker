// Overview analytics: computation, analyst insights, summary payloads and
// pre-computed snapshots.
//
// Heavy aggregations only run when a snapshot is missing/expired (or forced
// with ?refresh=1). Fresh snapshots are served from MongoDB so the Analytics
// page opens instantly.
const Lead = require('../models/Lead');
const Activity = require('../models/Activity');
const NepalcanOrder = require('../models/NepalcanOrder');
const SystemSyncLog = require('../models/SystemSyncLog');
const Goal = require('../models/Goal');
const User = require('../models/User');
const AnalyticsSnapshot = require('../models/AnalyticsSnapshot');
const { statusDateExpression } = require('../utils/orderLifecycle');

const PERIODS = ['all', '30d', '90d', '6m', '1y'];
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const SCHEDULER_INTERVAL_MS = 5 * 60 * 1000;
const SCHEDULER_STARTUP_DELAY_MS = 10 * 1000;

const inFlight = new Map();
let schedulerTimer = null;
let startupTimer = null;

const periodToStartDate = (period, now = new Date()) => {
  switch (period) {
    case '30d': return new Date(now - 30 * 24 * 60 * 60 * 1000);
    case '90d': return new Date(now - 90 * 24 * 60 * 60 * 1000);
    case '6m': return new Date(now - 180 * 24 * 60 * 60 * 1000);
    case '1y': return new Date(now - 365 * 24 * 60 * 60 * 1000);
    case 'all':
    default: return new Date(0);
  }
};

// Narrow delivered orders using the indexed deliveredAt field when possible;
// legacy rows with no deliveredAt fall through to the statusHistory fallback
// computed after the match instead of evaluating it for every order.
const deliveredPreMatch = (dateFilter) => ({
  orderStatus: 'Delivered',
  $or: [
    { deliveredAt: dateFilter },
    { deliveredAt: null }
  ]
});

const round = (value, digits = 1) => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const growthPct = (current, previous) => {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return round(((current - previous) / previous) * 100, 1);
};

// ── Analyst layer ────────────────────────────────────────────────────────────
// Turns raw aggregate rows into KPIs and readable, prioritized insights.
const buildAnalystView = (data) => {
  const summary = data.summary || {};
  const totalLeads = summary.totalLeads || 0;
  const totalConverted = summary.totalConverted || 0;
  const totalLost = summary.totalLost || 0;
  const totalRevenue = summary.totalRevenue || 0;
  const totalOrders = summary.totalOrders || 0;
  const conversionRate = Number(summary.conversionRate) || 0;

  const avgOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;
  const revenuePerConversion = totalConverted > 0 ? totalRevenue / totalConverted : 0;
  const revenuePerLead = totalLeads > 0 ? totalRevenue / totalLeads : 0;

  const cohorts = data.customerCohorts || [];
  const cohortCustomers = cohorts.reduce((s, c) => s + (c.totalCustomers || 0), 0);
  const cohortRepeat = cohorts.reduce((s, c) => s + (c.repeatCustomers || 0), 0);
  const repeatCustomerRate = cohortCustomers > 0 ? (cohortRepeat / cohortCustomers) * 100 : 0;

  const activeSellerRate = (summary.totalVendors || 0) > 0
    ? ((summary.activeVendors || 0) / summary.totalVendors) * 100
    : 0;

  const sync = data.syncHealth || {};
  const syncSuccessRate = (sync.total || 0) > 0 ? ((sync.successful || 0) / sync.total) * 100 : 0;

  const monthlyTrends = data.monthlyTrends || [];
  const lastMonth = monthlyTrends[monthlyTrends.length - 1];
  const prevMonth = monthlyTrends[monthlyTrends.length - 2];
  const leadGrowth = lastMonth && prevMonth ? growthPct(lastMonth.created, prevMonth.created) : null;
  const conversionGrowth = lastMonth && prevMonth ? growthPct(lastMonth.converted, prevMonth.converted) : null;

  const revenueTrend = data.revenueTrend || [];
  const lastRevMonth = revenueTrend[revenueTrend.length - 1];
  const prevRevMonth = revenueTrend[revenueTrend.length - 2];
  const revenueGrowth = lastRevMonth && prevRevMonth
    ? growthPct(lastRevMonth.revenue, prevRevMonth.revenue)
    : null;
  const ordersGrowth = lastRevMonth && prevRevMonth
    ? growthPct(lastRevMonth.orders, prevRevMonth.orders)
    : null;
  const lastAov = lastRevMonth?.orders > 0 ? lastRevMonth.revenue / lastRevMonth.orders : 0;
  const prevAov = prevRevMonth?.orders > 0 ? prevRevMonth.revenue / prevRevMonth.orders : 0;
  const aovGrowth = prevAov > 0 ? growthPct(lastAov, prevAov) : null;

  const insights = [];

  if (totalLeads > 0) {
    const severeDrop = conversionRate < 10;
    const healthy = conversionRate >= 20;
    insights.push({
      type: healthy ? 'positive' : severeDrop ? 'warning' : 'neutral',
      title: 'Lead conversion efficiency',
      description: `${conversionRate}% of leads convert to active sellers (${totalConverted} of ${totalLeads}).${severeDrop ? ' Conversion is below the 10% watch line.' : healthy ? ' Funnel is performing well.' : ''}`,
      metric: `${conversionRate}%`
    });
  }

  if (leadGrowth !== null) {
    insights.push({
      type: leadGrowth >= 0 ? 'positive' : 'warning',
      title: 'Lead volume momentum',
      description: `Latest month created ${lastMonth.created} leads vs ${prevMonth.created} the month before (${leadGrowth >= 0 ? '+' : ''}${leadGrowth}%). Conversion moved ${conversionGrowth >= 0 ? '+' : ''}${conversionGrowth ?? 0}%.`,
      metric: `${leadGrowth >= 0 ? '+' : ''}${leadGrowth}%`
    });
  }

  if (totalRevenue > 0) {
    insights.push({
      type: (revenueGrowth ?? 1) >= 0 ? 'positive' : 'warning',
      title: 'Revenue performance',
      description: `Delivered revenue is Rs. ${Math.round(totalRevenue).toLocaleString('en-US')} across ${totalOrders} orders (avg order Rs. ${Math.round(avgOrderValue).toLocaleString('en-US')}).${revenueGrowth !== null ? ` Latest month ${revenueGrowth >= 0 ? 'grew' : 'fell'} ${Math.abs(revenueGrowth)}% vs previous month.` : ''}`,
      metric: `Rs. ${Math.round(avgOrderValue).toLocaleString('en-US')}`
    });
  }

  if (lastRevMonth && prevRevMonth) {
    const parts = [];
    if (ordersGrowth !== null) parts.push(`orders ${ordersGrowth >= 0 ? 'up' : 'down'} ${Math.abs(ordersGrowth)}%`);
    if (aovGrowth !== null && prevAov > 0) parts.push(`avg order value ${aovGrowth >= 0 ? 'up' : 'down'} ${Math.abs(aovGrowth)}%`);
    if (parts.length > 0) {
      insights.push({
        type: (ordersGrowth ?? 1) >= 0 && (aovGrowth ?? 1) >= 0 ? 'positive' : 'warning',
        title: 'Sales momentum',
        description: `Month-over-month: ${lastRevMonth.orders} delivered orders vs ${prevRevMonth.orders}, with revenue ${revenueGrowth >= 0 ? '+' : ''}${revenueGrowth}%. ${parts.join('; ')}.`,
        metric: `${revenueGrowth >= 0 ? '+' : ''}${revenueGrowth}%`
      });
    }
  }

  const sources = (data.sourceROI || []).filter(s => s._id && (s.total || 0) > 0);
  if (sources.length > 0) {
    const minVolume = sources.some(s => s.total >= 5) ? 5 : 1;
    const best = [...sources]
      .filter(s => s.total >= minVolume)
      .sort((a, b) => (b.conversionRate || 0) - (a.conversionRate || 0) || (b.revenue || 0) - (a.revenue || 0))[0];
    if (best) {
      insights.push({
        type: 'info',
        title: 'Best acquisition channel',
        description: `${best._id} converts ${round(best.conversionRate, 1)}% (${best.converted}/${best.total}) and has generated Rs. ${Math.round(best.revenue || 0).toLocaleString('en-US')} revenue.`,
        metric: `${round(best.conversionRate, 1)}%`
      });
    }
    const topRevenue = [...sources].sort((a, b) => (b.revenue || 0) - (a.revenue || 0))[0];
    if (topRevenue && topRevenue._id !== best?._id && (topRevenue.revenue || 0) > 0) {
      insights.push({
        type: 'info',
        title: 'Top revenue channel',
        description: `${topRevenue._id} drives Rs. ${Math.round(topRevenue.revenue || 0).toLocaleString('en-US')} across ${topRevenue.orders || 0} delivered orders.`,
        metric: `Rs. ${Math.round(topRevenue.revenue || 0).toLocaleString('en-US')}`
      });
    }
  }

  const dropReasons = data.dropReasons || [];
  if (dropReasons.length > 0 && totalLost > 0) {
    const topDrop = dropReasons[0];
    const share = round((topDrop.count / totalLost) * 100, 1);
    insights.push({
      type: 'warning',
      title: 'Biggest loss driver',
      description: `"${topDrop._id}" accounts for ${topDrop.count} lost leads (${share}% of losses). Focus retention effort here.`,
      metric: `${share}%`
    });
  }

  const bottleneck = [...(data.stageVelocity || [])]
    .filter(s => s._id && s.count > 0 && s._id !== 'Lost')
    .sort((a, b) => (b.avgDaysInStage || 0) - (a.avgDaysInStage || 0))[0];
  if (bottleneck && (bottleneck.avgDaysInStage || 0) > 0) {
    insights.push({
      type: 'neutral',
      title: 'Pipeline bottleneck',
      description: `Leads spend the longest in "${bottleneck._id}" — avg ${round(bottleneck.avgDaysInStage, 1)} days across ${bottleneck.count} leads.`,
      metric: `${round(bottleneck.avgDaysInStage, 1)}d`
    });
  }

  const bdUsers = (data.bdComparison?.users || []).filter(u => (u.totalLeads || 0) > 0);
  if (bdUsers.length > 0) {
    const topBd = [...bdUsers].sort((a, b) => (b.conversionRate || 0) - (a.conversionRate || 0) || (b.revenue || 0) - (a.revenue || 0))[0];
    insights.push({
      type: 'positive',
      title: 'Top performing BD',
      description: `${topBd.user_name || 'Unknown'} leads with ${topBd.conversionRate}% conversion (${topBd.converted}/${topBd.totalLeads}) and Rs. ${Math.round(topBd.revenue || 0).toLocaleString('en-US')} revenue.`,
      metric: `${topBd.conversionRate}%`
    });
  }

  if (cohortCustomers > 0) {
    insights.push({
      type: repeatCustomerRate >= 30 ? 'positive' : 'neutral',
      title: 'Customer retention',
      description: `${round(repeatCustomerRate, 1)}% of customers placed repeat orders across ${cohortCustomers} customers.`,
      metric: `${round(repeatCustomerRate, 1)}%`
    });
  }

  if ((sync.total || 0) > 0) {
    insights.push({
      type: syncSuccessRate >= 90 ? 'positive' : syncSuccessRate >= 75 ? 'neutral' : 'warning',
      title: 'Data sync health',
      description: `${Math.round(syncSuccessRate)}% of ${sync.total} sync runs succeeded, avg duration ${Math.round((sync.avgDurationMs || 0) / 1000)}s.`,
      metric: `${Math.round(syncSuccessRate)}%`
    });
  }

  return {
    kpis: {
      avgOrderValue: round(avgOrderValue, 0),
      revenuePerConversion: round(revenuePerConversion, 0),
      revenuePerLead: round(revenuePerLead, 0),
      repeatCustomerRate: round(repeatCustomerRate, 1),
      activeSellerRate: round(activeSellerRate, 1),
      syncSuccessRate: round(syncSuccessRate, 1),
      leadGrowthPct: leadGrowth,
      conversionGrowthPct: conversionGrowth,
      revenueGrowthPct: revenueGrowth,
      ordersGrowthPct: ordersGrowth,
      aovGrowthPct: aovGrowth,
      lostLeads: totalLost
    },
    insights
  };
};

// ── Sales comparison layer ───────────────────────────────────────────────────
// Aligns lead and revenue monthly series and produces the month-over-month
// scorecard plus category revenue comparison used by the Overview charts.
const buildSalesComparison = (data, revenueByCategoryRaw = []) => {
  const monthMap = new Map();
  const ensureMonth = (year, month) => {
    const key = `${year}-${String(month).padStart(2, '0')}`;
    if (!monthMap.has(key)) {
      monthMap.set(key, { key, year, month, revenue: 0, orders: 0, created: 0, converted: 0 });
    }
    return monthMap.get(key);
  };

  for (const t of data.monthlyTrends || []) {
    if (!t?._id) continue;
    const entry = ensureMonth(t._id.year, t._id.month);
    entry.created = t.created || 0;
    entry.converted = t.converted || 0;
  }
  for (const r of data.revenueTrend || []) {
    if (!r?._id) continue;
    const entry = ensureMonth(r._id.year, r._id.month);
    entry.revenue = r.revenue || 0;
    entry.orders = r.orders || 0;
  }

  const months = [...monthMap.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(m => ({
      ...m,
      avgOrderValue: m.orders > 0 ? round(m.revenue / m.orders, 0) : 0,
      conversionRate: m.created > 0 ? round((m.converted / m.created) * 100, 1) : 0
    }));

  const current = months[months.length - 1] || null;
  const previous = months[months.length - 2] || null;
  const metricDefs = [
    { key: 'revenue', label: 'Revenue', format: 'currency' },
    { key: 'orders', label: 'Delivered Orders', format: 'number' },
    { key: 'avgOrderValue', label: 'Avg Order Value', format: 'currency' },
    { key: 'created', label: 'New Leads', format: 'number' },
    { key: 'converted', label: 'Conversions', format: 'number' },
    { key: 'conversionRate', label: 'Lead Conversion Rate', format: 'percent' }
  ];
  const metrics = metricDefs.map(def => {
    const currentValue = current ? (current[def.key] || 0) : 0;
    const previousValue = previous ? (previous[def.key] || 0) : 0;
    return {
      ...def,
      current: currentValue,
      previous: previousValue,
      changePct: growthPct(currentValue, previousValue)
    };
  });

  const categoryRevenueMap = {};
  for (const r of revenueByCategoryRaw) {
    if (r._id) categoryRevenueMap[r._id] = r;
  }
  const byCategory = (data.categoryConversion || [])
    .filter(c => c._id)
    .map(c => ({
      name: c._id,
      leads: c.total || 0,
      converted: c.converted || 0,
      conversionRate: (c.total || 0) > 0 ? round((c.converted / c.total) * 100, 1) : 0,
      revenue: categoryRevenueMap[c._id]?.revenue || 0,
      orders: categoryRevenueMap[c._id]?.orders || 0
    }))
    .sort((a, b) => b.revenue - a.revenue || b.leads - a.leads);

  return {
    months: months.slice(-12),
    currentMonth: current ? { year: current.year, month: current.month, key: current.key } : null,
    previousMonth: previous ? { year: previous.year, month: previous.month, key: previous.key } : null,
    metrics,
    byCategory
  };
};

// ── Goal progress ────────────────────────────────────────────────────────────
async function computeGoalProgress(goals, now) {
  if (!goals.length) return [];

  const result = new Map();

  const leadGoals = goals.filter(g => ['leads', 'conversions'].includes(g.unit));
  const activityGoals = goals.filter(g => ['activities', 'calls'].includes(g.unit));
  const revenueGoals = goals.filter(g => g.unit === 'revenue');
  const activatedVendorGoals = goals.filter(g => g.unit === 'activated_vendors');
  const activeSellerGoals = goals.filter(g => g.unit === 'active_sellers');
  const otherGoals = goals.filter(g => !['leads', 'conversions', 'activities', 'calls', 'revenue', 'activated_vendors', 'active_sellers'].includes(g.unit));

  const runFacet = async (collection, goalsList, buildMatch) => {
    if (!goalsList.length) return;
    const facetStages = {};
    for (let i = 0; i < goalsList.length; i++) {
      const g = goalsList[i];
      const match = buildMatch(g);
      facetStages[`g${i}`] = [
        { $match: match },
        { $count: 'count' }
      ];
    }
    const facetPipeline = Object.keys(facetStages).length > 0
      ? [{ $facet: facetStages }]
      : [];
    if (facetPipeline.length) {
      const data = (await collection.aggregate(facetPipeline))[0] || {};
      for (let i = 0; i < goalsList.length; i++) {
        result.set(goalsList[i]._id.toString(), data[`g${i}`]?.[0]?.count || 0);
      }
    }
  };

  await Promise.all([
    runFacet(Lead, leadGoals, (g) => {
      const userId = g.assigned_to?._id || g.assigned_to;
      const gStart = g.start_date || new Date(0);
      const gEnd = g.end_date ? new Date(Math.min(new Date(g.end_date).getTime(), now.getTime())) : now;
      const match = { assigned_user: userId, created_at: { $gte: gStart, $lte: gEnd } };
      if (g.unit === 'conversions') {
        match.lead_status = { $in: ['Activated', 'Active Seller'] };
      }
      return match;
    }),
    runFacet(Activity, activityGoals, (g) => {
      const userId = g.assigned_to?._id || g.assigned_to;
      const gStart = g.start_date || new Date(0);
      const gEnd = g.end_date ? new Date(Math.min(new Date(g.end_date).getTime(), now.getTime())) : now;
      return { user_id: userId, created_at: { $gte: gStart, $lte: gEnd } };
    })
  ]);

  // Revenue goals (separate due to $lookup)
  if (revenueGoals.length > 0) {
    const facetStages = {};
    for (let i = 0; i < revenueGoals.length; i++) {
      const g = revenueGoals[i];
      const userId = g.assigned_to?._id || g.assigned_to;
      const gStart = g.start_date || new Date(0);
      const gEnd = g.end_date ? new Date(Math.min(new Date(g.end_date).getTime(), now.getTime())) : now;
      facetStages[`g${i}`] = [
        { $set: { _deliveredAt: statusDateExpression('Delivered') } },
        { $match: { orderStatus: 'Delivered', _deliveredAt: { $gte: gStart, $lte: gEnd } } },
        { $lookup: { from: 'leads', localField: 'vendor_lead_id', foreignField: '_id', as: 'lead' } },
        { $unwind: { path: '$lead', preserveNullAndEmptyArrays: false } },
        { $match: { 'lead.assigned_user': userId } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } }
      ];
    }
    const data = (await NepalcanOrder.aggregate([{ $facet: facetStages }]))[0] || {};
    for (let i = 0; i < revenueGoals.length; i++) {
      result.set(revenueGoals[i]._id.toString(), data[`g${i}`]?.[0]?.total || 0);
    }
  }

  // Activated vendor goals (separate due to $lookup)
  if (activatedVendorGoals.length > 0) {
    const facetStages = {};
    for (let i = 0; i < activatedVendorGoals.length; i++) {
      const g = activatedVendorGoals[i];
      const userId = g.assigned_to?._id || g.assigned_to;
      const gStart = g.start_date || new Date(0);
      const gEnd = g.end_date ? new Date(Math.min(new Date(g.end_date).getTime(), now.getTime())) : now;
      facetStages[`g${i}`] = [
        { $match: { activity_type: 'status_change', description: { $regex: /→ Activated$/, $not: /Active Seller → Activated/ }, created_at: { $gte: gStart, $lte: gEnd } } },
        { $lookup: { from: 'leads', localField: 'lead_id', foreignField: '_id', as: 'lead' } },
        { $unwind: '$lead' },
        { $match: { 'lead.assigned_user': userId } },
        { $count: 'total' }
      ];
    }
    const data = (await Activity.aggregate([{ $facet: facetStages }]))[0] || {};
    for (let i = 0; i < activatedVendorGoals.length; i++) {
      result.set(activatedVendorGoals[i]._id.toString(), data[`g${i}`]?.[0]?.total || 0);
    }
  }

  // Active seller goals (separate due to $lookup)
  if (activeSellerGoals.length > 0) {
    const facetStages = {};
    for (let i = 0; i < activeSellerGoals.length; i++) {
      const g = activeSellerGoals[i];
      const userId = g.assigned_to?._id || g.assigned_to;
      const gStart = g.start_date || new Date(0);
      const gEnd = g.end_date ? new Date(Math.min(new Date(g.end_date).getTime(), now.getTime())) : now;
      facetStages[`g${i}`] = [
        { $match: { activity_type: 'status_change', description: { $regex: /→ Active Seller$/ }, created_at: { $gte: gStart, $lte: gEnd } } },
        { $lookup: { from: 'leads', localField: 'lead_id', foreignField: '_id', as: 'lead' } },
        { $unwind: '$lead' },
        { $match: { 'lead.assigned_user': userId } },
        { $count: 'total' }
      ];
    }
    const data = (await Activity.aggregate([{ $facet: facetStages }]))[0] || {};
    for (let i = 0; i < activeSellerGoals.length; i++) {
      result.set(activeSellerGoals[i]._id.toString(), data[`g${i}`]?.[0]?.total || 0);
    }
  }

  for (const goal of otherGoals) {
    result.set(goal._id.toString(), goal.current_value || 0);
  }

  return goals.map(goal => {
    const currentValue = result.get(goal._id.toString()) || 0;
    const progress = goal.target_value > 0 ? Math.min(Math.round((currentValue / goal.target_value) * 100), 100) : 0;
    return { ...goal, currentValue, progress, remaining: Math.max(goal.target_value - currentValue, 0) };
  });
}

// ── Full overview analytics computation ─────────────────────────────────────
const buildAnalyticsData = async (period = 'all') => {
  const startedAt = Date.now();
  const now = new Date();
  const startDate = periodToStartDate(period, now);
  const dateFilter = { $gte: startDate };

  const [
    leadResult,
    activityResult,
    orderResult,
    orderLeadRevenueResult,
    lossByBD,
    syncHealth,
    syncTimeline,
    goalProgress,
    allUsers
  ] = await Promise.all([
    // 1. Lead $facet — merges ~20 separate aggregations into 1
    Lead.aggregate([
      { $match: { created_at: dateFilter } },
      { $facet: {
        funnel: [
          { $group: { _id: '$lead_status', count: { $sum: 1 } } },
          { $sort: { count: -1 } }
        ],
        monthlyTrends: [
          { $group: {
            _id: { year: { $year: '$created_at' }, month: { $month: '$created_at' } },
            created: { $sum: 1 },
            converted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } }
          }},
          { $sort: { '_id.year': 1, '_id.month': 1 } }
        ],
        sourceConversion: [
          { $group: { _id: '$lead_source', total: { $sum: 1 }, converted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } } } },
          { $sort: { total: -1 } }
        ],
        categoryConversion: [
          { $match: { category: { $exists: true, $ne: null } } },
          { $group: { _id: '$category', total: { $sum: 1 }, converted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } } } },
          { $sort: { total: -1 } },
          { $limit: 10 }
        ],
        dropReasons: [
          { $match: { lead_status: 'Lost', drop_reason: { $exists: true, $ne: null } } },
          { $group: { _id: '$drop_reason', count: { $sum: 1 } } },
          { $sort: { count: -1 } }
        ],
        scoreDistribution: [
          { $bucket: { groupBy: '$lead_score', boundaries: [0, 21, 41, 61, 81, 101], default: '100+', output: { count: { $sum: 1 } } } }
        ],
        avgConversionTime: [
          { $match: { converted_at: { $exists: true, $ne: null } } },
          { $project: { daysToConvert: { $divide: [{ $subtract: ['$converted_at', '$created_at'] }, 86400000] } } },
          { $group: { _id: null, avgDays: { $avg: '$daysToConvert' }, minDays: { $min: '$daysToConvert' }, maxDays: { $max: '$daysToConvert' } } }
        ],
        vendorTrends: [
          { $match: { type: 'vendor' } },
          { $group: {
            _id: { year: { $year: '$created_at' }, month: { $month: '$created_at' } },
            total: { $sum: 1 },
            verified: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller', 'Verification']] }, 1, 0] } },
            activeSellers: { $sum: { $cond: ['$active_seller', 1, 0] } }
          }},
          { $sort: { '_id.year': 1, '_id.month': 1 } }
        ],
        stageVelocity: [
          { $match: { lead_status: { $ne: null } } },
          { $group: {
            _id: '$lead_status',
            count: { $sum: 1 },
            avgDaysInStage: { $avg: { $divide: [{ $subtract: ['$updated_at', '$created_at'] }, 86400000] } }
          }},
          { $sort: { count: -1 } }
        ],
        stageVelocityConverted: [
          { $match: { converted_at: { $exists: true, $ne: null } } },
          { $project: { totalDays: { $divide: [{ $subtract: ['$converted_at', '$created_at'] }, 86400000] } } },
          { $bucket: { groupBy: '$totalDays', boundaries: [0, 7, 14, 30, 60, 90, 180, 365, 9999], default: '365+', output: { count: { $sum: 1 }, avgDays: { $avg: '$totalDays' } } } }
        ],
        lossBySource: [
          { $match: { lead_status: 'Lost' } },
          { $group: { _id: '$lead_source', count: { $sum: 1 } } },
          { $sort: { count: -1 } }
        ],
        lossByCategory: [
          { $match: { lead_status: 'Lost', category: { $exists: true, $ne: null } } },
          { $group: { _id: '$category', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 10 }
        ],
        lossTimeline: [
          { $match: { lead_status: 'Lost', drop_date: { $exists: true, $ne: null } } },
          { $project: { daysToLoss: { $divide: [{ $subtract: ['$drop_date', '$created_at'] }, 86400000] } } },
          { $bucket: { groupBy: '$daysToLoss', boundaries: [0, 7, 14, 30, 60, 90, 180, 365, 9999], default: '365+', output: { count: { $sum: 1 } } } }
        ],
        sourceROI: [
          { $match: { lead_source: { $exists: true, $ne: null } } },
          { $group: {
            _id: '$lead_source',
            total: { $sum: 1 },
            converted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } },
            lost: { $sum: { $cond: [{ $eq: ['$lead_status', 'Lost'] }, 1, 0] } },
            avgLeadScore: { $avg: '$lead_score' }
          }},
          { $addFields: { conversionRate: { $cond: [{ $gt: ['$total', 0] }, { $multiply: [{ $divide: ['$converted', '$total'] }, 100] }, 0] } } },
          { $sort: { total: -1 } }
        ],
        bdMetrics: [
          { $match: { assigned_user: { $exists: true, $ne: null } } },
          { $group: {
            _id: '$assigned_user',
            totalLeads: { $sum: 1 },
            converted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } },
            lost: { $sum: { $cond: [{ $eq: ['$lead_status', 'Lost'] }, 1, 0] } },
            avgScore: { $avg: '$lead_score' }
          }}
        ],
        summary: [
          { $group: {
            _id: null,
            totalLeads: { $sum: 1 },
            totalConverted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } },
            totalLost: { $sum: { $cond: [{ $eq: ['$lead_status', 'Lost'] }, 1, 0] } },
            totalVendors: { $sum: { $cond: [{ $eq: ['$type', 'vendor'] }, 1, 0] } },
            activeVendors: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'vendor'] }, '$active_seller'] }, 1, 0] } }
          }}
        ]
      }}
    ]),

    // 2. Activity $facet — merges heatmap + activity counts into 1
    Activity.aggregate([
      { $match: { created_at: dateFilter } },
      { $facet: {
        activityHeatmap: [
          { $group: { _id: { day: { $dayOfWeek: '$created_at' }, hour: { $hour: '$created_at' } }, count: { $sum: 1 } } }
        ],
        bdActivityCounts: [
          { $group: { _id: '$user_id', activities: { $sum: 1 } } }
        ]
      }}
    ]),

    // 3. NepalcanOrder $facet — delivered revenue, summary, cohorts in one scan.
    NepalcanOrder.aggregate([
      { $match: deliveredPreMatch(dateFilter) },
      { $set: { _deliveredAt: statusDateExpression('Delivered') } },
      { $match: { _deliveredAt: dateFilter } },
      { $facet: {
        revenueTrend: [
          { $group: { _id: { year: { $year: '$_deliveredAt' }, month: { $month: '$_deliveredAt' } }, revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } },
          { $sort: { '_id.year': 1, '_id.month': 1 } }
        ],
        totalRevenue: [
          { $group: { _id: null, total: { $sum: '$totalAmount' }, count: { $sum: 1 } } }
        ],
        customerFirstOrder: [
          { $group: { _id: '$customer', firstOrder: { $min: '$_deliveredAt' }, orderCount: { $sum: 1 }, totalSpent: { $sum: '$totalAmount' } } },
          { $match: { orderCount: { $gt: 0 } } },
          { $project: { firstOrderMonth: { $dateToString: { format: '%Y-%m', date: '$firstOrder' } }, orderCount: 1, totalSpent: 1, isRepeat: { $cond: [{ $gt: ['$orderCount', 1] }, true, false] } } },
          { $group: { _id: '$firstOrderMonth', totalCustomers: { $sum: 1 }, repeatCustomers: { $sum: { $cond: ['$isRepeat', 1, 0] } }, avgOrders: { $avg: '$orderCount' }, avgSpent: { $avg: '$totalSpent' } } },
          { $addFields: { retentionRate: { $cond: [{ $gt: ['$totalCustomers', 0] }, { $multiply: [{ $divide: ['$repeatCustomers', '$totalCustomers'] }, 100] }, 0] } } },
          { $sort: { _id: 1 } }
        ]
      }}
    ]),

    // 4. Revenue by source + BD revenue — one shared order scan and one lookup.
    NepalcanOrder.aggregate([
      { $match: deliveredPreMatch(dateFilter) },
      { $set: { _deliveredAt: statusDateExpression('Delivered') } },
      { $match: { _deliveredAt: dateFilter } },
      {
        $lookup: {
          from: 'leads',
          localField: 'vendor_lead_id',
          foreignField: '_id',
          as: 'lead',
          pipeline: [{ $project: { _id: 0, lead_source: 1, assigned_user: 1, category: 1 } }]
        }
      },
      { $unwind: { path: '$lead', preserveNullAndEmptyArrays: false } },
      { $facet: {
        revenueBySource: [
          { $group: { _id: '$lead.lead_source', revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } },
          { $sort: { revenue: -1 } }
        ],
        revenueByCategory: [
          { $match: { 'lead.category': { $exists: true, $ne: null } } },
          { $group: { _id: '$lead.category', revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } },
          { $sort: { revenue: -1 } }
        ],
        bdRevenue: [
          { $match: { 'lead.assigned_user': { $exists: true, $ne: null } } },
          { $group: { _id: '$lead.assigned_user', revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } }
        ]
      }}
    ]),

    // 5. Loss by BD (separate due to $lookup)
    Lead.aggregate([
      { $match: { lead_status: 'Lost', created_at: dateFilter } },
      { $group: { _id: '$assigned_user', count: { $sum: 1 } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      { $project: { name: '$user.name', count: 1 } },
      { $sort: { count: -1 } },
      { $limit: 10 }
    ]),

    // 6. Sync health
    SystemSyncLog.aggregate([
      { $match: { createdAt: dateFilter } },
      { $group: { _id: null, total: { $sum: 1 }, successful: { $sum: { $cond: ['$success', 1, 0] } }, failed: { $sum: { $cond: ['$success', 0, 1] } }, avgDurationMs: { $avg: '$durationMs' } } }
    ]),

    // 7. Sync timeline
    SystemSyncLog.aggregate([
      { $match: { createdAt: dateFilter } },
      { $project: { date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, success: 1, durationMs: 1 } },
      { $group: { _id: '$date', total: { $sum: 1 }, successful: { $sum: { $cond: ['$success', 1, 0] } }, avgDuration: { $avg: '$durationMs' } } },
      { $sort: { _id: 1 } },
      { $limit: 30 }
    ]),

    // 8. Active goals + their progress — runs in parallel with the other queries
    Goal.find({ status: 'active', $or: [{ end_date: { $gte: now } }, { end_date: null }] })
      .populate('assigned_to', 'name email')
      .sort({ start_date: -1 }).lean()
      .then(goals => computeGoalProgress(goals, now)),

    // 9. Active users
    User.find({ role: { $in: ['user', 'admin'] }, status: 'active' })
      .select('name role team').lean()
  ]);

  // --- Extract results from $facet outputs ---
  const ld = leadResult[0] || {};
  const funnel = ld.funnel || [];
  const monthlyTrends = ld.monthlyTrends || [];
  const sourceConversion = ld.sourceConversion || [];
  const categoryConversion = ld.categoryConversion || [];
  const dropReasons = ld.dropReasons || [];
  const scoreDistribution = ld.scoreDistribution || [];
  const avgConversionTime = ld.avgConversionTime || [];
  const vendorTrends = ld.vendorTrends || [];
  const stageVelocity = ld.stageVelocity || [];
  const stageVelocityConverted = ld.stageVelocityConverted || [];
  const lossBySource = ld.lossBySource || [];
  const lossByCategory = ld.lossByCategory || [];
  const lossTimeline = ld.lossTimeline || [];
  const sourceROI = ld.sourceROI || [];
  const bdMetrics = ld.bdMetrics || [];
  const summary = ld.summary?.[0] || {};

  const actData = activityResult[0] || {};
  const activityHeatmap = actData.activityHeatmap || [];
  const bdActivityCounts = actData.bdActivityCounts || [];

  const ordData = orderResult[0] || {};
  const revenueTrend = ordData.revenueTrend || [];
  const totalRevenue = ordData.totalRevenue || [];
  const customerFirstOrder = ordData.customerFirstOrder || [];

  const orderLeadData = orderLeadRevenueResult[0] || {};
  const revenueBySource = orderLeadData.revenueBySource || [];
  const revenueByCategoryRaw = orderLeadData.revenueByCategory || [];
  const bdRevenueAgg = orderLeadData.bdRevenue || [];

  // Enrich sourceROI with revenue data
  const revenueSourceMap = {};
  for (const r of revenueBySource) {
    if (r._id) revenueSourceMap[r._id] = r;
  }
  const enrichedSourceROI = sourceROI.map(s => ({
    ...s,
    revenue: revenueSourceMap[s._id]?.revenue || 0,
    orders: revenueSourceMap[s._id]?.orders || 0
  }));

  // Build BD comparison data
  const activityMap = {};
  for (const a of bdActivityCounts) activityMap[a._id?.toString()] = a.activities;
  const revenueMap = {};
  for (const r of bdRevenueAgg) revenueMap[r._id?.toString()] = r;

  const bdComparison = bdMetrics.map(m => {
    const userId = m._id?.toString();
    const rev = revenueMap[userId] || { revenue: 0, orders: 0 };
    const userInfo = allUsers.find(u => u._id?.toString() === userId);
    return {
      user_id: userId,
      user_name: userInfo?.name || 'Unknown',
      user_team: userInfo?.team || '',
      totalLeads: m.totalLeads,
      converted: m.converted,
      lost: m.lost,
      conversionRate: m.totalLeads > 0 ? Math.round((m.converted / m.totalLeads) * 1000) / 10 : 0,
      avgLeadScore: Math.round(m.avgScore || 0),
      activities: activityMap[userId] || 0,
      revenue: rev.revenue || 0,
      orders: rev.orders || 0
    };
  });

  const teamAvg = bdComparison.length > 0 ? {
    totalLeads: Math.round(bdComparison.reduce((s, b) => s + b.totalLeads, 0) / bdComparison.length),
    converted: Math.round(bdComparison.reduce((s, b) => s + b.converted, 0) / bdComparison.length),
    conversionRate: Math.round(bdComparison.reduce((s, b) => s + b.conversionRate, 0) / bdComparison.length * 10) / 10,
    avgLeadScore: Math.round(bdComparison.reduce((s, b) => s + b.avgLeadScore, 0) / bdComparison.length),
    activities: Math.round(bdComparison.reduce((s, b) => s + b.activities, 0) / bdComparison.length),
    revenue: Math.round(bdComparison.reduce((s, b) => s + b.revenue, 0) / bdComparison.length),
    orders: Math.round(bdComparison.reduce((s, b) => s + b.orders, 0) / bdComparison.length)
  } : {};

  const data = {
    period,
    summary: {
      totalLeads: summary.totalLeads || 0,
      totalConverted: summary.totalConverted || 0,
      totalLost: summary.totalLost || 0,
      totalVendors: summary.totalVendors || 0,
      activeVendors: summary.activeVendors || 0,
      conversionRate: summary.totalLeads > 0 ? ((summary.totalConverted / summary.totalLeads) * 100).toFixed(1) : 0,
      totalRevenue: totalRevenue[0]?.total || 0,
      totalOrders: totalRevenue[0]?.count || 0,
      avgConversionDays: avgConversionTime[0]?.avgDays?.toFixed(1) || 0
    },
    funnel,
    monthlyTrends,
    sourceConversion,
    categoryConversion,
    dropReasons,
    activityHeatmap,
    revenueTrend,
    scoreDistribution,
    vendorTrends,
    goals: goalProgress,
    stageVelocity,
    stageVelocityConverted,
    lossAnalysis: { byBD: lossByBD, bySource: lossBySource, byCategory: lossByCategory, timeline: lossTimeline },
    sourceROI: enrichedSourceROI,
    syncHealth: syncHealth[0] || { total: 0, successful: 0, failed: 0, avgDurationMs: 0 },
    syncTimeline,
    bdComparison: { users: bdComparison, teamAvg },
    customerCohorts: customerFirstOrder
  };

  const { kpis, insights } = buildAnalystView(data);
  const salesComparison = buildSalesComparison(data, revenueByCategoryRaw);

  const activitiesTotal = activityHeatmap.reduce((sum, h) => sum + (h.count || 0), 0);

  return {
    ...data,
    salesComparison,
    kpis,
    insights,
    dataCoverage: {
      leads: data.summary.totalLeads,
      vendors: data.summary.totalVendors,
      deliveredOrders: data.summary.totalOrders,
      activities: activitiesTotal,
      activeUsers: allUsers.length
    },
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt
  };
};

// ── Lightweight summary (first paint on a cold cache) ──────────────────────
const buildAnalyticsSummary = async (period = 'all') => {
  const startedAt = Date.now();
  const now = new Date();
  const dateFilter = { $gte: periodToStartDate(period, now) };

  const [leadResult, orderAgg] = await Promise.all([
    Lead.aggregate([
      { $match: { created_at: dateFilter } },
      { $facet: {
        summary: [
          { $group: {
            _id: null,
            totalLeads: { $sum: 1 },
            totalConverted: { $sum: { $cond: [{ $in: ['$lead_status', ['Activated', 'Active Seller']] }, 1, 0] } },
            totalLost: { $sum: { $cond: [{ $eq: ['$lead_status', 'Lost'] }, 1, 0] } },
            totalVendors: { $sum: { $cond: [{ $eq: ['$type', 'vendor'] }, 1, 0] } },
            activeVendors: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'vendor'] }, '$active_seller'] }, 1, 0] } }
          }}
        ],
        avgConversionTime: [
          { $match: { converted_at: { $exists: true, $ne: null } } },
          { $project: { daysToConvert: { $divide: [{ $subtract: ['$converted_at', '$created_at'] }, 86400000] } } },
          { $group: { _id: null, avgDays: { $avg: '$daysToConvert' } } }
        ]
      }}
    ]),
    NepalcanOrder.aggregate([
      { $match: deliveredPreMatch(dateFilter) },
      { $set: { _deliveredAt: statusDateExpression('Delivered') } },
      { $match: { _deliveredAt: dateFilter } },
      { $group: { _id: null, total: { $sum: '$totalAmount' }, count: { $sum: 1 } } }
    ])
  ]);

  const ld = leadResult[0] || {};
  const s = ld.summary?.[0] || {};
  const totalLeads = s.totalLeads || 0;
  const totalConverted = s.totalConverted || 0;
  const totalRevenue = orderAgg[0]?.total || 0;
  const totalOrders = orderAgg[0]?.count || 0;
  const conversionRate = totalLeads > 0 ? ((totalConverted / totalLeads) * 100).toFixed(1) : 0;

  const summary = {
    totalLeads,
    totalConverted,
    totalLost: s.totalLost || 0,
    totalVendors: s.totalVendors || 0,
    activeVendors: s.activeVendors || 0,
    conversionRate,
    totalRevenue,
    totalOrders,
    avgConversionDays: ld.avgConversionTime?.[0]?.avgDays?.toFixed(1) || 0
  };

  return {
    period,
    summary,
    kpis: {
      avgOrderValue: totalOrders > 0 ? round(totalRevenue / totalOrders, 0) : 0,
      revenuePerConversion: totalConverted > 0 ? round(totalRevenue / totalConverted, 0) : 0,
      revenuePerLead: totalLeads > 0 ? round(totalRevenue / totalLeads, 0) : 0,
      repeatCustomerRate: 0,
      activeSellerRate: summary.totalVendors > 0 ? round((summary.activeVendors / summary.totalVendors) * 100, 1) : 0,
      syncSuccessRate: 0,
      leadGrowthPct: null,
      conversionGrowthPct: null,
      revenueGrowthPct: null,
      ordersGrowthPct: null,
      aovGrowthPct: null,
      lostLeads: summary.totalLost
    },
    insights: [],
    partial: true,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt
  };
};

// ── Snapshots ────────────────────────────────────────────────────────────────
const isSnapshotFresh = (snapshot) => {
  if (!snapshot?.generatedAt) return false;
  return Date.now() - new Date(snapshot.generatedAt).getTime() < SNAPSHOT_TTL_MS;
};

const saveSnapshot = async (period, data) => {
  await AnalyticsSnapshot.findByIdAndUpdate(
    period,
    { _id: period, period, data, generatedAt: new Date(), durationMs: data.durationMs || 0 },
    { upsert: true }
  );
  return data;
};

const computeAndSaveSnapshot = async (period) => {
  if (inFlight.has(period)) return inFlight.get(period);
  const promise = (async () => {
    const data = await buildAnalyticsData(period);
    await saveSnapshot(period, data);
    return data;
  })();
  inFlight.set(period, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(period);
  }
};

const refreshSnapshot = async (period) => {
  try {
    const data = await computeAndSaveSnapshot(period);
    console.log(`[Analytics] Snapshot refreshed for "${period}" in ${data.durationMs}ms`);
    return data;
  } catch (err) {
    console.error(`[Analytics] Failed to refresh "${period}" snapshot:`, err.message);
    return null;
  }
};

const refreshAllSnapshots = async () => {
  const results = [];
  for (const period of PERIODS) {
    const data = await refreshSnapshot(period);
    if (data) results.push(period);
  }
  return results;
};

const getAnalyticsData = async (period = 'all', { refresh = false } = {}) => {
  const key = PERIODS.includes(period) ? period : 'all';
  if (refresh) {
    const data = await computeAndSaveSnapshot(key);
    return { ...data, cached: false, stale: false };
  }

  const snapshot = await AnalyticsSnapshot.findById(key).lean();
  if (snapshot && snapshot.data) {
    if (isSnapshotFresh(snapshot)) {
      return { ...snapshot.data, generatedAt: snapshot.generatedAt, cached: true, stale: false };
    }
    // Serve stale snapshot immediately and refresh in the background.
    refreshSnapshot(key);
    return { ...snapshot.data, generatedAt: snapshot.generatedAt, cached: true, stale: true };
  }

  const data = await computeAndSaveSnapshot(key);
  return { ...data, cached: false, stale: false };
};

const getAnalyticsSummary = async (period = 'all') => {
  const key = PERIODS.includes(period) ? period : 'all';
  const snapshot = await AnalyticsSnapshot.findById(key).lean();
  if (snapshot && snapshot.data) {
    const fresh = isSnapshotFresh(snapshot);
    if (!fresh) refreshSnapshot(key);
    const d = snapshot.data;
    return {
      period: key,
      summary: d.summary,
      kpis: d.kpis,
      insights: d.insights || [],
      dataCoverage: d.dataCoverage,
      generatedAt: snapshot.generatedAt,
      cached: true,
      stale: !fresh,
      partial: false
    };
  }
  return buildAnalyticsSummary(key);
};

// ── Background scheduler ─────────────────────────────────────────────────────
const startAnalyticsScheduler = () => {
  if (schedulerTimer) return;
  startupTimer = setTimeout(() => {
    refreshAllSnapshots();
  }, SCHEDULER_STARTUP_DELAY_MS);
  schedulerTimer = setInterval(() => {
    refreshAllSnapshots();
  }, SCHEDULER_INTERVAL_MS);
  console.log(`[Analytics] Scheduler started (every ${SCHEDULER_INTERVAL_MS / 60000} min)`);
};

const stopAnalyticsScheduler = () => {
  if (startupTimer) clearTimeout(startupTimer);
  if (schedulerTimer) clearInterval(schedulerTimer);
  startupTimer = null;
  schedulerTimer = null;
};

module.exports = {
  PERIODS,
  buildAnalyticsData,
  buildAnalyticsSummary,
  getAnalyticsData,
  getAnalyticsSummary,
  refreshSnapshot,
  refreshAllSnapshots,
  startAnalyticsScheduler,
  stopAnalyticsScheduler
};
