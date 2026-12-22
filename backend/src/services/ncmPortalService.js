const axios = require('axios');
const { lifecycleFields, mergeStatusHistory } = require('../utils/orderLifecycle');

const BASE = 'https://portal.nepalcanmove.com';
const LOGIN_URL = `${BASE}/login/`;

let cachedSession = null;
let cachedAt = 0;
const SESSION_TTL_MS = 25 * 60 * 1000; // 25 min, refresh before typical expiry

const clean = (value) => String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const parseSetCookies = (setCookieHeaders = []) => {
  const jar = {};
  for (const raw of setCookieHeaders) {
    const part = String(raw).split(';')[0];
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) jar[name] = value;
  }
  return jar;
};

const cookieHeader = (jar) => Object.entries(jar)
  .filter(([, v]) => v != null && v !== '')
  .map(([k, v]) => `${k}=${v}`)
  .join('; ');

const mergeCookies = (jar, setCookieHeaders = []) => Object.assign(jar, parseSetCookies(setCookieHeaders));

const extractForm = (html) => {
  const formMatch = html.match(/<form[\s\S]*?action="([^"]*\/login\/?)"[\s\S]*?<\/form>/i) || html.match(/<form[\s\S]*?<\/form>/i);
  const formHtml = formMatch ? formMatch[0] : html;
  const actionMatch = formHtml.match(/action="([^"]*)"/i);
  const action = actionMatch ? actionMatch[1] : '/login/';
  const inputs = {};
  const inputRe = /<input\b[^>]*>/gi;
  let m;
  while ((m = inputRe.exec(formHtml))) {
    const tag = m[0];
    const name = (tag.match(/name="([^"]*)"/i) || [])[1];
    if (!name) continue;
    const value = (tag.match(/value="([^"]*)"/i) || [])[1] || '';
    inputs[name] = value;
  }
  return { action, inputs };
};

const getCreds = () => {
  const email = process.env.NCM_EMAIL;
  const password = process.env.NCM_PASSWORD;
  if (!email || !password) {
    throw new Error('NCM_EMAIL and NCM_PASSWORD must be set in environment');
  }
  return { email, password };
};

let loginInFlight = null;

const doLogin = async () => {
  const jar = {};
  const loginPage = await axios.get(LOGIN_URL, {
    timeout: 30000,
    headers: { 'User-Agent': 'Mozilla/5.0' },
    maxRedirects: 5,
    validateStatus: () => true
  });
  mergeCookies(jar, loginPage.headers['set-cookie']);
  if (loginPage.status >= 400) {
    throw new Error(`NCM login page failed: ${loginPage.status}`);
  }

  const { action, inputs } = extractForm(loginPage.data || '');
  const { email, password } = getCreds();
  const payload = new URLSearchParams();
  for (const [k, v] of Object.entries(inputs)) payload.set(k, v);
  payload.set('email', email);
  payload.set('password', password);
  if (jar.csrftoken && !payload.get('csrfmiddlewaretoken')) payload.set('csrfmiddlewaretoken', jar.csrftoken);

  const postUrl = action.startsWith('http') ? action : `${BASE}${action.startsWith('/') ? action : `/${action}`}`;
  const loginRes = await axios.post(postUrl, payload.toString(), {
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': cookieHeader(jar),
      'Referer': LOGIN_URL
    },
    maxRedirects: 0,
    validateStatus: () => true
  });
  mergeCookies(jar, loginRes.headers['set-cookie']);

  // Follow one redirect manually to confirm login landed on authenticated page
  if ([301, 302, 303, 307, 308].includes(loginRes.status) && loginRes.headers.location) {
    const nextUrl = loginRes.headers.location.startsWith('http') ? loginRes.headers.location : `${BASE}${loginRes.headers.location}`;
    const followRes = await axios.get(nextUrl, {
      timeout: 30000,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Cookie': cookieHeader(jar) },
      maxRedirects: 5,
      validateStatus: () => true
    });
    mergeCookies(jar, followRes.headers['set-cookie']);
  }

  if (!jar.sessionid) {
    throw new Error('NCM login failed: sessionid not received');
  }

  cachedSession = jar;
  cachedAt = Date.now();
  return jar;
};

// Coalesce concurrent logins so the batch workers do not race each other
// through the portal login form when the session is cold or expires.
const login = async (force = false) => {
  if (!force && cachedSession && cachedSession.sessionid && (Date.now() - cachedAt) < SESSION_TTL_MS) {
    return cachedSession;
  }
  if (loginInFlight) return loginInFlight;
  loginInFlight = doLogin().finally(() => { loginInFlight = null; });
  return loginInFlight;
};

const isLoginRedirect = (response) => {
  const finalUrl = response?.request?.res?.responseUrl || response?.config?.url || '';
  return /\/accounts\/login|\/login/.test(finalUrl);
};

const fetchOrderHtml = async (orderId, attempt = 0, failedSessionAt = null) => {
  // Only force a fresh login if another worker has not already refreshed the
  // shared session since this request failed.
  const jar = await login(attempt > 0 && cachedAt === failedSessionAt);
  const sessionAt = cachedAt;
  const url = `${BASE}/accounts/staffs/order/${encodeURIComponent(orderId)}`;
  const res = await axios.get(url, {
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Cookie': cookieHeader(jar),
      'Referer': `${BASE}/accounts/staffs/orders`
    },
    maxRedirects: 5,
    validateStatus: () => true
  });

  const finalUrl = res.request?.res?.responseUrl || url;
  if (res.status === 302 || isLoginRedirect({ ...res, request: { res: { responseUrl: finalUrl } } })) {
    if (attempt === 0) return fetchOrderHtml(orderId, 1, sessionAt);
    throw new Error('NCM session expired and re-login failed');
  }
  if (res.status >= 400) {
    const err = new Error(`NCM order fetch failed: ${res.status}`);
    err.status = res.status;
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }
  return { html: res.data || '', finalUrl };
};

const parseInfoRows = (html) => {
  const rows = {};
  const re = /<div class="info-row">[\s\S]*?<span class="info-label">(.*?)<\/span>[\s\S]*?<span class="info-value"[^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/div>/gi;
  let m;
  while ((m = re.exec(html))) {
    const key = clean(m[1]);
    const value = clean(m[2]);
    if (key) rows[key] = value;
  }
  return rows;
};

const extractDivContent = (html, startIndex) => {
  // startIndex points at '<div ...>'
  const openTagRe = /<div\b/gi;
  const closeTagRe = /<\/div>/gi;
  let depth = 0;
  let i = startIndex;
  while (i < html.length) {
    openTagRe.lastIndex = i;
    closeTagRe.lastIndex = i;
    const open = openTagRe.exec(html);
    const close = closeTagRe.exec(html);
    if (!close) break;
    if (open && open.index < close.index) {
      depth++;
      i = open.index + 4;
    } else {
      depth--;
      if (depth === 0) {
        // content is between end of opening tag and close.index
        const openEnd = html.indexOf('>', startIndex);
        return html.slice(openEnd + 1, close.index);
      }
      i = close.index + 6;
    }
  }
  return '';
};

const parseCardBody = (html, title) => {
  const safe = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const starts = [...html.matchAll(/<div class="detail-card">/gi)].map(m => m.index);
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = starts[i + 1] || html.length;
    const block = html.slice(start, end);
    const headerRe = new RegExp(`<h6[^>]*class="card-header-title"[^>]*>[\\s\\S]*?${safe}[\\s\\S]*?<\\/h6>`, 'i');
    if (!headerRe.test(block)) continue;
    const bodyIdx = block.search(/<div class="card-body">/i);
    if (bodyIdx === -1) return '';
    return extractDivContent(block, bodyIdx);
  }
  return '';
};

const parseTimeline = (html) => {
  const body = parseCardBody(html, 'Order Status');
  if (!body) return [];
  const items = [];
  const re = /<div class="timeline-item">[\s\S]*?<div class="timeline-status">(.*?)<\/div>[\s\S]*?<div class="timeline-meta">(.*?)<\/div>[\s\S]*?<\/div>/gi;
  let m;
  while ((m = re.exec(body))) {
    items.push({ status: clean(m[1]), at: clean(m[2]) });
  }
  return items;
};

const parseSimpleLogCard = (html, title) => {
  const body = parseCardBody(html, title);
  if (!body) return [];
  const text = clean(body);
  if (!text || /no price changes|no redirects yet|no comments yet|no sms sent/i.test(text)) return [];
  // Split on date-like endings or keep as single entry
  const parts = body.split(/<div class="comment-item">|<div class="timeline-item">|<hr\s*\/?>/i)
    .map(x => clean(x))
    .filter(x => x && !/no price changes|no redirects yet/i.test(x));
  return parts.length ? parts.map(text => ({ text })) : [{ text }];
};

const parseRoute = (html) => {
  const routeMatch = html.match(/<i class="fas fa-map-marker-alt[^"]*"[^>]*><\/i>\s*([^<&]+?)\s*&rarr;\s*([^<]+)/i);
  const branches = [...html.matchAll(/<div class="route-branch">(.*?)<\/div>/gi)].map(m => clean(m[1])).filter(Boolean);
  return {
    origin: clean(routeMatch?.[1]) || branches[0] || null,
    destination: clean(routeMatch?.[2]) || branches[1] || null
  };
};

const parseOrderPage = (html, orderId) => {
  if (!html || typeof html !== 'string') {
    throw new Error('NCM order page returned no HTML');
  }
  // Guard against maintenance/login/error pages being persisted as an empty
  // portal snapshot. Real order pages contain at least one known widget.
  const hasKnownMarkup = /class="(?:info-row|detail-card|route-branch|timeline-item)/i.test(html);
  if (!hasKnownMarkup) {
    const err = new Error('NCM order page returned unexpected content');
    err.retryable = true;
    throw err;
  }
  const info = parseInfoRows(html);
  const route = parseRoute(html);
  const priceChangeLogs = parseSimpleLogCard(html, 'Price Change Logs');
  const redirectLogs = parseSimpleLogCard(html, 'Redirect Logs');
  const statusTimeline = parseTimeline(html);
  return {
    portalOrderId: String(orderId),
    vendorOrderId: info['Vendor Order ID'] || null,
    originBranch: route.origin,
    destinationBranch: route.destination,
    receiver: info['Receiver'] || null,
    receiverPhone: info['Phone'] || null,
    address: info['Address'] || null,
    weight: info['Weight'] || null,
    deliveryCharge: info['Delivery Charge'] || null,
    deliveryType: info['Delivery Type'] || null,
    destinationBranchPhone: info['Dest. Branch Ph.'] || null,
    priceChangeLogs,
    redirectLogs,
    statusTimeline,
    portalStatus: statusTimeline[0]?.status || null,
    syncedAt: new Date().toISOString()
  };
};

const NCM_FETCH_RETRIES = Math.max(0, Math.min(parseInt(process.env.NCM_FETCH_RETRIES, 10) || 2, 5));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getOrderDetails = async (orderId) => {
  let lastError = null;
  for (let attempt = 0; attempt <= NCM_FETCH_RETRIES; attempt++) {
    try {
      const { html, finalUrl } = await fetchOrderHtml(orderId);
      const parsed = parseOrderPage(html, orderId);
      parsed.sourceUrl = finalUrl;
      return parsed;
    } catch (err) {
      lastError = err;
      const status = err.status ?? err.response?.status;
      const message = String(err.message || '');
      const retryable = err.retryable ?? (
        !message.includes('NCM login') &&
        !message.includes('NCM_EMAIL') &&
        (!status || status === 429 || status >= 500)
      );
      if (attempt >= NCM_FETCH_RETRIES || !retryable) throw err;
      await sleep(400 * Math.pow(2, attempt));
    }
  }
  throw lastError;
};

const toPortalUpdate = (parsed) => ({
  ncmOriginBranch: parsed.originBranch || null,
  ncmDestinationBranch: parsed.destinationBranch || null,
  ncmWeight: parsed.weight || null,
  ncmDeliveryCharge: parsed.deliveryCharge || null,
  ncmDeliveryType: parsed.deliveryType || null,
  ncmPortalStatus: parsed.portalStatus || null,
  ncmPriceChangeLogs: Array.isArray(parsed.priceChangeLogs) ? parsed.priceChangeLogs : [],
  ncmRedirectLogs: Array.isArray(parsed.redirectLogs) ? parsed.redirectLogs : [],
  ncmStatusTimeline: Array.isArray(parsed.statusTimeline) ? parsed.statusTimeline : [],
  ncmPortalSyncedAt: new Date()
});

const normalizeWeight = (value) => {
  if (value == null) return null;
  const str = String(value).toLowerCase().replace(/,/g, '').trim();
  const m = str.match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (Number.isNaN(num)) return null;
  // assume kg if contains kg, else if grams/g convert; if just number, treat as kg
  if (str.includes('kg')) return num;
  if (str.includes('gm') || str.includes('gram') || /\bg\b/.test(str)) return num / 1000;
  return num;
};

const getOurWeight = (order) => {
  return order.ourWeight
    || order.weight
    || order.detailData?.weight
    || order.rawData?.weight
    || order.trackingData?.weight
    || null;
};

// NCM portal sync is for logistics/return states; Confirmed is a first-class
// status now and can already carry external logistics IDs from tracking.
const DEFAULT_PORTAL_STATUSES = ['Confirmed', 'Processing'];

const syncOrderFromPortal = async (order, { allowedStatuses = DEFAULT_PORTAL_STATUSES, force = false } = {}) => {
  const NepalcanOrder = require('../models/NepalcanOrder');
  const promotedNcm = order.ncmManualOrderId
    || order.ncmOrderId
    || order.rawData?.externalNonHeavyLogisticsId
    || order.detailData?.externalNonHeavyLogisticsId
    || order.trackingData?.externalNonHeavyLogisticsId
    || null;
  const promotedNcl = order.nclOrderId
    || order.rawData?.externalLogisticsOrderId
    || order.detailData?.externalLogisticsOrderId
    || order.trackingData?.externalLogisticsOrderId
    || null;
  const portalId = promotedNcm || promotedNcl;
  if (!portalId) return { skipped: true, reason: 'no_external_id' };
  if (!force && !allowedStatuses.includes(order.orderStatus)) return { skipped: true, reason: 'status_not_allowed' };

  const parsed = await getOrderDetails(portalId);
  const update = toPortalUpdate(parsed);
  if (!order.ncmOrderId && promotedNcm && !order.ncmManualOrderId) update.ncmOrderId = String(promotedNcm).trim();
  if (!order.nclOrderId && promotedNcl) update.nclOrderId = String(promotedNcl).trim();

  // Weight comparison (our weight vs NCM)
  const ourWeight = getOurWeight(order);
  if (ourWeight != null) update.ourWeight = String(ourWeight);
  const ourW = normalizeWeight(ourWeight);
  const ncmW = normalizeWeight(update.ncmWeight);
  if (ourW != null) update.ourWeightKg = ourW;
  if (ncmW != null) update.ncmWeightKg = ncmW;
  if (ourW != null && ncmW != null) {
    update.weightMismatch = Math.abs(ourW - ncmW) > 0.001;
  } else {
    update.weightMismatch = false;
  }

  try {
    const { classifyAndGetDetails } = require('./cityCategoryService');
    const classification = await classifyAndGetDetails({
      originBranch: order.originBranch,
      originBranchName: order.originBranchName,
      destinationBranch: order.destinationBranch,
      destinationBranchName: order.destinationBranchName,
      ncmOriginBranch: update.ncmOriginBranch,
      ncmDestinationBranch: update.ncmDestinationBranch,
    });
    update.ncmRouteMismatch = classification.ncmRouteMismatch;
    update.ncmRouteMismatchDetails = classification.ncmRouteMismatchDetails;
    if (classification.cityCategory) update.cityCategory = classification.cityCategory;
  } catch (_) {}

  // Derive status from NCM portal signals (return flow / delivered)
  const portalStatusNorm = String(update.ncmPortalStatus || '').toLowerCase().trim();
  const timeline = Array.isArray(update.ncmStatusTimeline) ? update.ncmStatusTimeline : [];
  const timelineNorm = timeline.map(t => String(t?.status || '').toLowerCase());
  const allPortalSignals = [portalStatusNorm, ...timelineNorm].filter(Boolean);
  const hasReturnSignal = allPortalSignals.some(s => s.includes('return') || s.includes('rtv') || s.includes('sent to vendor'));
  const hasTerminalReturn = allPortalSignals.some(s => s === 'return delivered' || s === 'rtv delivered' || s.includes('returned to vendor') || s.includes('return complete'));
  const isPortalDelivered = portalStatusNorm === 'delivered';

  const now = new Date();

  // Bulk callers can pass narrow projections; fetch the lifecycle fields only
  // when the portal reports a state change and the caller did not load them.
  let baseOrder = order;
  const needsLifecycleFields = (hasReturnSignal || isPortalDelivered) && (
    !Array.isArray(order.statusHistory) ||
    order.totalAmount === undefined ||
    order.customer === undefined ||
    order.deliveredAt === undefined ||
    order.isRTV === undefined
  );
  if (needsLifecycleFields) {
    const fresh = await NepalcanOrder.findById(order._id)
      .select('orderStatus statusHistory trackingData confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt totalAmount customer rawData isRTV')
      .lean();
    if (fresh) baseOrder = { ...order, ...fresh };
  }

  let nextStatus = null;
  if (hasReturnSignal) {
    update.isRTV = true;
    if (isPortalDelivered || hasTerminalReturn) {
      nextStatus = 'Return Delivered';
    } else if (allPortalSignals.some(s => s.includes('return processing') || s.includes('sent to vendor') || s.includes('return in progress'))) {
      nextStatus = 'Return Processing';
    } else {
      // Arrived at RETURN..., Returned to Warehouse, Dispatched to RETURN... etc.
      nextStatus = 'Returning';
    }
  } else if (isPortalDelivered) {
    nextStatus = (order.isRTV || baseOrder.isRTV || order.rawData?.isRTV || baseOrder.rawData?.isRTV) ? 'Return Delivered' : 'Delivered';
  }

  const statusChanged = Boolean(nextStatus && nextStatus !== order.orderStatus);

  if (nextStatus) {
    update.orderStatus = nextStatus;
    update.statusSource = 'logistics_api';
    const history = Array.isArray(baseOrder.statusHistory) ? baseOrder.statusHistory : [];
    const merged = statusChanged
      ? mergeStatusHistory(history, [{ status: nextStatus, timestamp: now, source: 'ncm_portal', accuracy: 'estimated' }])
      : mergeStatusHistory(history);
    if (statusChanged && merged.length) update.statusHistory = merged;
    const lifecycle = lifecycleFields({
      ...baseOrder,
      orderStatus: nextStatus,
      statusHistory: statusChanged ? merged : history
    });
    for (const field of ['confirmedAt', 'processingAt', 'shippedAt', 'deliveredAt', 'cancelledAt', 'returnedAt']) {
      if (lifecycle[field]) update[field] = lifecycle[field];
    }
    if (nextStatus === 'Delivered' && !update.deliveredAt) update.deliveredAt = now;
    if (nextStatus === 'Return Delivered' && !update.returnedAt) update.returnedAt = now;
  }

  const prevForStats = baseOrder && baseOrder.totalAmount !== undefined && baseOrder.customer !== undefined
    ? baseOrder
    : await NepalcanOrder.findById(order._id).select('orderStatus totalAmount customer deliveredAt').lean();
  await NepalcanOrder.updateOne({ _id: order._id }, { $set: update });
  if (prevForStats) {
    try {
      const { applyOrderChanges } = require('./nepalcanOrderStatsService');
      await applyOrderChanges([{ prev: prevForStats, next: { ...prevForStats, ...update } }]);
    } catch (statsErr) {
      console.error(`[NCM Portal Sync] stats update ${order.orderId}:`, statsErr.message);
    }
  }
  return { synced: true, portalId, update };
};

const syncProcessingOrdersFromPortal = async ({ limit = 50, delayMs = 0, force = false, staleMs = 60 * 60 * 1000, statuses = DEFAULT_PORTAL_STATUSES, concurrency = 5 } = {}) => {
  const NepalcanOrder = require('../models/NepalcanOrder');
  const allowedStatuses = Array.isArray(statuses) && statuses.length ? statuses : DEFAULT_PORTAL_STATUSES;
  const externalIdFilter = {
    $or: [
      { ncmManualOrderId: { $nin: [null, ''] } },
      { ncmOrderId: { $nin: [null, ''] } },
      { nclOrderId: { $nin: [null, ''] } },
      { 'rawData.externalNonHeavyLogisticsId': { $nin: [null, ''] } },
      { 'rawData.externalLogisticsOrderId': { $nin: [null, ''] } },
      { 'detailData.externalNonHeavyLogisticsId': { $nin: [null, ''] } },
      { 'detailData.externalLogisticsOrderId': { $nin: [null, ''] } },
      { 'trackingData.externalNonHeavyLogisticsId': { $nin: [null, ''] } },
      { 'trackingData.externalLogisticsOrderId': { $nin: [null, ''] } }
    ]
  };
  const baseFilter = {
    orderStatus: { $in: allowedStatuses },
    ...externalIdFilter
  };
  const staleCutoff = new Date(Date.now() - staleMs);
  const filter = force
    ? baseFilter
    : {
        ...baseFilter,
        $and: [
          {
            $or: [
              { ncmPortalSyncedAt: null },
              { ncmPortalSyncedAt: { $exists: false } },
              { ncmPortalSyncedAt: { $lt: staleCutoff } }
            ]
          }
        ]
      };

  const [orders, eligibleTotal] = await Promise.all([
    NepalcanOrder.find(filter)
      .select('_id orderId orderStatus ncmOrderId ncmManualOrderId nclOrderId ncmPortalSyncedAt isRTV ourWeight originBranch originBranchName destinationBranch destinationBranchName statusHistory confirmedAt processingAt shippedAt deliveredAt cancelledAt returnedAt totalAmount customer rawData.externalNonHeavyLogisticsId rawData.externalLogisticsOrderId rawData.weight detailData.externalNonHeavyLogisticsId detailData.externalLogisticsOrderId detailData.weight trackingData.externalNonHeavyLogisticsId trackingData.externalLogisticsOrderId trackingData.weight')
      .sort({ ncmPortalSyncedAt: 1, _id: 1 })
      .limit(limit)
      .lean(),
    NepalcanOrder.countDocuments(filter)
  ]);

  const results = { total: orders.length, eligibleTotal, synced: 0, skipped: 0, failed: 0, errors: [] };
  const MAX_ERRORS = Math.max(1, Math.min(parseInt(process.env.NCM_SYNC_MAX_ERRORS, 10) || 50, 200));
  const maxWorkers = Math.max(1, Math.min(parseInt(concurrency) || 1, 10));
  let next = 0;

  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= orders.length) return;
      const order = orders[i];
      try {
        const r = await syncOrderFromPortal(order, { allowedStatuses });
        if (r.synced) results.synced++;
        else results.skipped++;
      } catch (err) {
        results.failed++;
        if (results.errors.length < MAX_ERRORS) {
          results.errors.push({ orderId: order.orderId, portalId: order.ncmManualOrderId || order.ncmOrderId || order.nclOrderId, message: err.message });
        }
      }
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  };

  await Promise.all(Array.from({ length: Math.min(maxWorkers, orders.length || 1) }, () => worker()));
  return results;
};

module.exports = {
  login,
  getOrderDetails,
  parseOrderPage,
  syncOrderFromPortal,
  syncProcessingOrdersFromPortal,
  DEFAULT_PORTAL_STATUSES,
  clearSession: () => { cachedSession = null; cachedAt = 0; }
};
