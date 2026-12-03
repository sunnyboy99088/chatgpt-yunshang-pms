const ALARM_NAME = "yspms-ota-refresh";
const DEFAULTS = { pmsBaseUrl: "https://chatgpt-yunshang-pms.pages.dev", meituanKey: "", ctripKey: "", intervalMinutes: 3, enabled: true };
async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}
chrome.runtime.onInstalled.addListener(async () => {
  const s = await settings();
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: Math.max(3, Number(s.intervalMinutes) || 3) });
});
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== ALARM_NAME) return;
  const s = await settings();
  if (!s.enabled) return;
  const tabs = await chrome.tabs.query({ url: [
    "https://me.meituan.com/*", "https://eb.meituan.com/*", "https://ebooking.ctrip.com/*"
  ] });
  for (const tab of tabs) {
    const platform = String(tab.url || "").includes("ebooking.ctrip.com") ? "ctrip" : "meituan";
    try { await chrome.tabs.sendMessage(tab.id, { type: "REFRESH_OTA", platform }); } catch {}
  }
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "SYNC_OTA_ORDERS") {
    syncOrders(message.payload).then(sendResponse).catch(error => sendResponse({ ok:false, error:String(error?.message || error) }));
    return true;
  }
});
async function syncOrders(payload) {
  const s = await settings();
  if (!s.enabled) return { ok:false, skipped:true, error:"自动同步已暂停" };
  const platform = payload?.platform;
  const orders = Array.isArray(payload?.orders) ? payload.orders.slice(0, platform === "ctrip" ? 20 : 10) : [];
  if (!orders.length) return { ok:false, skipped:true, error:"当前响应没有可同步订单" };
  const isCtrip = platform === "ctrip";
  const key = isCtrip ? s.ctripKey : s.meituanKey;
  if (!key) return { ok:false, error:isCtrip ? "尚未配置携程同步密钥" : "尚未配置美团同步密钥" };
  const base = String(s.pmsBaseUrl || DEFAULTS.pmsBaseUrl).replace(/\/+$/, "");
  const endpoint = base + (isCtrip ? "/api/sync/ctrip" : "/api/sync/meituan");
  const response = await fetch(endpoint, {
    method:"POST",
    headers:{ "Content-Type":"application/json", [isCtrip ? "X-Ctrip-Sync-Key" : "X-Meituan-Sync-Key"]:key },
    body:JSON.stringify({ orders })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw new Error(result.error || `PMS同步失败（HTTP ${response.status}）`);
  await chrome.storage.local.set({ lastSyncAt:Date.now(), lastSyncPlatform:platform, lastSyncCount:result.syncedCount || 0, lastSyncError:"" });
  return result;
}