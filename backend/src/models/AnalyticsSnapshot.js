const mongoose = require('mongoose');

// Materialized overview analytics payloads, one document per period.
// Rebuilt by the analytics scheduler / rebuild script so the Analytics page
// reads a single small document instead of re-running heavy aggregations.
const analyticsSnapshotSchema = new mongoose.Schema({
  _id: { type: String }, // period key: all | 30d | 90d | 6m | 1y
  period: { type: String, required: true },
  data: { type: mongoose.Schema.Types.Mixed, required: true },
  generatedAt: { type: Date, default: Date.now },
  durationMs: { type: Number, default: 0 }
}, {
  versionKey: false,
  timestamps: false
});

module.exports = mongoose.model('AnalyticsSnapshot', analyticsSnapshotSchema);
