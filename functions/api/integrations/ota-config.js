import { jsonResp, getAuthenticatedUser } from "../../_auth.js";

const LEGACY_CTRIP_KEY = "ota_ctrip_interface_rules";
const DEFAULTS = {
  ctrip: {
    detailPath: "/restapi/soa2/27204/getOrderDetail", listEndpointPath: "", listPath: "orderList",
    fields: { orderId:["orderId","orderID","detail.orderID","detail.orderId"], formID:["formID","formId"], hotel:["hotel","hotelID","hotelId"], guestName:["clientName","guestName"], roomName:["roomName"], arrival:["arrival"], departure:["departure"], nights:["liveDays","nights"], quantity:["quantity"], statusType:["orderStatusType"], statusDesc:["orderStatusDesc"] },
    costPriority:["totalCost","orderRateInfo.costRateInfo.finalTotal","orderRoomPrices.costPrice*quantity","preTaxCost"],
    statusRules:[{type:"CheckIn",descriptions:["已入住","已过离店日期"],result:"checked_in"},{type:"Receipt",descriptions:["已过离店日期"],result:"checked_in"},{type:"Canceled",descriptions:["已取消"],result:"cancelled"},{type:"",descriptions:["已确认","待入住","已接单"],result:"accepted"}]
  },
  meituan: {
    detailPath:"", listEndpointPath:"", listPath:"", fields:{orderId:["orderId","orderNo"],guestName:["contacts.0.name"],roomName:["roomName"],arrival:["checkInDateString"],departure:["checkOutDateString"],quantity:["roomCount"],statusType:["status","checkInStatus"]},
    costPriority:["realFloorPrice"], statusRules:[]
  }
};
const safeId = value => {
  const id=String(value||"").trim().toLowerCase();
  if(!/^[a-z0-9_-]{1,80}$/.test(id)) throw new Error("平台标识无效");
  return id;
};
function safeConfig(input, platform) {
  const d=DEFAULTS[platform] || {detailPath:"",listEndpointPath:"",listPath:"",fields:{},costPriority:[],statusRules:[]};
  const v=input&&typeof input==="object"?input:{};
  const out={
    requestMethod:["GET","POST"].includes(String(v.requestMethod||"POST").toUpperCase())?String(v.requestMethod||"POST").toUpperCase():"POST",
    listRequestMethod:["GET","POST"].includes(String(v.listRequestMethod||v.requestMethod||"POST").toUpperCase())?String(v.listRequestMethod||v.requestMethod||"POST").toUpperCase():"POST",
    detailRequestMethod:["GET","POST"].includes(String(v.detailRequestMethod||v.requestMethod||"POST").toUpperCase())?String(v.detailRequestMethod||v.requestMethod||"POST").toUpperCase():"POST",
    detailPath:String(v.detailPath??d.detailPath??"").trim(),
    listEndpointPath:String(v.listEndpointPath??d.listEndpointPath??"").trim(),
    listPath:String(v.listPath??d.listPath??"").trim(),
    listRequestTemplate:v.listRequestTemplate&&typeof v.listRequestTemplate==="object"?v.listRequestTemplate:{},
    detailRequestTemplate:v.detailRequestTemplate&&typeof v.detailRequestTemplate==="object"?v.detailRequestTemplate:{},
    fields:v.fields&&typeof v.fields==="object"?v.fields:d.fields,
    costPriority:Array.isArray(v.costPriority)?v.costPriority:d.costPriority,
    statusRules:Array.isArray(v.statusRules)?v.statusRules:d.statusRules
  };
  for(const [label,path] of [["详情接口",out.detailPath],["列表接口",out.listEndpointPath]]) if(path&&(path.length>300||!path.startsWith("/"))) throw new Error(label+"路径必须以 / 开头且不超过300字符");
  if(out.listPath.length>200) throw new Error("列表响应字段路径不能超过200字符");
  if(JSON.stringify(out.listRequestTemplate).length>8000||JSON.stringify(out.detailRequestTemplate).length>8000) throw new Error("请求参数模板不能超过8000字符");
  if(JSON.stringify(out.fields).length>12000||JSON.stringify(out.costPriority).length>3000||JSON.stringify(out.statusRules).length>6000) throw new Error("规则配置过长");
  return out;
}
async function readConfig(db, platform) {
  const key="ota_interface_rules_"+platform;
  let row=await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key=?1").bind(key).first();
  if(!row?.cfg_value&&platform==="ctrip") row=await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key=?1").bind(LEGACY_CTRIP_KEY).first();
  if(!row?.cfg_value) {
    const defaults=safeConfig({},platform);
    // 首次读取时把内置默认规则写入数据库；INSERT OR IGNORE 保证不覆盖管理员已保存的配置。
    await db.prepare("INSERT OR IGNORE INTO system_config(cfg_key,cfg_value,updated_at) VALUES(?1,?2,?3)")
      .bind(key,JSON.stringify(defaults),new Date().toISOString()).run();
    return defaults;
  }
  try{return safeConfig(JSON.parse(row.cfg_value),platform);}catch{return safeConfig({},platform);}
}
export async function onRequestGet({request,env}) {
  const url=new URL(request.url); let platform;
  try{platform=safeId(url.searchParams.get("platform")||"ctrip");}catch(e){return jsonResp({ok:false,error:e.message},400);}
  const prefix=platform==="ctrip"?"CTRIP":platform==="meituan"?"MEITUAN":"";
  const syncKey=prefix?String(env?.[prefix+"_SYNC_KEY"]||""):"";
  const supplied=String(request.headers.get(prefix==="CTRIP"?"X-Ctrip-Sync-Key":prefix==="MEITUAN"?"X-Meituan-Sync-Key":"")||"");
  if(syncKey&&supplied===syncKey&&supplied.length>=6) return jsonResp({ok:true,platform,config:await readConfig(env.DB,platform)});
  const user=await getAuthenticatedUser({request,env});
  if(!user)return jsonResp({ok:false,error:"请先登录"},401);
  if(user.role!=="admin")return jsonResp({ok:false,error:"仅超级管理员可管理接口规则"},403);
  return jsonResp({ok:true,platform,config:await readConfig(env.DB,platform)});
}
export async function onRequestPost({request,env}) {
  const user=await getAuthenticatedUser({request,env});
  if(!user)return jsonResp({ok:false,error:"请先登录"},401);
  if(user.role!=="admin")return jsonResp({ok:false,error:"仅超级管理员可修改接口规则"},403);
  const url=new URL(request.url);let platform;
  try{platform=safeId(url.searchParams.get("platform")||"ctrip");}catch(e){return jsonResp({ok:false,error:e.message},400);}
  let body;try{body=await request.json();}catch{return jsonResp({ok:false,error:"配置JSON格式错误"},400);}
  let config;try{config=safeConfig(body?.config,platform);}catch(e){return jsonResp({ok:false,error:e.message},400);}
  const now=new Date().toISOString(),version=String(Date.now());
  try{
    await env.DB.batch([
      env.DB.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at").bind("ota_interface_rules_"+platform,JSON.stringify(config),now),
      env.DB.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at").bind(JSON.stringify(version),now)
    ]);
    return jsonResp({ok:true,platform,config,version});
  }catch{return jsonResp({ok:false,error:"保存接口规则失败"},500);}
}
