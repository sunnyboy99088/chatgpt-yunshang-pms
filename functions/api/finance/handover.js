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
  const nextDate = (() => { const d = new Date(shift.business_date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0,10); })();
  const isNight = shift.shift_name === "夜班";
  const from = isNight ? `${shift.business_date} 21:00:00` : `${shift.business_date} 09:00:00`;
  const to = isNight ? `${nextDate} 09:00:00` : `${shift.business_date} 21:00:00`;
  const [ledgerRows, cashRows, channelRows, depositBalanceRow, cafeHeldDepositRow, cafeEventRows, legacyCafeRows] = await Promise.all([
    db.prepare("SELECT id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,fee,deposit,cashier,locked,ota_platform,ota_order_no,ota_room_unit_id FROM ledger_records WHERE biz_date=?1 AND shift=?2 AND locked=0 ORDER BY biz_time,id").bind(shift.business_date, shift.shift_name).all(),
    db.prepare("SELECT channel,fee FROM ledger_records WHERE receipt_biz_date=?1 AND receipt_shift=?2 AND pay_mode='offline' AND fee<>0 AND locked=0").bind(shift.business_date, shift.shift_name).all(),
    db.prepare("SELECT name FROM payment_channels WHERE channel_type='offline' ORDER BY sort_order,name").all(),
    db.prepare("SELECT COALESCE(SUM(CASE WHEN json_valid(stay_json) THEN CAST(json_extract(stay_json,'$.deposit') AS REAL) ELSE 0 END),0) AS total FROM rooms WHERE status IN ('occupied','reserved') AND stay_json IS NOT NULL").first(),
    db.prepare("SELECT COALESCE(SUM(deposit),0) AS total FROM cafe_rentals").first(),
    db.prepare("SELECT event_id,rental_id,event_kind,amount,deposit,channel,biz_date,shift_name,created_at,handover_id,guest_name,machine_no,peri_name,qty,operator FROM cafe_rental_finance_events WHERE biz_date=?1 AND shift_name=?2 AND handover_id='' ORDER BY created_at,event_id").bind(shift.business_date, shift.shift_name).all(),
    db.prepare(`SELECT cr.id,cr.guest_name,cr.machine_no,cr.peri_name,cr.qty,cr.operator,cr.rent_time,cr.rent_fee,cr.deposit,cr.channel FROM cafe_rentals cr
      WHERE cr.rent_time>=?1 AND cr.rent_time<?2
      AND NOT EXISTS(SELECT 1 FROM cafe_rental_finance_events e WHERE e.rental_id=cr.id AND e.event_kind IN ('rental_posted','legacy_rental_posted'))`).bind(from,to).all()
  ]);
  const ledgers = ledgerRows.results || [];
  const cafeEvents = cafeEventRows.results || [];
  const legacyCafeRentals = legacyCafeRows.results || [];
  const pmsByChannel = {};
  (channelRows.results || []).forEach(x => { pmsByChannel[x.name] = 0; });
  const addChannelAmount = (channel, amount) => {
    const name = String(channel || "未指定");
    pmsByChannel[name] = money((pmsByChannel[name] || 0) + Number(amount || 0));
  };
  (cashRows.results || []).forEach(x => addChannelAmount(x.channel, x.fee));
  cafeEvents.forEach(x => addChannelAmount(x.channel, x.amount));
  legacyCafeRentals.forEach(x => addChannelAmount(x.channel, x.rent_fee));
  const onlineTotal = money(ledgers.filter(x => x.pay_mode === "online").reduce((s, x) => s + Number(x.fee || 0), 0));
  const ledgerDepositNet = money(ledgers.reduce((s, x) => s + Number(x.deposit || 0), 0));
  const cafeDepositNet = money(cafeEvents.reduce((s, x) => s + Number(x.deposit || 0), 0) + legacyCafeRentals.reduce((s, x) => s + Number(x.deposit || 0), 0));
  const depositNet = money(ledgerDepositNet + cafeDepositNet);
  const depositHeldBalance = money(Number(depositBalanceRow?.total || 0) + Number(cafeHeldDepositRow?.total || 0));
  const offlineNet = sumMap(pmsByChannel);
  return {
    ledgers, cafeEvents, pmsByChannel, offlineNet, onlineTotal, depositNet, depositHeldBalance,
    cafeRentTotal: money(cafeEvents.reduce((s,x)=>s+Number(x.amount||0),0)+legacyCafeRentals.reduce((s,x)=>s+Number(x.rent_fee||0),0)),
    cafeDepositNet, cafeEventIds: cafeEvents.map(x=>String(x.event_id)),
    legacyCafeRentals: legacyCafeRentals.map(x =>({id:String(x.id),guestName:String(x.guest_name||""),machineNo:String(x.machine_no||""),periName:String(x.peri_name||""),qty:Number(x.qty||0),operator:String(x.operator||""),rentTime:String(x.rent_time||""),rentFee:Number(x.rent_fee||0),deposit:Number(x.deposit||0),channel:String(x.channel||"未指定")}))
  };
}
export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  try {
    const db = context.env.DB;
    const shift = await getActiveShift(db, user);
    if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
    const summary = await getShiftSummary(db, shift);
    const rows = [
      ...summary.ledgers.map(x => ({id:String(x.id),date:String(x.biz_date||""),time:String(x.biz_time||"").includes(" ")?String(x.biz_time).slice(11,19):String(x.biz_time||"").slice(0,8),shift:String(x.shift||""),roomId:String(x.room_id||""),guestName:String(x.guest_name||""),idCard:String(x.id_card||""),payMode:String(x.pay_mode||"offline"),channel:String(x.channel||""),otaPlatform:String(x.ota_platform||""),otaOrderNo:String(x.ota_order_no||""),otaRoomUnitId:String(x.ota_room_unit_id||""),bizType:String(x.biz_type||""),desc:String(x.description||""),fee:Number(x.fee||0),deposit:Number(x.deposit||0),cashier:String(x.cashier||""),locked:Boolean(x.locked),isCafeRental:false})),
      ...summary.cafeEvents.map(x => ({id:String(x.event_id),date:String(x.biz_date||""),time:String(x.created_at||"").slice(11,19),shift:String(x.shift_name||""),roomId:"",machineNo:String(x.machine_no||""),guestName:String(x.guest_name||""),idCard:"",payMode:"offline",channel:String(x.channel||"未指定"),bizType:"cafe_rental",desc:x.event_kind==="deposit_refunded"?"网吧外设押金退还":"网吧外设租借 · "+(x.peri_name||"外设")+" ×"+Number(x.qty||1),fee:Number(x.amount||0),deposit:Number(x.deposit||0),cashier:String(x.operator||""),locked:false,isCafeRental:true})),
      ...summary.legacyCafeRentals.map(x => ({id:"legacy-active:"+x.id,date:shift.business_date,time:String(x.rentTime||"").slice(11,19),shift:shift.shift_name,roomId:"",machineNo:x.machineNo||"",guestName:x.guestName||"",idCard:"",payMode:"offline",channel:x.channel,bizType:"cafe_rental",desc:"网吧外设租借 · "+(x.periName||"外设")+" ×"+Number(x.qty||1),fee:x.rentFee,deposit:x.deposit,cashier:x.operator||"",locked:false,isCafeRental:true}))
    ].sort((a,b)=>String(a.date+" "+a.time).localeCompare(String(b.date+" "+b.time)));
    const versionRow=await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key='syncVersion'").first();
    let version=String(versionRow?.cfg_value||"");try{version=JSON.parse(version);}catch{}
    return jsonResp({ok:true,version,shift:{businessDate:shift.business_date,shiftName:shift.shift_name},summary:{offlineNet:summary.offlineNet,onlineTotal:summary.onlineTotal,depositNet:summary.depositNet,cafeRentTotal:summary.cafeRentTotal,cafeDepositNet:summary.cafeDepositNet,depositHeldBalance:summary.depositHeldBalance,ledgerCount:summary.ledgers.length},rows});
  } catch(err) { console.error("交班页面实时快照读取失败",err); return fail("读取本班交班流水失败，请稍后重试",500); }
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
    cafeRentTotal: summary.cafeRentTotal,
    cafeDepositNet: summary.cafeDepositNet,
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
  // 只有本次人工确认交班才切换班次；时间到09:00/21:00本身不会自动交班。
  const nextShift = shift.shift_name === "白班" ? "夜班" : "白班";
  const now = hotelNow();
  const nextBusinessDate = now.date;
  let nextCashier = cashier;
  if (cashier === '张悦') nextCashier = '林娜'; else if (cashier === '林娜') nextCashier = '张悦';
  const at = `${now.date} ${now.time}`;
  const ids = summary.ledgers.map(x => String(x.id));
  const idsJson = JSON.stringify(ids);
  const syncVersion = String(Date.now());
  const operationId = `OP${crypto.randomUUID().replace(/-/g, '')}`;
  const handoverId = `HO${crypto.randomUUID().replace(/-/g, '')}`;
  const operationRef = `HANDOVER-${shift.business_date.replace(/-/g, '')}-${shift.shift_name}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const result = {
    nextShiftName: nextShift, nextCashier, businessDate: nextBusinessDate,
    lockedLedgerIds: ids,
    summary: { offlineNet: summary.offlineNet, onlineTotal: summary.onlineTotal, depositNet: summary.depositNet, cafeRentTotal: summary.cafeRentTotal, cafeDepositNet: summary.cafeDepositNet, depositHeldBalance: summary.depositHeldBalance, ledgerCount: ids.length,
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
      AND changes()=?12
      AND (SELECT COUNT(*) FROM ledger_records WHERE id IN (SELECT value FROM json_each(?11)) AND locked=1)=?12`)
      .bind(operationId, key, operationRef, user.id, cashier, user.role, at, JSON.stringify(result), shift.shift_name, shift.business_date, idsJson, ids.length),
    db.prepare(`INSERT INTO shift_handover_records(handover_id,biz_date,shift_name,cashier_id,cashier_name,pms_by_channel_json,actual_by_channel_json,pms_offline_total,actual_offline_total,overage,shortage,channel_mismatch,locked_ledger_ids_json,ledger_count,deposit_net,deposit_held_balance,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17
      WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?18)`)
      .bind(handoverId, shift.business_date, shift.shift_name, user.id, cashier, JSON.stringify(summary.pmsByChannel), JSON.stringify(actualByChannel), summary.offlineNet, actualTotal, overage, shortage, channelMismatch ? 1 : 0, idsJson, ids.length, summary.depositNet, summary.depositHeldBalance, at, key),
    db.prepare("UPDATE cafe_rental_finance_events SET handover_id=?1 WHERE handover_id='' AND event_id IN (SELECT value FROM json_each(?2))").bind(handoverId, JSON.stringify(summary.cafeEventIds)),
    ...summary.legacyCafeRentals.map(x => db.prepare(`INSERT INTO cafe_rental_finance_events(event_id,rental_id,event_kind,amount,deposit,channel,biz_date,shift_name,created_at,handover_id)
      SELECT ?1,?2,'legacy_rental_posted',?3,?4,?5,?6,?7,?8,?9
      WHERE NOT EXISTS(SELECT 1 FROM cafe_rental_finance_events WHERE rental_id=?2 AND event_kind IN ('rental_posted','legacy_rental_posted'))`)
      .bind(`cafe-rental:${x.id}:legacy-posted`, x.id, x.rentFee, x.deposit, x.channel, shift.business_date, shift.shift_name, at, handoverId)),
    // 先保存交班后的收银员，再由本次人工交班明确切换营业班次。
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      SELECT 'currentCashier',?1,?2
      WHERE EXISTS(SELECT 1 FROM pms_active_shift WHERE id=1 AND shift_name=?3 AND business_date=?4)
      AND EXISTS(SELECT 1 FROM shift_handover_records WHERE handover_id=?5)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(nextCashier), at, shift.shift_name, shift.business_date, handoverId),
    db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'handover_completed',?3,0,?4,?5,?6,?7,?8,?9,?10
      WHERE EXISTS(SELECT 1 FROM shift_handover_records WHERE handover_id=?11)`)
      .bind(`handover:${operationId}`, operationRef, variance, shift.business_date, shift.shift_name, user.id, cashier, user.role, at, JSON.stringify(result.summary), handoverId),
    db.prepare(`UPDATE pms_active_shift SET shift_name=?1,business_date=?2,opened_by=?3,opened_by_name=?4,opened_at=?5
      WHERE id=1 AND shift_name=?6 AND business_date=?7
      AND EXISTS(SELECT 1 FROM shift_handover_records WHERE handover_id=?8)`)
      .bind(nextShift, nextBusinessDate, user.id, cashier, at, shift.shift_name, shift.business_date, handoverId),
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
    if (!active || active.shift_name !== nextShift || active.business_date !== nextBusinessDate) return fail("交班记录已写入，但人工班次切换未生效，请立即刷新并核对", 409);
    let saved = {}; try { saved = JSON.parse(committed.result_json || '{}'); } catch {}
    return jsonResp({ ok: true, ...saved });
  } catch (err) {
    console.error('交班记账失败', err);
    return fail('交班未完成，请刷新后核对', 409);
  }
}
