const NepalcanSyncLog = require('../models/NepalcanSyncLog');
const { loginToNepalcan } = require('./nepalcanAuthService');
const { syncNepalcanOrders, enrichOrdersWithTracking } = require('./nepalcanOrderSyncService');
const { syncNepalcanVendors } = require('./nepalcanVendorSyncService');
const { fetchTotalMarketplaceProducts } = require('./nepalcanMarketplaceService');
const { syncProcessingOrdersFromPortal } = require('./ncmPortalService');

const syncAllNepalcanData = async (userId = null) => {
  const startTime = Date.now();
  let loginToken = null;
  let ordersResult = { synced: 0, message: '' };
  let vendorsResult = { synced: 0, updated: 0, created: 0, message: '' };
  let errorMessage = null;
  let marketplaceProductsCount = 0;
  let ncmPortalResult = { synced: 0, failed: 0, total: 0, errors: [] };

  try {
    console.log('[Full Sync] Getting Nepalcan token...');
    loginToken = await loginToNepalcan();
    console.log('[Full Sync] Login successful');

    console.log('[Full Sync] Starting orders sync...');
    ordersResult = await syncNepalcanOrders(loginToken, { skipNcmPortal: true });
    console.log(`[Full Sync] Orders sync complete: ${ordersResult.synced} orders`);

    console.log('[Full Sync] Enriching active orders with tracking data...');
    const enriched = await enrichOrdersWithTracking();
    console.log(`[Full Sync] Tracking enrichment complete: ${enriched} orders updated`);

    console.log('[Full Sync] Starting NCM portal sync...');
    const ncmStarted = Date.now();
    try {
      ncmPortalResult = await syncProcessingOrdersFromPortal({
        limit: Math.min(Math.max(parseInt(process.env.NCM_FULL_SYNC_LIMIT, 10) || 300, 1), 500),
        delayMs: Math.max(parseInt(process.env.NCM_SYNC_DELAY_MS, 10) || 300, 0),
        staleMs: parseInt(process.env.NCM_SYNC_STALE_MS, 10) || 30 * 60 * 1000,
        concurrency: Math.min(Math.max(parseInt(process.env.NCM_SYNC_CONCURRENCY, 10) || 5, 1), 10),
        statuses: ['Pending', 'Hold', 'Confirmed', 'Processing', 'Shipped', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered']
      });
      ncmPortalResult.durationMs = Date.now() - ncmStarted;
      console.log(`[Full Sync] NCM portal sync complete: ${ncmPortalResult.synced}/${ncmPortalResult.total} synced, ${ncmPortalResult.failed} failed`);
    } catch (ncmErr) {
      ncmPortalResult = { synced: 0, failed: 0, total: 0, durationMs: Date.now() - ncmStarted, errors: [{ message: ncmErr.message }] };
      console.error('[Full Sync] NCM portal sync failed:', ncmErr.message);
    }

    console.log('[Full Sync] Starting vendors sync...');
    vendorsResult = await syncNepalcanVendors(loginToken, userId);
    console.log(`[Full Sync] Vendors sync complete: ${vendorsResult.synced} vendors`);

    console.log('[Full Sync] Fetching marketplace products count...');
    marketplaceProductsCount = await fetchTotalMarketplaceProducts(loginToken);
    console.log(`[Full Sync] Marketplace products count: ${marketplaceProductsCount}`);
  } catch (err) {
    errorMessage = err.message;
    console.error('[Full Sync] Error:', errorMessage);
  }

  const durationMs = Date.now() - startTime;

  await NepalcanSyncLog.create({
    type: 'full',
    success: !errorMessage,
    ordersSynced: ordersResult.synced || 0,
    vendorsSynced: vendorsResult.synced || 0,
    leadsSynced: vendorsResult.created || 0,
    mergedRecords: vendorsResult.updated || 0,
    marketplaceProducts: marketplaceProductsCount,
    errorMessage,
    durationMs
  });

  return {
    success: !errorMessage,
    orders: ordersResult,
    vendors: vendorsResult,
    ncmPortal: ncmPortalResult,
    marketplaceProducts: marketplaceProductsCount,
    durationMs
  };
};

module.exports = { syncAllNepalcanData };
