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
    "https://*.meituan.com/*", "https://ebooking.ctrip.com/*"
  ] });
  if (s.autoRefreshPages) {
    // 真正刷新已打开的平台后台标签页；刷新后网页会重新发起订单列表请求，
    // content script/page hook 会重新捕获列表并同步。
    for (const tab of tabs) {
      if (!tab.id) continue;
      try { await chrome.tabs.reload(tab.id); } catch {}
    }
    await chrome.storage.local.set({ lastPageRefreshAt: Date.now(), lastPageRefreshCount: tabs.length });
    return;
  }
  // 默认保留原有轻量模式：不刷新整个页面，只重放最近捕获的列表请求。
  for (const tab of tabs) {
    const platform = String(tab.url || "").includes("ebooking.ctrip.com") ? "ctrip" : "meituan";
    try { await chrome.tabs.sendMessage(tab.id, { type: "REFRESH_OTA", platform }); } catch {}
  }
});
let syncQueue = Promise.resolve();
const lastQueuedCaptureAt = { meituan: 0, ctrip: 0 };
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "GET_OTA_INTERFACE_CONFIG" || message?.type === "GET_CTRIP_INTERFACE_CONFIG") {
    (async () => {
      const s = await settings();
      const platform = message.platform === "meituan" ? "meituan" : "ctrip";
      const key = platform === "meituan" ? s.meituanKey : s.ctripKey;
      if (!key) { sendResponse({ok:false}); return; }
      const base = String(s.pmsBaseUrl || DEFAULTS.pmsBaseUrl).replace(/\/+$/, "");
      const header = platform === "meituan" ? "X-Meituan-Sync-Key" : "X-Ctrip-Sync-Key";
      try { const r = await fetch(base + "/api/integrations/ota-config?platform=" + platform, {headers:{[header]:key},cache:"no-store"}); const d = await r.json(); sendResponse({ok:r.ok && d.ok,platform,config:d.config}); }
      catch { sendResponse({ok:false}); }
    })();
    return true;
  }
  if (message?.type === "SYNC_OTA_ORDERS") {
    // 同一平台按捕获顺序串行发送，避免较早的响应晚到覆盖新状态。
    syncQueue = syncQueue.then(async () => {
      const platform = message.payload?.platform;
      const capturedAt = Number(message.payload?.capturedAt) || Date.now();
      if (platform && capturedAt < (lastQueuedCaptureAt[platform] || 0)) {
        return { ok:true, skipped:true, reason:"忽略较早捕获的旧响应" };
      }
      if (platform) lastQueuedCaptureAt[platform] = capturedAt;
      return syncOrders(message.payload);
    });
    syncQueue.then(sendResponse).catch(error => sendResponse({ ok:false, error:String(error?.message || error) }));
    return true;
  }
});
async function syncOrders(payload) {
  const s = await settings();
  if (!s.enabled) return { ok:false, skipped:true, error:"自动同步已暂停" };
  const platform = payload?.platform;
  const orders = Array.isArray(payload?.orders) ? payload.orders : [];
  await chrome.storage.local.set({ lastCaptureAt:Date.now(), lastCapturePlatform:platform || "unknown", lastCaptureCount:orders.length, lastSyncError:"" });
  if (!orders.length) { const error = "已捕获订单列表响应，但列表为空或字段结构未匹配"; await chrome.storage.local.set({ lastSyncError:error, lastSyncErrorAt:Date.now() }); return { ok:false, skipped:true, error }; }
  const isCtrip = platform === "ctrip";
  const key = isCtrip ? s.ctripKey : s.meituanKey;
  if (!key) { const error = isCtrip ? "尚未配置携程同步密钥" : "尚未配置美团同步密钥"; await chrome.storage.local.set({ lastSyncError:error, lastSyncErrorAt:Date.now() }); return { ok:false, error }; }
  const base = String(s.pmsBaseUrl || DEFAULTS.pmsBaseUrl).replace(/\/+$/, "");
  const endpoint = base + (isCtrip ? "/api/sync/ctrip" : "/api/sync/meituan");
  const response = await fetch(endpoint, {
    method:"POST",
    headers:{ "Content-Type":"application/json", [isCtrip ? "X-Ctrip-Sync-Key" : "X-Meituan-Sync-Key"]:key },
    body:JSON.stringify({ orders })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) { const error = result.error || `PMS同步失败（HTTP ${response.status}）`; await chrome.storage.local.set({ lastSyncError:error, lastSyncErrorAt:Date.now() }); throw new Error(error); }
  await chrome.storage.local.set({ lastSyncAt:Date.now(), lastSyncPlatform:platform, lastSyncCount:result.syncedCount || 0, lastSyncError:"", lastSyncErrorAt:0 });
  return result;
}