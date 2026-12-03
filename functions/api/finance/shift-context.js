import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift, getScheduledShift } from "../../_shift.js";

export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return jsonResp({ ok: false, error: "未登录或登录已过期" }, 401);
  const activeShift = await getActiveShift(context.env.DB, user);
  const scheduled = getScheduledShift();
  return jsonResp({ ok: true, activeShift, scheduledShift: scheduled.shift_name, shiftRules: { day: "09:00-21:00", night: "21:00-次日09:00", timezone: "Asia/Shanghai" } });
}
