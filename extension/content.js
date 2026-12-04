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
    chrome.runtime.sendMessage({type:"GET_CTRIP_INTERFACE_CONFIG"}, result => { if (!chrome.runtime.lastError && result?.ok && result.config) window.postMessage({source:"YSPMS_CTRIP_CONFIG",config:result.config},"*"); });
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
