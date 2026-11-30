import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ShopifyOrderSummary } from "@express-supports/shared";
import { env } from "../config/env.js";

const execFileAsync = promisify(execFile);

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
  shippingAddress {
    name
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
  shippingAddress?: {
    name?: string | null;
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

interface GraphQlOrdersResponse {
  data?: {
    orders?: { nodes?: GraphQlOrderNode[] };
    byOrder?: { nodes?: GraphQlOrderNode[] };
    byEmail?: { nodes?: GraphQlOrderNode[] };
  };
  errors?: Array<{ message: string }>;
  error?: { message?: string; tryMessage?: string };
}

function parseShopifyCliJson(stdout: string): GraphQlOrdersResponse {
  const lines = stdout.split(/\r?\n/);
  const dataBlockIndex = lines.findIndex((line) => line.trim() === "{");
  const jsonText =
    dataBlockIndex !== -1
      ? lines.slice(dataBlockIndex).join("\n")
      : stdout.trim();
  return JSON.parse(jsonText) as GraphQlOrdersResponse;
}

export class ShopifyService {
  private orderCache = new Map<
    string,
    { expiresAt: number; value: ShopifyOrderSummary | null }
  >();

  isConfigured(): boolean {
    return Boolean(env.SHOPIFY_SHOP_DOMAIN);
  }

  private async runGraphql(
    gql: string,
    variables: Record<string, string>,
  ): Promise<GraphQlOrdersResponse["data"]> {
    if (env.SHOPIFY_ADMIN_TOKEN) {
      const endpoint = `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/api/${env.SHOPIFY_API_VERSION}/graphql.json`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN,
        },
        body: JSON.stringify({ query: gql, variables }),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Shopify GraphQL error (${res.status}): ${text}`);
      }

      const json = (await res.json()) as GraphQlOrdersResponse;
      if (json.errors?.length) {
        throw new Error(
          `Shopify GraphQL errors: ${json.errors.map((e) => e.message).join("; ")}`,
        );
      }
      return json.data;
    }

    let stdout = "";
    try {
      const res = await execFileAsync(
        "shopify",
        [
          "store",
          "execute",
          "--store",
          env.SHOPIFY_SHOP_DOMAIN,
          "--query",
          gql,
          "--variables",
          JSON.stringify(variables),
          "--version",
          env.SHOPIFY_API_VERSION,
          "--json",
          "--no-input",
        ],
        { timeout: 15000 },
      );
      stdout = res.stdout;
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      stdout = execErr.stdout ?? "";
      if (!stdout.trim()) {
        throw new Error(execErr.message || "Shopify CLI execution failed");
      }
    }

    const parsed = parseShopifyCliJson(stdout);
    if (parsed.error) {
      throw new Error(
        `Shopify CLI error: ${parsed.error.tryMessage || parsed.error.message || "Unknown error"}`,
      );
    }
    if (parsed.errors?.length) {
      throw new Error(
        `Shopify GraphQL errors: ${parsed.errors.map((e) => e.message).join("; ")}`,
      );
    }
    return parsed.data;
  }

  private normalizeOrder(node: GraphQlOrderNode): ShopifyOrderSummary {
    const numericId = node.id.split("/").pop() ?? "";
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
      email: node.email ?? null,
      customerName: node.shippingAddress?.name ?? null,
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
    if (!this.isConfigured() || (!orderNumber && !customerEmail)) {
      return null;
    }

    const cleanedOrder = orderNumber?.replace(/^#/, "").trim() || "";
    const cleanedEmail = customerEmail?.trim() || "";
    const cacheKey = `${cleanedOrder}|${cleanedEmail.toLowerCase()}`;
    const cached = this.orderCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    let matchedNode: GraphQlOrderNode | undefined;

    if (cleanedOrder && cleanedEmail) {
      const gql = `
        query FindOrderCombined($byOrder: String!, $byEmail: String!) {
          byOrder: orders(first: 1, sortKey: CREATED_AT, reverse: true, query: $byOrder) {
            nodes { ${ORDER_FIELDS} }
          }
          byEmail: orders(first: 1, sortKey: CREATED_AT, reverse: true, query: $byEmail) {
            nodes { ${ORDER_FIELDS} }
          }
        }
      `;
      const data = await this.runGraphql(gql, {
        byOrder: `name:#${cleanedOrder} OR name:${cleanedOrder}`,
        byEmail: `email:${cleanedEmail}`,
      });
      matchedNode = data?.byOrder?.nodes?.[0] ?? data?.byEmail?.nodes?.[0];
    } else {
      const searchQuery = cleanedOrder
        ? `name:#${cleanedOrder} OR name:${cleanedOrder}`
        : `email:${cleanedEmail}`;
      const gql = `
        query FindOrderSingle($query: String!) {
          orders(first: 1, sortKey: CREATED_AT, reverse: true, query: $query) {
            nodes { ${ORDER_FIELDS} }
          }
        }
      `;
      const data = await this.runGraphql(gql, { query: searchQuery });
      matchedNode = data?.orders?.nodes?.[0];
    }

    const result = matchedNode ? this.normalizeOrder(matchedNode) : null;
    this.orderCache.set(cacheKey, {
      expiresAt: Date.now() + 60_000,
      value: result,
    });
    return result;
  }
}
