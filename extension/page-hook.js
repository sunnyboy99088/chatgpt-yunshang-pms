(() => {
  if (window.__YSPMS_OTA_HOOK__) return;
  window.__YSPMS_OTA_HOOK__ = true;
  const lastRequest = { meituan: null, ctrip: null };
  const pageIsMeituan = /(^|\.)meituan\.com$/i.test(location.hostname);

  const platformForUrl = (url) => {
    try {
      const u = new URL(url, location.href);
      if (u.hostname === "ebooking.ctrip.com") return "ctrip";
      if (pageIsMeituan) return "meituan";
      if (/meituan\.com$/.test(u.hostname)) return "meituan";
    } catch {}
    return "";
  };
  const sanitize = (platform, list) => {
    if (!Array.isArray(list)) return [];
    if (platform === "ctrip") {
      return list.map(o => ({
        orderId: o.orderId,
        clientName: o.clientName,
        roomName: o.roomName,
        quantity: o.quantity,
        arrival: o.arrival,
        departure: o.departure,
        liveDays: o.liveDays,
        totalCostPrice: o.totalCostPrice ?? o.amount ?? o.totalCost ?? o.preTaxCost ??
          o.orderRateInfo?.costRateInfo?.finalTotal ??
          (Array.isArray(o.orderRoomPrices) ? o.orderRoomPrices.reduce((sum, p) => sum + (Number(p?.costPrice) || 0) * Math.max(1, Number(p?.quantity) || 1), 0) : undefined),
        orderStatusType: o.orderStatusType,
        orderStatusDesc: o.orderStatusDesc,
        orderType: o.orderType,
        orderTypeDesc: o.orderTypeDesc
      }));
    }
    return list.map(o => ({
      orderId: o.orderId ?? o.orderNo,
      contacts: Array.isArray(o.contacts) ? o.contacts.map(c => ({ name: c?.name })) : [],
      roomName: o.roomName,
      roomCount: o.roomCount,
      checkInDateString: o.checkInDateString,
      checkOutDateString: o.checkOutDateString,
      realFloorPrice: o.realFloorPrice,
      status: o.status,
      checkInStatus: o.checkInStatus,
      appointmentStatus: o.appointmentStatus,
      orderDisplayLabel: o.orderDisplayLabel,
      bookingTimeString: o.bookingTimeString,
      partRefundInfo: o.partRefundInfo ? { totalRoomNightCount: o.partRefundInfo.totalRoomNightCount } : undefined
    }));
  };
  const extract = (platform, data) => {
    if (platform === "ctrip") {
      const list = Array.isArray(data?.orderList) ? data.orderList : Array.isArray(data?.data?.orderList) ? data.data.orderList : null;
      if (list) return { platform, orders: sanitize(platform, list), total: Number(data?.total ?? data?.data?.total ?? 0) };
      const detail = data?.detail;
      if (detail && (detail.orderID != null || detail.orderId != null) &&
          (Array.isArray(detail.orderRoomPrices) || detail.totalCost != null || detail.preTaxCost != null)) {
        const normalizedDetail = {
          ...detail,
          orderId: detail.orderID ?? detail.orderId,
          totalCostPrice: detail.totalCost ?? detail.preTaxCost ??
            detail.orderRateInfo?.costRateInfo?.finalTotal ??
            (Array.isArray(detail.orderRoomPrices) ? detail.orderRoomPrices.reduce((sum, p) => sum + (Number(p?.costPrice) || 0) * Math.max(1, Number(p?.quantity) || 1), 0) : undefined)
        };
        return { platform, orders: sanitize(platform, [normalizedDetail]), total: 1 };
      }
    } else {
      const looksLikeOrder = value => value && typeof value === "object" &&
        (value.orderId != null || value.orderNo != null) &&
        (value.checkInDateString != null || value.checkOutDateString != null || value.roomName != null);
      const findList = (value, depth = 0) => {
        if (!value || typeof value !== "object" || depth > 6) return null;
        if (Array.isArray(value)) return value.length && value.some(looksLikeOrder) ? value : null;
        for (const key of ["results", "orderList", "list", "records", "items", "data", "result"]) {
          if (Object.prototype.hasOwnProperty.call(value, key)) {
            const found = findList(value[key], depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      const list = findList(data);
      if (list) return { platform, orders: sanitize(platform, list), total: Number(data?.data?.total ?? data?.total ?? data?.totalCount ?? list.length) };
    }
    return null;
  };
  const emit = (platform, data) => {
    const payload = extract(platform, data);
    if (!payload) return;
    window.postMessage({ source: "YSPMS_OTA_CAPTURE", payload: { ...payload, capturedAt: Date.now() } }, "*");
  };
  const captureRequest = async (platform, input, init) => {
    try {
      const request = input instanceof Request ? input : null;
      const url = request ? request.url : String(input);
      const method = String(init?.method || request?.method || "GET").toUpperCase();
      const headers = {};
      const sourceHeaders = new Headers(init?.headers || request?.headers || {});
      for (const [k,v] of sourceHeaders.entries()) {
        if (!/cookie|authorization|token|session/i.test(k)) headers[k] = v;
      }
      let body = typeof init?.body === "string" ? init.body : "";
      if (!body && request && method !== "GET" && method !== "HEAD") body = await request.clone().text();
      return { url, method, headers, body, at: Date.now() };
    } catch {}
  };

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const platform = platformForUrl(input instanceof Request ? input.url : input);
    const captured = platform ? await captureRequest(platform, input, init) : null;
    const response = await originalFetch(input, init);
    if (platform) {
      response.clone().json().then(data => {
        if (extract(platform, data)) lastRequest[platform] = captured;
        emit(platform, data);
      }).catch(() => {});
    }
    return response;
  };

  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  const xhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__yspmsReq = { platform: platformForUrl(url), url: new URL(url, location.href).href, method: String(method || "GET").toUpperCase(), headers: {}, body: "" };
    return xhrOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.setRequestHeader = function(k,v) {
    if (this.__yspmsReq && !/cookie|authorization|token|session/i.test(k)) this.__yspmsReq.headers[k] = v;
    return xhrSetHeader.call(this,k,v);
  };
  XMLHttpRequest.prototype.send = function(body) {
    if (this.__yspmsReq?.platform) {
      const req = this.__yspmsReq;
      req.body = typeof body === "string" ? body : "";
      req.at = Date.now();
      this.addEventListener("load", () => {
        try {
          const data = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
          if (extract(req.platform, data)) lastRequest[req.platform] = req;
          emit(req.platform, data);
        } catch {}
      }, { once: true });
    }
    return xhrSend.call(this, body);
  };

  window.addEventListener("message", async event => {
    if (event.source !== window || event.data?.source !== "YSPMS_OTA_CONTROL") return;
    const platform = event.data.platform;
    if (!["meituan","ctrip"].includes(platform)) return;
    const req = lastRequest[platform];
    if (!req || Date.now() - req.at > 24 * 60 * 60 * 1000) return;
    try {
      const response = await originalFetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        credentials: "include",
        cache: "no-store"
      });
      const data = await response.clone().json();
      emit(platform, data);
    } catch (error) {
      window.postMessage({ source: "YSPMS_OTA_REFRESH_ERROR", platform, message: String(error) }, "*");
    }
  });
})();