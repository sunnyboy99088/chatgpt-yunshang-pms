import { jsonResp, ensureSeedUsers, hashPassword, generateRandomHex } from "../../_auth.js";

export async function onRequestPost(context) {
  const db = context.env.DB;
  if (!db) {
    return jsonResp({ ok: false, error: "未检测到 D1 数据库绑定 (变量名需为 DB)" }, 500);
  }

  try {
    const initialized = await ensureSeedUsers(db, context.env);
    if (!initialized) {
      return jsonResp({ ok: false, error: "尚未初始化超级管理员账号。请先在 Cloudflare Pages 生产环境添加 Secret：PMS_INITIAL_ADMIN_PASSWORD（至少12位），再重新登录。" }, 503);
    }
    const body = await context.request.json();
    const username = (body && body.username ? String(body.username) : "").trim().slice(0, 80);
    const password = body && body.password ? String(body.password) : "";

    if (!username || !password || password.length > 256) {
      return jsonResp({ ok: false, error: "请输入有效的登录账号与密码" }, 400);
    }

    // 按账号和来源 IP 双维度限速，避免单账号爆破及单 IP 批量尝试。
    const now = Date.now();
    const ip = context.request.headers.get("CF-Connecting-IP") || "unknown";
    const buckets = [
      `u:${username.toLowerCase()}`,
      `ip:${ip}`
    ];
    const blocked = await db.prepare(`SELECT COUNT(*) AS n FROM login_attempts
      WHERE bucket_key IN (?1,?2) AND locked_until>?3`).bind(buckets[0], buckets[1], now).first();
    if (Number(blocked?.n || 0) > 0) {
      return jsonResp({ ok: false, error: "登录尝试过于频繁，请 15 分钟后再试" }, 429, { "Retry-After": "900" });
    }

    const userRow = await db.prepare(
      "SELECT id, username, display_name, role, password_salt, password_hash, enabled FROM users WHERE username = ?1"
    ).bind(username).first();

    const computedHash = userRow
      ? await hashPassword(password, userRow.password_salt)
      : await hashPassword(password, "invalid-user-fixed-salt");
    if (!userRow || !userRow.enabled || computedHash !== userRow.password_hash) {
      const windowMs = 15 * 60 * 1000;
      await db.batch(buckets.map(key => db.prepare(`INSERT INTO login_attempts(bucket_key,window_started_at,attempts,locked_until)
        VALUES(?1,?2,1,0) ON CONFLICT(bucket_key) DO UPDATE SET
        attempts=CASE WHEN window_started_at<?2-?3 THEN 1 ELSE attempts+1 END,
        window_started_at=CASE WHEN window_started_at<?2-?3 THEN ?2 ELSE window_started_at END,
        locked_until=CASE WHEN (CASE WHEN window_started_at<?2-?3 THEN 1 ELSE attempts+1 END)>=8 THEN ?2+?4 ELSE locked_until END`)
        .bind(key, now, windowMs, windowMs)));
      return jsonResp({ ok: false, error: "账号不存在或密码错误" }, 401);
    }
    await db.batch(buckets.map(key => db.prepare("DELETE FROM login_attempts WHERE bucket_key=?1").bind(key)));

    const token = generateRandomHex(24);
    const maxAgeSec = 7 * 24 * 3600;
    const expiresAt = Date.now() + maxAgeSec * 1000;
    const nowStr = new Date().toISOString();

    await db.prepare(
      "INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)"
    ).bind(token, userRow.id, expiresAt, nowStr).run();

    // Pages 正式站点必须通过 HTTPS；Secure 防止会话 Cookie 经明文 HTTP 发送。
    const cookieStr = `pms_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;

    return jsonResp(
      {
        ok: true,
        user: {
          id: userRow.id,
          username: userRow.username,
          displayName: userRow.display_name,
          role: userRow.role
        }
      },
      200,
      { "Set-Cookie": cookieStr }
    );
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}
