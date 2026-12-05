/**
 * ワークショップ残席お知らせ：講座の選び方と、LINE の吹き出しの組み立て（通信はしない）
 *
 * 2026-11-05 のデジマMTG で決まった「予約締切の前に、お席のある講座を LINE で知らせる」仕組み。
 * 2026-12-02 アフターMTG の決定: 予約締切の3日前から・カード1枚だけ（本文なし）・「お席のご用意がございます」・
 * 残りの数で言葉を変えない・1講座1回・受注期間中も送る。送る前に確認する人が承認するか、全自動かは workshopSeats.ts の isAuto()。
 * 決まりごと（2026-11-20 Tomokoさん）：友だち全員へ／受注期間中も送る／押したらすぐ送る／オンライン講座も対象。
 */

export interface ShopProduct {
  handle: string;
  title: string;
  body_html?: string | null;
  images?: { src: string }[];
  variants: { available: boolean }[];
}

export interface Workshop {
  handle: string;
  date: string; // YYYY-MM-DD（初回の日）
  deadline: string; // 予約締切 YYYY-MM-DD
  daysLeft: number; // 予約締切まであと何日か（当日＝0）
  deadlineLabel: string; // 1月14日(木)
  dateLabel: string; // 12月5日(土)
  name: string; // 講座名（飾りを外したもの）
  level: string; // 難易度の★（題名の先頭の★。無ければ商品説明の「難易度：」）。2026-12-02 Tomokoさん「★は難易度なので残す」
  online: boolean;
  multi: boolean; // 2回以上のコース
  image: string | null;
  url: string;
}

export const SITE = "https://beyondthereef.jp";
export const WINDOW_DAYS = 3; // 予約締切まで3日以内（2026-12-02 アフターMTG）
export const MAX_PER_SEND = 3; // 1回の配信に入れる講座の数（吹き出しの数）

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];

/** 日本時間の今日（YYYY-MM-DD） */
export function todayJst(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

/** handle の中の8桁の日付（workshop-20261205・20260726-workshop・workshop20260314 など） */
export function heldOn(handle: string): string | null {
  const m = handle.match(/(20\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  const d = `${m[1]}-${m[2]}-${m[3]}`;
  return Number.isNaN(Date.parse(d)) ? null : d;
}

function dateLabel(d: string): string {
  const [y, m, day] = d.split("-").map(Number);
  const w = WEEK[new Date(Date.UTC(y, m - 1, day)).getUTCDay()];
  return `${m}月${day}日(${w})`;
}

/** 商品説明の「お申し込み締め切り日：1月14日（木）」。年が無い時は、開催日より前になる年 */
export function deadlineOf(p: ShopProduct, held: string): string | null {
  const text = (p.body_html ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;|\u00a0/g, " ");
  const m = text.match(/締め?切り?日?\s*[：:]\s*(?:(20\d{2})\s*年)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (!m) return null;
  const at = (y: number) => `${y}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  const hy = Number(held.slice(0, 4));
  const d = m[1] ? at(Number(m[1])) : at(hy) <= held ? at(hy) : at(hy - 1);
  return Number.isNaN(Date.parse(d)) || d > held || daysBetween(d, held) > 60 ? null : d;
}

/** 申し込めるのに、予約締切が読み取れない講座（黙って抜けないように確認する人へ知らせる） */
export function unreadable(products: ShopProduct[], today: string): ShopProduct[] {
  return products.filter((p) => {
    if (!p.variants?.some((v) => v.available)) return false;
    const held = heldOn(p.handle);
    if (!held) return true;
    return held > today && !deadlineOf(p, held);
  });
}

/** 難易度の★ */
export function levelOf(p: ShopProduct): string {
  const t = p.title.match(/^[^\[［「【]*?([★☆]+)/);
  if (t) return t[1];
  const b = (p.body_html ?? "").replace(/<[^>]+>/g, " ").match(/難易度\s*[：:]\s*([★☆]+)/);
  return b ? b[1] : "";
}

/** 題の飾り（満席御礼・★・※資材費別 など）と日付の括弧を外して、講座名だけにする */
export function cleanName(title: string): string {
  let t = title;
  // 日付の入った括弧 [12月5日（土) ] 「2027年1月17日…] 【…】 を外す（閉じ括弧が揃っていないものもある）
  t = t.replace(/[\[［「【][^\[\]［］「」【】]*?\d{1,2}月\s*\d{1,2}\s*日[^\[\]［］「」【】]*[\]］」】]/g, " ");
  t = t.replace(/(満席御礼|ご予約締切|満席|増設！|増設クラス！?|Workshop限定作品|編み物はじめてさん🔰手ぶらでOK！|新色)/g, " ");
  t = t.replace(/オンライン\s*[（(]ライブ配信[）)]/g, " ");
  t = t.replace(/※\s*資材費(別|込み?)|送料無料|\bWorkshop\b/gi, " ");
  t = t.replace(/[★☆]/g, " ");
  t = t.replace(/[\s　]+/g, " ").trim();
  return t.length > 60 ? t.slice(0, 59) + "…" : t;
}

export function withUtm(url: string, date: string): string {
  const q = new URLSearchParams({
    utm_source: "line",
    utm_medium: "social",
    utm_campaign: `workshop_seat_${date.replace(/-/g, "")}`,
  });
  return `${url}?${q.toString()}`;
}

function imageUrl(p: ShopProduct): string | null {
  const src = p.images?.[0]?.src;
  if (!src) return null;
  const https = src.startsWith("//") ? "https:" + src : src;
  // LINE の画像は 10MB まで。Shopify の CDN で幅を縮めてもらう
  return https + (https.includes("?") ? "&" : "?") + "width=1040";
}

/** 予約締切まで WINDOW_DAYS 日以内（締切の当日まで）で、申し込める講座を締切の近い順に */
export function pickWorkshops(products: ShopProduct[], today: string, windowDays = WINDOW_DAYS): Workshop[] {
  const rows: Workshop[] = [];
  for (const p of products) {
    if (!p.variants?.some((v) => v.available)) continue;
    const date = heldOn(p.handle);
    if (!date) continue;
    const deadline = deadlineOf(p, date);
    if (!deadline) continue;
    const daysLeft = daysBetween(today, deadline);
    if (daysLeft < 0 || daysLeft > windowDays) continue;
    const dates = p.title.match(/\d{1,2}\s*日/g) ?? [];
    rows.push({
      handle: p.handle,
      date,
      deadline,
      daysLeft,
      deadlineLabel: dateLabel(deadline),
      dateLabel: dateLabel(date),
      name: cleanName(p.title),
      level: levelOf(p),
      online: /オンライン/.test(p.title),
      multi: dates.length > 1 || /全\s*[2-9２-９]\s*回|スタート/.test(p.title),
      image: imageUrl(p),
      url: `${SITE}/products/${p.handle}`,
    });
  }
  rows.sort((a, b) => a.deadline.localeCompare(b.deadline) || a.date.localeCompare(b.date));
  return rows;
}

const NAVY = "#1F2A44";
const ACCENT = "#B5651D";

/** お客様に届く形そのもの（講座の数だけカード。本文の吹き出しは付けない＝2026-12-02 アフターMTG） */
export function customerMessages(ws: Workshop[]): Record<string, unknown>[] {
  return ws.map(customerBubble);
}

/** お客様に届く吹き出し（1講座＝1つ） */
export function customerBubble(w: Workshop): Record<string, unknown> {
  const link = withUtm(w.url, w.date);
  const when = `${w.multi ? "初回 " : ""}${w.dateLabel}${w.online ? "・オンライン" : ""}`;
  const body: Record<string, unknown>[] = [
    { type: "text", text: "お席のご用意がございます", size: "sm", weight: "bold", color: ACCENT },
    { type: "text", text: when, size: "lg", weight: "bold", color: NAVY, wrap: true },
    { type: "text", text: w.name, size: "md", wrap: true, color: "#333333" },
    ...(w.level ? [{ type: "text", text: `難易度 ${w.level}`, size: "sm", color: "#333333", margin: "sm" }] : []),
    { type: "text", text: `お申し込みは${w.deadlineLabel}まで`, size: "sm", color: "#666666", margin: "md" },
  ];
  const bubble: Record<string, unknown> = {
    type: "bubble",
    body: { type: "box", layout: "vertical", spacing: "sm", contents: body },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [
        { type: "button", style: "primary", color: NAVY, action: { type: "uri", label: "詳しく見る・予約する", uri: link } },
      ],
    },
  };
  if (w.image) {
    bubble.hero = {
      type: "image",
      url: w.image,
      size: "full",
      aspectRatio: "1:1",
      aspectMode: "cover",
      action: { type: "uri", uri: link },
    };
  }
  return {
    type: "flex",
    altText: `【お席のご用意がございます】${w.dateLabel} ${w.name}`.slice(0, 400),
    contents: bubble,
  };
}

/** 確認する人にだけ届く見本（見出し＋お客様に届く形そのもの＋ボタン）。最大5つ＝LINE の1回の上限に収まる */
export function previewMessages(ws: Workshop[], id: string, test: boolean): Record<string, unknown>[] {
  const list = ws.map((w) => `・${w.dateLabel} ${w.name}（締切 ${w.deadlineLabel}）`).join("\n");
  const head =
    (test ? "【試し】押しても、Tomokoさんとお試しの宛先の人にだけ届きます\n" : "") +
    `【お席のお知らせの確認】\n予約締切まで3日を切って、お席のある講座が${ws.length}件あります\n${list}\n\nこの下が、友だち全員に届く形です`;
  const kind = test ? "test" : "send";
  return [
    { type: "text", text: head.slice(0, 4900) },
    ...customerMessages(ws),
    {
      type: "template",
      altText: "お席のお知らせの配信の確認",
      template: {
        type: "buttons",
        text: test ? "【試し】お試しの宛先にだけ届けますか？" : "この内容で友だち全員に配信しますか？",
        actions: [
          { type: "postback", label: "この内容で配信する", data: `wsseat:${kind}:${id}`, displayText: "この内容で配信する" },
          { type: "postback", label: "今回は送らない", data: `wsseat:skip:${id}`, displayText: "今回は送らない" },
        ],
      },
    },
  ];
}
