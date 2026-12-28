/**
 * Aura Skincare Mock Orders Store (Assignment Section 5).
 * All verification and cancellation rules live here in code —
 * never rely on the LLM prompt alone to enforce policy.
 *
 * Persistence strategy:
 *  - When DATABASE_URL is configured (Neon Serverless Postgres), orders are stored
 *    in the `orders` table so cancellations and Reset work across Vercel instances & restarts.
 *  - Otherwise (local dev/tests without a DB), uses the in-memory array.
 */

import pg from "pg";
import { config } from "../config.js";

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
let ordersPool = null;

/** Initialize Postgres `orders` table and seed Section 5 mock orders if empty. */
export async function initOrdersStore() {
  if (!config.databaseUrl || config.databaseUrl.includes("your_database_url")) {
    return { type: "memory" };
  }

  try {
    const pool = new pg.Pool({
      connectionString: config.databaseUrl,
      ssl:
        config.databaseUrl.includes("localhost") ||
        config.databaseUrl.includes("127.0.0.1")
          ? false
          : { rejectUnauthorized: false },
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        customer TEXT NOT NULL,
        phone_last4 TEXT NOT NULL,
        item TEXT NOT NULL,
        value TEXT NOT NULL,
        status TEXT NOT NULL,
        notes TEXT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0
      );
    `);

    const countRes = await pool.query(`SELECT COUNT(*)::int AS c FROM orders;`);
    if (countRes.rows[0].c === 0) {
      for (let i = 0; i < INITIAL_ORDERS.length; i++) {
        const o = INITIAL_ORDERS[i];
        await pool.query(
          `INSERT INTO orders (order_id, customer, phone_last4, item, value, status, notes, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (order_id) DO NOTHING;`,
          [o.order_id, o.customer, o.phone_last4, o.item, o.value, o.status, o.notes, i]
        );
      }
    }

    ordersPool = pool;
    console.log("[Orders] Using Postgres database for orders store.");
    return { type: "postgres" };
  } catch (err) {
    console.warn(`[Orders] Postgres unavailable (${err.message}); using in-memory fallback.`);
    ordersPool = null;
    return { type: "memory", error: err.message };
  }
}

export function getOrdersStoreType() {
  return ordersPool ? "postgres" : "memory";
}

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

/** Strictly checks whether a customer's reply is a clear "yes" in English, Hindi, or Hinglish. */
export function isExplicitConfirmation(text) {
  if (typeof text !== "string") return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?।]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;

  const negationPattern =
    /\b(no|nope|nah|dont|don't|wait|stop|hold|maybe|later|nahi|nahin|na|mat|ruko|rehne)\b|(नहीं|नही|मत|रुको|रहने|ना)/u;
  if (negationPattern.test(normalized)) return false;

  const affirmativePattern =
    /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|proceed|please cancel|cancel it|haan|han|haa|ha|ji|ji haan|ji han|bilkul|theek hai|thik hai|kar do|kardo|cancel kar do|cancel kardo|haanji|hanji)\b|(हाँ|हां|जी|बिल्कुल|ठीक है|कर दो|कैंसल कर दो|पक्का)/u;
  return affirmativePattern.test(normalized);
}

/** Detects an explicit "no" / decline reply in English, Hindi, or Hinglish. */
export function isExplicitDecline(text) {
  if (typeof text !== "string") return false;
  const normalized = text.trim().toLowerCase();
  const declinePattern =
    /\b(no|nope|nah|dont|don't|never mind|keep it|nahi|nahin|mat|rehne do|rehne de|cancel mat)\b|(नहीं|नही|मत|रहने दो)/u;
  return declinePattern.test(normalized);
}

// ---------------------------------------------------------------------------
// Synchronous in-memory helpers (kept for unit tests and local fallback)
// ---------------------------------------------------------------------------

export function listOrders() {
  return structuredClone(orders);
}

export function resetOrders() {
  orders = structuredClone(INITIAL_ORDERS);
  return listOrders();
}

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

  return { ok: true, verified: true, order: structuredClone(order) };
}

export function cancelOrder(rawOrderId, rawPhoneLast4, confirmed = false) {
  const lookup = verifyAndGetOrder(rawOrderId, rawPhoneLast4);
  if (!lookup.ok) {
    return {
      ok: false,
      cancelled: false,
      verified: false,
      isMismatch: lookup.isMismatch,
      missing_fields: lookup.missing_fields,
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

// ---------------------------------------------------------------------------
// Async Postgres-backed helpers (used by server routes and agent tools)
// ---------------------------------------------------------------------------

export async function listOrdersAsync() {
  if (!ordersPool) return listOrders();
  const res = await ordersPool.query(
    `SELECT order_id, customer, phone_last4, item, value, status, notes FROM orders ORDER BY sort_order ASC, order_id ASC;`
  );
  return res.rows;
}

export async function resetOrdersAsync() {
  if (!ordersPool) return resetOrders();
  await ordersPool.query(`DELETE FROM orders;`);
  for (let i = 0; i < INITIAL_ORDERS.length; i++) {
    const o = INITIAL_ORDERS[i];
    await ordersPool.query(
      `INSERT INTO orders (order_id, customer, phone_last4, item, value, status, notes, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8);`,
      [o.order_id, o.customer, o.phone_last4, o.item, o.value, o.status, o.notes, i]
    );
  }
  return listOrdersAsync();
}

export async function verifyAndGetOrderAsync(rawOrderId, rawPhoneLast4) {
  if (!ordersPool) return verifyAndGetOrder(rawOrderId, rawPhoneLast4);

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

  const res = await ordersPool.query(
    `SELECT order_id, customer, phone_last4, item, value, status, notes FROM orders WHERE order_id = $1 LIMIT 1;`,
    [orderId]
  );
  const order = res.rows[0];
  if (!order || order.phone_last4 !== phoneLast4) {
    return {
      ok: false,
      verified: false,
      isMismatch: true,
      error: "Order ID and last 4 phone digits did not match. Ask the customer to double-check.",
    };
  }

  return { ok: true, verified: true, order };
}

export async function cancelOrderAsync(rawOrderId, rawPhoneLast4, confirmed = false) {
  if (!ordersPool) return cancelOrder(rawOrderId, rawPhoneLast4, confirmed);

  const lookup = await verifyAndGetOrderAsync(rawOrderId, rawPhoneLast4);
  if (!lookup.ok) {
    return {
      ok: false,
      cancelled: false,
      verified: false,
      isMismatch: lookup.isMismatch,
      missing_fields: lookup.missing_fields,
      error: lookup.error,
    };
  }

  const order = lookup.order;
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

  const updatedNotes = `${order.notes} Cancelled by customer via Aria.`;
  const upd = await ordersPool.query(
    `UPDATE orders SET status = 'Cancelled', notes = $2 WHERE order_id = $1 AND status = 'Processing'
     RETURNING order_id, customer, phone_last4, item, value, status, notes;`,
    [order.order_id, updatedNotes]
  );

  if (upd.rows.length === 0) {
    return {
      ok: false,
      cancelled: false,
      verified: true,
      order_id: order.order_id,
      error: `Order ${order.order_id} could not be cancelled because its status changed.`,
    };
  }

  return {
    ok: true,
    cancelled: true,
    verified: true,
    order: upd.rows[0],
    message: `Order ${order.order_id} has been cancelled.`,
  };
}
