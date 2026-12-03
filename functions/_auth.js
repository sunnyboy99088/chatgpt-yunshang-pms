export function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function bufToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateRandomHex(bytesLen = 16) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return bufToHex(arr.buffer);
}

export async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(saltHex),
      iterations: 100000,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return bufToHex(derived);
}

// 首次初始化不再使用写死的公开默认密码；仅在 Pages Secret 配置初始管理员密码后创建账号。
export async function ensureSeedUsers(db, env = {}) {
  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM users").first();
  if (Number(countRow?.cnt || 0) > 0) return true;

  const adminPassword = String(env.PMS_INITIAL_ADMIN_PASSWORD || "");
  if (adminPassword.length < 12) return false;

  const username = String(env.PMS_INITIAL_ADMIN_USERNAME || "admin").trim().slice(0, 80) || "admin";
  const displayName = String(env.PMS_INITIAL_ADMIN_DISPLAY_NAME || "超级管理员").trim().slice(0, 80) || "超级管理员";
  const nowStr = new Date().toISOString();
  const salt = generateRandomHex(16);
  const hash = await hashPassword(adminPassword, salt);
  await db.prepare(
    "INSERT OR IGNORE INTO users (id, username, display_name, role, password_salt, password_hash, enabled, created_at) VALUES (?1, ?2, ?3, 'admin', ?4, ?5, 1, ?6)"
  ).bind(`u_admin_${crypto.randomUUID().replace(/-/g, "")}`, username, displayName, salt, hash, nowStr).run();

  const verify = await db.prepare("SELECT COUNT(*) AS cnt FROM users").first();
  return Number(verify?.cnt || 0) > 0;
}

export function getCookieValue(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

export async function getAuthenticatedUser(context) {
  const db = context.env.DB;
  if (!db) return null;
  await ensureSeedUsers(db, context.env);
  const token = getCookieValue(context.request, "pms_session");
  if (!token) return null;

  const nowMs = Date.now();
  const row = await db.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.enabled, s.expires_at
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ?1`
  ).bind(token).first();

  if (!row || !row.enabled || Number(row.expires_at) <= nowMs) {
    // 清理当前过期/失效会话；每次鉴权不做全表清理，避免给业务请求增加额外负担。
    await db.prepare("DELETE FROM user_sessions WHERE token=?1").bind(token).run().catch(() => {});
    return null;
  }

  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role
  };
}
