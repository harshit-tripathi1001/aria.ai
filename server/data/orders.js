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
      error: "Both order_id and the last 4 digits of the phone number are required.",
    };
  }

  if (phoneLast4.length !== 4) {
    return {
      ok: false,
      verified: false,
      error: "Please provide exactly the last 4 digits of the phone number.",
    };
  }

  const order = orders.find((o) => o.order_id === orderId);
  if (!order || order.phone_last4 !== phoneLast4) {
    return {
      ok: false,
      verified: false,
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
 * Cancel an order ONLY if:
 *  1. The caller is verified (order_id + phone_last4 match)
 *  2. The customer explicitly confirmed cancellation (confirmed === true)
 *  3. The order status is strictly "Processing"
 */
export function cancelOrder(rawOrderId, rawPhoneLast4, confirmed = false) {
  const lookup = verifyAndGetOrder(rawOrderId, rawPhoneLast4);
  if (!lookup.ok) {
    return {
      ok: false,
      cancelled: false,
      verified: false,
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
