// Shared order timing definitions used by stats, analytics, and order details.
//
// Lifecycle flow for reporting:
//   Pending -> Confirmed -> Processing -> Delivered
// Transitions do not need to be adjacent in statusHistory. Orders missing a
// lifecycle event are excluded from that span's metric (and surface in sample
// counts) rather than silently relabeling one state as another.
const { statusEvent, validDate } = require('./orderLifecycle');

const MAX_TIMING_HOURS = 720; // 30 days — matches the historical outlier cap

const combineAccuracy = (...events) => {
  if (events.some(event => !event?.at || event.accuracy === 'unknown')) return 'unknown';
  return events.every(event => event.accuracy === 'exact') ? 'exact' : 'estimated';
};

const eventAt = (order, status) => {
  const event = statusEvent(order, status);
  if (event.at) return event;

  // Legacy fallback: some old rows were synced while Confirmed was normalized
  // to Processing, so statusHistory lacks the event. rawData still carries the
  // last API status/updatedAt pair.
  if (status === 'Confirmed') {
    const rawStatus = String(order?.rawData?.orderStatus || order?.rawData?.status || '').trim().toLowerCase();
    if (rawStatus === 'confirmed') {
      const at = validDate(order?.rawData?.updatedAt || order?.rawData?.updated_at || order?.updatedAt);
      if (at) return { at, source: 'commerce_api', accuracy: 'estimated' };
    }
  }
  return { at: null, source: 'missing', accuracy: 'unknown' };
};

const pendingStart = (order) => {
  const pending = eventAt(order, 'Pending');
  if (pending.at) return pending;
  const created = validDate(order?.createdAt);
  return created
    ? { at: created, source: 'created_at', accuracy: 'exact' }
    : { at: null, source: 'missing', accuracy: 'unknown' };
};

const buildSpan = (start, end) => {
  if (!start?.at || !end?.at) return null;
  const diffMs = end.at.getTime() - start.at.getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) return null;
  return {
    hours: diffMs / (1000 * 60 * 60),
    startAt: start.at,
    endAt: end.at,
    accuracy: combineAccuracy(start, end)
  };
};

const computeOrderTimings = (order) => {
  if (!order) {
    return {
      pendingToConfirmed: null,
      confirmedToProcessing: null,
      processingToDelivered: null,
      confirmedToDelivered: null,
      pendingToDelivered: null,
      hasConfirmed: false,
      hasProcessing: false
    };
  }
  const pending = pendingStart(order);
  const confirmed = eventAt(order, 'Confirmed');
  const processing = eventAt(order, 'Processing');
  const delivered = eventAt(order, 'Delivered');

  return {
    pendingToConfirmed: buildSpan(pending, confirmed),
    confirmedToProcessing: buildSpan(confirmed, processing),
    processingToDelivered: buildSpan(processing, delivered),
    confirmedToDelivered: buildSpan(confirmed, delivered),
    pendingToDelivered: buildSpan(pending, delivered),
    hasConfirmed: Boolean(confirmed.at),
    hasProcessing: Boolean(processing.at),
    pendingAt: pending.at,
    confirmedAt: confirmed.at,
    processingAt: processing.at,
    deliveredAt: delivered.at
  };
};

const summarizeTimings = (timingsList = [], { maxHours = MAX_TIMING_HOURS } = {}) => {
  const accepted = (span) => span && Number.isFinite(span.hours) &&
    span.hours >= 0 && span.hours <= maxHours;

  const average = (list) => {
    if (!list.length) return { averageHours: null, sampleSize: 0, estimatedSampleSize: 0 };
    const total = list.reduce((sum, span) => sum + span.hours, 0);
    return {
      averageHours: Math.round((total / list.length) * 100) / 100,
      sampleSize: list.length,
      estimatedSampleSize: list.filter(span => span.accuracy !== 'exact').length
    };
  };

  return {
    pendingToConfirmed: average(timingsList.map(item => item.pendingToConfirmed).filter(accepted)),
    confirmedToProcessing: average(timingsList.map(item => item.confirmedToProcessing).filter(accepted)),
    processingToDelivered: average(timingsList.map(item => item.processingToDelivered).filter(accepted)),
    confirmedToDelivered: average(timingsList.map(item => item.confirmedToDelivered).filter(accepted)),
    pendingToDelivered: average(timingsList.map(item => item.pendingToDelivered).filter(accepted))
  };
};

module.exports = {
  MAX_TIMING_HOURS,
  computeOrderTimings,
  summarizeTimings
};
