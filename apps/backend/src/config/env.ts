import dotenv from "dotenv";
import path from "node:path";
import { z } from "zod";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });
dotenv.config();

function parseEmailList(raw: string): string[] {
  return raw
    .split(/[;,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const EnvSchema = z.object({
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default("127.0.0.1"),
  API_SECRET: z.string().optional().default(""),
  SQLITE_PATH: z.string().default("./data/express-supports.db"),

  NVIDIA_API_KEY: z.string().optional().default(""),
  NVIDIA_BASE_URL: z.string().default("https://integrate.api.nvidia.com/v1"),
  NVIDIA_MODEL: z.string().default("nvidia/nemotron-3-ultra-550b-a55b"),
  NVIDIA_VISION_MODEL: z
    .string()
    .default("nvidia/nemotron-3.5-super-vl-120b-a12b"),

  SHOPIFY_SHOP_DOMAIN: z.string().optional().default(""),
  SHOPIFY_ADMIN_TOKEN: z.string().optional().default(""),
  SHOPIFY_CLIENT_ID: z.string().optional().default(""),
  SHOPIFY_CLIENT_SECRET: z.string().optional().default(""),
  SHOPIFY_SCOPES: z
    .string()
    .default(
      "read_gift_cards,read_locations,write_products,read_products,write_inventory,read_inventory,write_orders,read_orders,write_merchant_managed_fulfillment_orders,read_merchant_managed_fulfillment_orders,read_all_orders",
    ),
  SHOPIFY_API_VERSION: z.string().default("2026-10"),
  SHOPIFY_STOCK_LOCATION: z.string().default("CLWCA-Ecom"),

  NOTION_TOKEN: z.string().optional().default(""),
  NOTION_CLI_PATH: z.string().optional().default(""),
  NOTION_ISSUES_DB_ID: z
    .string()
    .default("427b6b40183381d1a6fdd661b45b0bdc"),
  NOTION_TODOS_DB_ID: z
    .string()
    .default("427b6b4018338182b6ace5fa19ca439b"),
  NOTION_DAILY_RECORDS_DB_ID: z
    .string()
    .default("427b6b40183381da9ce7fce73ea6a93f"),
  NOTION_PRODUCT_ANALYTICS_DB_ID: z
    .string()
    .default("428b6b4018338103ad1bd0090c72e626"),
  NOTION_ANALYSIS_HISTORY_DB_ID: z
    .string()
    .default("428b6b40183381de946fd5260d173d8c"),
  NOTION_REPORT_PAGE_ID: z
    .string()
    .default("428b6b40183381b59bfbd7f2d936d767"),

  GOOGLE_SHEETS_SPREADSHEET_ID: z
    .string()
    .default("1a9-5g2-1o4PpANe3kI_0DWSOY85yxvE7Gvq9slC5ZLw"),
  GOOGLE_SHEETS_TAB: z.string().default("Sheet1"),
  GOOGLE_SHEETS_REFRESH_TOKEN: z.string().optional().default(""),

  EMAIL_PROVIDER: z.enum(["gmail", "outlook"]).default("gmail"),
  WAREHOUSE_EMAIL: z
    .string()
    .optional()
    .default("")
    .transform(parseEmailList),
  WAREHOUSE_CC_EMAILS: z
    .string()
    .optional()
    .default("")
    .transform(parseEmailList),
  EMAIL_FROM: z.string().optional().default(""),

  GMAIL_CLIENT_ID: z.string().optional().default(""),
  GMAIL_CLIENT_SECRET: z.string().optional().default(""),
  GMAIL_REFRESH_TOKEN: z.string().optional().default(""),
  GMAIL_USER_EMAIL: z.string().optional().default(""),
  GMAIL_APP_PASSWORD: z
    .string()
    .optional()
    .default("")
    .transform((v) => v.replace(/\s+/g, "").trim()),

  OUTLOOK_TENANT_ID: z.string().default("common"),
  OUTLOOK_CLIENT_ID: z.string().optional().default(""),
  OUTLOOK_CLIENT_SECRET: z.string().optional().default(""),
  OUTLOOK_REFRESH_TOKEN: z.string().optional().default(""),
  OUTLOOK_USER_EMAIL: z.string().optional().default(""),

  EMAIL_POLL_CRON: z.string().default("*/5 * * * *"),
  DAILY_RECORD_CRON: z.string().default("55 23 * * *"),
  AUTO_SYNC_CRON_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  BRAND_NAME: z.string().default("Hawke & Co"),
  AGENT_NAME: z.string().default("Md. Rokon Uzzaman"),
  AGENT_SIGN_OFF: z.string().default("Customer Support Team"),
  EXCHANGE_PROMO_CODE: z.string().default("NATHAN10"),
  RETURN_WAREHOUSE_ADDRESS: z
    .string()
    .default(
      "CAPITAL LOGISTICS & WAREHOUSING\\nAttn: Hawke & Co.\\n3751 Seville Ave\\nVernon, CA 90058\\nUnited States",
    )
    .transform((v) => v.replace(/\\n/g, "\n")),

  // Neon Services
  DATABASE_URL: z.string().optional().default(""),
  DATABASE_URL_UNPOOLED: z.string().optional().default(""),
  NEON_BRANCH: z.string().optional().default(""),
  NEON_BRANCH_ID: z.string().optional().default(""),
  NEON_FUNCTION_HOST_SUFFIX: z.string().optional().default(""),
  NEON_AUTH_BASE_URL: z.string().optional().default(""),
  NEON_AUTH_JWKS_URL: z.string().optional().default(""),
  NEON_REALTIME_URL: z.string().optional().default(""),
  NEON_REALTIME_SECRET: z.string().optional().default(""),
  AWS_ACCESS_KEY_ID: z.string().optional().default(""),
  AWS_SECRET_ACCESS_KEY: z.string().optional().default(""),
  AWS_ENDPOINT_URL_S3: z.string().optional().default(""),
  AWS_REGION: z.string().optional().default(""),
  NEON_AI_GATEWAY_TOKEN: z.string().optional().default(""),
  NEON_AI_GATEWAY_BASE_URL: z.string().optional().default(""),
  NEON_AI_GATEWAY_MODEL: z.string().default("gpt-5-mini"),
  NEON_STORAGE_BUCKET: z.string().default("uploads"),
});

export type AppEnv = z.infer<typeof EnvSchema>;
export const env: AppEnv = EnvSchema.parse(process.env);
