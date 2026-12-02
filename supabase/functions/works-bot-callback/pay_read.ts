// ============================================================================
//  인지·송달료 안내 문자 (석원 2026-12-02): 사건방에 올라온 전자소송 "가상계좌요청결과"(납부 안내) 캡처를 읽어
//  사건 화면 [문자] → [인지·송달료]가 로웨어 문자 창을 금액·계좌로 채워 연다. 보내기는 직원이 창에서 직접.
//
//  · 금액·계좌번호는 잘못 읽히면 피해가 크다 → 같은 사진을 AI가 두 번 따로 읽어 계좌·금액이 모두 같을 때만,
//    그리고 인지+송달료+법원보관금 = 납부금액, 계좌 10~16자리, 사진의 사건번호 = 이 사건 번호일 때만 쓴다.
//    하나라도 어긋나면 아무것도 채우지 않는다(빈 문자 창).
//  · 사진은 room_image(방에 올라온 사진 기록, 7일 보관) 최근 4장. 읽은 결과는 notice_read(key "pay:…")에 남겨 한 번만 읽는다.
// ============================================================================
import { botToken } from "./room_file.ts";
import { b64, download, rest, type SchedEnv } from "./schedule_cmd.ts";

export type PayRead = {
  court: string; caseNo: string; bank: string; account: string; holder: string;
  stamp: number; service: number; deposit: number; total: number;
};

const PAY_SYSTEM = `법원 전자소송의 소송비용 납부 안내 화면(가상계좌요청결과 등) 캡처에서 납부 정보를 읽어 JSON으로 답한다.
- 여러 장이면 납부 안내 화면 중 가장 나중(마지막) 사진을 읽는다. 납부 안내 화면이 없으면 found=false.
- court: 법원(예: 수원지방법원 안산지원. "수원지법"처럼 줄여 쓰였으면 화면 글자 그대로), caseNo: 사건번호(예: 2026가단65028).
- bank: 납부은행, account: 가상계좌번호(화면의 숫자·하이픈 그대로), holder: 예금주.
- stamp: 인지액, service: 송달료, deposit: 법원보관금, total: 납부금액(합계). 모두 원 단위 정수, 없으면 0.
- 글자가 흐리거나 잘려 확실하지 않은 칸이 하나라도 있으면 found=false. 추측하지 않는다.`;

const PAY_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" }, court: { type: "string" }, caseNo: { type: "string" },
    bank: { type: "string" }, account: { type: "string" }, holder: { type: "string" },
    stamp: { type: "integer" }, service: { type: "integer" }, deposit: { type: "integer" }, total: { type: "integer" },
  },
  required: ["found", "court", "caseNo", "bank", "account", "holder", "stamp", "service", "deposit", "total"],
  additionalProperties: false,
};

const normNo = (s: unknown) => String(s ?? "").replace(/[\s\-]/g, "");

// AI 답 하나를 검사해 쓸 수 있는 모양으로. 못 쓰면 null
export function checkPay(j: any, caseNo?: string): PayRead | null {
  if (!j || j.found !== true) return null;
  const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : NaN);
  const stamp = n(j.stamp), service = n(j.service), deposit = n(j.deposit), total = n(j.total);
  if ([stamp, service, deposit, total].some((x) => Number.isNaN(x))) return null;
  if (total <= 0 || stamp + service + deposit !== total) return null;
  const account = String(j.account || "").trim();
  if (!/^[\d\-]+$/.test(account)) return null;
  const digits = account.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 16) return null;
  const bank = String(j.bank || "").trim();
  if (!bank) return null;
  const no = normNo(j.caseNo);
  if (caseNo && normNo(caseNo) && no !== normNo(caseNo)) return null;
  return { court: String(j.court || "").trim(), caseNo: no, bank, account: digits, holder: String(j.holder || "").trim(), stamp, service, deposit, total };
}

// 두 번 읽은 결과가 계좌·금액·사건번호까지 모두 같을 때만
export function samePay(a: PayRead | null, b: PayRead | null): PayRead | null {
  if (!a || !b) return null;
  const k = (x: PayRead) => [x.caseNo, x.account, x.stamp, x.service, x.deposit, x.total].join("|");
  return k(a) === k(b) ? a : null;
}

async function askOnce(env: SchedEnv, blocks: unknown[], fetcher: typeof fetch): Promise<any> {
  const res = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.anthropicKey!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: env.visionModel || "claude-sonnet-5-5", max_tokens: 400, system: PAY_SYSTEM,
      output_config: { format: { type: "json_schema", schema: PAY_SCHEMA } },
      messages: [{ role: "user", content: [...blocks, { type: "text", text: "납부 정보를 읽어 주세요." }] }],
    }),
  });
  if (!res.ok) throw new Error("anthropic " + res.status + " " + (await res.text().catch(() => "")).slice(0, 160));
  const data = await res.json();
  const out = (Array.isArray(data?.content) ? data.content : []).filter((b: any) => b?.type === "text").map((b: any) => b.text || "").join("");
  return JSON.parse(out || "{}");
}

export async function readPay(env: SchedEnv, channelId: string, caseNo: string, fetcher: typeof fetch = fetch): Promise<{ pay?: PayRead; why?: string }> {
  if (!env.anthropicKey) return { why: "AI 키 없음" };
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const imgs = await rest(env, `room_image?select=bot_id,file_id&channel_id=eq.${encodeURIComponent(channelId)}&created_at=gte.${since}&order=created_at.desc&limit=4`, fetcher);
  if (!imgs.length) return { why: "사진 없음" };
  const key = "pay:" + imgs.map((x) => x.file_id).sort().join(",");
  const hit = await rest(env, `notice_read?select=result&key=eq.${encodeURIComponent(key)}&limit=1`, fetcher).catch(() => []);
  let read: PayRead | null | undefined = hit[0] ? (hit[0].result ?? null) : undefined;
  if (read === undefined) {
    const tok = await botToken(env as any, fetcher);
    const blocks: unknown[] = [];
    for (const im of [...imgs].reverse()) {
      const d = await download(env, `https://www.worksapis.com/v1.0/bots/${encodeURIComponent(im.bot_id)}/attachments/${encodeURIComponent(im.file_id)}`, "Bearer " + tok, fetcher);
      const mt = /^image\/(png|jpeg|gif|webp)$/.test(d.ctype) ? d.ctype : "image/png";
      blocks.push({ type: "image", source: { type: "base64", media_type: mt, data: b64(d.bytes) } });
    }
    const [a, b] = await Promise.all([askOnce(env, blocks, fetcher), askOnce(env, blocks, fetcher)]);
    read = samePay(checkPay(a), checkPay(b));
    if (!read && (a?.found || b?.found)) console.log("pay mismatch", JSON.stringify({ a: checkPay(a) ? "ok" : "bad", b: checkPay(b) ? "ok" : "bad" }));
    const w = await fetcher(env.sbUrl + "/rest/v1/notice_read?on_conflict=key", {
      method: "POST",
      headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ key, channel_id: channelId, result: read }),
    }).catch(() => null);
    await w?.body?.cancel();
  }
  if (!read) return { why: "납부 안내 사진을 읽지 못했습니다" };
  // 사건번호 확인은 캐시된 결과에도 매번(같은 방에 다른 사건이 있을 수 있음)
  if (caseNo && normNo(read.caseNo) !== normNo(caseNo)) return { why: "사진의 사건번호가 이 사건과 다릅니다" };
  return { pay: read };
}
