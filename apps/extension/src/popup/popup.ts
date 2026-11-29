import type { DailyMetrics } from "@express-supports/shared";

function sendBg<T>(message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!res?.ok) {
        reject(new Error(res?.error || "Request failed"));
        return;
      }
      resolve(res.data as T);
    });
  });
}

const healthEl = document.getElementById("health-status")!;
const outputEl = document.getElementById("action-output")!;
const urlInput = document.getElementById("backend-url") as HTMLInputElement;
const secretInput = document.getElementById("api-secret") as HTMLInputElement;

async function refreshStatus() {
  try {
    const health = await sendBg<{
      ok: boolean;
      emailProvider: string;
      notionConfigured: boolean;
      nvidiaConfigured: boolean;
      shopifyConfigured: boolean;
    }>({ type: "HEALTH_CHECK" });
    healthEl.textContent = `Connected (${health.emailProvider.toUpperCase()}) • AI:${health.nvidiaConfigured ? "✓" : "✗"} Shopify:${health.shopifyConfigured ? "✓" : "✗"} Notion:${health.notionConfigured ? "✓" : "✗"}`;
    healthEl.style.color = "#86efac";

    const metrics = await sendBg<DailyMetrics>({ type: "GET_TODAY_METRICS" });
    document.getElementById("m-tickets")!.textContent = String(metrics.ticketsAnalyzed);
    document.getElementById("m-resolved")!.textContent = String(metrics.autoDraftedResolved);
    document.getElementById("m-warehouse")!.textContent = String(metrics.warehouseKnocked);
    document.getElementById("m-todos")!.textContent = String(metrics.todosCreated);
  } catch (err) {
    healthEl.textContent = `Offline: ${err instanceof Error ? err.message : String(err)}`;
    healthEl.style.color = "#fca5a5";
  }
}

async function init() {
  const stored = await chrome.storage.sync.get({
    backendUrl: "http://127.0.0.1:4000",
    apiSecret: "",
  });
  urlInput.value = String(stored.backendUrl || "http://127.0.0.1:4000");
  secretInput.value = String(stored.apiSecret || "");
  await refreshStatus();
}

document.getElementById("btn-save")?.addEventListener("click", async () => {
  await chrome.storage.sync.set({
    backendUrl: urlInput.value.trim() || "http://127.0.0.1:4000",
    apiSecret: secretInput.value.trim(),
  });
  outputEl.textContent = "Saved settings.";
  await refreshStatus();
});

document.getElementById("btn-sync-todos")?.addEventListener("click", async () => {
  outputEl.textContent = "Scanning unread emails...";
  try {
    const res = await sendBg<{ scanned: number; todosCreated: number; provider: string }>({
      type: "SYNC_EMAIL_TODOS",
    });
    outputEl.textContent = `Scanned ${res.scanned} (${res.provider}), created ${res.todosCreated} Notion todos.`;
    await refreshStatus();
  } catch (err) {
    outputEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

document.getElementById("btn-sync-daily")?.addEventListener("click", async () => {
  outputEl.textContent = "Saving today's Notion record...";
  try {
    const res = await sendBg<{ metrics: DailyMetrics; notionRecordUrl: string | null }>({
      type: "SYNC_DAILY_RECORD",
    });
    outputEl.textContent = res.notionRecordUrl
      ? "Daily record synced to Notion!"
      : "Daily metrics computed (Notion token not configured yet).";
    await refreshStatus();
  } catch (err) {
    outputEl.textContent = err instanceof Error ? err.message : String(err);
  }
});

void init();
