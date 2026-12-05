import type { IncomingMessage, ServerResponse } from "node:http";
import { runDaily } from "../src/workshopSeats.js";

/**
 * ワークショップのお席のお知らせの見回り（毎朝9:30 に Vercel Cron から。中身は src/workshopSeats.ts）
 * 本番の見回り（確認する人への見本、全自動の時は友だち全員への配信）は、日本時間 9〜10時台の時だけ動く（毎朝9:30 の Vercel Cron）。
 * 試し: /api/workshop-seats?test=1&days=60（確認する人とお試しの宛先の人にだけ届く。お客様には届かない）
 */
function fromCron(req: IncomingMessage): boolean {
  const secret = process.env.CRON_SECRET;
  if (secret) return req.headers["authorization"] === `Bearer ${secret}`;
  // 毎朝9:30 の自動実行の時間帯だけ。この時間に誰かが開いても、その日の見回りが少し早まるだけ
  const hourJst = (new Date().getUTCHours() + 9) % 24;
  return hourJst >= 9 && hourJst <= 10;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const q = new URL(req.url ?? "/", "http://localhost").searchParams;
  const test = q.get("test") === "1";
  const days = Number(q.get("days") ?? "") || undefined;
  let result: unknown;
  if (!test && !fromCron(req)) {
    result = { ok: false, reason: "本番の見回りは、毎朝の自動実行の時だけ動きます。試しは ?test=1 を付けてください" };
  } else {
    try {
      result = await runDaily({ test, days });
    } catch (e) {
      result = { ok: false, reason: String(e) };
    }
  }
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(result));
}
