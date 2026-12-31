const mongoose = require('mongoose');

// Persistent cache for the operation timing report. The all-time report scans
// every order and builds timeline spans, so serving a stored snapshot keeps
// repeat visits instant even across serverless cold starts.
const nepalcanOperationTimingSnapshotSchema = new mongoose.Schema({
  _id: { type: String }, // normalized query key (dates + vendor)
  data: { type: mongoose.Schema.Types.Mixed, required: true },
  generatedAt: { type: Date, default: Date.now },
  durationMs: { type: Number, default: 0 }
}, {
  versionKey: false,
  timestamps: false
});

module.exports = mongoose.model('NepalcanOperationTimingSnapshot', nepalcanOperationTimingSnapshotSchema);
