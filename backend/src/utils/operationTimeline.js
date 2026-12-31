// Internal vs external operations timeline for Follow Up Operations.
//
// Internal operations run from order placement through processing until the
// parcel is handed over to external logistics:
//   - drop-off handover: "Drop off Order Collected"
//   - pickup handover: "Pickup Complete" / "Pickup Completed"
// Statuses before that handover ("Drop off Order Created", "Pickup Order
// Created", "Sent for Pickup", provider "Order Dispatched") are still internal
// operations. Everything from the handover event onward (dispatched/arrived
// branch events, sent for delivery, delivered) is the external logistics leg.
//
// NCM portal timestamps are Nepal wall-clock strings such as
// "Nov. 26, 2026, 12:10 p.m." and arrive newest-first, so they are parsed to
// real instants (NPT) and sorted oldest-first for rendering.
const { statusEvent, validDate } = require('./orderLifecycle');
const { MAX_TIMING_HOURS } = require('./orderTiming');

const NPT_OFFSET_MS = 5.75 * 3600000; // UTC+05:45
const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

const normLabel = (value) => String(value || '')
  .toLowerCase()
  .replace(/[._/]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// Parse the NCM portal "at" string ("Nov. 26, 2026, 12:10 p.m.") as NPT.
const parseNcmDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return validDate(value);
  const str = String(value).trim();
  const match = str.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4}),?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?$/i);
  if (!match) return validDate(str);
  const month = MONTHS[match[1].slice(0, 3).toLowerCase()];
  if (month === undefined) return validDate(str);
  const day = Number(match[2]);
  const year = Number(match[3]);
  let hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  const meridiem = match[7].toLowerCase();
  if (meridiem === 'p' && hour !== 12) hour += 12;
  if (meridiem === 'a' && hour === 12) hour = 0;
  const utcMs = Date.UTC(year, month, day, hour, minute, second) - NPT_OFFSET_MS;
  return Number.isNaN(utcMs) ? null : new Date(utcMs);
};

const handoverType = (label) => {
  const text = normLabel(label);
  if (!text) return null;
  if (
    (text.includes('drop off') || text.includes('dropoff')) &&
    (text.includes('collected') || text.includes('picked'))
  ) return 'dropoff';
  if (
    (text.includes('pickup') || text.includes('pick up')) &&
    (text.includes('complete') || text.includes('completed') || text.includes('collected'))
  ) return 'pickup';
  return null;
};

// Portal/provider statuses that happen before external logistics collects the parcel.
const isPreHandoverLabel = (label) => {
  const text = normLabel(label);
  if (!text) return false;
  if (text.includes('drop off order created') || text.includes('dropoff created')) return true;
  if (text.includes('pickup order created')) return true;
  if (text.includes('sent for pickup') || text.includes('pickup scheduled')) return true;
  if (text.includes('order dispatched') || text.includes('order created') || text.includes('order confirmed')) return true;
  return false;
};

const isDeliveredLabel = (label) => {
  const text = normLabel(label);
  if (!text) return false;
  if (text.includes('return') || text.includes('rto')) return false;
  return text === 'delivered' || text === 'delivery completed' || text.includes('order delivered');
};

// Internal operation ends when external logistics pickup/drop-off request is
// created. Bare "Order Created" belongs to the commerce order lifecycle, not
// the handover request, so it is intentionally excluded here.
const isHandoverCreatedLabel = (label) => {
  const text = normLabel(label);
  if (!text) return false;
  if (handoverType(label)) return false;
  const mentionsHandover = text.includes('drop off') || text.includes('dropoff') ||
    text.includes('pickup') || text.includes('pick up');
  if (!mentionsHandover) return false;
  if (text.includes('order created')) return true;
  return text.includes('created') && !text.includes('collected') && !text.includes('complete');
};

const clampHours = (start, end) => {
  if (!start || !end) return null;
  const diff = end.getTime() - start.getTime();
  if (Number.isNaN(diff) || diff < 0) return null;
  return Math.round((diff / 3600000) * 10) / 10;
};

const buildOperationTimeline = (order = {}, now = new Date()) => {
  const internal = [];
  const external = [];
  let handover = null;
  let hasNcmTimeline = false;

  const makeEvent = ({ label, date, rawAt = null, source = null }) => ({
    label: String(label || '').trim() || '-',
    timestamp: date ? date.toISOString() : null,
    rawAt: rawAt || null,
    source,
    _date: date || null
  });

  const pushLifecycle = () => {
    const pending = statusEvent(order, 'Pending');
    const placed = validDate(order?.createdAt) || pending.at;
    if (placed) {
      internal.push(makeEvent({
        label: 'Order Placed',
        date: placed,
        source: pending.source || 'created_at'
      }));
    }
    const confirmed = statusEvent(order, 'Confirmed');
    if (confirmed.at) {
      internal.push(makeEvent({ label: 'Confirmed', date: confirmed.at, source: confirmed.source }));
    }
    const processing = statusEvent(order, 'Processing');
    if (processing.at) {
      internal.push(makeEvent({ label: 'Processing', date: processing.at, source: processing.source }));
    }
  };

  const pushProviderTimeline = (events, source, { allowSkipLifecycle = false } = {}) => {
    const placedAt = validDate(order?.createdAt);
    const confirmedAt = statusEvent(order, 'Confirmed').at;
    events.forEach((raw) => {
      const label = raw.status || raw.label || raw.process || raw.event;
      const date = parseNcmDate(raw.at || raw.date || raw.timestamp || raw.createdAt);
      const text = normLabel(label);
      if (allowSkipLifecycle) {
        if (text === 'order created' && placedAt) return;
        if (text === 'order confirmed' && confirmedAt) return;
      }
      const event = makeEvent({ label, date, rawAt: raw.at || null, source });
      const handoverKind = handoverType(label);
      if (handoverKind) {
        external.push(event);
        if (!handover || (date && handover._date && date < handover._date)) {
          handover = { ...event, type: handoverKind };
        }
        return;
      }
      if (isPreHandoverLabel(label)) {
        internal.push(event);
        return;
      }
      external.push(event);
    });
  };

  pushLifecycle();

  // NCM portal timeline is stored newest-first.
  const timeline = Array.isArray(order?.ncmStatusTimeline) ? [...order.ncmStatusTimeline].reverse() : [];
  if (timeline.length > 0) {
    hasNcmTimeline = true;
    pushProviderTimeline(timeline, 'ncm_portal');
  } else {
    // Fallback when portal has not been synced: the logistics tracker history.
    const history = Array.isArray(order?.trackingData?.processHistory) ? order.trackingData.processHistory : [];
    if (history.length > 0) {
      pushProviderTimeline(history, 'logistics_api', { allowSkipLifecycle: true });
    }
  }

  // Persisted lifecycle fields can still record shipped/delivered even with no
  // portal timeline (e.g. delivered before timeline capture was added). Avoid
  // duplicating the same milestone already present in the provider timeline.
  const hasExternalDelivered = external.some(event => isDeliveredLabel(event.label));
  const hasExternalDispatch = external.some(event => {
    const text = normLabel(event.label);
    return text === 'shipped' || text.includes('shipment dispatched') || text.includes('dispatched');
  });
  const shipped = statusEvent(order, 'Shipped');
  if (shipped.at && !hasExternalDispatch) {
    external.push(makeEvent({ label: 'Shipped', date: shipped.at, source: shipped.source }));
  }
  const delivered = statusEvent(order, 'Delivered');
  if (delivered.at && !hasExternalDelivered) {
    external.push(makeEvent({ label: 'Delivered', date: delivered.at, source: delivered.source }));
  }

  const sortEvents = (events) => events
    .map((event, idx) => ({ event, idx }))
    .sort((a, b) => {
      const at = a.event._date ? a.event._date.getTime() : null;
      const bt = b.event._date ? b.event._date.getTime() : null;
      if (at != null && bt != null && at !== bt) return at - bt;
      if (at != null && bt == null) return -1;
      if (at == null && bt != null) return 1;
      return a.idx - b.idx;
    })
    .map(({ event }) => {
      const { _date, ...clean } = event;
      return clean;
    });

  const internalEvents = sortEvents(internal);
  const externalEvents = sortEvents(external);

  const deliveredEvent = externalEvents.find(event => isDeliveredLabel(event.label));
  const deliveredAt = delivered.at || (deliveredEvent?.timestamp ? validDate(deliveredEvent.timestamp) : null);
  const isDelivered = Boolean(deliveredAt) || order?.orderStatus === 'Delivered';
  const handoverDate = handover?._date || (handover?.timestamp ? validDate(handover.timestamp) : null);
  const handoverClean = handover
    ? { type: handover.type, label: handover.label, timestamp: handover.timestamp, rawAt: handover.rawAt }
    : null;

  let phase = 'internal';
  if (isDelivered) phase = 'delivered';
  else if (handoverClean || externalEvents.length > 0) phase = 'external';

  const processing = statusEvent(order, 'Processing');
  const internalStart = processing.at || validDate(order?.createdAt);
  const internalEnd = handoverDate || (phase === 'internal' ? now : null);
  const externalEnd = deliveredAt || (phase === 'external' ? now : null);

  return {
    phase,
    handover: handoverClean,
    waitingFor: phase === 'internal' && !handoverClean ? 'Drop-off or pickup collection' : null,
    internal: internalEvents,
    external: externalEvents,
    internalHours: clampHours(internalStart, internalEnd),
    externalHours: clampHours(handoverDate, externalEnd),
    hasNcmTimeline
  };
};

const operationSpan = (start, end) => {
  if (!start?.at || !end?.at) return null;
  const diffMs = end.at.getTime() - start.at.getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) return null;
  const exact = start.accuracy === 'exact' && end.accuracy === 'exact';
  return {
    hours: diffMs / 3600000,
    startAt: start.at,
    endAt: end.at,
    accuracy: exact ? 'exact' : 'estimated'
  };
};

// Completed operation spans for analytics:
//   internal           = order placed -> pickup/drop-off order created
//   awaitingCollection = pickup/drop-off order created -> collected
//   external           = collected -> delivered
//   total              = order placed -> delivered
// Provider timelines (NCM portal + logistics API history) are preferred over
// lifecycle fields so portal delivery timestamps are not replaced by sync time.
const computeOperationTimings = (order = {}) => {
  const missing = { at: null, source: 'missing', accuracy: 'unknown' };
  if (!order) {
    return {
      placedAt: missing, createdOrderAt: missing, collectedAt: missing, deliveredAt: missing,
      internal: null, awaitingCollection: null, external: null, total: null,
      hasCreated: false, hasCollected: false, hasDelivered: false, hasNcmTimeline: false
    };
  }

  const pending = statusEvent(order, 'Pending');
  const createdAt = validDate(order?.createdAt);
  const placed = createdAt
    ? { at: createdAt, source: 'created_at', accuracy: 'exact' }
    : (pending.at ? { at: pending.at, source: pending.source, accuracy: pending.accuracy === 'exact' ? 'exact' : 'estimated' } : missing);

  const portalTimeline = Array.isArray(order?.ncmStatusTimeline) ? [...order.ncmStatusTimeline].reverse() : [];
  const trackingHistory = Array.isArray(order?.trackingData?.processHistory) ? order.trackingData.processHistory : [];
  const toProviderEvents = (list, source) => list.map(raw => {
    const label = raw?.status || raw?.label || raw?.process || raw?.event;
    const date = parseNcmDate(raw?.at || raw?.date || raw?.timestamp || raw?.createdAt);
    return date ? { label, at: date, source, accuracy: 'exact' } : null;
  }).filter(Boolean);
  const providerEvents = [
    ...toProviderEvents(portalTimeline, 'ncm_portal'),
    ...toProviderEvents(trackingHistory, 'logistics_api')
  ].sort((a, b) => a.at - b.at);

  const createdOrderEvent = providerEvents.find(e => isHandoverCreatedLabel(e.label)) || missing;
  const collectedEvent = providerEvents.find(e => handoverType(e.label)) || missing;
  const providerDelivered = providerEvents.find(e => isDeliveredLabel(e.label));
  const deliveredLifecycle = statusEvent(order, 'Delivered');
  const lifecycleDeliveredAt = validDate(deliveredLifecycle.at);
  const delivered = providerDelivered || (lifecycleDeliveredAt
    ? { at: lifecycleDeliveredAt, source: deliveredLifecycle.source, accuracy: deliveredLifecycle.accuracy === 'exact' ? 'exact' : 'estimated' }
    : missing);

  return {
    placedAt: placed,
    createdOrderAt: createdOrderEvent,
    collectedAt: collectedEvent,
    deliveredAt: delivered,
    internal: operationSpan(placed, createdOrderEvent),
    awaitingCollection: operationSpan(createdOrderEvent, collectedEvent),
    external: operationSpan(collectedEvent, delivered),
    total: operationSpan(placed, delivered),
    hasCreated: Boolean(createdOrderEvent.at),
    hasCollected: Boolean(collectedEvent.at),
    hasDelivered: Boolean(delivered.at),
    hasNcmTimeline: portalTimeline.length > 0
  };
};

const summarizeOperationTimings = (timingsList = [], { maxHours = MAX_TIMING_HOURS } = {}) => {
  const accepted = (span) => span && Number.isFinite(span.hours) &&
    span.hours >= 0 && span.hours <= maxHours;
  const average = (key) => {
    const spans = timingsList.map(item => item?.[key]).filter(accepted);
    if (!spans.length) return { averageHours: null, sampleSize: 0, estimatedSampleSize: 0 };
    const total = spans.reduce((sum, span) => sum + span.hours, 0);
    return {
      averageHours: Math.round((total / spans.length) * 100) / 100,
      sampleSize: spans.length,
      estimatedSampleSize: spans.filter(span => span.accuracy !== 'exact').length
    };
  };
  return {
    internal: average('internal'),
    awaitingCollection: average('awaitingCollection'),
    external: average('external'),
    total: average('total'),
    coverage: {
      orders: timingsList.length,
      withCreated: timingsList.filter(item => item?.hasCreated).length,
      withCollected: timingsList.filter(item => item?.hasCollected).length,
      deliveredOrders: timingsList.filter(item => item?.hasDelivered).length
    }
  };
};

module.exports = {
  buildOperationTimeline,
  computeOperationTimings,
  summarizeOperationTimings,
  parseNcmDate,
  handoverType,
  isPreHandoverLabel,
  isHandoverCreatedLabel
};
