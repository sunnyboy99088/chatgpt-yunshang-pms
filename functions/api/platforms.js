import { jsonResp, getAuthenticatedUser } from "../_auth.js";

const fail = (message, status = 400) => jsonResp({ ok: false, error: message }, status);
const clean = (value, max = 80) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

async function listPlatforms(db) {
  const rows = await db.prepare("SELECT id, name, enabled, sort_order FROM payment_channels WHERE channel_type='online' ORDER BY sort_order ASC, name ASC").all();
  return (rows.results || []).map(row => ({ id: String(row.id), name: String(row.name), enabled: Number(row.enabled) === 1, sortOrder: Number(row.sort_order) || 0 }));
}

export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("请先登录", 401);
  try {
    return jsonResp({ ok: true, platforms: await listPlatforms(context.env.DB) });
  } catch (error) {
    return fail("读取线上核销平台失败", 500);
  }
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("请先登录", 401);
  const db = context.env.DB;
  let body;
  try { body = await context.request.json(); } catch { return fail("请求数据格式错误"); }
  const action = clean(body?.action, 20);
  const isAdmin = user.role === "admin";
  const isManager = isAdmin || user.role === "director";
  if (!isManager) return fail("无权管理线上核销平台", 403);

  let syncLockToken = "";
  try {
    syncLockToken = crypto.randomUUID();
    const lockNow = Date.now();
    await db.prepare(`INSERT INTO sync_lock(id,lock_token,expires_at) VALUES(1,?1,?2)
      ON CONFLICT(id) DO UPDATE SET lock_token=excluded.lock_token,expires_at=excluded.expires_at
      WHERE sync_lock.expires_at < ?3`).bind(syncLockToken, lockNow + 120000, lockNow).run();
    const lockRow = await db.prepare("SELECT lock_token FROM sync_lock WHERE id=1").first();
    if (!lockRow || lockRow.lock_token !== syncLockToken) {
      syncLockToken = "";
      return fail("另一台电脑正在保存设置，请稍候重试", 409);
    }
    const version = String(Date.now());
    const updatedAt = new Date().toISOString();
    const bumpVersion = db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
      .bind(JSON.stringify(version), updatedAt);
    const statements = [];
    if (action === "create") {
      const name = clean(body.name);
      if (!name) return fail("平台名称不能为空");
      const exists = await db.prepare("SELECT id FROM payment_channels WHERE channel_type='online' AND name=?1 COLLATE NOCASE").bind(name).first();
      if (exists) return fail("该线上平台已存在", 409);
      const max = await db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS n FROM payment_channels WHERE channel_type='online'").first();
      const id = `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      statements.push(db.prepare("INSERT INTO payment_channels(id,channel_type,name,enabled,sort_order) VALUES(?1,'online',?2,1,?3)")
        .bind(id, name, Number(max?.n ?? -1) + 1));
    } else if (action === "toggle") {
      const id = clean(body.id, 100);
      if (!id) return fail("缺少平台 ID");
      const row = await db.prepare("SELECT id FROM payment_channels WHERE id=?1 AND channel_type='online'").bind(id).first();
      if (!row) return fail("线上平台不存在", 404);
      statements.push(db.prepare("UPDATE payment_channels SET enabled=CASE WHEN enabled=1 THEN 0 ELSE 1 END WHERE id=?1 AND channel_type='online'").bind(id));
    } else if (action === "update") {
      if (!isAdmin) return fail("只有超级管理员可以修改线上平台名称", 403);
      const id = clean(body.id, 100), name = clean(body.name);
      if (!id || !name) return fail("平台 ID 和名称不能为空");
      const exists = await db.prepare("SELECT id FROM payment_channels WHERE channel_type='online' AND name=?1 COLLATE NOCASE AND id<>?2").bind(name, id).first();
      if (exists) return fail("该线上平台名称已被使用", 409);
      const row = await db.prepare("SELECT id FROM payment_channels WHERE id=?1 AND channel_type='online'").bind(id).first();
      if (!row) return fail("线上平台不存在", 404);
      statements.push(db.prepare("UPDATE payment_channels SET name=?1 WHERE id=?2 AND channel_type='online'").bind(name, id));
    } else if (action === "delete") {
      if (!isAdmin) return fail("只有超级管理员可以删除线上平台", 403);
      const id = clean(body.id, 100);
      if (!id) return fail("缺少平台 ID");
      const row = await db.prepare("SELECT name FROM payment_channels WHERE id=?1 AND channel_type='online'").bind(id).first();
      if (!row) return fail("线上平台不存在", 404);
      // 历史订单和账目保存平台名称快照；仅删除配置，不改写历史业务记录。
      statements.push(db.prepare("DELETE FROM payment_channels WHERE id=?1 AND channel_type='online'").bind(id));
    } else if (action === "reorder") {
      if (!isAdmin) return fail("只有超级管理员可以调整线上平台排序", 403);
      const ids = Array.isArray(body.ids) ? body.ids.map(x => clean(x, 100)) : [];
      const current = await listPlatforms(db);
      const currentIds = current.map(x => x.id);
      if (ids.length !== currentIds.length || new Set(ids).size !== ids.length || ids.some(id => !currentIds.includes(id))) {
        return fail("排序数据与当前平台列表不一致，请刷新后重试", 409);
      }
      statements.push(...ids.map((id, index) => db.prepare("UPDATE payment_channels SET sort_order=?1 WHERE id=?2 AND channel_type='online'").bind(index, id)));
    } else {
      return fail("不支持的线上平台操作");
    }
    // 平台配置变更与 syncVersion 在同一个 D1 batch 提交，避免配置已保存但前端版本号未更新。
    statements.push(bumpVersion);
    await db.batch(statements);
    return jsonResp({ ok: true, platforms: await listPlatforms(db), version });
  } catch (error) {
    console.error("platforms api error", error);
    return fail("线上平台操作失败，请稍后重试", 500);
  } finally {
    if (syncLockToken) {
      await db.prepare("UPDATE sync_lock SET lock_token='',expires_at=0 WHERE id=1 AND lock_token=?1").bind(syncLockToken).run().catch(() => {});
    }
  }
}
