import type { IncomingMessage, ServerResponse } from "node:http";
import { runDaily } from "../src/workshopSeats.js";

/**
 * ワークショップ残席お知らせの見回り（毎朝 Vercel Cron から。中身は src/workshopSeats.ts）
 * 試し: /api/workshop-seats?test=1&days=60（Tomokoさんにだけ届く。押してもお客様には届かない）
 */
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const q = new URL(req.url ?? "/", "http://localhost").searchParams;
  const test = q.get("test") === "1";
  const days = Number(q.get("days") ?? "") || undefined;
  let result: unknown;
  try {
    result = await runDaily({ test, days });
  } catch (e) {
    result = { ok: false, reason: String(e) };
  }
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(result));
}
