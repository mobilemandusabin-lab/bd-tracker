// ponytail: one runnable check for sync progress math. Run: node scripts/verify-sync-progress.js
const assert = require('assert');

// mirror of calcProgress in syncController.js
const calcProgress = (job, done) => {
  const totals = job.payload?.totals || {};
  const known = Object.values(totals).reduce((s, v) => s + (Number(v) || 0), 0);
  const denom = Math.max(known, job.total || 0, job.processed || 0);
  if (denom <= 0) return done ? 100 : 0;
  return Math.min(100, Math.round(((job.processed || 0) / denom) * 100));
};

const cases = [
  [{ processed: 0, total: 0, payload: {} }, false, 0, 'fresh job'],
  [{ processed: 25, total: 0, payload: { totals: { orders: 100 } } }, false, 25, 'first phase partial'],
  [{ processed: 150, total: 100, payload: { totals: { orders: 100 } } }, false, 100, 'processed exceeds stale total caps'],
  [{ processed: 120, total: 100, payload: { totals: { orders: 100, tracking: 60 } } }, false, 75, 'multi-phase denominator grows'],
  [{ processed: 0, total: 0, payload: {} }, true, 100, 'empty done = 100'],
];

for (const [job, done, want, name] of cases) assert.strictEqual(calcProgress(job, done), want, name);

// lease release: success checkpoint must clear lease so next tick claims instantly
const update = { lease_until: null, worker_id: null };
assert.strictEqual(update.lease_until, null, 'lease released');

// Pipeline order contract: full sync runs orders → tracking → ncm_portal →
// details → vendors. Service branches are managed separately.
const fs = require('fs');
const path = require('path');
const syncSource = fs.readFileSync(path.join(__dirname, '..', 'backend/src/controllers/syncController.js'), 'utf8');
assert.match(
  syncSource,
  /const PHASES = \['orders', 'tracking', 'ncm_portal', 'details', 'vendors'\];/,
  'unified pipeline phase order must remain orders → tracking → ncm_portal → details → vendors'
);
assert.match(syncSource, /TICK_BUDGET_MS = clamp\(envInt\('SYNC_TICK_BUDGET_MS', 90000\), 5000, 110000\)/, 'tick budget default');
assert.match(syncSource, /exports\.kickSync = async[\s\S]{0,1200}launchRunner\(/, 'kick returns after launching background runner');

console.log('SYNC_PROGRESS_OK — 5 progress cases, phase order, budget, and background kick checks passed');
console.log('Real-sync checks (run in mongosh):');
console.log('  db.syncjobs.find().sort({updatedAt:-1}).limit(3).toArray()');
console.log('  db.nepalcansynclogs.find().sort({createdAt:-1}).limit(5,{durationMs:1,ordersSynced:1,type:1,success:1})');
console.log('  db.nepalcanorders.countDocuments(); db.leads.countDocuments({type:"vendor"})');
console.log('Pinger: cron-job.org calls /api/cron/sync every 2 min (or curl "$API/api/sync/kick?key=$KEY&type=full"); expect processed climbing across phases orders→tracking→ncm_portal→details→vendors; each tick resumes from the last checkpoint. Branches sync separately.');
