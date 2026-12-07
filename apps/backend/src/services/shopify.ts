import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  parseShopifyHttpError,
  sanitizeErrorText,
  ShopifyError,
  type ShopifyOrderSummary,
} from "@express-supports/shared";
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
  shippingLine {
    title
    code
  }
  shippingAddress {
    name
    address1
    address2
    city
    provinceCode
    zip
    countryCodeV2
  }
  fulfillments(first: 10) {
    status
    displayStatus
    createdAt
    updatedAt
    inTransitAt
    deliveredAt
    estimatedDeliveryAt
    trackingInfo(first: 10) {
      company
      number
      url
    }
    events(first: 10) {
      nodes {
        status
        message
        happenedAt
        city
        province
        country
      }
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
  shippingLine?: {
    title?: string | null;
    code?: string | null;
  } | null;
  shippingAddress?: {
    name?: string | null;
    address1?: string | null;
    address2?: string | null;
    city?: string | null;
    provinceCode?: string | null;
    zip?: string | null;
    countryCodeV2?: string | null;
  } | null;
  fulfillments?: Array<{
    status?: string;
    displayStatus?: string | null;
    createdAt?: string | null;
    updatedAt?: string | null;
    inTransitAt?: string | null;
    deliveredAt?: string | null;
    estimatedDeliveryAt?: string | null;
    trackingInfo?: Array<{
      company?: string | null;
      number?: string | null;
      url?: string | null;
    }>;
    events?: {
      nodes?: Array<{
        status?: string | null;
        message?: string | null;
        happenedAt?: string | null;
        city?: string | null;
        province?: string | null;
        country?: string | null;
      }>;
    };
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

interface GraphQlInventoryLevelNode {
  location?: { id?: string; name?: string | null } | null;
  quantities?: Array<{ name?: string; quantity?: number }>;
}

interface GraphQlProductVariantNode {
  id?: string;
  title?: string | null;
  sku?: string | null;
  inventoryItem?: {
    inventoryLevels?: {
      nodes?: GraphQlInventoryLevelNode[];
    };
  } | null;
}

interface GraphQlStockLineItemNode {
  sku?: string | null;
  variant?: {
    id?: string;
    title?: string | null;
    sku?: string | null;
    product?: {
      id?: string;
      status?: string | null;
      onlineStoreUrl?: string | null;
    } | null;
    inventoryItem?: {
      inventoryLevels?: {
        nodes?: GraphQlInventoryLevelNode[];
      };
    } | null;
  } | null;
}

interface GraphQlProductNode {
  id: string;
  status?: string | null;
  onlineStoreUrl?: string | null;
  variants?: {
    nodes?: GraphQlProductVariantNode[];
  };
}

interface GraphQlOrdersResponse {
  data?: {
    orders?: { nodes?: GraphQlOrderNode[] };
    byOrder?: { nodes?: GraphQlOrderNode[] };
    byEmail?: { nodes?: GraphQlOrderNode[] };
    order?: {
      id: string;
      lineItems?: { nodes?: GraphQlStockLineItemNode[] };
    } | null;
    nodes?: Array<GraphQlProductNode | null>;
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
  private runtimeAccessToken: string | null = null;

  constructor(initialToken?: string | null) {
    this.runtimeAccessToken = initialToken || null;
  }

  setAccessToken(token: string | null): void {
    this.runtimeAccessToken = token || null;
  }

  isConfigured(): boolean {
    return Boolean(env.SHOPIFY_SHOP_DOMAIN);
  }

  private async runGraphql(
    gql: string,
    variables: Record<string, unknown>,
  ): Promise<GraphQlOrdersResponse["data"]> {
    const adminToken = env.SHOPIFY_ADMIN_TOKEN || this.runtimeAccessToken;
    if (adminToken) {
      const endpoint = `https://${env.SHOPIFY_SHOP_DOMAIN}/admin/api/${env.SHOPIFY_API_VERSION}/graphql.json`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": adminToken,
        },
        body: JSON.stringify({ query: gql, variables }),
      });

      if (!res.ok) {
        const parsedErr = parseShopifyHttpError(
          res.status,
          await res.text(),
          res.headers.get("x-request-id"),
        );
        throw new ShopifyError({
          code: parsedErr.code,
          status: parsedErr.status,
          reauthRequired: parsedErr.reauthRequired,
          oauthError: parsedErr.oauthError,
          requestId: parsedErr.requestId,
          message: parsedErr.reauthRequired
            ? `Shopify authentication failed (${parsedErr.status}: ${parsedErr.detail}). Reconnect Shopify via /api/shopify/install or update SHOPIFY_ADMIN_TOKEN.`
            : `Shopify GraphQL error (${parsedErr.status}): ${parsedErr.detail}`,
        });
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

    const fulfillments = (node.fulfillments ?? []).map((f) => {
      const evNodes = [...(f.events?.nodes ?? [])].sort((a, b) =>
        String(b.happenedAt ?? "").localeCompare(String(a.happenedAt ?? "")),
      );
      const topEv = evNodes[0];
      const evLocation = topEv
        ? [topEv.city, topEv.province, topEv.country].filter(Boolean).join(", ") || null
        : null;

      return {
        status: f.status ?? null,
        displayStatus: f.displayStatus ?? null,
        createdAt: f.createdAt ?? null,
        updatedAt: f.updatedAt ?? null,
        inTransitAt: f.inTransitAt ?? null,
        deliveredAt: f.deliveredAt ?? null,
        estimatedDeliveryAt: f.estimatedDeliveryAt ?? null,
        tracking: (f.trackingInfo ?? []).map((t) => ({
          company: t.company ?? null,
          number: t.number ?? null,
          url: t.url ?? null,
        })),
        latestEvent: topEv
          ? {
              status: topEv.status ?? null,
              message: topEv.message ?? null,
              happenedAt: topEv.happenedAt ?? null,
              location: evLocation,
            }
          : null,
      };
    });

    const tracking = fulfillments.flatMap((f) => f.tracking);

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
      delivery: {
        shippingMethod: node.shippingLine?.title ?? null,
        shippingCode: node.shippingLine?.code ?? null,
        address: node.shippingAddress
          ? {
              name: node.shippingAddress.name ?? null,
              address1: node.shippingAddress.address1 ?? null,
              address2: node.shippingAddress.address2 ?? null,
              city: node.shippingAddress.city ?? null,
              provinceCode: node.shippingAddress.provinceCode ?? null,
              zip: node.shippingAddress.zip ?? null,
              countryCode: node.shippingAddress.countryCodeV2 ?? null,
            }
          : null,
        fulfillments,
      },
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
    if (result) {
      await this.enrichOrderWithStock(result);
    }
    this.orderCache.set(cacheKey, {
      expiresAt: Date.now() + 60_000,
      value: result,
    });
    return result;
  }

  private extractLocationQuantities(
    levels: GraphQlInventoryLevelNode[] | undefined,
    targetLocation: string,
  ): { available: number | null; onHand: number | null } {
    if (!levels || levels.length === 0) {
      return { available: null, onHand: null };
    }

    const norm = targetLocation.trim().toLowerCase();
    const match =
      levels.find((l) => l.location?.name?.trim().toLowerCase() === norm) ??
      levels.find((l) => l.location?.name?.trim().toLowerCase().includes(norm));

    if (!match) {
      return { available: 0, onHand: 0 };
    }

    const avail = match.quantities?.find((q) => q.name === "available")?.quantity;
    const onHand = match.quantities?.find((q) => q.name === "on_hand")?.quantity;
    return {
      available: typeof avail === "number" ? avail : null,
      onHand: typeof onHand === "number" ? onHand : null,
    };
  }

  private async enrichOrderWithStock(order: ShopifyOrderSummary): Promise<void> {
    const targetLocation = env.SHOPIFY_STOCK_LOCATION;
    order.stockLocation = targetLocation;

    try {
      const stockGql = `
        query OrderLineItemStock($id: ID!) {
          order(id: $id) {
            id
            lineItems(first: 12) {
              nodes {
                sku
                variant {
                  id
                  title
                  sku
                  product {
                    id
                    status
                    onlineStoreUrl
                  }
                  inventoryItem {
                    inventoryLevels(first: 15) {
                      nodes {
                        location {
                          id
                          name
                        }
                        quantities(names: ["available", "on_hand"]) {
                          name
                          quantity
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      `;

      const stockData = await this.runGraphql(stockGql, { id: order.id });
      const stockNodes = stockData?.order?.lineItems?.nodes ?? [];
      if (stockNodes.length === 0) return;

      const productIds = Array.from(
        new Set(
          stockNodes
            .map((n) => n.variant?.product?.id)
            .filter((id): id is string => Boolean(id)),
        ),
      ).slice(0, 3);

      const productMap = new Map<string, GraphQlProductNode>();
      if (productIds.length > 0) {
        try {
          const variantsGql = `
            query ProductVariantStock($ids: [ID!]!) {
              nodes(ids: $ids) {
                ... on Product {
                  id
                  status
                  onlineStoreUrl
                  variants(first: 35) {
                    nodes {
                      title
                      sku
                      inventoryItem {
                        inventoryLevels(first: 5) {
                          nodes {
                            location {
                              id
                              name
                            }
                            quantities(names: ["available"]) {
                              name
                              quantity
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          `;
          const prodData = await this.runGraphql(variantsGql, { ids: productIds });
          for (const node of prodData?.nodes ?? []) {
            if (node?.id) productMap.set(node.id, node);
          }
        } catch {
          // Non-fatal: keep ordered variant stock even if sibling variant query fails
        }
      }

      order.lineItems.forEach((item, idx) => {
        const matchedStockNode =
          stockNodes[idx] ??
          stockNodes.find(
            (n) => item.sku && (n.sku === item.sku || n.variant?.sku === item.sku),
          );
        const variant = matchedStockNode?.variant;
        if (!variant) return;

        const { available, onHand } = this.extractLocationQuantities(
          variant.inventoryItem?.inventoryLevels?.nodes,
          targetLocation,
        );
        const product = variant.product;
        const onlineStorePublished = product
          ? product.status === "ACTIVE" && Boolean(product.onlineStoreUrl)
          : null;

        const prodFull = product?.id ? productMap.get(product.id) : undefined;
        const variantStocks = (prodFull?.variants?.nodes ?? [])
          .map((v) => {
            const q = this.extractLocationQuantities(
              v.inventoryItem?.inventoryLevels?.nodes,
              targetLocation,
            );
            return {
              title: v.title || v.sku || "Default",
              sku: v.sku ?? null,
              available: q.available ?? 0,
            };
          })
          .filter((v) => v.title !== "Default Title");

        item.stock = {
          locationName: targetLocation,
          available,
          onHand,
          onlineStorePublished,
          variantStocks: variantStocks.length > 1 ? variantStocks : undefined,
        };
      });
    } catch (err) {
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      if (/access denied|read_products|read_inventory|read_locations/i.test(msg)) {
        order.stockNotice = `Grant Shopify scopes read_products, read_inventory, read_locations to view ${targetLocation} stock.`;
      } else {
        order.stockNotice = `Could not load ${targetLocation} stock: ${msg}`;
      }
    }
  }
}
