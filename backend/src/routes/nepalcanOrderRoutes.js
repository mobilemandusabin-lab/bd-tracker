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
  getNepalcanTimings,
  getNepalcanOperationTimings,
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

// Reads use nepalcan.view so read-only analytics access does not grant writes.
const canView = requirePermission('nepalcan.view');
const canManage = requirePermission('nepalcan.manage');

// Sync is handled by POST /api/v1/nepalcan/sync-all or cron /api/cron/sync

// Sync Nepalcan orders only
router.post('/sync', canManage, syncNepalcanOrders);

// Sync NCM portal external logistics (Processing orders with external IDs only)
router.post('/sync-external-logistics', canManage, syncExternalLogistics);

// Get orders with filtering
router.get('/orders', canView, getNepalcanOrders);

// Get statistics and processing times
router.get('/stats', canView, getNepalcanStats);

// Whole-dataset running totals for the sales dashboard cards/charts
router.get('/summary', canView, getNepalcanOrderSummary);
router.post('/summary/rebuild', canManage, rebuildNepalcanOrderStats);

// Get comprehensive analytics
router.get('/analytics', canView, getNepalcanAnalytics);

// Lifecycle timeline averages for a date range (Pending -> Confirmed -> Processing -> Delivered)
router.get('/timings', canView, getNepalcanTimings);

// Completed internal/external operation averages by city category (all-time when no dates)
router.get('/operation-timings', canView, getNepalcanOperationTimings);

// Get monthly aggregated data
router.get('/monthly', canView, getMonthlyData);

// Get daily sales by date (createdAt, excl Cancelled) — date-wise like vendor daily report
router.get('/daily', canView, getDailySalesData);

// Get single order by ID with status history
router.get('/order/:id', canView, getNepalcanOrderById);

// Update a Nepalcan order manually (orderId locked, statusHistory preserved)
router.put('/order/:id', requirePermission('nepalcan.orders-edit'), updateNepalcanOrder);

// Recalculate all vendor revenues from Delivered orders
router.post('/recalculate-revenue', requirePermission('nepalcan.orders-edit'), recalculateRevenue);

// Fetch orders directly from Nepalcan API
router.post('/fetch', canManage, fetchFromNepalcan);

// Get last sync log
router.get('/sync-log/last', canView, getLastSyncLog);

// Get recent sync logs
router.get('/sync-logs', canView, getSyncLogs);

// Get order tracking details from external logistics API
router.get('/tracking/:orderId', canView, getOrderTracking);

// Delivery charge audit
router.post('/audit', canManage, runAudit);
router.get('/audit', canView, getAuditResults);
router.post('/audit/dismiss', canManage, dismissAuditOrder);
router.delete('/audit/dismiss/:orderId', canManage, undismissAuditOrder);
router.get('/audit/dismissed', canView, getDismissedOrders);

// check-returns removed — enrichOrdersWithTracking runs during sync

module.exports = router;
