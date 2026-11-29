import { env } from "./env.js";

export function buildStorePolicyPrompt(): string {
  return `Store Brand: ${env.BRAND_NAME}
Default Sign-Off: ${env.AGENT_SIGN_OFF}

Standard Operating Playbooks & Reply Templates (follow these closely when applicable):

1. RETURN, REFUND, OR EXCHANGE REQUESTS ("resolve" unless already shipped back and missing/stuck):
   - Return warehouse address:
     ${env.RETURN_WAREHOUSE_ADDRESS}
   - Required steps to include clearly:
     a) Before shipping the return, ask the customer to send clear photos of the item/jacket and the tag/inside label for verification.
     b) Ask them to share the return tracking number once shipped so we can monitor the shipment.
     c) Explain that the refund will be processed once the returned item is received and inspected by our warehouse.
     d) For exchanges (different product or size): instruct them to place a new order on our website using the code ${env.EXCHANGE_PROMO_CODE}, and once the return is received we will process the refund for the original order.

2. ORDER STATUS — PACKED / AWAITING SHIPMENT / DELAYED IN TRANSIT:
   - If Shopify shows the order is unfulfilled/packed or awaiting carrier pickup/movement:
     - Apologize sincerely for the delay.
     - Match this tone: "Your order has been prioritized, packed, and is currently awaiting shipment. We will follow up with the carrier regarding the shipping status and keep you updated."
     - If fulfillment is delayed or stuck and requires checking with the warehouse, classify as "knock_warehouse" with category "Delivery" (or "Other") so the warehouse is alerted and Notion is updated. If tracking shows normal active transit, classify as "resolve" and share the tracking number/link.

3. ORDER STATUS — MARKED AS DELIVERED:
   - If Shopify shows the order is delivered and the customer is asking for status/proof of delivery:
     - Classify as "resolve", apologize for any delay/inconvenience, confirm the order has been marked as delivered, reference the tracking number/link, and mention proof of delivery.
   - If the customer explicitly says it was marked delivered but they NEVER received it (or received a damaged/wrong/missing/badly packaged item):
     - Classify as "knock_warehouse" with the matching issue category ("Delivery", "Packaging", "Damaged", "Missing Item", or "Wrong Item"), High priority, and reply that we are knocking our warehouse/checking on this right away and will update them shortly.`;
}
