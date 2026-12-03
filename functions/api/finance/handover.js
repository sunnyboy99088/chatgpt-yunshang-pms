import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

function hotelNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}:${v.minute}:${v.second}`, hour: Number(v.hour) };
}
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (error, status = 400, extra = {}) => jsonResp({ ok: false, error, ...extra }, status);
const sumMap = obj => money(Object.values(obj).reduce((s, n) => s + Number(n || 0), 0));

async function getShiftSummary(db, shift) {
  const [ledgerRows, cashRows, channelRows, depositBalanceRow] = await Promise.all([
    db.prepare("SELECT id,pay_mode,channel,fee,deposit FROM ledger_records WHERE biz_date=?1 AND shift=?2 AND locked=0 ORDER BY biz_time,id").bind(shift.business_date, shift.shift_name).all(),
    // 交班核对只统计本班实际收到的房费；押金收取/退还是代管款，不属于营业收款。
    db.prepare("SELECT channel,fee FROM ledger_records WHERE receipt_biz_date=?1 AND receipt_shift=?2 AND pay_mode='offline' AND fee<>0").bind(shift.business_date, shift.shift_name).all(),
    db.prepare("SELECT name FROM payment_channels WHERE channel_type='offline' ORDER BY sort_order,name").all(),
    // 押金留存余额按所有在住客人的当前押金计算，跨班自然承接，不重复记为收入。
    db.prepare("SELECT COALESCE(SUM(CASE WHEN json_valid(stay_json) THEN CAST(json_extract(stay_json,'$.deposit') AS REAL) ELSE 0 END),0) AS total FROM rooms WHERE status IN ('occupied','reserved') AND stay_json IS NOT NULL").first()
  ]);
  const ledgers = ledgerRows.results || [];
  const cashLedgers = cashRows.results || [];
  const pmsByChannel = {};
  (channelRows.results || []).forEach(x => { pmsByChannel[x.name] = 0; });
  cashLedgers.forEach(x => {
    const channel = String(x.channel || '未指定');
    pmsByChannel[channel] = money((pmsByChannel[channel] || 0) + Number(x.fee || 0));
  });
  const onlineTotal = money(ledgers.filter(x => x.pay_mode === 'online').reduce((s, x) => s + Number(x.fee || 0), 0));
  const depositNet = money(ledgers.reduce((s, x) => s + Number(x.deposit || 0), 0));
  const depositHeldBalance = money(Number(depositBalanceRow?.total || 0));
  const offlineNet = sumMap(pmsByChannel);
  return { ledgers, pmsByChannel, offlineNet, onlineTotal, depositNet, depositHeldBalance };
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  const db = context.env.DB;
  const shift = await getActiveShift(db, user);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
  const summary = await getShiftSummary(db, shift);
  const preview = {
    shift: { businessDate: shift.business_date, shiftName: shift.shift_name },
    pmsByChannel: summary.pmsByChannel,
    pmsOfflineTotal: summary.offlineNet,
    onlineTotal: summary.onlineTotal,
    depositNet: summary.depositNet,
    depositHeldBalance: summary.depositHeldBalance,
    ledgerCount: summary.ledgers.length
  };
  const action = String(body?.action || 'preview');
  if (action === 'preview') return jsonResp({ ok: true, ...preview });
  if (action !== 'submit') return fail("无效的交班操作");
  if (body?.previewBusinessDate && (String(body.previewBusinessDate) !== shift.business_date || String(body.previewShiftName || '') !== shift.shift_name)) return fail('预览后当前班次已变化，请重新打开交班核对窗口', 409);

  const key = String(body?.idempotencyKey || '').trim();
  if (!/^[A-Za-z0-9_-]{12,100}$/.test(key)) return fail("交接班幂等请求编号无效");
  const prior = await db.prepare("SELECT result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) { let saved = {}; try { saved = JSON.parse(prior.result_json || '{}'); } catch {} return jsonResp({ ok: true, replay: true, ...saved }); }

  const raw = body?.actualByChannel;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail("请填写每个线下收款渠道的实际收款金额");
  const actualByChannel = {};
  const acceptedNames = new Set(Object.keys(summary.pmsByChannel));
  for (const [name, value] of Object.entries(raw)) {
    if (!acceptedNames.has(name)) return fail(`收款渠道“${name}”不存在或已停用，请刷新后重试`);
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < -100000000 || amount > 100000000) return fail(`“${name}”实际收款金额无效`);
    actualByChannel[name] = money(amount);
  }
  for (const name of acceptedNames) if (!(name in actualByChannel)) actualByChannel[name] = 0;
  const actualTotal = sumMap(actualByChannel);
  const variance = money(actualTotal - summary.offlineNet);
  const overage = Math.max(0, variance);
  const shortage = Math.max(0, -variance);
  const comparison = Object.keys(summary.pmsByChannel).map(name => ({
    channel: name, pms: money(summary.pmsByChannel[name] || 0), actual: money(actualByChannel[name] || 0),
    difference: money((actualByChannel[name] || 0) - (summary.pmsByChannel[name] || 0))
  }));
  const channelMismatch = comparison.some(x => Math.abs(Number(x.difference)) > 0.009);
  if (channelMismatch && body?.force !== true) {
    return fail("线下实收与 PMS 交班金额不一致，请确认是否强制交班", 409, {
      requiresConfirmation: true, comparison, pmsOfflineTotal: summary.offlineNet,
      actualOfflineTotal: actualTotal, overage, shortage, variance, channelMismatch
    });
  }

  const cashier = user.displayName;
  const nextShift = shift.shift_name === '白班' ? '夜班' : '白班';
  let nextCashier = cashier;
  if (cashier === '张悦') nextCashier = '林娜'; else if (cashier === '林娜') nextCashier = '张悦';
  const now = hotelNow();
  const at = `${now.date} ${now.time}`;
  let nextBusinessDate = shift.business_date;
  if (shift.shift_name === '夜班') {
    const d = new Date(`${now.date}T12:00:00Z`);
    if (now.hour >= 9) d.setUTCDate(d.getUTCDate() + 1);
    nextBusinessDate = d.toISOString().slice(0, 10);
  }
  const ids = summary.ledgers.map(x => String(x.id));
  const idsJson = JSON.stringify(ids);
  const syncVersion = String(Date.now());
  const operationId = `OP${crypto.randomUUID().replace(/-/g, '')}`;
  const handoverId = `HO${crypto.randomUUID().replace(/-/g, '')}`;
  const operationRef = `HANDOVER-${shift.business_date.replace(/-/g, '')}-${shift.shift_name}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const result = {
    nextShiftName: nextShift, nextCashier, businessDate: nextBusinessDate,
    lockedLedgerIds: ids,
    summary: { offlineNet: summary.offlineNet, onlineTotal: summary.onlineTotal, depositNet: summary.depositNet, depositHeldBalance: summary.depositHeldBalance, ledgerCount: ids.length,
      actualOfflineTotal: actualTotal, overage, shortage, variance, channelMismatch, pmsByChannel: summary.pmsByChannel, actualByChannel },
    version: syncVersion
  };
  const statements = [
    db.prepare(`UPDATE ledger_records SET locked=1 WHERE biz_date=?1 AND shift=?2 AND locked=0
      AND id IN (SELECT value FROM json_each(?3))
      AND (SELECT COUNT(*) FROM ledger_records WHERE id IN (SELECT value FROM json_each(?3)) AND locked=0)=?4`)
      .bind(shift.business_date, shift.shift_name, idsJson, ids.length),
    db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
      SELECT ?1,?2,'handover',?3,'',?4,?5,?6,?7,?8
      WHERE EXISTS(SELECT 1 FROM pms_active_shift WHERE id=1 AND shift_name=?9 AND business_date=?10)
      AND (SELECT COUNT(*) FROM ledger_records WHERE id IN (SELECT value FROM json_each(?11)) AND locked=1)=?12`)
      .bind(operationId, key, operationRef, user.id, cashier, user.role, at, JSON.stringify(result), shift.shift_name, shift.business_date, idsJson, ids.length),
    db.prepare(`INSERT INTO shift_handover_records(handover_id,biz_date,shift_name,cashier_id,cashier_name,pms_by_channel_json,actual_by_channel_json,pms_offline_total,actual_offline_total,overage,shortage,channel_mismatch,locked_ledger_ids_json,ledger_count,deposit_net,deposit_held_balance,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17
      WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?18)`)
      .bind(handoverId, shift.business_date, shift.shift_name, user.id, cashier, JSON.stringify(summary.pmsByChannel), JSON.stringify(actualByChannel), summary.offlineNet, actualTotal, overage, shortage, channelMismatch ? 1 : 0, idsJson, ids.length, summary.depositNet, summary.depositHeldBalance, at, key),
    db.prepare(`UPDATE pms_active_shift SET shift_name=?1,business_date=?2,opened_by=?3,opened_by_name=?4,opened_at=?5
      WHERE id=1 AND shift_name=?6 AND business_date=?7 AND EXISTS(SELECT 1 FROM shift_handover_records WHERE handover_id=?8)`)
      .bind(nextShift, nextBusinessDate, user.id, nextCashier, at, shift.shift_name, shift.business_date, handoverId),
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'currentCashier',?1,?2
      WHERE EXISTS(SELECT 1 FROM pms_active_shift WHERE id=1 AND shift_name=?3 AND business_date=?4)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(nextCashier), at, nextShift, nextBusinessDate),
    db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'handover_completed',?3,0,?4,?5,?6,?7,?8,?9,?10
      WHERE EXISTS(SELECT 1 FROM shift_handover_records WHERE handover_id=?11)`)
      .bind(`handover:${operationId}`, operationRef, variance, shift.business_date, shift.shift_name, user.id, cashier, user.role, at, JSON.stringify(result.summary), handoverId),
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(syncVersion), at)
  ];
  try {
    await db.batch(statements);
    const committed = await db.prepare("SELECT result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    const savedHandover = await db.prepare("SELECT handover_id FROM shift_handover_records WHERE handover_id=?1").bind(handoverId).first();
    if (!committed || !savedHandover) return fail("交班期间数据发生变化，未完成交班，请刷新后重试", 409);
    const active = await db.prepare("SELECT shift_name,business_date FROM pms_active_shift WHERE id=1").first();
    if (!active || active.shift_name !== nextShift || active.business_date !== nextBusinessDate) return fail("交班记录已写入，但班次切换状态未通过核验，请立即刷新并联系管理员核对", 409);
    let saved = {}; try { saved = JSON.parse(committed.result_json || '{}'); } catch {}
    return jsonResp({ ok: true, ...saved });
  } catch (err) {
    console.error('交班记账失败', err);
    return fail('交班未完成，请刷新后核对', 409);
  }
}
