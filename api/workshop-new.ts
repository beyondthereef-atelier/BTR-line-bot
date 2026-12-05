import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { runDaily, adminAction } from "../src/workshopNew.js";

/**
 * 新しい講座の LINE お知らせ（中身は src/workshopNew.ts）
 * - GET（毎朝 9:00 の Vercel Cron。実際は 9:00〜9:59 のどこか）：その日にお知らせする講座を友だち全員へ
 * - POST（ひじきの鍵つきの入口）：Authorization: Bearer <WORKSHOP_NEW_KEY>、本文は action=list|candidates|add|cancel&handle=…&date=YYYY-MM-DD
 *   鍵は URL に入れない（記録に残るため）。WORKSHOP_NEW_KEY が無い間は入口は閉じたまま
 */
export const config = { api: { bodyParser: false } };

function fromCron(req: IncomingMessage): boolean {
  const secret = process.env.CRON_SECRET;
  if (secret) return req.headers["authorization"] === `Bearer ${secret}`;
  // 朝 9 時台だけ。この時間に誰かが開いても、その日の分が少し早まるだけ（1日1回は変わらない）
  const hourJst = (new Date().getUTCHours() + 9) % 24;
  return hourJst === 9;
}

function keyOk(req: IncomingMessage): boolean {
  const key = (process.env.WORKSHOP_NEW_KEY ?? "").trim(); // 貼り付けた時の改行は外す
  const got = String(req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
  if (key.length < 24 || got.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(key));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf-8");
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  let status = 200;
  let result: unknown;
  try {
    if (req.method === "POST") {
      if (!keyOk(req)) {
        status = 401;
        result = { ok: false, reason: "鍵が違います" };
      } else {
        const q = Object.fromEntries(new URLSearchParams(await readBody(req)));
        result = await adminAction(q.action ?? "", q);
      }
    } else if (!fromCron(req)) {
      result = { ok: false, reason: "朝の自動実行の時だけ動きます" };
    } else {
      result = await runDaily();
    }
  } catch (e) {
    result = { ok: false, reason: String(e) };
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(result));
}
