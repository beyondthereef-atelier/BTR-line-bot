import { Redis } from "@upstash/redis";
import { randomUUID } from "node:crypto";
import {
  SITE,
  todayJst,
  addDays,
  isDate,
  jpDate,
  firstAllowedDate,
  toNew,
  candidates,
  customerMessages,
  pickBubble,
  MAX_PICK,
  MAX_CARDS,
  type SiteProduct,
  type NewWorkshop,
} from "./workshopNewCore.js";

/**
 * 新しい講座（ワークショップ）の LINE お知らせ（2026-12-05〜）
 *
 * 1. 登録：講座と「一般向けにお知らせする日」を覚えさせる。入口は2つ。
 *    - Tomokoさんが公式 LINE に「講座お知らせ」と送る → 講座のカードから日付を選ぶ → ［登録する］
 *    - ひじきが鍵つきの入口（api/workshop-new.ts、環境変数 WORKSHOP_NEW_KEY）から登録 → Tomokoさんの LINE に見本が届く
 * 2. 配信：毎朝 9:00（Vercel Cron。実際は 9:00〜9:59 のどこか）に、その日の講座のカードを友だち全員へ（broadcast）。
 *    送る直前に公式サイトを読み直す。満席・受付終了の講座は送らない。サイトに見当たらない講座は送らず、Tomokoさんに［今すぐ送る］。
 *    送ったら Tomokoさんに一言。1講座1回だけ。
 * 3. お試し：登録済みの講座の［お試しで送る］→ Tomokoさんと、残席お知らせのお試しの宛先（wsseat:testers）にだけ届く。
 *
 * 確認する人（Tomokoさん）は残席お知らせと同じ：WORKSHOP_SEAT_APPROVER、無ければ SITE_CHECK_NOTIFY_TO。
 * 記録は Redis の wsnew:*。
 */

interface Kv {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: { nx?: boolean; ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  hset(key: string, kv: Record<string, unknown>): Promise<number>;
  hget<T = unknown>(key: string, field: string): Promise<T | null>;
  hgetall<T extends Record<string, unknown>>(key: string): Promise<T | null>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  lpush(key: string, ...values: string[]): Promise<number>;
  ltrim(key: string, start: number, end: number): Promise<unknown>;
}

let kvInstance: Kv | null = null;
function kv(): Kv {
  if (!kvInstance) {
    kvInstance = new Redis({ url: process.env.KV_REST_API_URL!, token: process.env.KV_REST_API_TOKEN! }) as unknown as Kv;
  }
  return kvInstance;
}
/** 偽の通信で試す時だけ使う */
export function __setKvForTest(k: Kv): void {
  kvInstance = k;
}

export interface Plan {
  date: string; // お知らせの日 YYYY-MM-DD
  name: string;
  by: "line" | "hijiki";
  at: string;
}

const K = {
  plans: "wsnew:plans", // handle → Plan
  sent: (handle: string) => `wsnew:sent:${handle}`,
  run: (date: string) => `wsnew:run:${date}`, // その日の朝の配信は1回だけ
  retry: (key: string) => `wsnew:retry:${key}`,
  sendLock: (handle: string) => `wsnew:sendlock:${handle}`,
  pick: (id: string) => `wsnew:pick:${id}`,
  pickDone: (id: string) => `wsnew:pickdone:${id}`,
  overdue: (handle: string) => `wsnew:overdue:${handle}`,
  testLock: "wsnew:testlock",
  testers: "wsseat:testers", // 残席お知らせのお試しの宛先をそのまま使う
  log: "wsnew:log",
};
const DAY = 86400;
const KEYWORDS = ["講座お知らせ", "講座のお知らせ"];

export function approver(): string {
  return process.env.WORKSHOP_SEAT_APPROVER || process.env.SITE_CHECK_NOTIFY_TO || "";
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

const text = (t: string) => ({ type: "text", text: t.slice(0, 4900) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 公式サイトのワークショップ一覧（公開中の講座だけ）。一時的な 429・503 は待って開き直す */
export async function fetchProducts(waits: number[] = [4000, 8000]): Promise<SiteProduct[]> {
  const url = `${SITE}/collections/workshop/products.json?limit=250`;
  for (let i = 0; ; i++) {
    let status = 0;
    try {
      const r = await fetch(url, { headers: { "User-Agent": "BTR-workshop-new/1.0" } });
      status = r.status;
      if (r.ok) return ((await r.json()) as { products: SiteProduct[] }).products;
    } catch {
      status = 0;
    }
    if (i >= waits.length) throw new Error(`公式サイトの一覧が読めませんでした（${status || "接続できない"}）`);
    await sleep(waits[i]);
  }
}

async function plans(): Promise<Record<string, Plan>> {
  const raw = (await kv().hgetall<Record<string, unknown>>(K.plans)) ?? {};
  const out: Record<string, Plan> = {};
  for (const [h, v] of Object.entries(raw)) {
    const p = (typeof v === "string" ? JSON.parse(v) : v) as Plan;
    if (p && isDate(p.date)) out[h] = p;
  }
  return out;
}

function findWorkshop(products: SiteProduct[], handle: string): NewWorkshop | null {
  const p = products.find((x) => x.handle === handle);
  return p ? toNew(p) : null;
}

/** 登録（LINE・鍵つきの入口の両方から）。お知らせの日を確かめて覚える */
export async function addPlan(handle: string, date: string, by: Plan["by"], products: SiteProduct[], now = new Date()) {
  const w = findWorkshop(products, handle);
  if (!w) return { ok: false as const, reason: "公式サイトのワークショップ一覧に、この講座が見当たりません（非公開か URL 違い）" };
  if (!isDate(date)) return { ok: false as const, reason: "日付の形が違います（YYYY-MM-DD）" };
  const min = firstAllowedDate(now);
  if (date < min) return { ok: false as const, reason: `お知らせの日は ${jpDate(min)} 以降にしてください（朝9時台の配信に間に合わないため）` };
  if (date > w.date) return { ok: false as const, reason: `お知らせの日が開催日（${w.dateLabel}）より後です` };
  if (await kv().get(K.sent(handle))) return { ok: false as const, reason: "この講座は、もうお知らせを送っています" };
  const before = (await plans())[handle] ?? null;
  const plan: Plan = { date, name: w.name, by, at: now.toISOString() };
  await kv().hset(K.plans, { [handle]: JSON.stringify(plan) });
  await kv().del(K.overdue(handle));
  return { ok: true as const, workshop: w, plan, before };
}

/** 友だち全員へ（本番）。同じ retryKey なら LINE 側で2回にならない */
async function broadcast(ws: NewWorkshop[], retryKeyName: string) {
  await kv().set(K.retry(retryKeyName), randomUUID(), { nx: true, ex: DAY });
  const retryKey = (await kv().get<string>(K.retry(retryKeyName))) ?? randomUUID();
  let r = await line("broadcast", { messages: customerMessages(ws) }, { "X-Line-Retry-Key": retryKey });
  if (r.status === 409) r = { ...r, ok: true }; // 同じ配信をもう受け付けている＝届いている
  return r;
}

async function markSent(ws: NewWorkshop[], requestId: string, how: string) {
  for (const w of ws) {
    await kv().set(K.sent(w.handle), how, { ex: 400 * DAY });
    await kv().hdel(K.plans, w.handle);
    await kv().del(K.overdue(w.handle));
  }
  await kv().lpush(K.log, JSON.stringify({ at: new Date().toISOString(), how, handles: ws.map((w) => w.handle), requestId }));
  await kv().ltrim(K.log, 0, 199);
}

const nowButton = (handle: string, label = "今すぐ送る") => ({
  type: "postback",
  label,
  data: `wsnew:now:${handle}`,
  displayText: label,
});
const dropButton = (handle: string) => ({ type: "postback", label: "送らない（登録を消す）", data: `wsnew:cancel:${handle}`, displayText: "送らない" });

/** 毎朝の配信（Vercel Cron から。その日の分は1回だけ） */
export async function runDaily(now = new Date()) {
  const to = approver();
  if (!to) return { ok: false, reason: "確認する人の LINE が設定されていません" };
  const today = todayJst(now);
  const all = await plans();
  const due = Object.entries(all).filter(([, p]) => p.date === today);
  const late = Object.entries(all).filter(([, p]) => p.date < today);

  // 過ぎてしまった登録（朝の自動実行が動かなかった日など）は、勝手に遅れて送らず Tomokoさんに聞く（1講座1回だけ）
  for (const [h, p] of late) {
    if (!(await kv().set(K.overdue(h), 1, { nx: true, ex: 30 * DAY }))) continue;
    await line("push", {
      to,
      messages: [
        {
          type: "template",
          altText: "新しい講座のお知らせが送れていません",
          template: {
            type: "buttons",
            text: `【新しい講座のお知らせ】${jpDate(p.date)}の分が送れていません\n${p.name}`.slice(0, 160),
            actions: [nowButton(h), dropButton(h)],
          },
        },
      ],
    });
  }
  if (due.length === 0) return { ok: true, today, due: 0, late: late.length };
  if (!(await kv().set(K.run(today), 1, { nx: true, ex: 2 * DAY }))) return { ok: true, today, due: due.length, skipped: "今日の分はもう動いた" };

  let products: SiteProduct[];
  try {
    products = await fetchProducts();
  } catch (e) {
    await line("push", {
      to,
      messages: [
        text(`【新しい講座のお知らせ】${String(e).replace(/^Error: /, "")}。今朝の分をまだ送っていません。少し時間をおいて、下の［今すぐ送る］を押してください`),
        ...due.slice(0, 4).map(([h, p]) => ({
          type: "template",
          altText: "今すぐ送る",
          template: { type: "buttons", text: p.name.slice(0, 160), actions: [nowButton(h)] },
        })),
      ],
    });
    return { ok: false, reason: String(e) };
  }

  const ready: NewWorkshop[] = [];
  const notes: string[] = [];
  const missing: [string, Plan][] = [];
  for (const [h, p] of due) {
    const w = findWorkshop(products, h);
    if (!w) {
      missing.push([h, p]);
    } else if (!w.available) {
      notes.push(`・${w.dateLabel} ${w.name}：満席・受付終了のため送りませんでした`);
      await kv().set(K.sent(h), "full", { ex: 400 * DAY });
      await kv().hdel(K.plans, h);
    } else {
      ready.push(w);
    }
  }
  const sending = ready.slice(0, MAX_CARDS);
  const report: Record<string, unknown>[] = [];
  if (sending.length) {
    const r = await broadcast(sending, `daily:${today}`);
    if (r.ok) {
      await markSent(sending, r.requestId, "sent");
      report.push(text(`【新しい講座のお知らせ】友だち全員に送りました\n${sending.map((w) => `・${w.dateLabel} ${w.name}`).join("\n")}`));
    } else {
      report.push(text(`【新しい講座のお知らせ】送れませんでした（${r.status}）。少し待って下の［今すぐ送る］を押すか、ひじきに伝えてください\n${r.text}`));
      for (const w of sending.slice(0, 3)) {
        report.push({ type: "template", altText: "今すぐ送る", template: { type: "buttons", text: w.name.slice(0, 160), actions: [nowButton(w.handle)] } });
      }
    }
  }
  if (ready.length > MAX_CARDS) notes.push(`・ほかに${ready.length - MAX_CARDS}件あります（1回に送るのは${MAX_CARDS}件まで）。明日の朝の分に回します`);
  for (const w of ready.slice(MAX_CARDS)) await kv().hset(K.plans, { [w.handle]: JSON.stringify({ ...all[w.handle], date: addDays(today, 1) }) });
  if (notes.length) report.push(text(`【新しい講座のお知らせ】\n${notes.join("\n")}`));
  for (const [h, p] of missing.slice(0, 2)) {
    report.push({
      type: "template",
      altText: "公式サイトに見当たらない講座があります",
      template: {
        type: "buttons",
        text: `【新しい講座のお知らせ】公式サイトに見当たらないので送っていません（非公開かURL違い）\n${p.name}`.slice(0, 160),
        actions: [nowButton(h, "公開したので今送る"), dropButton(h)],
      },
    });
  }
  for (let i = 0; i < report.length; i += 5) await line("push", { to, messages: report.slice(i, i + 5) });
  return { ok: true, today, due: due.length, sent: sending.map((w) => w.handle), missing: missing.map(([h]) => h), notes };
}

// ───────── Tomokoさんの LINE から ─────────

export function isNewKeyword(userId: string, message: string): boolean {
  return !!userId && userId === approver() && KEYWORDS.includes(message.trim());
}

export function isNewPostback(data: string): boolean {
  return data.startsWith("wsnew:");
}

/** 「講座お知らせ」と送られた時：登録済みの講座と、選べる講座をカードで出す */
export async function handleNewKeyword(userId: string, replyToken: string, now = new Date()): Promise<void> {
  const reply = (messages: Record<string, unknown>[]) => line("reply", { replyToken, messages });
  let products: SiteProduct[];
  try {
    products = await fetchProducts([2000]);
  } catch {
    await reply([text("公式サイトが混んでいて一覧を読めませんでした。少し待ってもう一度「講座お知らせ」と送ってください")]);
    return;
  }
  const today = todayJst(now);
  const first = firstAllowedDate(now);
  const all = await plans();
  const planned = Object.entries(all).sort((a, b) => a[1].date.localeCompare(b[1].date));
  const plannedSet = new Set(planned.map(([h]) => h));
  const open: NewWorkshop[] = [];
  for (const w of candidates(products, today)) {
    if (plannedSet.has(w.handle)) continue;
    if (await kv().get(K.sent(w.handle))) continue;
    open.push(w);
  }
  const bubbles: Record<string, unknown>[] = [];
  for (const [h, p] of planned) {
    const w = findWorkshop(products, h);
    if (w && bubbles.length < MAX_PICK) bubbles.push(pickBubble(w, p.date, first));
  }
  const room = MAX_PICK - bubbles.length;
  for (const w of open.slice(0, room)) bubbles.push(pickBubble(w, null, first));

  const lines = planned.map(([, p]) => `・${jpDate(p.date)} 朝9時台 → ${p.name}`);
  const head =
    `【新しい講座のお知らせ】\n` +
    (lines.length ? `登録済み ${lines.length}件\n${lines.join("\n")}\n\n` : "登録済みの講座はありません\n\n") +
    (open.length
      ? `下のカードを横にめくって講座を選び、［お知らせの日を選ぶ］を押してください（公式サイトに出ていて申し込める講座だけ。新しく公開された順${open.length > room ? `。ほかに${open.length - room}件` : ""}）`
      : "まだ登録していない講座は、公式サイトにありません");
  const messages: Record<string, unknown>[] = [text(head)];
  if (bubbles.length) messages.push({ type: "flex", altText: "新しい講座のお知らせの登録", contents: { type: "carousel", contents: bubbles } });
  await reply(messages);
}

/** ボタンが押された時（Tomokoさんだけ） */
export async function handleNewPostback(
  userId: string,
  replyToken: string,
  data: string,
  params?: { date?: string },
  now = new Date()
): Promise<void> {
  const reply = (messages: Record<string, unknown>[]) => line("reply", { replyToken, messages });
  const to = approver();
  if (!userId || userId !== to) return; // 確認する人以外のボタンは無視
  const [, kind, arg] = data.split(":");
  if (!arg) return;

  // カレンダーで日付を選んだ → 見本と［登録する］
  if (kind === "pick") {
    const date = params?.date ?? "";
    let products: SiteProduct[];
    try {
      products = await fetchProducts([2000]);
    } catch {
      await reply([text("公式サイトが混んでいて講座を確かめられませんでした。少し待ってもう一度選んでください")]);
      return;
    }
    const w = findWorkshop(products, arg);
    if (!w) {
      await reply([text("この講座は公式サイトに見当たりません（非公開か URL 違い）")]);
      return;
    }
    const min = firstAllowedDate(now);
    if (!isDate(date) || date < min || date > w.date) {
      await reply([text(`お知らせの日は ${jpDate(min)}〜${w.dateLabel}（開催日）の間で選んでください`)]);
      return;
    }
    const before = (await plans())[arg];
    const id = randomUUID().slice(0, 8);
    await kv().set(K.pick(id), { handle: arg, date }, { ex: DAY });
    await reply([
      text(
        `【確認】${jpDate(date)} の朝9時台に、この下のカードを友だち全員へ送ります` +
          (before ? `\n（今の登録 ${jpDate(before.date)} から変えます）` : "") +
          (w.available ? "" : "\n※今は満席・受付終了です。当日も満席なら送りません")
      ),
      ...customerMessages([w]),
      {
        type: "template",
        altText: "新しい講座のお知らせの登録の確認",
        template: {
          type: "buttons",
          text: `${jpDate(date)} 朝9時台に送る形で登録しますか？`,
          actions: [
            { type: "postback", label: "登録する", data: `wsnew:add:${id}`, displayText: "登録する" },
            { type: "postback", label: "やめる", data: `wsnew:no:${id}`, displayText: "やめる" },
          ],
        },
      },
    ]);
    return;
  }

  if (kind === "add" || kind === "no") {
    const p = await kv().get<{ handle: string; date: string }>(K.pick(arg));
    if (!p || !(await kv().set(K.pickDone(arg), 1, { nx: true, ex: DAY }))) {
      await reply([text("この確認は、もう済んでいるか期限が切れました。もう一度「講座お知らせ」から選んでください")]);
      return;
    }
    await kv().del(K.pick(arg));
    if (kind === "no") {
      await reply([text("登録しませんでした")]);
      return;
    }
    let products: SiteProduct[];
    try {
      products = await fetchProducts([2000]);
    } catch {
      await kv().del(K.pickDone(arg));
      await kv().set(K.pick(arg), p, { ex: DAY });
      await reply([text("公式サイトが混んでいて講座を確かめられませんでした。少し待ってもう一度［登録する］を押してください")]);
      return;
    }
    const r = await addPlan(p.handle, p.date, "line", products, now);
    if (!r.ok) {
      await reply([text(`登録できませんでした：${r.reason}`)]);
      return;
    }
    await reply([
      text(
        `登録しました。${jpDate(p.date)} の朝9時台に友だち全員へ送ります\n${r.workshop.dateLabel} ${r.workshop.name}\n\n送ったら、ここでお知らせします。日付の変更・取り消し・お試しは「講座お知らせ」と送るとできます`
      ),
    ]);
    return;
  }

  if (kind === "cancel") {
    const n = await kv().hdel(K.plans, arg);
    await kv().del(K.overdue(arg));
    await reply([text(n ? "登録を取り消しました。この講座のお知らせは送りません" : "この講座は登録されていません（もう送ったか、取り消し済み）")]);
    return;
  }

  // お試し：Tomokoさんと、お試しの宛先の人にだけ届く（友だち全員には届かない）
  if (kind === "test") {
    if (!(await kv().set(K.testLock, 1, { nx: true, ex: 30 }))) {
      await reply([text("お試しは30秒に1回までです")]);
      return;
    }
    let products: SiteProduct[];
    try {
      products = await fetchProducts([2000]);
    } catch {
      await reply([text("公式サイトが混んでいて講座を読めませんでした。少し待ってもう一度押してください")]);
      return;
    }
    const w = findWorkshop(products, arg);
    if (!w) {
      await reply([text("この講座は公式サイトに見当たりません（非公開か URL 違い）")]);
      return;
    }
    const testers = ((await kv().smembers(K.testers)) ?? []).filter((u) => u !== userId);
    const messages = customerMessages([w]);
    const r = testers.length ? await line("multicast", { to: [userId, ...testers], messages }) : await line("push", { to: userId, messages });
    await reply([
      text(
        r.ok
          ? testers.length
            ? `【試し】Tomokoさんと、お試しの宛先の${testers.length}人にだけ届けました（友だち全員には届いていません）`
            : "【試し】Tomokoさんにだけ届けました（お試しの宛先の人はまだいません）"
          : `お試しを送れませんでした（${r.status}）\n${r.text}`
      ),
    ]);
    return;
  }

  // 今すぐ送る（朝に送れなかった分。押すのは Tomokoさん）
  if (kind === "now") {
    const plan = (await plans())[arg];
    if (!plan) {
      await reply([text("この講座は登録されていません（もう送ったか、取り消し済み）")]);
      return;
    }
    if (!(await kv().set(K.sendLock(arg), 1, { nx: true, ex: 600 }))) {
      await reply([text("いま送っているところです")]);
      return;
    }
    let products: SiteProduct[];
    try {
      products = await fetchProducts([2000]);
    } catch {
      await kv().del(K.sendLock(arg));
      await reply([text("公式サイトが混んでいて講座を確かめられませんでした。少し待ってもう一度押してください")]);
      return;
    }
    const w = findWorkshop(products, arg);
    if (!w || !w.available) {
      await kv().del(K.sendLock(arg));
      await reply([text(w ? "満席・受付終了になっているので送りませんでした" : "まだ公式サイトに見当たりません（非公開か URL 違い）。送っていません")]);
      return;
    }
    const r = await broadcast([w], `now:${arg}`);
    if (!r.ok) {
      await kv().del(K.sendLock(arg));
      await reply([text(`送れませんでした（${r.status}）。もう一度押すか、ひじきに伝えてください\n${r.text}`)]);
      return;
    }
    await markSent([w], r.requestId, "sent-now");
    await reply([text(`友だち全員に送りました\n・${w.dateLabel} ${w.name}`)]);
    return;
  }
}

// ───────── ひじきの鍵つきの入口から（api/workshop-new.ts） ─────────

export async function adminAction(action: string, q: Record<string, string>, now = new Date()) {
  const to = approver();
  if (action === "list") {
    const all = await plans();
    return { ok: true, plans: all };
  }
  if (action === "candidates") {
    const products = await fetchProducts();
    const all = await plans();
    const out = [];
    for (const w of candidates(products, todayJst(now))) {
      out.push({ handle: w.handle, date: w.date, name: w.name, publishedAt: w.publishedAt, planned: all[w.handle]?.date ?? null, sent: !!(await kv().get(K.sent(w.handle))) });
    }
    return { ok: true, firstAllowed: firstAllowedDate(now), candidates: out };
  }
  if (action === "add") {
    const products = await fetchProducts();
    const r = await addPlan(q.handle ?? "", q.date ?? "", "hijiki", products, now);
    if (!r.ok) return r;
    // Tomokoさんに見本を届ける（確かめられるように。取り消し・お試しのボタンつき）
    if (to) {
      await line("push", {
        to,
        messages: [
          text(
            `【新しい講座のお知らせ】ひじきが登録しました` +
              (r.before ? `（${jpDate(r.before.date)} から変更）` : "") +
              `\n${jpDate(r.plan.date)} の朝9時台に、この下のカードを友だち全員へ送ります`
          ),
          ...customerMessages([r.workshop]),
          {
            type: "template",
            altText: "新しい講座のお知らせの登録",
            template: {
              type: "buttons",
              text: `${jpDate(r.plan.date)} 朝9時台に送ります`,
              actions: [
                { type: "postback", label: "お試しで送る", data: `wsnew:test:${r.workshop.handle}`, displayText: "お試しで送る" },
                { type: "postback", label: "取り消す", data: `wsnew:cancel:${r.workshop.handle}`, displayText: "取り消す" },
              ],
            },
          },
        ],
      });
    }
    return { ok: true, handle: r.workshop.handle, name: r.workshop.name, date: r.plan.date, before: r.before?.date ?? null };
  }
  if (action === "cancel") {
    const n = await kv().hdel(K.plans, q.handle ?? "");
    return { ok: true, removed: n };
  }
  return { ok: false, reason: "action は list・candidates・add・cancel のどれか" };
}
