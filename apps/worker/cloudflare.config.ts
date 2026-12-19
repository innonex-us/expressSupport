import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "express-supports-api",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		env: {
			NVIDIA_BASE_URL: bindings.text("https://integrate.api.nvidia.com/v1"),
			NVIDIA_MODEL: bindings.text("nvidia/nemotron-3-ultra-550b-a55b"),
			NVIDIA_VISION_MODEL: bindings.text("nvidia/nemotron-3.5-super-vl-120b-a12b"),
			SHOPIFY_SHOP_DOMAIN: bindings.text("01462a.myshopify.com"),
			SHOPIFY_CLIENT_ID: bindings.text("637db25a0653bf4422565704c11d52e5"),
			SHOPIFY_SCOPES: bindings.text("read_gift_cards,read_locations,write_products,read_products,write_inventory,read_inventory,write_orders,read_orders,write_merchant_managed_fulfillment_orders,read_merchant_managed_fulfillment_orders,read_all_orders"),
			SHOPIFY_API_VERSION: bindings.text("2026-10"),
			SHOPIFY_STOCK_LOCATION: bindings.text("CLWCA-Ecom"),
			NOTION_ISSUES_DB_ID: bindings.text("427b6b40183381d1a6fdd661b45b0bdc"),
			NOTION_TODOS_DB_ID: bindings.text("427b6b4018338182b6ace5fa19ca439b"),
			NOTION_DAILY_RECORDS_DB_ID: bindings.text("427b6b40183381da9ce7fce73ea6a93f"),
			NOTION_PRODUCT_ANALYTICS_DB_ID: bindings.text("428b6b4018338103ad1bd0090c72e626"),
			NOTION_ANALYSIS_HISTORY_DB_ID: bindings.text("428b6b40183381de946fd5260d173d8c"),
			NOTION_REPORT_PAGE_ID: bindings.text("428b6b40183381b59bfbd7f2d936d767"),
			EMAIL_PROVIDER: bindings.text("gmail"),
			WAREHOUSE_EMAIL: bindings.text("jaguirre@clwgroupinc.com,forozco@clwgroupinc.com"),
			WAREHOUSE_CC_EMAILS: bindings.text("mrosenberg@hawkeandco.com,NRosenberg@hawkeandco.com,acruz@hawkeandco.com"),
			EMAIL_FROM: bindings.text("mrokonu040@gmail.com"),
			GMAIL_USER_EMAIL: bindings.text("mrokonu040@gmail.com"),
			OUTLOOK_TENANT_ID: bindings.text("common"),
			AUTO_SYNC_CRON_ENABLED: bindings.text("false"),
			BRAND_NAME: bindings.text("Hawke & Co"),
			AGENT_NAME: bindings.text("Md. Rokon Uzzaman"),
			AGENT_SIGN_OFF: bindings.text("Customer Support Team"),
			EXCHANGE_PROMO_CODE: bindings.text("NATHAN10"),
			RETURN_WAREHOUSE_ADDRESS: bindings.text("CAPITAL LOGISTICS & WAREHOUSING\nAttn: Hawke & Co.\n3751 Seville Ave\nVernon, CA 90058\nUnited States"),
			GOOGLE_SHEETS_SPREADSHEET_ID: bindings.text("1a9-5g2-1o4PpANe3kI_0DWSOY85yxvE7Gvq9slC5ZLw"),
			GOOGLE_SHEETS_TAB: bindings.text("Sheet1"),
		},
	},
});
