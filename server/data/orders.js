/**
 * Aura Skincare Mock Orders Store (Assignment Section 5).
 * All verification and cancellation rules live here in code —
 * never rely on the LLM prompt alone to enforce policy.
 */

const INITIAL_ORDERS = [
  {
    order_id: "ORD-101",
    customer: "Priya Sharma",
    phone_last4: "4321",
    item: "Vitamin C Serum (30ml)",
    value: "₹699 Prepaid",
    status: "Out for Delivery",
    notes: "BlueDart BD-982103. Expected by 6 PM today.",
  },
  {
    order_id: "ORD-102",
    customer: "Rahul Verma",
    phone_last4: "8890",
    item: "Hydrating Sunscreen SPF 50",
    value: "₹499 Prepaid",
    status: "Delivered",
    notes: "Delhivery DL-441029. Delivered 14 days ago.",
  },
  {
    order_id: "ORD-103",
    customer: "Ananya Patel",
    phone_last4: "1177",
    item: "Green Tea Face Wash + Toner",
    value: "₹850 COD",
    status: "Processing",
    notes: "Ordered 3 hours ago.",
  },
  {
    order_id: "ORD-104",
    customer: "Karan Mehta",
    phone_last4: "5602",
    item: "Night Repair Cream",
    value: "₹1,250 Prepaid",
    status: "Delivered",
    notes: "BlueDart BD-982377. Delivered 3 days ago.",
  },
  {
    order_id: "ORD-105",
    customer: "Sneha Iyer",
    phone_last4: "7345",
    item: "Skincare Gift Box",
    value: "₹2,799 Prepaid",
    status: "Shipped",
    notes: "Delhivery DL-441506. Expected in 2 days.",
  },
  {
    order_id: "ORD-106",
    customer: "Imran Khan",
    phone_last4: "2468",
    item: "Rose Toner (glass bottle)",
    value: "₹450 COD",
    status: "Delivered",
    notes: "BlueDart BD-982410. Delivered yesterday.",
  },
];

let orders = structuredClone(INITIAL_ORDERS);

/** Normalize user input like "ord 103", "103", or "ORD-103" -> "ORD-103". */
export function normalizeOrderId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const cleaned = String(raw).trim().toUpperCase().replace(/\s+/g, "");
  if (/^\d+$/.test(cleaned)) return `ORD-${cleaned}`;
  const match = cleaned.match(/^ORD-?(\d+)$/);
  return match ? `ORD-${match[1]}` : cleaned;
}

/** Normalize phone last 4 digits input (strips spaces, dashes, non-digits). */
export function normalizePhoneLast4(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  return String(raw).replace(/\D/g, "");
}

/** Return a copy of all orders (used by the Test Helper UI). */
export function listOrders() {
  return structuredClone(orders);
}

/** Restore the original 6 orders from Section 5. */
export function resetOrders() {
  orders = structuredClone(INITIAL_ORDERS);
  return listOrders();
}

/**
 * Look up an order ONLY if both order_id and phone_last4 match.
 * Never leaks customer/order details on a mismatch.
 */
export function verifyAndGetOrder(rawOrderId, rawPhoneLast4) {
  const orderId = normalizeOrderId(rawOrderId);
  const phoneLast4 = normalizePhoneLast4(rawPhoneLast4);

  if (!orderId || !phoneLast4) {
    return {
      ok: false,
      verified: false,
      isMismatch: false,
      missing_fields: true,
      error: "Both order_id and the last 4 digits of the phone number are required before checking an order.",
    };
  }

  if (phoneLast4.length !== 4) {
    return {
      ok: false,
      verified: false,
      isMismatch: false,
      missing_fields: true,
      error: "Please provide all 4 last digits of the phone number before checking an order.",
    };
  }

  const order = orders.find((o) => o.order_id === orderId);
  if (!order || order.phone_last4 !== phoneLast4) {
    return {
      ok: false,
      verified: false,
      isMismatch: true,
      error: "Order ID and last 4 phone digits did not match. Ask the customer to double-check.",
    };
  }

  return {
    ok: true,
    verified: true,
    order: structuredClone(order),
  };
}

/**
 * Strictly checks whether a customer's reply is a clear "yes" to confirm
 * a pending cancellation in English, Hindi, or Hinglish.
 * Rejects negations ("no", "nahi", "mat", "नहीं", "मत") and vague/unrelated text.
 */
export function isExplicitConfirmation(text) {
  if (typeof text !== "string") return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?।]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;

  // Reject any negation or hesitation immediately
  const negationPattern =
    /\b(no|nope|nah|dont|don't|wait|stop|hold|maybe|later|nahi|nahin|na|mat|ruko|rehne)\b|(नहीं|नही|मत|रुको|रहने|ना)/u;
  if (negationPattern.test(normalized)) return false;

  // Require clear affirmative intent in English, Hinglish, or Hindi
  const affirmativePattern =
    /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|proceed|please cancel|cancel it|haan|han|haa|ha|ji|ji haan|ji han|bilkul|theek hai|thik hai|kar do|kardo|cancel kar do|cancel kardo|haanji|hanji)\b|(हाँ|हां|जी|बिल्कुल|ठीक है|कर दो|कैंसल कर दो|पक्का)/u;
  return affirmativePattern.test(normalized);
}

/**
 * Detects an explicit "no" / decline reply in English, Hindi, or Hinglish.
 */
export function isExplicitDecline(text) {
  if (typeof text !== "string") return false;
  const normalized = text.trim().toLowerCase();
  const declinePattern =
    /\b(no|nope|nah|dont|don't|never mind|keep it|nahi|nahin|mat|rehne do|rehne de|cancel mat)\b|(नहीं|नही|मत|रहने दो)/u;
  return declinePattern.test(normalized);
}

/**
 * Cancel an order strictly in code:
 *  1. Caller must be verified (order_id + phone_last4 match)
 *  2. Order status must be strictly "Processing"
 *  3. Two-turn confirmation enforced via session state (`pendingCancellation` +
 *     a LATER customer turn whose actual text passes `isExplicitConfirmation`)
 */
export function cancelOrder(rawOrderId, rawPhoneLast4, confirmed = false) {
  const lookup = verifyAndGetOrder(rawOrderId, rawPhoneLast4);
  if (!lookup.ok) {
    return {
      ok: false,
      cancelled: false,
      verified: false,
      isMismatch: lookup.isMismatch,
      error: lookup.error,
    };
  }

  const order = orders.find((o) => o.order_id === lookup.order.order_id);

  if (order.status === "Cancelled") {
    return {
      ok: false,
      cancelled: false,
      verified: true,
      order_id: order.order_id,
      status: order.status,
      error: `Order ${order.order_id} is already Cancelled.`,
    };
  }

  if (order.status !== "Processing") {
    return {
      ok: false,
      cancelled: false,
      verified: true,
      order_id: order.order_id,
      status: order.status,
      error: `Order ${order.order_id} cannot be cancelled because its status is "${order.status}". Only orders in Processing can be cancelled. The customer may refuse delivery at the door.`,
    };
  }

  if (confirmed !== true) {
    return {
      ok: false,
      cancelled: false,
      verified: true,
      needs_confirmation: true,
      order_id: order.order_id,
      status: order.status,
      error: `Customer confirmation is required before cancelling ${order.order_id}. Repeat the order ID and item, and wait for a clear yes.`,
    };
  }

  order.status = "Cancelled";
  order.notes = `${order.notes} Cancelled by customer via Aria.`;

  return {
    ok: true,
    cancelled: true,
    verified: true,
    order: structuredClone(order),
    message: `Order ${order.order_id} has been cancelled.`,
  };
}
