(() => {
  // 扩展重新加载/更新后，已打开网页中的旧 content script 会失去扩展上下文。
  // 对 sendMessage 做同步异常和异步拒绝保护，避免页面控制台出现
  // "Extension context invalidated" 未捕获错误。
  const sendRuntimeMessage = message => {
    try {
      if (!chrome?.runtime?.id) return;
      const pending = chrome.runtime.sendMessage(message);
      if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
      }
    } catch (_) {
      // 扩展上下文已失效时忽略；刷新平台页面会注入新的 content script。
    }
  };

  // 兼容不同版本 Chromium/360：由隔离世界 content script 注入页面主世界脚本。
  try {
    if (location.protocol === "https:" && (/(^|\\.)meituan\\.com$/i.test(location.hostname) || location.hostname === "ebooking.ctrip.com")) {
      const script = document.createElement("script");
      script.src = chrome.runtime.getURL("page-hook.js");
      script.async = false;
      script.onload = () => { try { script.remove(); } catch (_) {} };
      script.onerror = () => { sendRuntimeMessage({ type: "OTA_HOOK_INJECTION_ERROR", message: "页面主世界脚本注入失败" }); try { script.remove(); } catch (_) {} };
      (document.documentElement || document.head || document).appendChild(script);
    }
  } catch (error) {
    sendRuntimeMessage({ type: "OTA_HOOK_INJECTION_ERROR", message: String(error?.message || error) });
  }

  window.addEventListener("message", event => {
    if (event.source !== window) return;
    if (event.data?.source === "YSPMS_OTA_CAPTURE") {
      sendRuntimeMessage({ type: "SYNC_OTA_ORDERS", payload: event.data.payload });
    } else if (event.data?.source === "YSPMS_OTA_REFRESH_ERROR") {
      sendRuntimeMessage({
        type: "OTA_REFRESH_ERROR",
        platform: event.data.platform,
        message: event.data.message
      });
    }
  });

  try {
    const platform = location.hostname === "ebooking.ctrip.com" ? "ctrip" : /(^|\.)meituan\.com$/i.test(location.hostname) ? "meituan" : "";
    if (platform) chrome.runtime.sendMessage({type:"GET_OTA_INTERFACE_CONFIG",platform}, result => { if (!chrome.runtime.lastError && result?.ok && result.config) window.postMessage({source:"YSPMS_OTA_CONFIG",platform,config:result.config},"*"); });
    chrome.runtime.onMessage.addListener(message => {
      if (message?.type === "REFRESH_OTA") {
        window.postMessage({
          source: "YSPMS_OTA_CONTROL",
          platform: message.platform
        }, "*");
      }
    });
  } catch (_) {}
})();
