// NCM portal parser/retry/error-cap tests. Run: node scripts/verify-ncm-portal-parser.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NCM_EMAIL = process.env.NCM_EMAIL || 'test@example.com';
process.env.NCM_PASSWORD = process.env.NCM_PASSWORD || 'test-password';
process.env.NCM_FETCH_RETRIES = '1';
process.env.NCM_SYNC_MAX_ERRORS = '2';

const axios = require(require.resolve('axios', { paths: [path.join(__dirname, '..', 'backend')] }));
const NepalcanOrder = require('../backend/src/models/NepalcanOrder');
const SyncJob = require('../backend/src/models/SyncJob');
const ncm = require('../backend/src/services/ncmPortalService');

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'ncm-order-page.html'), 'utf8');

// ── Parser validation and fixture coverage ──────────────────────────────
const parsed = ncm.parseOrderPage(fixture, 'NCM-123');
assert.strictEqual(parsed.portalOrderId, 'NCM-123');
assert.strictEqual(parsed.vendorOrderId, 'NEP-ORD-1001');
assert.strictEqual(parsed.receiver, 'Sita Sharma');
assert.strictEqual(parsed.receiverPhone, '9800000000');
assert.strictEqual(parsed.address, 'Lakeside, Pokhara');
assert.strictEqual(parsed.weight, '1.25 kg');
assert.strictEqual(parsed.deliveryCharge, 'Rs. 180');
assert.strictEqual(parsed.deliveryType, 'Door to Door');
assert.strictEqual(parsed.destinationBranchPhone, '061-555555');
assert.strictEqual(parsed.originBranch, 'Kathmandu Warehouse');
assert.strictEqual(parsed.destinationBranch, 'Pokhara Branch');
assert.strictEqual(parsed.portalStatus, 'Delivered');
assert.deepStrictEqual(parsed.statusTimeline.map(t => t.status), ['Delivered', 'Confirmed', 'Pending']);
assert.strictEqual(parsed.priceChangeLogs.length, 1);
assert.ok(parsed.priceChangeLogs[0].text.includes('Price changed'));

assert.throws(
  () => ncm.parseOrderPage('', 'NCM-123'),
  (error) => /no HTML/i.test(error.message),
  'empty body must be rejected'
);
assert.throws(
  () => ncm.parseOrderPage('<html><body><h1>Maintenance</h1></body></html>', 'NCM-123'),
  (error) => /unexpected content/i.test(error.message) && error.retryable === true,
  'unexpected HTML must be rejected as retryable'
);
assert.deepStrictEqual(ncm.DEFAULT_PORTAL_STATUSES, ['Confirmed', 'Processing']);

// Schema/index contract for the NCM sync query and job TTL cleanup.
const orderIndexes = NepalcanOrder.schema.indexes();
assert.ok(
  orderIndexes.some(([fields]) => fields.orderStatus === 1 && fields.ncmPortalSyncedAt === 1),
  'NepalcanOrder must index { orderStatus: 1, ncmPortalSyncedAt: 1 }'
);
const jobIndexes = SyncJob.schema.indexes();
assert.ok(
  jobIndexes.some(([fields, options]) => fields.completed_at === 1 && options?.expireAfterSeconds === 30 * 24 * 60 * 60),
  'SyncJob must expire finished jobs after 30 days'
);

// ── Retry behavior with a deterministic axios stub ──────────────────────
const originalGet = axios.get;
const originalPost = axios.post;
let orderFetches = 0;

const loginPage = '<html><body><form action="/login/" method="post">' +
  '<input type="hidden" name="csrfmiddlewaretoken" value="csrf123">' +
  '<input name="email"><input name="password"></form></body></html>';

const makeResponse = (url, status, data, responseUrl = url) => ({
  status,
  data,
  headers: status < 400 ? { 'set-cookie': ['sessionid=session123; Path=/'] } : {},
  request: { res: { responseUrl } }
});

axios.get = async (url) => {
  if (String(url).startsWith('https://portal.nepalcanmove.com/login')) {
    return { status: 200, data: loginPage, headers: { 'set-cookie': ['csrftoken=csrf123; Path=/'] }, request: { res: { responseUrl: url } } };
  }
  if (String(url).includes('/accounts/staffs/orders')) {
    return { status: 200, data: '<html>orders</html>', headers: {}, request: { res: { responseUrl: url } } };
  }
  if (String(url).includes('/accounts/staffs/order/')) {
    orderFetches++;
    if (String(url).includes('RETRY-ME') && orderFetches === 1) {
      return makeResponse(url, 200, '<html><body>temporary maintenance</body></html>');
    }
    if (String(url).includes('MISSING')) {
      return makeResponse(url, 404, '<html>not found</html>');
    }
    return makeResponse(url, 200, fixture);
  }
  throw new Error(`Unexpected GET ${url}`);
};
axios.post = async (url) => ({
  status: 302,
  headers: { 'set-cookie': ['sessionid=session123; Path=/'], location: 'https://portal.nepalcanmove.com/accounts/staffs/orders' },
  data: '',
  request: { res: { responseUrl: url } }
});

const restore = () => {
  axios.get = originalGet;
  axios.post = originalPost;
  ncm.clearSession();
};

(async () => {
  try {
    ncm.clearSession();
    orderFetches = 0;
    const retried = await ncm.getOrderDetails('RETRY-ME');
    assert.strictEqual(retried.portalStatus, 'Delivered');
    assert.strictEqual(orderFetches, 2, 'transient invalid HTML should be retried once');

    ncm.clearSession();
    orderFetches = 0;
    await assert.rejects(
      () => ncm.getOrderDetails('MISSING'),
      /failed: 404/i
    );
    assert.strictEqual(orderFetches, 1, '404 must not be retried');

    // Error cap: stub the order query so all records hit the 404 above.
    const originalFind = NepalcanOrder.find;
    const originalCount = NepalcanOrder.countDocuments;
    const fakeOrders = Array.from({ length: 5 }, (_, i) => ({
      _id: `id-${i}`,
      orderId: `ORD-${i}`,
      orderStatus: 'Processing',
      ncmOrderId: `MISSING-${i}`
    }));
    const chain = {
      select() { return this; },
      sort() { return this; },
      limit() { return this; },
      lean: async () => fakeOrders
    };
    NepalcanOrder.find = () => chain;
    NepalcanOrder.countDocuments = async () => fakeOrders.length;

    ncm.clearSession();
    orderFetches = 0;
    const result = await ncm.syncProcessingOrdersFromPortal({ limit: 5, concurrency: 2, statuses: ['Processing'] });
    assert.strictEqual(result.total, 5);
    assert.strictEqual(result.eligibleTotal, 5);
    assert.strictEqual(result.failed, 5);
    assert.strictEqual(result.errors.length, 2, 'stored errors must respect NCM_SYNC_MAX_ERRORS');

    NepalcanOrder.find = originalFind;
    NepalcanOrder.countDocuments = originalCount;
  } finally {
    restore();
  }

  console.log('NCM_PORTAL_PARSER_OK — fixture parse, validation, retry, non-retryable 404, error cap, and indexes passed');
})().catch((error) => {
  restore();
  console.error(error);
  process.exit(1);
});
