(() => {
  if (window.__YSPMS_OTA_HOOK__) return;
  window.__YSPMS_OTA_HOOK__ = true;
  window.postMessage({ source: "YSPMS_OTA_HOOK_READY", hostname: location.hostname, at: Date.now() }, "*");

  const lastRequest = { meituan: null, ctrip: null };
  let ctripDetailTemplate = null;
  let ctripRuntimeConfig = { detailPath: "/restapi/soa2/27204/getOrderDetail", listEndpointPath: "", listPath: "orderList", fields: {}, costPriority: [], statusRules: [] };;
  let meituanRuntimeConfig = { detailPath:"", listEndpointPath:"", listPath:"", fields:{}, costPriority:[], statusRules:[] };
  const getPath = (obj, path) => String(path || "").split(".").reduce((v,k) => v == null ? undefined : v[k], obj);
  let lastKnownHotelId = "";
  let lastCtripList = [];
  const ctripDetailQueue = [];
  const ctripQueued = new Set();
  const ctripCompleted = new Map();
  let ctripDetailRunning = false;
  const pageIsMeituan = /(^|\.)meituan\.com$/i.test(location.hostname);
  const DETAIL_PATH = () => ctripRuntimeConfig.detailPath || "/restapi/soa2/27204/getOrderDetail";

  const platformForUrl = url => {
    try {
      const u = new URL(url, location.href);
      if (u.hostname === "ebooking.ctrip.com") return "ctrip";
      if (pageIsMeituan || /meituan\.com$/.test(u.hostname)) return "meituan";
    } catch {}
    return "";
  };
  const isCtripDetailUrl = url => {
    try { return new URL(url, location.href).pathname === DETAIL_PATH(); } catch { return false; }
  };
  const ctripList = data => Array.isArray(getPath(data, ctripRuntimeConfig.listPath)) ? getPath(data, ctripRuntimeConfig.listPath) : Array.isArray(data?.orderList) ? data.orderList
    : Array.isArray(data?.data?.orderList) ? data.data.orderList
    : Array.isArray(data?.orders) ? data.orders : null;
  const ctripDetail = data => data?.detail || data?.data?.detail || null;
  const configuredValue = (obj, key) => {
    const paths = ctripRuntimeConfig.fields?.[key];
    for (const path of (Array.isArray(paths) ? paths : [key])) {
      const value = getPath(obj, path);
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return undefined;
  };
  const ctripCost = detail => {
    const priorities = Array.isArray(ctripRuntimeConfig.costPriority) && ctripRuntimeConfig.costPriority.length
      ? ctripRuntimeConfig.costPriority
      : ["totalCost","orderRateInfo.costRateInfo.finalTotal","orderRoomPrices.costPrice*quantity","preTaxCost"];
    for (const rule of priorities) {
      let value;
      if (rule === "orderRoomPrices.costPrice*quantity") {
        if (Array.isArray(detail?.orderRoomPrices)) {
          const sum = detail.orderRoomPrices.reduce((total,item) => {
            const cost=Number(item?.costPrice), qty=Math.max(1,Number(item?.quantity)||1);
            return total + (Number.isFinite(cost)&&cost>=0 ? cost*qty : 0);
          },0);
          if (sum > 0) return sum;
        }
        continue;
      }
      value = getPath(detail, rule);
      const n = Number(value);
      if (value !== undefined && value !== null && value !== "" && Number.isFinite(n) && n >= 0) return n;
    }
    return undefined;
  };
  const configuredStatus = o => {
    const type = String(configuredValue(o,"statusType") ?? o.orderStatusType ?? "").trim();
    const desc = String(configuredValue(o,"statusDesc") ?? o.orderStatusDesc ?? "").trim();
    for (const rule of (Array.isArray(ctripRuntimeConfig.statusRules) ? ctripRuntimeConfig.statusRules : [])) {
      const typeOk = !rule.type || String(rule.type).toLowerCase() === type.toLowerCase();
      const descriptions = Array.isArray(rule.descriptions) ? rule.descriptions : [];
      if (typeOk && descriptions.some(x => desc.includes(String(x)))) return String(rule.result || "");
    }
    return "";
  };
  const sanitize = (platform, list, verifiedDetail = false) => {
    if (!Array.isArray(list)) return [];
    if (platform === "ctrip") {
      return list.map(o => ({
        orderId: configuredValue(o,"orderId") ?? o.orderId ?? o.orderID,
        formID: configuredValue(o,"formID") ?? o.formID ?? o.formId,
        hotel: configuredValue(o,"hotel") ?? o.hotel ?? o.hotelID ?? o.hotelId,
        clientName: configuredValue(o,"guestName") ?? o.clientName,
        roomName: configuredValue(o,"roomName") ?? o.roomName,
        quantity: configuredValue(o,"quantity") ?? o.quantity,
        arrival: configuredValue(o,"arrival") ?? o.arrival,
        departure: configuredValue(o,"departure") ?? o.departure,
        liveDays: configuredValue(o,"nights") ?? o.liveDays ?? o.nights,
        totalCostPrice: verifiedDetail ? ctripCost(o) : undefined,
        _detailVerified: verifiedDetail,
        orderStatusType: configuredValue(o,"statusType") ?? o.orderStatusType,
        orderStatusDesc: configuredValue(o,"statusDesc") ?? o.orderStatusDesc,
        _configuredStatus: configuredStatus(o),
        orderType: o.orderType,
        orderTypeDesc: o.orderTypeDesc
      }));
    }
    const cfg = meituanRuntimeConfig;
    const value = (o, key, fallback) => {
      const paths = cfg.fields?.[key];
      for (const path of (Array.isArray(paths) ? paths : (pathString(paths) ? [paths] : []))) {
        const found = getPath(o, path);
        if (found !== undefined && found !== null && found !== "") return found;
      }
      return fallback;
    };
    const pathString = v => typeof v === "string" && v.length > 0;
    const cost = o => {
      for (const rule of (Array.isArray(cfg.costPriority) ? cfg.costPriority : [])) {
        const found = getPath(o, rule);
        if (found !== undefined && found !== null && found !== "" && Number.isFinite(Number(found)) && Number(found) >= 0) return Number(found);
      }
      return value(o, "price", o.realFloorPrice);
    };
    const status = o => {
      const type = String(value(o, "statusType", o.status ?? o.checkInStatus ?? "")).trim();
      const desc = String(value(o, "statusDesc", o.orderDisplayLabel ?? "")).trim();
      for (const rule of (Array.isArray(cfg.statusRules) ? cfg.statusRules : [])) {
        const typeOk = !rule.type || String(rule.type).toLowerCase() === type.toLowerCase();
        const descriptions = Array.isArray(rule.descriptions) ? rule.descriptions : [];
        if (typeOk && descriptions.some(x => desc.includes(String(x)))) return String(rule.result || "");
      }
      return "";
    };
    return list.map(o => ({
      orderId: value(o, "orderId", o.orderId ?? o.orderNo),
      contacts: Array.isArray(o.contacts) ? o.contacts.map(c => ({ name: c?.name })) : [],
      guestName: value(o, "guestName", o.guestName ?? o.guest_name),
      roomName: value(o, "roomName", o.roomName),
      roomTypeHint: value(o, "roomTypeHint", o.roomTypeHint ?? o.room_type),
      roomCount: value(o, "quantity", value(o, "roomCount", o.roomCount ?? o.rooms)),
      checkInDateString: value(o, "arrival", o.checkInDateString ?? o.checkInDate),
      checkOutDateString: value(o, "departure", o.checkOutDateString ?? o.checkOutDate),
      realFloorPrice: cost(o),
      status: value(o, "status", o.status),
      checkInStatus: value(o, "checkInStatus", o.checkInStatus),
      appointmentStatus: value(o, "appointmentStatus", o.appointmentStatus),
      orderDisplayLabel: value(o, "statusDesc", o.orderDisplayLabel),
      _configuredStatus: status(o),
      bookingTimeString: value(o, "createdAt", o.bookingTimeString ?? o.aptCreatTimeString),
      partRefundInfo: o.partRefundInfo ? { totalRoomNightCount: o.partRefundInfo.totalRoomNightCount } : undefined
    }));
  };
  const extract = (platform, data) => {
    if (platform === "ctrip") {
      const list = ctripList(data);
      if (list) return { platform, kind: "list", orders: sanitize(platform, list), total: Number(data?.total ?? data?.data?.total ?? list.length) };
      const detail = ctripDetail(data);
      if (detail && (detail.orderID != null || detail.orderId != null) &&
          (Array.isArray(detail.orderRoomPrices) || detail.totalCost != null || detail.preTaxCost != null)) {
        return { platform, kind: "detail", orders: sanitize(platform, [detail], true), total: 1 };
      }
      return null;
    }
    const looksLikeOrder = value => value && typeof value === "object" &&
      (value.orderId != null || value.orderNo != null) &&
      (value.checkInDateString != null || value.checkOutDateString != null || value.roomName != null);
    const configuredList = meituanRuntimeConfig.listPath ? getPath(data, meituanRuntimeConfig.listPath) : null;
    if (Array.isArray(configuredList)) return { platform, kind: "list", orders: sanitize(platform, configuredList), total: Number(data?.total ?? data?.data?.total ?? configuredList.length) };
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
    return list ? { platform, kind: "list", orders: sanitize(platform, list), total: Number(data?.data?.total ?? data?.total ?? data?.totalCount ?? list.length) } : null;
  };
  const emit = (platform, data, requestUrl = "") => {
    const payload = extract(platform, data);
    if (!payload) return;
    const endpointPath = platform === "ctrip" ? ctripRuntimeConfig.listEndpointPath : meituanRuntimeConfig.listEndpointPath;
    if (payload.kind === "list" && endpointPath) { try { if (!new URL(requestUrl, location.href).pathname.includes(endpointPath)) return; } catch { return; } }
    window.postMessage({ source: "YSPMS_OTA_CAPTURE", payload: { ...payload, capturedAt: Date.now() } }, "*");
    if (platform === "ctrip" && payload.kind === "list") {
      lastCtripList = ctripList(data) || [];
      queueCtripDetails(lastCtripList);
    }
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
    } catch { return null; }
  };
  const firstPresent = (obj, keys) => {
    for (const key of keys) {
      const value = obj?.[key];
      if (value !== undefined && value !== null && value !== "") return { key, value };
    }
    return { key: keys[0], value: undefined };
  };
  const rememberDetailTemplate = req => {
    if (!req || !isCtripDetailUrl(req.url) || !req.body) return;
    try {
      const parsed = JSON.parse(req.body);
      if (!parsed || typeof parsed !== "object") return;
      const order = firstPresent(parsed, ["orderId","orderID","order_id"]);
      const form = firstPresent(parsed, ["formID","formId","form_id"]);
      const hotel = firstPresent(parsed, ["hotel","hotelID","hotelId","hotel_id"]);
      if (!order.value || form.value == null || hotel.value == null) return;
      ctripDetailTemplate = {
        ...req, bodyObject: parsed,
        bodyKeys: { orderId: order.key, formID: form.key, hotel: hotel.key }
      };
      lastKnownHotelId = String(hotel.value);
      if (lastCtripList.length) queueCtripDetails(lastCtripList);
    } catch {}
  };
  const queueCtripDetails = list => {
    if (!Array.isArray(list) || !ctripDetailTemplate) return;
    for (const item of list) {
      const orderId = configuredValue(item,"orderId") ?? item?.orderId ?? item?.orderID ?? item?.order_id;
      const formID = configuredValue(item,"formID") ?? item?.formID ?? item?.formId ?? item?.form_id;
      const hotel = configuredValue(item,"hotel") ?? item?.hotel ?? item?.hotelID ?? item?.hotelId ?? item?.hotel_id ?? lastKnownHotelId;
      if (!orderId || formID == null || hotel == null) continue;
      const normalizedOrderId = String(orderId).trim();
      if (normalizedOrderId === String(ctripDetailTemplate.bodyObject[ctripDetailTemplate.bodyKeys.orderId])) continue;
      const doneAt = ctripCompleted.get(normalizedOrderId) || 0;
      if (Date.now() - doneAt < 6 * 60 * 60 * 1000 || ctripQueued.has(normalizedOrderId)) continue;
      ctripQueued.add(normalizedOrderId);
      ctripDetailQueue.push({ orderId: normalizedOrderId, formID, hotel });
    }
    runCtripDetailQueue();
  };
  const runCtripDetailQueue = async () => {
    if (ctripDetailRunning || !ctripDetailTemplate) return;
    ctripDetailRunning = true;
    try {
      while (ctripDetailQueue.length) {
        const item = ctripDetailQueue.shift();
        try {
          const template = ctripDetailTemplate;
          const body = {
            ...template.bodyObject,
            [template.bodyKeys.orderId]: item.orderId,
            [template.bodyKeys.formID]: item.formID,
            [template.bodyKeys.hotel]: item.hotel
          };
          const headers = { ...template.headers };
          if (!Object.keys(headers).some(k => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
          const response = await originalFetch(template.url, {
            method: template.method,
            headers,
            body: template.method === "GET" || template.method === "HEAD" ? undefined : JSON.stringify(body),
            credentials: "include",
            cache: "no-store"
          });
          if (!response.ok) throw new Error("HTTP " + response.status);
          const data = await response.json();
          const detail = ctripDetail(data);
          if (!detail || String(detail.orderID ?? detail.orderId ?? "") !== item.orderId) throw new Error("详情响应订单号不匹配");
          ctripCompleted.set(item.orderId, Date.now());
          emit("ctrip", data);
        } catch (error) {
          window.postMessage({ source: "YSPMS_OTA_REFRESH_ERROR", platform: "ctrip", message: "携程订单详情自动补全失败：" + String(error?.message || error) }, "*");
        } finally {
          ctripQueued.delete(item.orderId);
        }
        await new Promise(resolve => setTimeout(resolve, 350));
      }
    } finally {
      ctripDetailRunning = false;
    }
  };

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const platform = platformForUrl(url);
    const captured = platform ? await captureRequest(platform, input, init) : null;
    if (platform === "ctrip" && isCtripDetailUrl(url)) rememberDetailTemplate(captured);
    const response = await originalFetch(input, init);
    if (platform) response.clone().json().then(data => {
      const payload = extract(platform, data);
      if (payload?.kind === "list") lastRequest[platform] = captured;
      emit(platform, data, url);
    }).catch(() => {});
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
      if (req.platform === "ctrip" && isCtripDetailUrl(req.url)) rememberDetailTemplate(req);
      this.addEventListener("load", () => {
        try {
          const data = this.responseType === "json" ? this.response : JSON.parse(this.responseText);
          const payload = extract(req.platform, data);
          if (payload?.kind === "list") lastRequest[req.platform] = req;
          emit(req.platform, data, req.url);
        } catch {}
      }, { once: true });
    }
    return xhrSend.call(this, body);
  };

  window.addEventListener("message", event => { if(event.source!==window||event.data?.source!=="YSPMS_OTA_CONFIG"||!event.data.config)return; const c=event.data.config, platform=event.data.platform; const target=platform==="meituan"?meituanRuntimeConfig:platform==="ctrip"?ctripRuntimeConfig:null; if(!target)return; for(const key of ["detailPath","listEndpointPath","listPath"])if(typeof c[key]==="string")target[key]=c[key]; if(c.fields&&typeof c.fields==="object")target.fields=c.fields; if(Array.isArray(c.costPriority))target.costPriority=c.costPriority; if(Array.isArray(c.statusRules))target.statusRules=c.statusRules; });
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