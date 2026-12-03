// 固定班次规则：北京时间 09:00-20:59 为白班，21:00-次日08:59 为夜班。
export function getScheduledShift(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const localDate = `${v.year}-${v.month}-${v.day}`;
  const hour = Number(v.hour);
  const shiftName = hour >= 9 && hour < 21 ? '白班' : '夜班';
  let businessDate = localDate;
  if (hour < 9) {
    const d = new Date(`${localDate}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    businessDate = d.toISOString().slice(0, 10);
  }
  return { shift_name: shiftName, business_date: businessDate, local_date: localDate, local_time: `${v.hour}:${v.minute}:${v.second}` };
}

// 班次规则由程序按北京时间自动决定；交班直接完成并切换下一班，不再设置待审核锁。
export async function getActiveShift(db, user = null) {
  const scheduled = getScheduledShift();
  let row = await db.prepare("SELECT shift_name,business_date,opened_by,opened_by_name,opened_at FROM pms_active_shift WHERE id=1").first();
  if (!row) {
    const at = `${scheduled.local_date} ${scheduled.local_time}`;
    await db.prepare(`INSERT OR IGNORE INTO pms_active_shift(id,shift_name,business_date,opened_by,opened_by_name,opened_at)
      VALUES(1,?1,?2,?3,?4,?5)`).bind(scheduled.shift_name, scheduled.business_date, user?.id || '', user?.displayName || '系统自动排班', at).run();
    row = await db.prepare("SELECT shift_name,business_date,opened_by,opened_by_name,opened_at FROM pms_active_shift WHERE id=1").first();
  }
  if (row && (row.shift_name !== scheduled.shift_name || row.business_date !== scheduled.business_date)) {
    const at = `${scheduled.local_date} ${scheduled.local_time}`;
    await db.prepare(`UPDATE pms_active_shift SET shift_name=?1,business_date=?2,opened_by_name='系统自动排班',opened_at=?3
      WHERE id=1`).bind(scheduled.shift_name, scheduled.business_date, at).run();
    row = await db.prepare("SELECT shift_name,business_date,opened_by,opened_by_name,opened_at FROM pms_active_shift WHERE id=1").first();
  }
  return row;
}
