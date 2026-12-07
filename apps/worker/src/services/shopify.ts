import type { ShopifyOrderSummary } from "@express-supports/shared";
import type { WorkerRuntimeConfig } from "../config.js";
import type { NeonSupportStore, StoredShopifySession } from "../db/neonStore.js";

const SHOPIFY_CLI_CLIENT_ID = "7e9cb568cfd431c538f36d1ad3f2b4f6";
const EXPIRY_MARGIN_MS = 4 * 60 * 1000;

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
  totalPriceSet?: { shopMoney?: { amount?: string; currencyCode?: string } };
  shippingLine?: { title?: string | null; code?: string | null } | null;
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
    trackingInfo?: Array<{ company?: string | null; number?: string | null; url?: string | null }>;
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
  location?: { id: string; name: string } | null;
  quantities?: Array<{ name: string; quantity: number }>;
}

interface GraphQlProductVariantNode {
  id?: string;
  title?: string | null;
  sku?: string | null;
  product?: { id: string; status?: string | null; onlineStoreUrl?: string | null } | null;
  inventoryItem?: { inventoryLevels?: { nodes?: GraphQlInventoryLevelNode[] } } | null;
}

interface GraphQlStockLineItemNode {
  sku?: string | null;
  variant?: GraphQlProductVariantNode | null;
}

interface GraphQlProductNode {
  id: string;
  status?: string | null;
  onlineStoreUrl?: string | null;
  variants?: { nodes?: GraphQlProductVariantNode[] };
}

interface GraphQlOrdersResponse {
  data?: {
    orders?: { nodes?: GraphQlOrderNode[] };
    byOrder?: { nodes?: GraphQlOrderNode[] };
    byEmail?: { nodes?: GraphQlOrderNode[] };
    order?: { id: string; lineItems?: { nodes?: GraphQlStockLineItemNode[] } } | null;
    nodes?: Array<GraphQlProductNode | null>;
  };
  errors?: Array<{ message: string }>;
}

export class WorkerShopifyService {
  constructor(
    private readonly cfg: WorkerRuntimeConfig,
    private readonly store: NeonSupportStore,
  ) {}

  isConfigured(): boolean {
    return Boolean(
      this.cfg.shopifyShopDomain &&
        (this.cfg.shopifyAdminToken ||
          this.cfg.shopifyOauthSessionJson ||
          (this.cfg.shopifyClientId && this.cfg.shopifyClientSecret)),
    );
  }

  private async resolveAccessToken(): Promise<string> {
    if (this.cfg.shopifyAdminToken) {
      return this.cfg.shopifyAdminToken;
    }

    const permanentToken = await this.store.getShopifyAdminToken();
    if (permanentToken) {
      return permanentToken;
    }

    let session = await this.store.getShopifySession();
    if (!session && this.cfg.shopifyOauthSessionJson) {
      try {
        session = JSON.parse(this.cfg.shopifyOauthSessionJson) as StoredShopifySession;
        await this.store.saveShopifySession(session);
      } catch {
        throw new Error("Invalid SHOPIFY_OAUTH_SESSION_JSON format.");
      }
    }

    if (!session) {
      throw new Error(
        "Shopify credentials not configured. Set SHOPIFY_ADMIN_TOKEN or run `npm run secrets:sync --workspace=@express-supports/worker`.",
      );
    }

    const expMs = session.expiresAt ? new Date(session.expiresAt).getTime() : 0;
    const isExpired = expMs > 0 && expMs - EXPIRY_MARGIN_MS < Date.now();

    if (isExpired && session.refreshToken) {
      const res = await fetch(
        `https://${this.cfg.shopifyShopDomain}/admin/oauth/access_token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: session.clientId || SHOPIFY_CLI_CLIENT_ID,
            grant_type: "refresh_token",
            refresh_token: session.refreshToken,
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`Shopify OAuth token refresh failed (${res.status}): ${await res.text()}`);
      }
      const refreshed = (await res.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
      };
      session = {
        store: this.cfg.shopifyShopDomain,
        clientId: session.clientId || SHOPIFY_CLI_CLIENT_ID,
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token || session.refreshToken,
        expiresAt: refreshed.expires_in
          ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString()
          : undefined,
      };
      await this.store.saveShopifySession(session);
    }

    return session.accessToken;
  }

  private async runGraphql(
    gql: string,
    variables: Record<string, unknown>,
  ): Promise<GraphQlOrdersResponse["data"]> {
    const token = await this.resolveAccessToken();
    const endpoint = `https://${this.cfg.shopifyShopDomain}/admin/api/${this.cfg.shopifyApiVersion}/graphql.json`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({ query: gql, variables }),
    });

    if (!res.ok) {
      throw new Error(`Shopify GraphQL error (${res.status}): ${await res.text()}`);
    }

    const json = (await res.json()) as GraphQlOrdersResponse;
    if (json.errors?.length) {
      throw new Error(
        `Shopify GraphQL errors: ${json.errors.map((e) => e.message).join("; ")}`,
      );
    }
    return json.data;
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
        ? `https://${this.cfg.shopifyShopDomain}/admin/orders/${numericId}`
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
    const targetLocation = this.cfg.shopifyStockLocation;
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
                  product { id status onlineStoreUrl }
                  inventoryItem {
                    inventoryLevels(first: 15) {
                      nodes {
                        location { id name }
                        quantities(names: ["available", "on_hand"]) { name quantity }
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
                            location { id name }
                            quantities(names: ["available"]) { name quantity }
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
          // Non-fatal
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
      const msg = err instanceof Error ? err.message : String(err);
      order.stockNotice = `Could not load ${targetLocation} stock: ${msg}`;
    }
  }
}
