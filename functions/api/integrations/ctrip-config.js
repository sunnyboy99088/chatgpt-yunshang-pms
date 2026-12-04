import { jsonResp, getAuthenticatedUser } from "../../_auth.js";

const KEY = "ota_ctrip_interface_rules";
const DEFAULT_CONFIG = {
  detailPath: "/restapi/soa2/27204/getOrderDetail",
  listEndpointPath: "",
  listPath: "orderList",
  fields: {
    orderId: ["orderId","orderID","detail.orderID","detail.orderId"],
    formID: ["formID","formId"],
    hotel: ["hotel","hotelID","hotelId"],
    guestName: ["clientName","guestName"],
    roomName: ["roomName"],
    arrival: ["arrival"],
    departure: ["departure"],
    nights: ["liveDays","nights"],
    quantity: ["quantity"],
    statusType: ["orderStatusType"],
    statusDesc: ["orderStatusDesc"]
  },
  costPriority: ["totalCost","orderRateInfo.costRateInfo.finalTotal","orderRoomPrices.costPrice*quantity","preTaxCost"],
  statusRules: [
    { type:"CheckIn", descriptions:["已入住","已过离店日期"], result:"checked_in" },
    { type:"Canceled", descriptions:["已取消"], result:"cancelled" },
    { type:"", descriptions:["已确认","待入住","已接单"], result:"accepted" }
  ]
};

function safeConfig(input) {
  const value = input && typeof input === "object" ? input : {};
  const detailPath = String(value.detailPath ?? DEFAULT_CONFIG.detailPath).trim();
  const listEndpointPath = String(value.listEndpointPath ?? DEFAULT_CONFIG.listEndpointPath).trim();
  const listPath = String(value.listPath ?? DEFAULT_CONFIG.listPath).trim();
  if (!detailPath.startsWith("/") || detailPath.length > 300) throw new Error("详情接口路径必须以 / 开头，且不超过300字符");
  if (listEndpointPath.length > 300 || (listEndpointPath && !listEndpointPath.startsWith("/"))) throw new Error("列表接口路径必须为空或以 / 开头，且不超过300字符");
  if (!listPath || listPath.length > 200) throw new Error("列表响应字段路径不能为空且不超过200字符");
  const fields = value.fields && typeof value.fields === "object" ? value.fields : DEFAULT_CONFIG.fields;
  const costPriority = Array.isArray(value.costPriority) ? value.costPriority : DEFAULT_CONFIG.costPriority;
  const statusRules = Array.isArray(value.statusRules) ? value.statusRules : DEFAULT_CONFIG.statusRules;
  if (JSON.stringify(fields).length > 12000 || JSON.stringify(costPriority).length > 3000 || JSON.stringify(statusRules).length > 6000) throw new Error("规则配置过长");
  return { detailPath, listEndpointPath, listPath, fields, costPriority, statusRules };
}

async function readConfig(db) {
  const row = await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key=?1").bind(KEY).first();
  if (!row?.cfg_value) return DEFAULT_CONFIG;
  try { return safeConfig(JSON.parse(row.cfg_value)); } catch { return DEFAULT_CONFIG; }
}

export async function onRequestGet({ request, env }) {
  const syncKey = String(env?.CTRIP_SYNC_KEY || "");
  const supplied = String(request.headers.get("X-Ctrip-Sync-Key") || "");
  if (syncKey && supplied === syncKey && supplied.length >= 6) {
    return jsonResp({ ok:true, config:await readConfig(env.DB) });
  }
  const user = await getAuthenticatedUser({ request, env });
  if (!user) return jsonResp({ ok:false,error:"请先登录" },401);
  if (user.role !== "admin") return jsonResp({ ok:false,error:"仅超级管理员可管理携程接口规则" },403);
  return jsonResp({ ok:true, config:await readConfig(env.DB) });
}

export async function onRequestPost({ request, env }) {
  const user = await getAuthenticatedUser({ request, env });
  if (!user) return jsonResp({ ok:false,error:"请先登录" },401);
  if (user.role !== "admin") return jsonResp({ ok:false,error:"仅超级管理员可修改携程接口规则" },403);
  let body;
  try { body = await request.json(); } catch { return jsonResp({ok:false,error:"配置JSON格式错误"},400); }
  let config;
  try { config = safeConfig(body?.config); } catch (error) { return jsonResp({ok:false,error:error.message},400); }
  const now = new Date().toISOString();
  const version = String(Date.now());
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at").bind(KEY,JSON.stringify(config),now),
      env.DB.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at").bind(JSON.stringify(version),now)
    ]);
    return jsonResp({ok:true,config,version});
  } catch {
    return jsonResp({ok:false,error:"保存携程接口规则失败"},500);
  }
}
