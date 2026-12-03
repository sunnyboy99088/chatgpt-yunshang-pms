import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);
const clean = (value, max = 60) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

function beijingNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}:${v.minute}:${v.second}` };
}

async function listCategories(db) {
  const rows = await db.prepare("SELECT name FROM peripheral_categories ORDER BY sort_order ASC, name ASC").all();
  return (rows.results || []).map(x => String(x.name));
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  if (!["admin", "director"].includes(user.role)) return fail("仅主管及超级管理员可以管理外设分类", 403);

  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  const action = clean(body?.action, 20);
  const db = context.env.DB;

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
    const shift = await getActiveShift(db, user);
    if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
    const now = beijingNow();
    const at = `${now.date} ${now.time}`;
    const version = String(Date.now());
    const audit = (kind, name, payload) => db.prepare(`INSERT INTO inventory_audit_events
      (event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
      VALUES(?1,?2,?3,0,?4,?5,?6,?7,?8,?9,?10)`)
      .bind(`category:${crypto.randomUUID().replace(/-/g, "")}`, kind, name, user.id, user.displayName, user.role, at, shift.business_date, shift.shift_name, JSON.stringify(payload));
    const bumpVersion = () => db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(version), at);

    if (action === "create") {
      const name = clean(body?.name);
      if (!name) return fail("分类名称不能为空");
      if (await db.prepare("SELECT 1 FROM peripheral_categories WHERE name=?1 COLLATE NOCASE").bind(name).first()) return fail("该外设分类已存在", 409);
      const max = await db.prepare("SELECT COALESCE(MAX(sort_order),-1) AS n FROM peripheral_categories").first();
      await db.batch([
        db.prepare("INSERT INTO peripheral_categories(name,sort_order) VALUES(?1,?2)").bind(name, Number(max?.n ?? -1) + 1),
        audit("peripheral_category_created", name, { name }),
        bumpVersion()
      ]);
    } else if (action === "rename") {
      const oldName = clean(body?.oldName), newName = clean(body?.newName);
      if (!oldName || !newName) return fail("原分类名称和新分类名称不能为空");
      if (oldName === newName) return fail("新分类名称与原名称相同");
      const oldRow = await db.prepare("SELECT name FROM peripheral_categories WHERE name=?1").bind(oldName).first();
      if (!oldRow) return fail("原外设分类不存在", 404);
      if (await db.prepare("SELECT 1 FROM peripheral_categories WHERE name=?1 COLLATE NOCASE").bind(newName).first()) return fail("新分类名称已存在", 409);
      const used = await db.prepare("SELECT COUNT(*) AS n FROM peripherals WHERE category=?1").bind(oldName).first();
      await db.batch([
        db.prepare("UPDATE peripheral_categories SET name=?1 WHERE name=?2").bind(newName, oldName),
        db.prepare("UPDATE peripherals SET category=?1,updated_at=?2 WHERE category=?3").bind(newName, at, oldName),
        audit("peripheral_category_renamed", newName, { oldName, newName, affectedPeripherals: Number(used?.n || 0) }),
        bumpVersion()
      ]);
    } else if (action === "delete") {
      const name = clean(body?.name);
      if (!name) return fail("分类名称不能为空");
      const row = await db.prepare("SELECT name FROM peripheral_categories WHERE name=?1").bind(name).first();
      if (!row) return fail("外设分类不存在", 404);
      const used = await db.prepare("SELECT COUNT(*) AS n FROM peripherals WHERE category=?1").bind(name).first();
      if (Number(used?.n || 0) > 0) return fail("该分类下仍有外设台账，请先修改对应外设分类后再删除", 409);
      await db.batch([
        db.prepare("DELETE FROM peripheral_categories WHERE name=?1").bind(name),
        audit("peripheral_category_deleted", name, { name }),
        bumpVersion()
      ]);
    } else if (action === "reorder") {
      const names = Array.isArray(body?.names) ? body.names.map(x => clean(x)) : [];
      const current = await listCategories(db);
      if (names.length !== current.length || new Set(names).size !== names.length || names.some(x => !current.includes(x))) {
        return fail("分类排序数据与当前列表不一致，请刷新后重试", 409);
      }
      const statements = names.map((name, index) => db.prepare("UPDATE peripheral_categories SET sort_order=?1 WHERE name=?2").bind(index, name));
      statements.push(audit("peripheral_category_reordered", "外设分类", { names }), bumpVersion());
      await db.batch(statements);
    } else {
      return fail("不支持的外设分类操作");
    }

    return jsonResp({ ok: true, categories: await listCategories(db), version });
  } catch (error) {
    console.error("peripheral categories api error", error);
    return fail("外设分类操作失败，请刷新后重试", 500);
  } finally {
    if (syncLockToken) {
      await db.prepare("UPDATE sync_lock SET lock_token='',expires_at=0 WHERE id=1 AND lock_token=?1").bind(syncLockToken).run().catch(() => {});
    }
  }
}
