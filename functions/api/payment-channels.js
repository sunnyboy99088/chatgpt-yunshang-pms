import { jsonResp, getAuthenticatedUser } from "../_auth.js";

const fail = (message, status = 400) => jsonResp({ ok:false, error:message }, status);
const clean = value => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 80);

async function listChannels(db) {
  const rows = await db.prepare("SELECT id,name,enabled,sort_order FROM payment_channels WHERE channel_type='offline' ORDER BY sort_order ASC,name ASC").all();
  return (rows.results || []).map(row => ({id:String(row.id),name:String(row.name),enabled:Number(row.enabled)===1,sortOrder:Number(row.sort_order)||0}));
}

export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("请先登录",401);
  try { return jsonResp({ok:true,channels:await listChannels(context.env.DB)}); }
  catch (error) { console.error("payment channels read",error); return fail("读取线下收款渠道失败",500); }
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("请先登录",401);
  if (user.role !== "admin") return fail("只有超级管理员可以管理线下收款渠道",403);
  const db=context.env.DB;
  let body;
  try { body=await context.request.json(); } catch { return fail("请求数据格式错误"); }
  if (body?.action !== "replace" || !Array.isArray(body.channels)) return fail("不支持的线下收款渠道操作");
  if (body.channels.length > 30) return fail("线下收款渠道数量不能超过30个");
  const channels=body.channels.map((item,index)=>({
    id:String(item?.id||"").trim().slice(0,100),
    name:clean(item?.name),
    enabled:item?.enabled ? 1 : 0,
    sort_order:index
  }));
  if (channels.some(x=>!x.id||!x.name)) return fail("渠道编号和名称不能为空");
  if (new Set(channels.map(x=>x.id)).size!==channels.length) return fail("渠道编号重复");
  if (new Set(channels.map(x=>x.name.toLocaleLowerCase())).size!==channels.length) return fail("渠道名称不能重复");

  let token="";
  try {
    token=crypto.randomUUID();
    const now=Date.now();
    await db.prepare(`INSERT INTO sync_lock(id,lock_token,expires_at) VALUES(1,?1,?2)
      ON CONFLICT(id) DO UPDATE SET lock_token=excluded.lock_token,expires_at=excluded.expires_at
      WHERE sync_lock.expires_at < ?3`).bind(token,now+120000,now).run();
    const lock=await db.prepare("SELECT lock_token FROM sync_lock WHERE id=1").first();
    if (!lock || lock.lock_token!==token) { token=""; return fail("另一台电脑正在保存设置，请稍候重试",409); }

    const existing=await db.prepare("SELECT id FROM payment_channels WHERE channel_type='offline'").all();
    const wanted=new Set(channels.map(x=>x.id));
    const version=String(Date.now());
    const timestamp=new Date().toISOString();
    const statements=[
      db.prepare("UPDATE sync_lock SET expires_at=?1 WHERE id=1 AND lock_token=?2 AND expires_at>?3").bind(Date.now()+120000,token,Date.now()),
      db.prepare("INSERT OR REPLACE INTO system_config(cfg_key,cfg_value,updated_at) VALUES('__payment_channels_commit_guard__',CASE WHEN changes()=1 THEN '1' ELSE NULL END,?1)").bind(timestamp)
    ];
    for (const row of existing.results||[]) if (!wanted.has(String(row.id))) {
      statements.push(db.prepare("DELETE FROM payment_channels WHERE id=?1 AND channel_type='offline'").bind(String(row.id)));
    }
    for (const item of channels) {
      statements.push(db.prepare(`INSERT INTO payment_channels(id,channel_type,name,enabled,sort_order)
        VALUES(?1,'offline',?2,?3,?4)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled,sort_order=excluded.sort_order
        WHERE payment_channels.channel_type='offline'`).bind(item.id,item.name,item.enabled,item.sort_order));
    }
    statements.push(db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at").bind(JSON.stringify(version),timestamp));
    statements.push(db.prepare("DELETE FROM system_config WHERE cfg_key='__payment_channels_commit_guard__'"));
    statements.push(db.prepare("UPDATE sync_lock SET lock_token='',expires_at=0 WHERE id=1 AND lock_token=?1").bind(token));
    await db.batch(statements);
    token="";
    return jsonResp({ok:true,channels:await listChannels(db),version});
  } catch(error) {
    console.error("payment channels save",error);
    return fail("线下收款渠道保存失败，请刷新后重试",500);
  } finally {
    if(token) await db.prepare("UPDATE sync_lock SET lock_token='',expires_at=0 WHERE id=1 AND lock_token=?1").bind(token).run().catch(()=>{});
  }
}
