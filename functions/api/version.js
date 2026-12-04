import { jsonResp, getAuthenticatedUser } from "../_auth.js";
export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return jsonResp({ ok:false, error:"未登录或登录已过期" },401);
  try {
    const row = await context.env.DB.prepare("SELECT cfg_value FROM system_config WHERE cfg_key='syncVersion'").first();
    let version = String(row?.cfg_value || "1"); try { version = JSON.parse(version); } catch {}
    return jsonResp({ ok:true, version:String(version) },200,{"Cache-Control":"no-store"});
  } catch (error) { return jsonResp({ ok:false, error:"读取数据版本失败" },500); }
}