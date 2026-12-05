import { Redis } from "@upstash/redis";
import { randomUUID, createHash } from "node:crypto";
import {
  SITE,
  MAX_PER_SEND,
  WINDOW_DAYS,
  type ShopProduct,
  pickWorkshops,
  unreadable,
  todayJst,
  customerMessages,
  previewMessages,
} from "./workshopSeatsCore.js";

/**
 * ワークショップのお席のお知らせ（2026-11-20〜。2026-12-05 に 12/2 アフターMTG の中身で作り直し）
 *
 * 中身: 予約締切まで3日以内で申し込める講座を、カード1枚ずつ（本文なし・「お席のご用意がございます」）友だち全員へ。1講座1回。受注期間中も送る。
 *
 * 送り方は2つ（環境変数 WORKSHOP_SEAT_AUTO）。
 *  - 承認してから（ふだん。WORKSHOP_SEAT_AUTO が "1" でない時。2026-12-05 Tomokoさん「最初は不安なので私が承認したら全員に」）:
 *    毎朝9:30、確認する人（Tomokoさん）に見本と［この内容で配信する］が届く → 押すとすぐ友だち全員へ。
 *    押さなかった講座は、締切まで毎朝もう一度届く。押した時に満席・締切になっていた講座は送らない。
 *  - 全自動（WORKSHOP_SEAT_AUTO=1。12/2 アフターMTG の決定）: ボタンなしで毎朝9:30 に友だち全員へ。配信したら確認する人に知らせる。
 *
 * 確認する人は環境変数 WORKSHOP_SEAT_APPROVER（無ければ SITE_CHECK_NOTIFY_TO）。
 * 試し: /api/workshop-seats?test=1&days=60 → 確認する人とお試しの宛先の人にだけ届く。記録も付けない。5分に1回まで。
 * 本番の見回りは、日本時間 9〜10時台だけ動く（夜中などに入口の URL を誰かが開いても動かない）。
 *
 * お試しの宛先（2026-12-02〜）: デジマのメンバーが公式LINEに「残席お試し登録」と送る → 確認する人に［登録する］ボタン
 * → 押した人だけ登録。「残席お試し解除」で外れる。
 */

const kv = new Redis({
  url: process.env.KV_REST_API_URL!,
  token: process.env.KV_REST_API_TOKEN!,
});

const K = {
  pending: (id: string) => `wsseat:pending:${id}`,
  lock: (id: string) => `wsseat:lock:${id}`,
  asked: (handle: string) => `wsseat:asked:${handle}`,
  done: (handle: string) => `wsseat:done:${handle}`,
  run: (day: string) => `wsseat:run:${day}`,
  nodate: (handle: string) => `wsseat:nodate:${handle}`,
  testLock: "wsseat:testlock",
  testers: "wsseat:testers",
  join: (id: string) => `wsseat:join:${id}`,
  joinAsked: (userId: string) => `wsseat:joinasked:${userId}`,
  log: "wsseat:log",
};
const DAY = 86400;

interface Pending {
  handles: string[];
  test: boolean;
  at: string;
  retryKey: string; // 押し直しても LINE 側で1回と数えられるように、見本ごとに同じ値を使う（有効24時間）
}

/** 全自動か（Vercel の環境変数 WORKSHOP_SEAT_AUTO=1 の時だけ） */
export function isAuto(): boolean {
  return process.env.WORKSHOP_SEAT_AUTO === "1";
}

function approver(): string {
  return process.env.WORKSHOP_SEAT_APPROVER || process.env.SITE_CHECK_NOTIFY_TO || "";
}

/** 同じ日・同じ講座の配信には同じ鍵を使う（通信が切れて送り直しても、LINE 側で1回と数える） */
function retryKeyFor(day: string, handles: string[]): string {
  const h = createHash("sha256").update(`${day}|${handles.join(",")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function line(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`https://api.line.me/v2/bot/message/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN ?? ""}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = r.ok ? "" : (await r.text()).slice(0, 300);
  return { ok: r.ok, status: r.status, requestId: r.headers.get("x-line-request-id") ?? "", text };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 公式サイトのワークショップ一覧（公開中の講座だけが返る）。一時的な 429・503 は待って開き直す */
export async function fetchWorkshopProducts(waits: number[] = [4000, 8000]): Promise<ShopProduct[]> {
  const url = `${SITE}/collections/workshop/products.json?limit=250`;
  for (let i = 0; ; i++) {
    let status = 0;
    try {
      const r = await fetch(url, { headers: { "User-Agent": "BTR-workshop-seat/1.0" } });
      status = r.status;
      if (r.ok) return ((await r.json()) as { products: ShopProduct[] }).products;
    } catch {
      status = 0;
    }
    if (i >= waits.length) throw new Error(`公式サイトの一覧が読めませんでした（${status || "接続できない"}）`);
    await sleep(waits[i]);
  }
}

/** 全自動の見回り。test のときは、確認する人とお試しの宛先の人にだけ送る */
async function runAuto(opts: { test?: boolean; days?: number } = {}) {
  const test = !!opts.test;
  const to = approver();
  const today = todayJst();
  const tell = async (text: string) => {
    if (to) await line("push", { to, messages: [{ type: "text", text: text.slice(0, 4900) }] });
  };

  if (test) {
    if (!to) return { ok: false, reason: "確認する人の LINE が設定されていません" };
    // 入口の URL は誰でも開けるので、試しは5分に1回まで
    if (!(await kv.set(K.testLock, 1, { nx: true, ex: 300 }))) return { ok: false, reason: "試しは5分に1回までです" };
  } else if (!(await kv.set(K.run(today), 1, { nx: true, ex: 20 * 3600 }))) {
    return { ok: true, reason: "今日の見回りは済んでいます" };
  }

  let products: ShopProduct[];
  try {
    products = await fetchWorkshopProducts();
  } catch (e) {
    if (!test) {
      await kv.del(K.run(today));
      // 黙って終わると、その日の知らせが抜けたことに気づけないので一言だけ
      await tell(`【お席のお知らせの見回り】${String(e).replace(/^Error: /, "")}。明日の朝にもう一度見ます`);
    }
    return { ok: false, reason: String(e) };
  }
  if (!test) {
    for (const p of unreadable(products, today)) {
      if (!(await kv.set(K.nodate(p.handle), 1, { nx: true, ex: 30 * DAY }))) continue;
      await tell(`【お席のお知らせの見回り】予約締切の日が読み取れない講座があります。商品説明の「締め切り日」を確かめてください\n${p.title.slice(0, 80)}`);
    }
  }
  const all = pickWorkshops(products, today, test && opts.days ? opts.days : WINDOW_DAYS);
  const fresh: typeof all = [];
  for (const w of all) if (test || !(await kv.get(K.done(w.handle)))) fresh.push(w);
  const ws = fresh.slice(0, MAX_PER_SEND);
  if (ws.length === 0) return { ok: true, found: all.length, sent: 0 };

  const messages = customerMessages(ws);
  const names = ws.map((w) => `・${w.dateLabel} ${w.name}（締切 ${w.deadlineLabel}）`).join("\n");
  const handles = ws.map((w) => w.handle);

  if (test) {
    const testers = ((await kv.smembers(K.testers)) as string[]).filter((u) => u !== to);
    const r = testers.length
      ? await line("multicast", { to: [to, ...testers], messages })
      : await line("push", { to, messages });
    if (!r.ok) return { ok: false, reason: `試しを送れませんでした ${r.status} ${r.text}` };
    await tell(`【試し】Tomokoさん${testers.length ? `と、お試しの宛先の${testers.length}人` : ""}にだけ届けました（お客様には届いていません）\n${names}`);
    return { ok: true, found: all.length, sent: ws.length, test: true, handles };
  }

  // 友だち全員へ。通信が切れたら同じ鍵で1回だけ送り直す（409＝もう受け付けている＝届いている）
  const key = retryKeyFor(today, handles);
  let r: Awaited<ReturnType<typeof line>> | null = null;
  for (let i = 0; i < 2 && !r; i++) {
    try {
      r = await line("broadcast", { messages }, { "X-Line-Retry-Key": key });
    } catch {
      r = null;
      await sleep(3000);
    }
  }
  if (r && r.status === 409) r = { ...r, ok: true };
  if (!r) {
    // 届いたかどうか分からない。2回送らないように、配信済みとして扱い、確かめてもらう
    for (const h of handles) await kv.set(K.done(h), "unknown", { ex: 60 * DAY });
    await tell(`【お席のお知らせ】配信の途中で通信が切れました。届いたかどうか、LINE の管理画面で確かめてください（もう一度は送りません）\n${names}`);
    return { ok: false, reason: "通信が切れました", handles };
  }
  if (!r.ok) {
    await tell(`【お席のお知らせ】配信できませんでした（${r.status}）。明日の朝にもう一度送ります\n${r.text}\n${names}`);
    return { ok: false, reason: `配信できませんでした ${r.status} ${r.text}`, handles };
  }
  for (const h of handles) await kv.set(K.done(h), "sent", { ex: 60 * DAY });
  await kv.lpush(K.log, JSON.stringify({ at: new Date().toISOString(), handles, requestId: r.requestId }));
  await kv.ltrim(K.log, 0, 199);
  await tell(`【お席のお知らせ】友だち全員に配信しました（${ws.length}件）\n${names}`);
  return { ok: true, found: all.length, sent: ws.length, handles };
}

/** 承認してからの見回り: 確認する人に見本とボタンを送る */
async function runApproval(opts: { test?: boolean; days?: number } = {}) {
  const test = !!opts.test;
  const to = approver();
  if (!to) return { ok: false, reason: "確認する人の LINE が設定されていません" };

  // 入口の URL は誰でも開けるので、試しの見本は5分に1回まで
  if (test && !(await kv.set(K.testLock, 1, { nx: true, ex: 300 }))) return { ok: false, reason: "試しは5分に1回までです" };

  let products: ShopProduct[];
  try {
    products = await fetchWorkshopProducts();
  } catch (e) {
    // 黙って終わると、その日の知らせが抜けたことに気づけないので一言だけ
    if (!test) await line("push", { to, messages: [{ type: "text", text: `【お席のお知らせの見回り】${String(e).replace(/^Error: /, "")}。明日の朝にもう一度見ます` }] });
    return { ok: false, reason: String(e) };
  }
  if (!test) {
    for (const p of unreadable(products, todayJst())) {
      if (!(await kv.set(K.nodate(p.handle), 1, { nx: true, ex: 30 * DAY }))) continue;
      await line("push", { to, messages: [{ type: "text", text: `【お席のお知らせの見回り】予約締切の日が読み取れない講座があります。商品説明の「締め切り日」を確かめてください\n${p.title.slice(0, 80)}` }] });
    }
  }
  const all = pickWorkshops(products, todayJst(), test && opts.days ? opts.days : WINDOW_DAYS);
  const fresh: typeof all = [];
  for (const w of all) {
    if (!test && ((await kv.get(K.done(w.handle))) || (await kv.get(K.asked(w.handle))))) continue;
    fresh.push(w);
  }
  const ws = fresh.slice(0, MAX_PER_SEND);
  if (ws.length === 0) return { ok: true, found: all.length, asked: 0 };

  const id = randomUUID().slice(0, 8);
  const pending: Pending = { handles: ws.map((w) => w.handle), test, at: new Date().toISOString(), retryKey: randomUUID() };
  await kv.set(K.pending(id), pending, { ex: DAY });
  // LINE は1回に吹き出し5つまで。見本（見出し＋本文＋カード3つ＋ボタン）は最大6つなので、5つずつ送る
  const preview = previewMessages(ws, id, test);
  let r = await line("push", { to, messages: preview.slice(0, 5) });
  if (r.ok && preview.length > 5) r = await line("push", { to, messages: preview.slice(5) });
  if (!r.ok) return { ok: false, reason: `見本を送れませんでした ${r.status} ${r.text}` };
  if (!test) {
    for (const w of ws) await kv.set(K.asked(w.handle), 1, { ex: 20 * 3600 });
  }
  return { ok: true, found: all.length, asked: ws.length, id, handles: pending.handles };
}

/** 毎朝の見回り */
export async function runDaily(opts: { test?: boolean; days?: number } = {}) {
  return isAuto() ? runAuto(opts) : runApproval(opts);
}

const JOIN_WORD = "残席お試し登録";
const LEAVE_WORD = "残席お試し解除";

export function isTesterKeyword(text: string): boolean {
  const t = text.trim();
  return t === JOIN_WORD || t === LEAVE_WORD;
}

async function profileName(userId: string): Promise<string> {
  try {
    const r = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, {
      headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN ?? ""}` },
    });
    if (r.ok) return ((await r.json()) as { displayName?: string }).displayName ?? "（名前不明）";
  } catch {
    // 名前が取れなくても申し込みは受ける
  }
  return "（名前不明）";
}

/** 「残席お試し登録」「残席お試し解除」と送られた時（1対1のトークだけ） */
export async function handleTesterKeyword(userId: string, replyToken: string, text: string): Promise<void> {
  const reply = (t: string) => line("reply", { replyToken, messages: [{ type: "text", text: t }] });
  const to = approver();
  if (!userId || !to) return;
  if (text.trim() === LEAVE_WORD) {
    const n = await kv.srem(K.testers, userId);
    await reply(n ? "お試しの宛先から外しました" : "お試しの宛先には入っていません");
    if (n) await line("push", { to, messages: [{ type: "text", text: `【お試しの宛先】${(await profileName(userId)).slice(0, 40)}さんが外れました` }] });
    return;
  }
  if (userId === to) {
    await reply("確認する人は、はじめからお試しの宛先に入っています");
    return;
  }
  if (await kv.sismember(K.testers, userId)) {
    await reply("もう、お試しの宛先に登録されています");
    return;
  }
  // 同じ人からの申し込みは1日1回まで（Tomokoさんに何度も届かないように）
  if (!(await kv.set(K.joinAsked(userId), 1, { nx: true, ex: DAY }))) {
    await reply("受け付けています。確認までお待ちください");
    return;
  }
  const name = (await profileName(userId)).slice(0, 40);
  const id = randomUUID().slice(0, 8);
  await kv.set(K.join(id), { userId, name }, { ex: 3 * DAY });
  await line("push", {
    to,
    messages: [
      {
        type: "template",
        altText: "お試しの宛先の登録の確認",
        template: {
          type: "buttons",
          text: `【お試しの宛先】${name}さんが登録を申し込みました。残席お知らせのお試しが届くようにしますか？`.slice(0, 160),
          actions: [
            { type: "postback", label: "登録する", data: `wsseat:join:${id}`, displayText: "登録する" },
            { type: "postback", label: "登録しない", data: `wsseat:nojoin:${id}`, displayText: "登録しない" },
          ],
        },
      },
    ],
  });
  await reply("受け付けました。確認できたら、お試しのLINEが届くようになります");
}

export function isWorkshopSeatPostback(data: string): boolean {
  return data.startsWith("wsseat:");
}

/** Tomokoさんがボタンを押した時 */
export async function handleWorkshopSeatPostback(userId: string, replyToken: string, data: string): Promise<void> {
  const reply = (text: string) => line("reply", { replyToken, messages: [{ type: "text", text }] });
  if (!userId || userId !== approver()) return; // 確認する人以外のボタンは無視
  const [, kind, id] = data.split(":");
  if (!id || !["send", "test", "skip", "join", "nojoin"].includes(kind)) return;

  // お試しの宛先の登録（申し込みは3日で消える。押せるのは確認する人だけ）
  if (kind === "join" || kind === "nojoin") {
    const j = await kv.get<{ userId: string; name: string }>(K.join(id));
    if (!j) {
      await reply("この申し込みは、もう済んでいるか期限が切れました");
      return;
    }
    await kv.del(K.join(id));
    if (kind === "nojoin") {
      await reply(`${j.name}さんは登録しませんでした`);
      return;
    }
    await kv.sadd(K.testers, j.userId);
    const n = await kv.scard(K.testers);
    await reply(`${j.name}さんを、お試しの宛先に登録しました（Tomokoさんのほかに${n}人）`);
    await line("push", { to: j.userId, messages: [{ type: "text", text: "お試しの宛先に登録されました。残席お知らせのお試しが届くようになります" }] });
    return;
  }

  // 2回押しの防止（最初の1回だけ通す）
  const locked = await kv.set(K.lock(id), kind, { nx: true, ex: 3 * DAY });
  if (!locked) {
    await reply("この確認はもう済んでいます");
    return;
  }
  const pending = await kv.get<Pending>(K.pending(id));
  if (!pending) {
    await reply("この確認は期限が切れました（1日）。締切の前なら、次の朝にもう一度届きます");
    return;
  }

  // 翌朝にもう一度届いた見本と古い見本の両方を押しても、同じ講座を2回送らない
  const open: string[] = [];
  for (const h of pending.handles) if (pending.test || !(await kv.get(K.done(h)))) open.push(h);
  if (open.length === 0) {
    await kv.del(K.pending(id));
    await reply("この講座は、もう配信したか「送らない」を選んでいます");
    return;
  }

  if (kind === "skip") {
    if (!pending.test) for (const h of open) await kv.set(K.done(h), "skip", { ex: 60 * DAY });
    await kv.del(K.pending(id));
    await reply("今回は送りません。この講座はもう聞きません");
    return;
  }

  // 押した時点の残席で作り直す（満席になった講座は外す）。返事の期限があるので待つのは1回だけ
  let products: ShopProduct[];
  try {
    products = await fetchWorkshopProducts([2000]);
  } catch {
    await kv.del(K.lock(id));
    await reply("公式サイトが混んでいて、お席を確かめられませんでした。少し待ってもう一度押してください");
    return;
  }
  const ws = pickWorkshops(products, todayJst(), 60).filter((w) => open.includes(w.handle));
  if (ws.length === 0) {
    if (!pending.test) for (const h of open) await kv.set(K.done(h), "full", { ex: 60 * DAY });
    await kv.del(K.pending(id));
    await reply("どの講座も満席・締切になっていたので、送りませんでした");
    return;
  }

  const messages = customerMessages(ws);
  const testers = pending.test ? ((await kv.smembers(K.testers)) as string[]).filter((u) => u !== userId) : [];
  let r: Awaited<ReturnType<typeof line>>;
  try {
    r = !pending.test
      ? await line("broadcast", { messages }, { "X-Line-Retry-Key": pending.retryKey })
      : testers.length
        ? await line("multicast", { to: [userId, ...testers], messages }, { "X-Line-Retry-Key": pending.retryKey })
        : await line("push", { to: userId, messages });
  } catch {
    await kv.del(K.lock(id));
    await reply("配信の途中で通信が切れました。もう一度押してください（届いていた場合も2回にはなりません）");
    return;
  }
  // 409 は「同じ配信をもう受け付けている」＝届いている
  if (r.status === 409) r = { ...r, ok: true };
  if (!r.ok) {
    await kv.del(K.lock(id));
    await reply(`配信できませんでした（${r.status}）。もう一度押すか、ひじきに伝えてください\n${r.text}`);
    return;
  }

  if (!pending.test) for (const w of ws) await kv.set(K.done(w.handle), "sent", { ex: 60 * DAY });
  await kv.del(K.pending(id));
  await kv.lpush(K.log, JSON.stringify({ at: new Date().toISOString(), test: pending.test, handles: ws.map((w) => w.handle), requestId: r.requestId }));
  await kv.ltrim(K.log, 0, 199);
  const names = ws.map((w) => `・${w.dateLabel} ${w.name}`).join("\n");
  const dropped = open.length - ws.length;
  await reply(
    (pending.test ? (testers.length ? `【試し】Tomokoさんと、お試しの宛先の${testers.length}人にだけ届けました\n` : "【試し】Tomokoさんにだけ届けました\n") : `友だち全員に配信しました（${ws.length}件）\n`) +
      names +
      (dropped > 0 ? `\n（満席・締切になった${dropped}件は外しました）` : "")
  );
}
