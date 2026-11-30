/**
 * /login の総当たり対策。
 * D1 の login_attempts に IP とユーザー名の単位で試行回数を持たせる。
 * ウィンドウ内の上限を超えたら false。
 */

/// <reference types="@cloudflare/workers-types" />

export interface RateLimitResult {
  ok: boolean;
  retryAfterSec: number;
}

const WINDOW_SEC = 60;

export async function checkLoginRate(
  db: D1Database,
  ip: string,
  username: string,
  ipLimit = 10,
  userLimit = 5,
): Promise<RateLimitResult> {
  const now = Date.now();
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)",
    )
    .run();

  const keys = [
    { k: `ip:${ip}`, limit: ipLimit },
    { k: `user:${username.toLowerCase()}`, limit: userLimit },
  ];

  for (const { k, limit } of keys) {
    const row = await db
      .prepare("SELECT count, reset_at FROM login_attempts WHERE key = ?1")
      .bind(k)
      .first<{ count: number; reset_at: number }>();

    if (!row || row.reset_at <= now) {
      await db
        .prepare(
          "INSERT INTO login_attempts (key, count, reset_at) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = ?2",
        )
        .bind(k, now + WINDOW_SEC * 1000)
        .run();
      continue;
    }

    if (row.count >= limit) {
      return {
        ok: false,
        retryAfterSec: Math.max(1, Math.ceil((row.reset_at - now) / 1000)),
      };
    }

    await db
      .prepare("UPDATE login_attempts SET count = count + 1 WHERE key = ?1")
      .bind(k)
      .run();
  }

  return { ok: true, retryAfterSec: 0 };
}
