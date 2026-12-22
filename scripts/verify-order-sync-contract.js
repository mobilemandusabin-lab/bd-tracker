const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  ORDER_CREATED_FETCH_DAYS,
  ORDERS_API_URL,
  buildOrderRequestParams,
  getOrderSyncWindow,
  isLastOrderPage,
  parseOrderResponse
} = require('../backend/src/services/nepalcanOrderWindow');
const NepalcanOrder = require('../backend/src/models/NepalcanOrder');
const { buildOrderUpdate } = require('../backend/src/services/nepalcanOrderSyncService');

assert.strictEqual(
  ORDERS_API_URL,
  'https://commerce.thecanbrand.com/api/vendor/orders/super-admin/list',
  'default endpoint must be the verified JSON orders API'
);

const CONTRACT_NOW = new Date('2026-10-06T01:00:00.000Z');
const params = buildOrderRequestParams(2, 50, CONTRACT_NOW);
// Derive the expected date window from the configured window length so this
// contract test tracks NEPALCAN_ORDER_FETCH_DAYS instead of going stale.
const expectedWindow = getOrderSyncWindow(CONTRACT_NOW);
assert.deepStrictEqual(params, {
  tab: 'marketplace',
  page: 2,
  limit: 50,
  unattendedOrders: '',
  status: 'Active',
  fromDate: expectedWindow.fromDate,
  toDate: expectedWindow.toDate
});
assert.ok(ORDER_CREATED_FETCH_DAYS > 0, 'order fetch window must be positive');
assert.strictEqual(Object.hasOwn(params, 'perPage'), false, 'perPage is ignored by the live API');

const valid = parseOrderResponse({
  headers: { 'content-type': 'application/json; charset=utf-8' },
  data: {
    data: [{
      _id: 'mongo-id',
      orderId: 'ORDER-1',
      customer: 'Customer',
      orderStatus: 'pending',
      totalAmount: 100,
      createdAt: '2026-10-06T01:00:00.000Z'
    }],
    totalItems: 349
  }
});
assert.strictEqual(valid.total, 349);
assert.strictEqual(valid.orders.length, 1);
assert.strictEqual(valid.orders[0].orderStatus, 'Pending');

assert.throws(
  () => parseOrderResponse({ headers: { 'content-type': 'text/html; charset=utf-8' }, data: '<html></html>' }),
  (error) => error.code === 'NEPALCAN_ORDER_RESPONSE_INVALID' && error.nonRetryable === true,
  'HTTP 200 HTML must fail instead of looking like an empty page'
);
assert.throws(
  () => parseOrderResponse({ headers: { 'content-type': 'application/json' }, data: { items: [], totalItems: 0 } }),
  (error) => error.code === 'NEPALCAN_ORDER_RESPONSE_INVALID',
  'unexpected JSON shapes must fail loudly'
);

assert.strictEqual(isLastOrderPage({ page: 6, limit: 50, count: 50, total: 349 }), false);
assert.strictEqual(isLastOrderPage({ page: 7, limit: 50, count: 49, total: 349 }), true);

const firstUpsert = buildOrderUpdate(valid.orders[0], null, null);
const repeatedUpsert = buildOrderUpdate(valid.orders[0], null, null);
assert.deepStrictEqual(firstUpsert.filter, { orderId: 'ORDER-1' });
assert.deepStrictEqual(repeatedUpsert.filter, firstUpsert.filter);
assert.strictEqual(firstUpsert.isNew, true);
assert.strictEqual(NepalcanOrder.schema.path('orderId').options.unique, true, 'orderId must remain unique');

// ── Manual sync routes return immediately and run in background ──────────
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const syncControllerSource = read('backend/src/controllers/syncController.js');
const orderControllerSource = read('backend/src/controllers/nepalcanOrderController.js');
const nepalcanControllerSource = read('backend/src/controllers/nepalcanController.js');
const dashboardControllerSource = read('backend/src/controllers/dashboardController.js');
const syncRoutesSource = read('backend/src/routes/syncRoutes.js');
const orderRoutesSource = read('backend/src/routes/nepalcanOrderRoutes.js');
const nepalcanRoutesSource = read('backend/src/routes/nepalcanRoutes.js');

assert.match(orderControllerSource, /exports\.syncNepalcanOrders = async[\s\S]{0,900}startSyncJob\(/,
  'POST /nepalcan-orders/sync must start/resume a background SyncJob');
assert.doesNotMatch(orderControllerSource.slice(
  orderControllerSource.indexOf('exports.syncNepalcanOrders'),
  orderControllerSource.indexOf('const ORDER_LIST_PROJECTION')
), /processOrdersPage|doBatch|runBatchWithHeartbeat/,
  'manual order sync route must not run blocking batch work in-request');
assert.match(nepalcanControllerSource, /exports\.syncAllNepalcanData = async[\s\S]{0,600}startSyncJob\('full'/,
  'POST /nepalcan/sync-all must start the unified background pipeline');
assert.doesNotMatch(nepalcanControllerSource, /exports\.syncAllNepalcanData = async[\s\S]{0,1500}(processOrdersPage|syncNepalcanOrders\()/,
  'manual full sync route must not block on order syncing');
assert.match(dashboardControllerSource, /exports\.triggerFullSync = async[\s\S]{0,800}startSyncJob\(syncType/,
  'POST /dashboard/sync-all must start the unified background pipeline');
assert.match(syncControllerSource, /const launchRunner = [\s\S]{0,900}setImmediate\(/,
  'background runner must schedule work after the response returns');
assert.match(syncControllerSource, /exports\.startSyncJob = async[\s\S]{0,1600}launchRunner\(/,
  'startSyncJob must hand off to the background runner');
assert.match(syncRoutesSource, /router\.post\('\/start', protect, syncController\.startSync\)/);
assert.match(syncRoutesSource, /router\.get\('\/status'/);
assert.match(syncRoutesSource, /router\.post\('\/cancel', protect, syncController\.cancelSync\)/);
assert.match(orderRoutesSource, /router\.post\('\/sync', syncNepalcanOrders\)/);
assert.match(nepalcanRoutesSource, /router\.post\('\/sync-all', nepalcanController\.syncAllNepalcanData\)/);

// Event-based date basis must not narrow to the current status.
assert.doesNotMatch(orderControllerSource, /baseQuery\.orderStatus\s*=\s*basisStatus/,
  'dateBasis drilldowns are event-based, not current-status based');

console.log('ORDER_SYNC_CONTRACT_OK — endpoint, schema, pagination, rejection, idempotence, timing basis, and background manual-route checks passed');
