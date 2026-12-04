import { jsonResp, getAuthenticatedUser } from "../../_auth.js";

const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);

function beijingNow() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).format(new Date()).replace("T", " ");
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  if (user.role !== "admin") return fail("只有超级管理员可以核准财务流水", 403);

  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  const ledgerId = String(body?.ledgerId || "").trim();
  if (!ledgerId || ledgerId.length > 120) return fail("缺少有效的财务流水编号");

  const db = context.env.DB;
  const current = await db.prepare("SELECT id,biz_date,shift,pay_mode,biz_type,audit_status,fee,deposit,room_id,guest_name FROM ledger_records WHERE id=?1")
    .bind(ledgerId).first();
  if (!current) return fail("找不到对应财务流水", 404);
  const isOtaCheckin = current.pay_mode === "online" && current.biz_type === "checkin";
  if (current.pay_mode !== "offline" && !isOtaCheckin) return fail("当前流水不属于需要夜审核准的业务", 409);
  if (current.audit_status === "approved") return jsonResp({ ok: true, alreadyApproved: true, ledgerId });
  if (!["pending", "flagged_refund"].includes(String(current.audit_status))) {
    return fail("当前流水状态不允许核准，请刷新后核对", 409);
  }

  const at = beijingNow();
  const eventId = `audit-approve:${crypto.randomUUID().replace(/-/g, "")}`;
  const version = String(Date.now());
  try {
    await db.batch([
      db.prepare(`UPDATE ledger_records SET audit_status='approved'
        WHERE id=?1 AND ((pay_mode='offline' AND audit_status IN ('pending','flagged_refund')) OR (pay_mode='online' AND biz_type='checkin' AND audit_status='pending'))`)
        .bind(ledgerId),
      db.prepare(`INSERT INTO finance_audit_events
        (event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
        SELECT ?1,id,'ledger_audit_approved',fee,deposit,biz_date,shift,?2,?3,'admin',?4,?5
        FROM ledger_records WHERE id=?6 AND audit_status='approved' AND changes()=1`)
        .bind(eventId, user.id, user.displayName, at, JSON.stringify({
          roomId: current.room_id, guestName: current.guest_name,
          previousStatus: current.audit_status, newStatus: "approved"
        }), ledgerId),
      db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
        SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_audit_events WHERE event_id=?3)
        ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
        .bind(JSON.stringify(version), at, eventId)
    ]);

    const saved = await db.prepare("SELECT audit_status FROM ledger_records WHERE id=?1").bind(ledgerId).first();
    const event = await db.prepare("SELECT event_id FROM finance_audit_events WHERE event_id=?1").bind(eventId).first();
    if (saved?.audit_status !== "approved") return fail("核准未生效，流水状态可能已被其他操作修改", 409);
    if (!event) return fail("流水已核准，但审计事件未写入，请联系管理员核查", 500);
    return jsonResp({ ok: true, ledgerId, auditStatus: "approved", version, eventId });
  } catch (error) {
    console.error("财务流水核准失败", error);
    return fail("财务流水核准失败，请刷新后重试", 500);
  }
}
