import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

function hotelNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}:${v.minute}:${v.second}` };
}
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  if (String(body?.action || "submit") !== "submit") return fail("交接班现已直接完成，不再提供管理员审核、核准、驳回或恢复操作", 400);

  const key = String(body?.idempotencyKey || "").trim();
  if (!/^[A-Za-z0-9_-]{12,100}$/.test(key)) return fail("交接班幂等请求编号无效");
  const db = context.env.DB;
  const prior = await db.prepare("SELECT result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) {
    let saved = {}; try { saved = JSON.parse(prior.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, replay: true, ...saved });
  }

  const shift = await getActiveShift(db, user);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
  const rows = await db.prepare("SELECT id,pay_mode,fee,deposit FROM ledger_records WHERE biz_date=?1 AND shift=?2 AND locked=0 ORDER BY biz_time,id")
    .bind(shift.business_date, shift.shift_name).all();
  const ledgers = rows.results || [];
  const ids = ledgers.map(x => String(x.id));
  const idsJson = JSON.stringify(ids);
  const offlineNet = money(ledgers.filter(x => x.pay_mode === "offline").reduce((sum, x) => sum + Number(x.fee || 0), 0));
  const onlineTotal = money(ledgers.filter(x => x.pay_mode === "online").reduce((sum, x) => sum + Number(x.fee || 0), 0));
  const depositNet = money(ledgers.reduce((sum, x) => sum + Number(x.deposit || 0), 0));
  const cashier = user.displayName;
  const nextShift = shift.shift_name === "白班" ? "夜班" : "白班";
  let nextCashier = cashier;
  if (cashier === "张悦") nextCashier = "林娜";
  else if (cashier === "林娜") nextCashier = "张悦";
  const now = hotelNow();
  const at = `${now.date} ${now.time}`;
  const nextBusinessDate = now.date;
  const syncVersion = String(Date.now());
  const operationId = `OP${crypto.randomUUID().replace(/-/g, "")}`;
  const operationRef = `HANDOVER-${shift.business_date.replace(/-/g, "")}-${shift.shift_name}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const result = {
    nextShiftName: nextShift,
    nextCashier,
    businessDate: nextBusinessDate,
    lockedLedgerIds: ids,
    summary: { offlineNet, onlineTotal, depositNet, ledgerCount: ids.length },
    version: syncVersion
  };

  const statements = [
    db.prepare(`UPDATE ledger_records SET locked=1
      WHERE biz_date=?1 AND shift=?2 AND locked=0
      AND id IN (SELECT value FROM json_each(?3))
      AND (SELECT COUNT(*) FROM ledger_records WHERE id IN (SELECT value FROM json_each(?3)) AND locked=0)=?4`)
      .bind(shift.business_date, shift.shift_name, idsJson, ids.length),
    db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
      SELECT ?1,?2,'handover',?3,'',?4,?5,?6,?7,?8
      WHERE EXISTS(SELECT 1 FROM pms_active_shift WHERE id=1 AND shift_name=?9 AND business_date=?10)
      AND (SELECT COUNT(*) FROM ledger_records WHERE id IN (SELECT value FROM json_each(?11)) AND locked=1)=?12`)
      .bind(operationId, key, operationRef, user.id, cashier, user.role, at, JSON.stringify(result), shift.shift_name, shift.business_date, idsJson, ids.length),
    db.prepare(`UPDATE pms_active_shift SET shift_name=?1,business_date=?2,opened_by=?3,opened_by_name=?4,opened_at=?5
      WHERE id=1 AND shift_name=?6 AND business_date=?7
      AND EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?8)`)
      .bind(nextShift, nextBusinessDate, user.id, nextCashier, at, shift.shift_name, shift.business_date, key),
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      SELECT 'currentCashier',?1,?2 WHERE EXISTS(SELECT 1 FROM pms_active_shift WHERE id=1 AND shift_name=?3 AND business_date=?4)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(nextCashier), at, nextShift, nextBusinessDate),
    db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'handover_completed',0,0,?3,?4,?5,?6,?7,?8,?9
      WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?10)`)
      .bind(`handover:${operationId}`, operationRef, shift.business_date, shift.shift_name, user.id, cashier, user.role, at, JSON.stringify(result.summary), key),
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(syncVersion), at)
  ];

  try {
    await db.batch(statements);
    const committed = await db.prepare("SELECT result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if (!committed) return fail("交接班期间数据发生变化，未完成交班，请刷新后重试", 409);
    const active = await db.prepare("SELECT shift_name,business_date,opened_by,opened_by_name,opened_at FROM pms_active_shift WHERE id=1").first();
    if (!active || active.shift_name !== nextShift || active.business_date !== nextBusinessDate) {
      return fail("交班记录已写入，但班次切换状态未通过核验，请立即刷新并联系管理员核对", 409);
    }
    let saved = {}; try { saved = JSON.parse(committed.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, ...saved });
  } catch (err) {
    console.error("服务端直接交接班失败", err);
    return fail("交接班未完成，请刷新后核对", 409);
  }
}
