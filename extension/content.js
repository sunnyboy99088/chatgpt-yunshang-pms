window.addEventListener("message", event => {
  if (event.source !== window) return;
  if (event.data?.source === "YSPMS_OTA_CAPTURE") {
    chrome.runtime.sendMessage({ type: "SYNC_OTA_ORDERS", payload: event.data.payload });
  } else if (event.data?.source === "YSPMS_OTA_REFRESH_ERROR") {
    chrome.runtime.sendMessage({ type: "OTA_REFRESH_ERROR", platform: event.data.platform, message: event.data.message });
  }
});
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === "REFRESH_OTA") {
    window.postMessage({ source: "YSPMS_OTA_CONTROL", platform: message.platform }, "*");
  }
});