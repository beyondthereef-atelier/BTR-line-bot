/**
 * 新しい講座（ワークショップ）の LINE お知らせ：講座の読み取りと、LINE の吹き出しの組み立て（通信はしない）
 *
 * 2026-12-04 Tomokoさんが愉日さんに返信した形：一般向けにお知らせする日の朝9時（台）に、
 * 講座のカード（写真・日付・講座名）を公式 LINE の友だち全員へ自動で送る。
 * 2026-12-05 決定：カード1枚だけ（本文の吹き出しなし）／締切の行を入れる／9時台でよい。
 * 講座の読み取り（日付・締切・難易度・講座名）は残席お知らせ（workshopSeatsCore.ts）と同じ関数を使う。
 */
import { SITE, heldOn, deadlineOf, levelOf, cleanName, todayJst, type ShopProduct } from "./workshopSeatsCore.js";

export { SITE, todayJst, type ShopProduct };

export interface SiteProduct extends ShopProduct {
  published_at?: string | null;
}

export interface NewWorkshop {
  handle: string;
  date: string; // 開催日（初回） YYYY-MM-DD
  dateLabel: string; // 1月21日(水)
  deadline: string | null; // 予約締切 YYYY-MM-DD（読めない時は null。カードの締切の行を出さない）
  deadlineLabel: string | null;
  name: string;
  level: string; // 難易度の★
  online: boolean;
  multi: boolean;
  image: string | null;
  url: string;
  available: boolean; // 申し込めるか（満席・受付終了なら false）
  publishedAt: string;
}

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const NAVY = "#1F2A44";
const ACCENT = "#B5651D";
export const LABEL = "新しいワークショップ";
export const MAX_CARDS = 10; // 1回に送るカードの数（カルーセルは12まで）
export const MAX_PICK = 12; // 「講座お知らせ」で選べる講座の数（カルーセルの上限）

/** 1月21日(水) */
export function jpDate(d: string): string {
  const [y, m, day] = d.split("-").map(Number);
  const w = WEEK[new Date(Date.UTC(y, m - 1, day)).getUTCDay()];
  return `${m}月${day}日(${w})`;
}

export function addDays(d: string, n: number): string {
  return new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
}

/** 日本時間の今の時（0〜23） */
export function hourJst(now: Date = new Date()): number {
  return (now.getUTCHours() + 9) % 24;
}

/**
 * お知らせの日に選べる一番早い日。朝の自動実行（9:00〜9:59 のどこか）に間に合うのは、
 * 日本時間 9時より前に登録した時だけ「今日」。それ以降は「明日」から。
 */
export function firstAllowedDate(now: Date = new Date()): string {
  const today = todayJst(now);
  return hourJst(now) < 9 ? today : addDays(today, 1);
}

export function isDate(s: string): boolean {
  return /^20\d{2}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

function imageUrl(p: ShopProduct): string | null {
  const src = p.images?.[0]?.src;
  if (!src) return null;
  const https = src.startsWith("//") ? "https:" + src : src;
  // LINE の画像は 10MB まで。Shopify の CDN で幅を縮めてもらう
  return https + (https.includes("?") ? "&" : "?") + "width=1040";
}

/** 公式サイトの商品1つを講座として読む（handle に日付が無いものは講座ではないので null） */
export function toNew(p: SiteProduct): NewWorkshop | null {
  const date = heldOn(p.handle);
  if (!date) return null;
  const deadline = deadlineOf(p, date);
  const dates = p.title.match(/\d{1,2}\s*日/g) ?? [];
  return {
    handle: p.handle,
    date,
    dateLabel: jpDate(date),
    deadline,
    deadlineLabel: deadline ? jpDate(deadline) : null,
    name: cleanName(p.title),
    level: levelOf(p),
    online: /オンライン/.test(p.title),
    multi: dates.length > 1 || /全\s*[2-9２-９]\s*回|スタート/.test(p.title),
    image: imageUrl(p),
    url: `${SITE}/products/${p.handle}`,
    available: !!p.variants?.some((v) => v.available),
    publishedAt: p.published_at ?? "",
  };
}

/** 「講座お知らせ」で選べる講座：開催日が今日より後で、申し込める講座。新しく公開された順 */
export function candidates(products: SiteProduct[], today: string): NewWorkshop[] {
  return products
    .map(toNew)
    .filter((w): w is NewWorkshop => !!w && w.available && w.date > today)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.date.localeCompare(b.date));
}

export function withUtm(url: string, date: string): string {
  const q = new URLSearchParams({
    utm_source: "line",
    utm_medium: "social",
    utm_campaign: `workshop_new_${date.replace(/-/g, "")}`,
  });
  return `${url}?${q.toString()}`;
}

/** お客様に届くカード（1講座＝1つ） */
export function newBubble(w: NewWorkshop): Record<string, unknown> {
  const link = withUtm(w.url, w.date);
  const when = `${w.multi ? "初回 " : ""}${w.dateLabel}${w.online ? "・オンライン" : ""}`;
  const body: Record<string, unknown>[] = [
    { type: "text", text: LABEL, size: "sm", weight: "bold", color: ACCENT },
    { type: "text", text: when, size: "lg", weight: "bold", color: NAVY, wrap: true },
    { type: "text", text: w.name, size: "md", wrap: true, color: "#333333" },
    ...(w.level ? [{ type: "text", text: `難易度 ${w.level}`, size: "sm", color: "#333333", margin: "sm" }] : []),
    ...(w.deadlineLabel ? [{ type: "text", text: `お申し込みは${w.deadlineLabel}まで`, size: "sm", color: "#666666", margin: "md" }] : []),
  ];
  const bubble: Record<string, unknown> = {
    type: "bubble",
    body: { type: "box", layout: "vertical", spacing: "sm", contents: body },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [{ type: "button", style: "primary", color: NAVY, action: { type: "uri", label: "詳しく見る・予約する", uri: link } }],
    },
  };
  if (w.image) {
    bubble.hero = { type: "image", url: w.image, size: "full", aspectRatio: "1:1", aspectMode: "cover", action: { type: "uri", uri: link } };
  }
  return bubble;
}

/** お客様に届く形そのもの（カードだけ。2講座以上は横にめくれる1通にまとめる） */
export function customerMessages(ws: NewWorkshop[]): Record<string, unknown>[] {
  const list = ws.slice(0, MAX_CARDS);
  if (list.length === 0) return [];
  const first = list[0];
  const altText = (
    list.length === 1
      ? `【${LABEL}】${first.dateLabel} ${first.name}`
      : `【${LABEL}】${first.dateLabel} ${first.name} ほか${list.length - 1}件`
  ).slice(0, 400);
  const contents = list.length === 1 ? newBubble(first) : { type: "carousel", contents: list.map(newBubble) };
  return [{ type: "flex", altText, contents }];
}

/** 「講座お知らせ」の一覧のカード（Tomokoさんにだけ届く。登録済みは日付の変更・お試し・取り消し） */
export function pickBubble(w: NewWorkshop, plannedOn: string | null, firstAllowed: string): Record<string, unknown> {
  const min = firstAllowed;
  const max = w.date;
  const initial = plannedOn && plannedOn >= min && plannedOn <= max ? plannedOn : min;
  const picker = (label: string) => ({
    type: "datetimepicker",
    label,
    data: `wsnew:pick:${w.handle}`,
    mode: "date",
    initial,
    min,
    max,
  });
  const head = plannedOn
    ? { type: "text", text: `登録済み：${jpDate(plannedOn)} 朝9時台`, size: "sm", weight: "bold", color: ACCENT, wrap: true }
    : { type: "text", text: w.publishedAt ? `サイトに公開 ${jpDate(w.publishedAt.slice(0, 10))}` : "未登録", size: "xs", color: "#666666" };
  const buttons = plannedOn
    ? [
        { type: "button", style: "primary", color: NAVY, height: "sm", action: picker("日付を変える") },
        { type: "button", style: "secondary", height: "sm", action: { type: "postback", label: "お試しで送る", data: `wsnew:test:${w.handle}`, displayText: "お試しで送る" } },
        { type: "button", style: "secondary", height: "sm", action: { type: "postback", label: "取り消す", data: `wsnew:cancel:${w.handle}`, displayText: "取り消す" } },
      ]
    : [{ type: "button", style: "primary", color: NAVY, height: "sm", action: picker("お知らせの日を選ぶ") }];
  return {
    type: "bubble",
    size: "kilo",
    ...(w.image ? { hero: { type: "image", url: w.image, size: "full", aspectRatio: "20:13", aspectMode: "cover" } } : {}),
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        head,
        { type: "text", text: `${w.multi ? "初回 " : ""}${w.dateLabel}`, size: "md", weight: "bold", color: NAVY },
        { type: "text", text: w.name, size: "sm", wrap: true, maxLines: 3, color: "#333333" },
      ],
    },
    footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttons },
  };
}
