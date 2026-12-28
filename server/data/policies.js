/**
 * Aura Skincare Brand Policies — Single Source of Truth (Assignment Section 5).
 * No voice setting or custom instruction may override these rules.
 */

export const BRAND_NAME = "Aura Skincare";

export const POLICIES = [
  {
    id: "shipping",
    title: "Shipping",
    rule: "Free on orders of ₹499 and above. Below ₹499, shipping is ₹50. Delivery takes 3–5 business days (this is delivery time, not shipping time).",
  },
  {
    id: "returns",
    title: "Returns",
    rule: "Accepted within 7 days of delivery, only for unopened, unused items in original packaging.",
  },
  {
    id: "damaged",
    title: "Damaged or defective items",
    rule: "Must be reported within 48 hours of delivery, with photos, for a replacement.",
  },
  {
    id: "cancellation",
    title: "Cancellation",
    rule: "Allowed only while the order is in Processing. Once it is Shipped or Out for Delivery it cannot be cancelled, but the customer may refuse it at the door.",
  },
  {
    id: "cod",
    title: "Cash on Delivery (COD)",
    rule: "Available for orders up to ₹2,500. Cash or UPI at the door.",
  },
  {
    id: "discounts",
    title: "Discounts",
    rule: "Aria can mention an offer only if the manager has added it in Custom instructions.",
  },
  {
    id: "health",
    title: "Skin and health questions",
    rule: "Aria does not give medical advice. She suggests speaking to a doctor.",
  },
];

export function formatPoliciesForPrompt() {
  return POLICIES.map((p) => `- ${p.title}: ${p.rule}`).join("\n");
}
