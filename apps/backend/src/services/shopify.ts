import type { ShopifyOrderSummary } from "@express-supports/shared";
import { env } from "../config/env.js";

const ORDER_FIELDS = `
  id
  name
  createdAt
  email
  displayFinancialStatus
  displayFulfillmentStatus
  totalPriceSet {
    shopMoney {
      amount
      currencyCode
    }
  }
  customer {
    firstName
    lastName
    email
  }
  shippingAddress {
    city
    provinceCode
    countryCodeV2
  }
  fulfillments(first: 10) {
    status
    trackingInfo(first: 10) {
      company
      number
      url
    }
  }
  lineItems(first: 25) {
    nodes {
      title
      quantity
      sku
      variantTitle
    }
  }
`;

interface GraphQlOrderNode {
  id: string;
  name: string;
  createdAt: string;
  email: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  totalPriceSet?: {
    shopMoney?: {
      amount?: string;
      currencyCode?: string;
    };
  };
  customer?: {
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
  } | null;
  shippingAddress?: {
    city?: string | null;
    provinceCode?: string | null;
    countryCodeV2?: string | null;
  } | null;
  fulfillments?: Array<{
    status?: string;
    trackingInfo?: Array<{
      company?: string | null;
      number?: string | null;
      url?: string | null;
    }>;
  }>;
  lineItems?: {
    nodes?: Array<{
      title: string;
      quantity: number;
      sku?: string | null;
      variantTitle?: string | null;
    }>;
  };
}

export class ShopifyService {
  private isConfigured(): boolean {
    return Boolean(env.SHOPIFY_SHOP_DOMAIN && env.SHOPIFY_ADMIN_TOKEN);
  }

  private async queryOrders(searchQuery: string): Promise<GraphQlOrderNode[]> {
    if (!this.isConfigured()) {
      return [];
    }

    const endpoint = `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/api/${env.SHOPIFY_API_VERSION}/graphql.json`;
    const gql = `
      query FindOrders($query: String!) {
        orders(first: 5, sortKey: CREATED_AT, reverse: true, query: $query) {
          nodes {
            ${ORDER_FIELDS}
          }
        }
      }
    `;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN,
      },
      body: JSON.stringify({ query: gql, variables: { query: searchQuery } }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shopify GraphQL error (${res.status}): ${text}`);
    }

    const json = (await res.json()) as {
      data?: { orders?: { nodes?: GraphQlOrderNode[] } };
      errors?: Array<{ message: string }>;
    };

    if (json.errors?.length) {
      throw new Error(
        `Shopify GraphQL errors: ${json.errors.map((e) => e.message).join("; ")}`,
      );
    }

    return json.data?.orders?.nodes ?? [];
  }

  private normalizeOrder(node: GraphQlOrderNode): ShopifyOrderSummary {
    const numericId = node.id.split("/").pop() ?? "";
    const customerName = [node.customer?.firstName, node.customer?.lastName]
      .filter(Boolean)
      .join(" ")
      .trim();

    const shippingParts = [
      node.shippingAddress?.city,
      node.shippingAddress?.provinceCode,
      node.shippingAddress?.countryCodeV2,
    ].filter(Boolean);

    const tracking = (node.fulfillments ?? []).flatMap((f) =>
      (f.trackingInfo ?? []).map((t) => ({
        company: t.company ?? null,
        number: t.number ?? null,
        url: t.url ?? null,
      })),
    );

    const lineItems = (node.lineItems?.nodes ?? []).map((item) => ({
      title: item.title,
      quantity: item.quantity,
      sku: item.sku ?? null,
      variantTitle: item.variantTitle ?? null,
    }));

    return {
      id: node.id,
      name: node.name,
      createdAt: node.createdAt,
      email: node.email ?? node.customer?.email ?? null,
      customerName: customerName || null,
      financialStatus: node.displayFinancialStatus,
      fulfillmentStatus: node.displayFulfillmentStatus,
      totalPrice: node.totalPriceSet?.shopMoney?.amount ?? null,
      currencyCode: node.totalPriceSet?.shopMoney?.currencyCode ?? null,
      shippingSummary: shippingParts.length ? shippingParts.join(", ") : null,
      tracking,
      lineItems,
      adminUrl: numericId
        ? `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/orders/${numericId}`
        : undefined,
    };
  }

  async findOrder(
    orderNumber: string | null,
    customerEmail: string | null,
  ): Promise<ShopifyOrderSummary | null> {
    if (!this.isConfigured()) {
      return null;
    }

    if (orderNumber) {
      const cleaned = orderNumber.replace(/^#/, "").trim();
      const byName = await this.queryOrders(`name:#${cleaned} OR name:${cleaned}`);
      if (byName.length > 0) {
        return this.normalizeOrder(byName[0]);
      }
    }

    if (customerEmail) {
      const byEmail = await this.queryOrders(`email:${customerEmail.trim()}`);
      if (byEmail.length > 0) {
        return this.normalizeOrder(byEmail[0]);
      }
    }

    return null;
  }
}
