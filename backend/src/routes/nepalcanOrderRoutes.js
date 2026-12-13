const express = require('express');
const {
  getNepalcanOrders,
  getNepalcanStats,
  fetchFromNepalcan,
  getNepalcanOrderById,
  updateNepalcanOrder,
  getLastSyncLog,
  getSyncLogs,
  getOrderTracking,
  getNepalcanAnalytics,
  getMonthlyData,
  getDailySalesData,
  getNepalcanOrderSummary,
  rebuildNepalcanOrderStats,
  syncNepalcanOrders,
  recalculateRevenue,
  syncExternalLogistics,
  setManualNcmOrderId,
  dismissFollowUpOrder,
  resolveFollowUpIssue
} = require('../controllers/nepalcanOrderController');
const { runAudit, getAuditResults, dismissAuditOrder, undismissAuditOrder, getDismissedOrders } = require('../controllers/nepalcanAuditController');
const { protect } = require('../middlewares/authMiddleware');
const { requirePermission } = require('../middlewares/permissionMiddleware');

const router = express.Router();

// All routes require authentication
router.use(protect);

// Follow-up operations (Internal Operations) - separate permission
router.get('/follow-ups', requirePermission('followup_operations.view'), require('../controllers/nepalcanOrderController').getFollowUpOperations);
router.patch('/follow-ups/:orderId/manual-ncm-id', requirePermission('followup_operations.view'), setManualNcmOrderId);
router.patch('/follow-ups/:orderId/resolve-issue', requirePermission('followup_operations.view'), resolveFollowUpIssue);
router.patch('/follow-ups/:orderId/dismiss', requirePermission('followup_operations.view'), dismissFollowUpOrder);

// Remaining routes require nepalcan permission
router.use(requirePermission('nepalcan.manage'));

// Sync is handled by POST /api/v1/nepalcan/sync-all or cron /api/cron/sync

// Sync Nepalcan orders only
router.post('/sync', syncNepalcanOrders);

// Sync NCM portal external logistics (Processing orders with external IDs only)
router.post('/sync-external-logistics', syncExternalLogistics);

// Get orders with filtering
router.get('/orders', getNepalcanOrders);

// Get statistics and processing times
router.get('/stats', getNepalcanStats);

// Whole-dataset running totals for the sales dashboard cards/charts
router.get('/summary', getNepalcanOrderSummary);
router.post('/summary/rebuild', rebuildNepalcanOrderStats);

// Get comprehensive analytics
router.get('/analytics', getNepalcanAnalytics);

// Get monthly aggregated data
router.get('/monthly', getMonthlyData);

// Get daily sales by date (createdAt, excl Cancelled) — date-wise like vendor daily report
router.get('/daily', getDailySalesData);

// Get single order by ID with status history
router.get('/order/:id', getNepalcanOrderById);

// Update a Nepalcan order manually (orderId locked, statusHistory preserved)
router.put('/order/:id', requirePermission('nepalcan.orders-edit'), updateNepalcanOrder);

// Recalculate all vendor revenues from Delivered orders
router.post('/recalculate-revenue', requirePermission('nepalcan.orders-edit'), recalculateRevenue);

// Fetch orders directly from Nepalcan API
router.post('/fetch', fetchFromNepalcan);

// Get last sync log
router.get('/sync-log/last', getLastSyncLog);

// Get recent sync logs
router.get('/sync-logs', getSyncLogs);

// Get order tracking details from external logistics API
router.get('/tracking/:orderId', getOrderTracking);

// Delivery charge audit
router.post('/audit', runAudit);
router.get('/audit', getAuditResults);
router.post('/audit/dismiss', dismissAuditOrder);
router.delete('/audit/dismiss/:orderId', undismissAuditOrder);
router.get('/audit/dismissed', getDismissedOrders);

// check-returns removed — enrichOrdersWithTracking runs during sync

module.exports = router;
