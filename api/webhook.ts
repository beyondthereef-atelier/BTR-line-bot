import { messagingApi, validateSignature } from "@line/bot-sdk";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handlePostback, handleText, handleImage, handleFollow, handleOther } from "../src/flow.js";
import { isWorkshopSeatPostback, handleWorkshopSeatPostback, isTesterKeyword, handleTesterKeyword } from "../src/workshopSeats.js";
import { isNewPostback, handleNewPostback, isNewKeyword, handleNewKeyword } from "../src/workshopNew.js";

const channelAccessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN ?? "";
const channelSecret = process.env.LINE_CHANNEL_SECRET ?? "";

const client = new messagingApi.MessagingApiClient({ channelAccessToken });

export const config = {
  api: { bodyParser: false },
};

function markAsRead(markAsReadToken: string): void {
  fetch("https://api.line.me/v2/bot/chat/markAsRead", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`,
    },
    body: JSON.stringify({ markAsReadToken }),
  }).catch(() => {});
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") {
    res.writeHead(405);
    res.end("Method Not Allowed");
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString("utf-8");

  const signature = (req.headers["x-line-signature"] as string) ?? "";

  if (!validateSignature(body, channelSecret, signature)) {
    res.writeHead(401);
    res.end("Unauthorized");
    return;
  }

  const payload = JSON.parse(body) as { events: messagingApi.Event[] };

  await Promise.all(
    payload.events.map(async (event) => {
      const groupId = event.source.type === "group" ? event.source.groupId : undefined;

      if (event.type === "follow" && "replyToken" in event) {
        await handleFollow(client, event.source.userId ?? "", event.replyToken);
      } else if (event.type === "postback" && "replyToken" in event && isWorkshopSeatPostback(event.postback.data)) {
        // ワークショップ残席お知らせの［この内容で配信する］ボタン（確認する人だけ。src/workshopSeats.ts）
        await handleWorkshopSeatPostback(event.source.userId ?? "", event.replyToken, event.postback.data);
      } else if (event.type === "postback" && "replyToken" in event && isNewPostback(event.postback.data)) {
        // 新しい講座のお知らせの登録・お試し・取り消しのボタン（確認する人だけ。src/workshopNew.ts）
        await handleNewPostback(event.source.userId ?? "", event.replyToken, event.postback.data, event.postback.params as { date?: string } | undefined);
      } else if (event.type === "postback" && "replyToken" in event) {
        await handlePostback(client, event.source.userId ?? "", event.replyToken, event.postback.data);
      } else if (event.type === "message" && "replyToken" in event) {
        const markAsReadToken = (event.message as { markAsReadToken?: string }).markAsReadToken;
        if (markAsReadToken) {
          markAsRead(markAsReadToken);
        }
        if (event.message.type === "text" && !groupId && isTesterKeyword(event.message.text)) {
          // 「残席お試し登録」「残席お試し解除」（デジマのメンバー用。src/workshopSeats.ts）
          await handleTesterKeyword(event.source.userId ?? "", event.replyToken, event.message.text);
        } else if (event.message.type === "text" && !groupId && isNewKeyword(event.source.userId ?? "", event.message.text)) {
          // 「講座お知らせ」（確認する人＝Tomokoさんだけ。ほかの人が送ってもふつうの問い合わせの流れへ。src/workshopNew.ts）
          await handleNewKeyword(event.source.userId ?? "", event.replyToken);
        } else if (event.message.type === "text") {
          await handleText(client, event.source.userId ?? "", event.replyToken, event.message.text, groupId);
        } else if (event.message.type === "image") {
          await handleImage(client, event.source.userId ?? "", event.replyToken, event.message.id);
        } else if (!groupId) {
          // 動画・スタンプ・音声・ファイル等（グループ内は無視）
          await handleOther(client, event.source.userId ?? "", event.replyToken);
        }
      }
    })
  );

  res.writeHead(200);
  res.end("OK");
}
