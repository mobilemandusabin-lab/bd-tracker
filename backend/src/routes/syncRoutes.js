const express = require('express');
const router = express.Router();
const syncController = require('../controllers/syncController');
const { protect } = require('../middlewares/authMiddleware');

// POST /api/sync/start — authenticated UI trigger: create/resume unified
// pipeline in the background, return immediately for status polling.
router.post('/start', protect, syncController.startSync);

// POST /api/sync/process?key=... — external cron, ONE batch per call (key auth inside controller)
router.post('/process', syncController.processBatch);
router.get('/process', syncController.processBatch);

// GET /api/sync/kick?key=...&type=full — cron pinger: starts background budgeted runner
router.get('/kick', syncController.kickSync);
router.post('/kick', syncController.kickSync);

// GET /api/sync/status?jobId=... — dashboard polling (JWT not required here; no sensitive data)
router.get('/status', syncController.getSyncStatus);
router.get('/status/:jobId', syncController.getSyncStatus);

// POST /api/sync/cancel — dashboard calls with JWT (worker key cron uses status elsewhere)
router.post('/cancel', protect, syncController.cancelSync);
router.post('/cancel/:jobId', protect, syncController.cancelSync);

module.exports = router;
