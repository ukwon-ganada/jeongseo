// ============================================================================
//  웍스 '경비' 방 → 경비정산 (works-bot-callback 이 부름)
//
//  변호사·직원이 '경비' 방에 영수증 사진·PDF + 한 줄 메모를 올리면:
//    1) 웍스에서 내려받아 비공개 저장소 expense-receipts 에 보관 (5년 보관)
//    2) AI(Claude)가 날짜·금액·상호·사업자번호·증빙 종류를 읽음
//    3) 같은 사람이 5분 안에 쓴 메모와 짝지음 (메모가 먼저 와도, 나중에 와도)
//    4) 결제수단을 모르면 방에서 [개인카드][개인현금][법인카드][법인현금] 버튼으로 물음 (법인현금 = 법인 계좌에서 뽑은 현금, 법원 비용 등 · 환급 없음)
//    5) 세무 기준에 걸리는 건(3만원 초과 간이영수증, 개인 결제 접대비 등)은 표시
//  → 사이트 '경비정산'(gyeongbi.js)에서 회계 계정이 확인·승인·이체·세무사 자료
//
//  방에서 쓰는 말:  "이름 홍길동"(이름은 웍스에서 자동, 바꿀 때만) · "내 내역" · "취소"(방금 올린 건) · "앞 건에 추가"(방금 사진을 앞 건 증빙으로)
//  직원 방(법인현금): lw_settings.expense_cash_channel_id. 방에서 '직원 경비방 지정'. 이 방 영수증은 모두 법인현금(이체 없음, 세무 증빙만) (12/4 석원)
//  경비 방 찾기: lw_settings.expense_channel_id. 비어 있으면 봇이 제목이 '경비'로 시작하는 방에
//               초대될 때 자동으로 채움. (또는 그 방에서 "경비방 지정")
//  영수증 내용·이름은 로그에 남기지 않는다.
// ============================================================================
import { botToken, downloadAttachment, type FileEnv, worksToken } from "./room_file.ts";
import { caseNosInTitle, roomTitle } from "./room_link.ts";

export type ExpEnv = FileEnv & { anthropicKey?: string; ocrModel?: string };

export const ACCOUNTS = ["여비교통비", "복리후생비", "기업업무추진비", "지급수수료", "세금과공과", "통신비",
  "도서인쇄비", "소모품비", "차량유지비", "교육훈련비", "기타"] as const;
export const PAYS = ["개인카드", "개인현금", "법인카드", "법인현금"] as const;
// 법인 돈으로 낸 것 → 직원에게 이체 안 함, 세무 증빙으로만
export const isCorp = (p?: string | null) => p === "법인카드" || p === "법인현금";
export const EVIDENCE = ["카드전표", "현금영수증", "세금계산서", "계산서", "간이영수증", "청첩장·부고", "공공기관 영수증", "기타"] as const;

const BUCKET = "expense-receipts";
const PAIR_MS = 5 * 60e3;       // 사진과 메모를 짝짓는 시간
const OCR_IMAGE_MAX = 4_800_000; // Claude 이미지 한도(5MB) 안쪽
const OCR_PDF_MAX = 20_000_000;
const MAX_RECEIPTS = 40;          // 한 파일에서 나누는 최대 영수증 수 (12/4 스캔 PDF에 10장 넘게 있어 뒤쪽이 빠짐)

async function rest(env: FileEnv, path: string, init: RequestInit = {}, fetcher: typeof fetch = fetch) {
  return fetcher(env.sbUrl + "/rest/v1/" + path, {
    ...init,
    headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": "application/json", ...(init.headers || {}) },
  });
}
async function rows(r: Response): Promise<any[]> {
  if (!r.ok) { await r.body?.cancel(); return []; }
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}
const enc = encodeURIComponent;

// ── 경비 방 번호 (1분 기억) ─────────────────────────────────────────────────
let chCache: { v: string; until: number } | null = null;
export function _resetExpenseCache() { chCache = null; cashCache = null; }

export async function expenseChannel(env: FileEnv, fetcher: typeof fetch = fetch): Promise<string> {
  if (chCache && chCache.until > Date.now()) return chCache.v;
  const r = await rows(await rest(env, "lw_settings?select=value&key=eq.expense_channel_id", {}, fetcher).catch(() => new Response("[]")));
  const v = String(r[0]?.value || "").trim();
  chCache = { v, until: Date.now() + 60e3 };
  return v;
}

let cashCache: { v: string; until: number } | null = null;
export async function cashChannel(env: FileEnv, fetcher: typeof fetch = fetch): Promise<string> {
  if (cashCache && cashCache.until > Date.now()) return cashCache.v;
  const r = await rows(await rest(env, "lw_settings?select=value&key=eq.expense_cash_channel_id", {}, fetcher).catch(() => new Response("[]")));
  const v = String(r[0]?.value || "").trim();
  cashCache = { v, until: Date.now() + 60e3 };
  return v;
}
// 직원 경비 방은 올린 사람이 중요하지 않음(법인 재판비용, 12/4 석원) → 이름을 묻지도 표시하지도 않음
export const CASH_WHO = "법인 재판비용";
async function whoFor(env: FileEnv, userId: string, channelId: string, fetcher: typeof fetch): Promise<string> {
  if (channelId && channelId === await cashChannel(env, fetcher)) return CASH_WHO;
  return await personName(env, userId, fetcher);
}
const CASH_ROOM_CMD = /^\s*(직원|법인\s*현금|시재)\s*(경비|비용)?\s*방\s*지정\s*$/;

// 방 제목이 '경비'로 시작하고 사건번호가 없으면 경비 방 ("경비", "경비정산", "[정서] 경비" 등)
export function isExpenseTitle(t: string): boolean {
  const s = String(t || "").replace(/^\s*\[[^\]]*\]\s*/, "").trim();
  return /^경비/.test(s) && caseNosInTitle(s).length === 0;
}

async function setExpenseChannel(env: FileEnv, ch: string, fetcher: typeof fetch) {
  const r = await rest(env, "lw_settings?on_conflict=key", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ key: "expense_channel_id", value: ch }),
  }, fetcher);
  await r.body?.cancel();
  chCache = { v: ch, until: Date.now() + 60e3 };
}

// 이 신호가 경비 방 것인가? (아직 경비 방이 정해지지 않았으면 초대·"경비방 지정"으로 정함)
export async function isExpenseRoom(env: FileEnv, ev: any, botId: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const ch = String(ev?.source?.channelId || "");
  if (!ch) return false;
  const cur = await expenseChannel(env, fetcher);
  if (cur === ch) return true;
  const cash = await cashChannel(env, fetcher);
  if (cash === ch) return true;
  if (ev?.type === "message" && ev?.content?.type === "text" && CASH_ROOM_CMD.test(String(ev?.content?.text || ""))) {
    const r = await rest(env, "lw_settings?on_conflict=key", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ key: "expense_cash_channel_id", value: ch }),
    }, fetcher);
    await r.body?.cancel();
    cashCache = { v: ch, until: Date.now() + 60e3 };
    console.log("expense cash room set");
    return true;
  }
  if (cur) return false;
  const joined = ev?.type === "join" || ev?.type === "joined";
  const say = ev?.type === "message" && ev?.content?.type === "text" && /^\s*경비\s*방\s*지정\s*$/.test(String(ev?.content?.text || ""));
  if (!joined && !say) return false;
  if (joined) {
    const t = await roomTitle(env, botId, ch, fetcher).catch(() => "");
    if (!isExpenseTitle(t)) return false;
  }
  await setExpenseChannel(env, ch, fetcher);
  console.log("expense room set", joined ? "join" : "say");
  return true;
}

// ── 메모 읽기 ───────────────────────────────────────────────────────────────
const ACCOUNT_WORDS: [string, RegExp][] = [
  ["기업업무추진비", /의뢰인|접대|거래처|고객|손님|선물|화환/],
  ["차량유지비", /주유|기름|세차|정비|하이패스 충전/],
  ["여비교통비", /택시|버스|지하철|KTX|ktx|SRT|srt|기차|고속|주차|통행료|톨게이트|항공|비행기|교통|출장|숙박|호텔/],
  ["세금과공과", /인지|증지|공과금|과태료|등록면허세/],
  ["지급수수료", /열람|복사|등본|초본|발급|수수료|송달|공증|감정/],
  ["통신비", /우편|등기|택배|퀵|통신|휴대폰|전화/],
  ["도서인쇄비", /도서|책|인쇄|출력|제본|명함/],
  ["교육훈련비", /교육|세미나|연수|강의|강좌/],
  ["소모품비", /문구|소모품|토너|용지|다이소|비품/],
  ["복리후생비", /야근|식대|점심|저녁|간식|커피|회식|음료|직원/],
];

export type Memo = { amount?: number; pay?: string; caseNo?: string; account?: string; condolence?: boolean; text: string };

export function parseMemo(text: string): Memo {
  const t = String(text || "").trim().slice(0, 300);
  const out: Memo = { text: t };
  if (/법인\s*카드|법카|회사\s*카드/.test(t)) out.pay = "법인카드";
  else if (/법인\s*현금|시재|법인\s*계좌|회사\s*(돈|현금|계좌)|인출/.test(t)) out.pay = "법인현금";
  else if (/개인\s*카드|내\s*카드|제\s*카드|사비\s*카드/.test(t)) out.pay = "개인카드";
  else if (/현금|계좌\s*이체|송금/.test(t)) out.pay = "개인현금";
  const nos = caseNosInTitle(t);
  if (nos.length) out.caseNo = nos[0];
  // 사건번호·날짜를 지운 뒤 금액 찾기 (12000 · 12,000원 · 1만2천원)
  const rest = t.replace(/(?<!\d)((?:19|20)\d{2}|\d{2})\s*[가-힣]{1,4}\s*\d{1,7}/g, " ")
    .replace(/\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}|\d{1,2}[./]\d{1,2}|\d{1,2}\s*월\s*\d{1,2}\s*일/g, " ");
  const man = rest.match(/(\d+)\s*만\s*(?:(\d)\s*천)?\s*(?:(\d+)\s*)?원?/);
  const num = rest.match(/(?<![\d.])(\d{1,3}(?:,\d{3})+|\d{3,8})(?![\d.])\s*원?/);
  if (man) out.amount = Number(man[1]) * 10000 + Number(man[2] || 0) * 1000 + (man[3] && man[3].length <= 3 ? Number(man[3]) : 0);
  else if (num) out.amount = Number(num[1].replace(/,/g, ""));
  if (out.amount !== undefined && (out.amount < 100 || out.amount > 50_000_000)) delete out.amount;
  if (/축의|부의|조의|경조|부조|청첩|부고/.test(t)) {
    out.condolence = true;
    out.account = /직원|우리\s*(변호사|사무실)/.test(t) ? "복리후생비" : "기업업무추진비";
  } else {
    for (const [acc, re] of ACCOUNT_WORDS) if (re.test(t)) { out.account = acc; break; }
  }
  return out;
}

// ── 세무 기준 표시 ──────────────────────────────────────────────────────────
export type Claim = {
  id?: number; channel_id?: string | null; amount?: number | null; spent_on?: string | null; account?: string | null; pay_method?: string | null;
  evidence_type?: string | null; status?: string; memo?: string | null; merchant?: string | null; case_no?: string | null;
  warnings?: string[]; works_user_id?: string; created_at?: string;
};

export function warningsFor(c: Claim, extra: { dupe?: boolean; memoAmountDiff?: boolean; noDate?: boolean; noOcr?: boolean; late?: boolean } = {}): string[] {
  const w: string[] = [];
  const amt = Number(c.amount || 0);
  const personal = c.pay_method === "개인카드" || c.pay_method === "개인현금";
  if (amt > 30000 && c.evidence_type === "간이영수증" && c.account !== "세금과공과") w.push("3만원 초과 간이영수증");
  if (c.account === "기업업무추진비" && personal && amt > 30000 && c.evidence_type !== "청첩장·부고") w.push("개인 결제 접대비");
  if (c.evidence_type === "청첩장·부고" && amt > 200000) w.push("경조사비 20만원 초과");
  if (extra.dupe) w.push("중복 의심");
  if (extra.memoAmountDiff) w.push("메모 금액과 다름");
  if (extra.noDate) w.push("날짜 못 읽음");
  if (extra.noOcr) w.push("자동 읽기 못함");
  if (extra.late) w.push("마감 후 접수");
  return w;
}

export function nextStatus(c: Claim): string {
  if (["반려", "승인", "이체완료", "취소"].includes(String(c.status))) return String(c.status);
  if (!c.amount || !c.spent_on || !c.pay_method) return "정보부족";
  return "제출";
}

// ── AI로 영수증 읽기 ────────────────────────────────────────────────────────
export type Ocr = {
  is_receipt: boolean; date: string; amount: number; vat: number; merchant: string; biz_no: string;
  evidence_type: string; paid_with: string; card_issuer: string; account: string; items: string;
};

// 구조화 출력(JSON 스키마)으로 받는다. 이 모델들은 tool_choice 강제(type "tool")를 받지 않음 (2026-12-04 400 확인)
const RECEIPT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    is_receipt: { type: "boolean", description: "영수증·카드전표·승차권 영수증·계산서·청첩장 등 지출 증빙이면 true" },
    date: { type: "string", description: "결제(승인)일 YYYY-MM-DD. 이용일·출발일이 아니라 돈을 낸 날. 날짜 칸이 비어 있으면 수납 도장 날짜. 없으면 빈 문자열" },
    amount: { type: "integer", description: "실제 결제한 합계 금액(원). 부가세 포함 최종 금액" },
    vat: { type: "integer", description: "부가세 금액(적혀 있으면), 없으면 0" },
    merchant: { type: "string", description: "가게·기관 이름 (예: 한국철도공사)" },
    biz_no: { type: "string", description: "가맹점(판매자) 사업자등록번호 000-00-00000 (없으면 빈 문자열)" },
    evidence_type: { type: "string", enum: [...EVIDENCE], description: "카드·간편결제 승인 영수증=카드전표, 현금영수증(소득공제/지출증빙)=현금영수증, 법원·관공서 수납 영수증=공공기관 영수증, 손으로 쓴 영수증·결제 방법 표시 없는 영수증=간이영수증" },
    paid_with: { type: "string", enum: ["카드", "현금", "계좌이체", "모름"], description: "영수증에 카드결제·신용·체크·승인번호가 보이면 카드" },
    card_issuer: { type: "string", description: "카드 결제면 영수증에 찍힌 카드사·발급사 (예: 새마을금고, MG체크, 신한, 국민, 삼성). 안 보이면 빈 문자열" },
    account: { type: "string", enum: [...ACCOUNTS], description: "법무법인 경비로 가장 알맞은 계정과목 (기차·택시=여비교통비)" },
    items: { type: "string", description: "산 것 한 줄 요약 20자 이내 (예: KTX 청주→광명)" },
  },
  required: ["is_receipt", "date", "amount", "vat", "merchant", "biz_no", "evidence_type", "paid_with", "card_issuer", "account", "items"],
};
const OCR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { receipts: { type: "array", items: RECEIPT_SCHEMA, description: "사진 한 장에 영수증이 여러 장이면 각각 하나씩" } },
  required: ["receipts"],
};

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// 법인카드는 새마을금고 카드 하나뿐(12/4 석원). 그 밖의 카드 = 개인카드, 현금 = 개인현금, 모르면 물어봄
export function payFromOcr(o?: Partial<Ocr> | null): string {
  if (!o) return "";
  if (o.paid_with === "카드" || o.evidence_type === "카드전표") return /새마을|MG|엠지/i.test(String(o.card_issuer || "")) ? "법인카드" : "개인카드";
  if (o.paid_with === "현금" || o.evidence_type === "현금영수증") return "개인현금";
  return "";
}

export function cleanOcr(x: any): Ocr | null {
  if (!x || typeof x !== "object") return null;
  const int = (v: unknown) => { const n = Math.round(Number(String(v ?? "").replace(/[^\d.-]/g, ""))); return Number.isFinite(n) && n > 0 ? n : 0; };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || "")) && !isNaN(Date.parse(x.date)) ? String(x.date) : "";
  const biz = String(x.biz_no || "").replace(/[^\d]/g, "");
  return {
    is_receipt: x.is_receipt !== false,
    date,
    amount: int(x.amount),
    vat: int(x.vat),
    merchant: String(x.merchant || "").trim().slice(0, 60),
    biz_no: biz.length === 10 ? `${biz.slice(0, 3)}-${biz.slice(3, 5)}-${biz.slice(5)}` : "",
    evidence_type: (EVIDENCE as readonly string[]).includes(x.evidence_type) ? x.evidence_type : "기타",
    paid_with: String(x.paid_with || "모름"),
    card_issuer: String(x.card_issuer || "").trim().slice(0, 30),
    account: (ACCOUNTS as readonly string[]).includes(x.account) ? x.account : "기타",
    items: String(x.items || "").trim().slice(0, 40),
  };
}

export async function readReceipts(env: ExpEnv, bytes: Uint8Array, ctype: string, fetcher: typeof fetch = fetch): Promise<Ocr[]> {
  if (!env.anthropicKey) return [];
  const isPdf = ctype === "application/pdf";
  const isImg = /^image\/(jpeg|png|gif|webp)$/.test(ctype);
  if (!isPdf && !isImg) return [];
  if (bytes.length > (isPdf ? OCR_PDF_MAX : OCR_IMAGE_MAX)) return [];
  const media = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(bytes) } }
    : { type: "image", source: { type: "base64", media_type: ctype, data: toBase64(bytes) } };
  const r = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json",
      "anthropic-beta": "server-side-fallback-2026-07-01",   // 안전 분류기가 거절하면 서버가 다른 모델로
    },
    body: JSON.stringify({
      model: env.ocrModel || "claude-opus-5-5",
      max_tokens: 16000,   // 여러 장 스캔 PDF(영수증 수십 장)도 다 적도록
      output_config: { effort: "medium", format: { type: "json_schema", schema: OCR_SCHEMA } },
      fallbacks: "default",
      system: "당신은 한국 법무법인의 경비 영수증을 읽는 도우미입니다. 사진이 돌아가 있거나 그림자가 져도 끝까지 읽으세요. " +
        "보이는 그대로 읽고, 추측한 값은 넣지 마세요. 연도가 두 자리면 20XX로 보세요. 사진 한 장에 영수증이 여러 장이면 모두 따로 적으세요. " +
        "여러 페이지 PDF는 모든 페이지의 영수증을 하나도 빠짐없이 적으세요. 손글씨 금액(예: ₩500)과 수납 도장에 찍힌 날짜도 읽으세요(인쇄된 날짜 칸이 비어 있으면 도장 날짜). " +
        "은행·법원의 정부수입인지·송달료·수납 영수증은 공공기관 영수증이고, 인지대는 세금과공과, 송달료·열람복사는 지급수수료입니다.",
      messages: [{ role: "user", content: [media, { type: "text", text: "이 증빙에 든 영수증을 모두 읽어 주세요." }] }],
    }),
  });
  if (!r.ok) { console.error("ocr http", r.status, (await r.text()).slice(0, 200)); return []; }
  const j = await r.json();
  if (j?.stop_reason === "refusal" || j?.stop_reason === "max_tokens") { console.error("ocr stop", j?.stop_reason); return []; }
  const txt = (j?.content || []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
  let parsed: any = null;
  try { parsed = JSON.parse(txt); } catch { console.error("ocr json", txt.slice(0, 120)); return []; }
  return (Array.isArray(parsed?.receipts) ? parsed.receipts : []).map(cleanOcr)
    .filter((o: Ocr | null): o is Ocr => !!o && o.is_receipt && (o.amount > 0 || !!o.date)).slice(0, MAX_RECEIPTS);
}
export async function readReceipt(env: ExpEnv, bytes: Uint8Array, ctype: string, fetcher: typeof fetch = fetch): Promise<Ocr | null> {
  return (await readReceipts(env, bytes, ctype, fetcher))[0] || null;
}

// ── 웍스로 말하기 ───────────────────────────────────────────────────────────
export async function sendWorks(env: FileEnv, botId: string, to: { channelId?: string; userId?: string }, content: unknown, fetcher: typeof fetch = fetch) {
  const tok = await botToken(env, fetcher);
  const path = to.channelId ? `channels/${enc(to.channelId)}` : `users/${enc(String(to.userId))}`;
  const r = await fetcher(`https://www.worksapis.com/v1.0/bots/${enc(botId)}/${path}/messages`, {
    method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!r.ok) { const why = (await r.text()).slice(0, 160); console.error("works send", r.status, why); return { ok: false, status: r.status, why }; }
  await r.body?.cancel();
  return { ok: true, status: r.status, why: "" };
}
const text = (t: string) => ({ type: "text", text: t });

export const won = (n?: number | null) => (n ? Number(n).toLocaleString("ko-KR") + "원" : "금액 모름");
function md(d?: string | null) { return d ? `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일` : "날짜 모름"; }

export function summaryText(c: Claim, who: string): string {
  const pay = c.pay_method ? (isCorp(c.pay_method) ? c.pay_method + "(환급 없음)" : c.pay_method + "(환급)") : "";
  const lines = [
    `접수했어요 · ${who}`,
    `${md(c.spent_on)} · ${c.merchant || "상호 모름"} · ${won(c.amount)}`,
    [c.account, pay].filter(Boolean).join(" · "),
  ].filter(Boolean);
  if (c.warnings?.includes("3만원 초과 간이영수증")) lines.push("⚠ 3만원 넘는 간이영수증이에요. 카드전표·현금영수증이 있으면 사진을 올리고 '앞 건에 추가'라고 써 주세요.");
  if (c.warnings?.includes("개인 결제 접대비")) lines.push("⚠ 3만원 넘는 접대비를 개인 결제하면 비용 인정이 안 될 수 있어요. 회계 확인 때 함께 볼게요.");
  if (c.warnings?.includes("경조사비 20만원 초과")) lines.push("⚠ 청첩장·부고로는 20만원까지만 증빙돼요.");
  if (c.warnings?.includes("중복 의심")) lines.push("⚠ 같은 사진이 이미 올라와 있어요. 실수면 '취소'라고 써 주세요.");
  if (!c.amount) lines.push("금액을 못 읽었어요. 금액을 숫자로 보내 주세요 (예: 12000).");
  return lines.join("\n");
}

function payButtons(c: Claim, who: string) {
  return {
    type: "button_template",
    contentText: summaryText(c, who) + "\n어떻게 결제하셨어요?",
    actions: PAYS.map((p) => ({ type: "message", label: p, postback: `gb|pay|${c.id}|${p}` })),
  };
}

// ── 한 사진에 영수증 여러 장: 장부는 장마다 1건(세무상 건별), 도우미 말은 한 번에 ──
export function groupText(list: Claim[], who: string, ask: boolean): string {
  const total = list.reduce((a, c) => a + Number(c.amount || 0), 0);
  const pay = list[0]?.pay_method;
  const head = `${ask ? "접수했어요" : "접수 완료"} · ${who} · 영수증 ${list.length}장 합계 ${won(total) === "금액 모름" ? "0원" : won(total)}`;
  const lines = list.map((c, i) => `${i + 1}) ${md(c.spent_on)} ${c.merchant || "상호 모름"} ${won(c.amount)}${c.account ? " · " + c.account : ""}${(c.warnings || []).some((w) => !["날짜 못 읽음"].includes(w)) ? " ⚠" + (c.warnings || []).filter((w) => w !== "날짜 못 읽음").join("·") : ""}`);
  const tail = ask ? "어떻게 결제하셨어요? (고르면 " + list.length + "장 모두에 적용)"
    : pay ? (isCorp(pay) ? pay + "(환급 없음)" : pay + "(환급)") + " · 장마다 따로 장부에 올라가요" : "";
  return [head, ...lines, tail].filter(Boolean).join("\n").slice(0, 950);
}
function groupButtons(list: Claim[], who: string) {
  return { type: "button_template", contentText: groupText(list, who, true),
    actions: PAYS.map((p) => ({ type: "message", label: p, postback: `gb|pay|${list[0].id}|${p}` })) };
}
// 같은 사진(저장 위치)을 증빙으로 쓰는 같은 사람의 미확정 건들
async function groupOf(env: FileEnv, c: Claim, fetcher: typeof fetch): Promise<Claim[]> {
  const f = (await rows(await rest(env, `expense_file?select=storage_path&claim_id=eq.${c.id}&limit=1`, {}, fetcher)))[0];
  if (!f?.storage_path) return [c];
  const ids = (await rows(await rest(env, `expense_file?select=claim_id&storage_path=eq.${enc(f.storage_path)}`, {}, fetcher))).map((x) => x.claim_id);
  if (ids.length < 2) return [c];
  const list = await rows(await rest(env, `expense_claim?select=*&order=id.asc&hidden=is.false&works_user_id=eq.${enc(String(c.works_user_id))}&id=in.(${ids.join(",")})`, {}, fetcher));
  return list.length ? list : [c];
}

// ── 이름 ────────────────────────────────────────────────────────────────────
async function personName(env: FileEnv, userId: string, fetcher: typeof fetch): Promise<string> {
  const p = await rows(await rest(env, `expense_people?select=name&works_user_id=eq.${enc(userId)}`, {}, fetcher));
  if (p[0]?.name) return p[0].name;
  // 사건 화면을 열어 본 적 있으면 거기서 알게 된 이름
  const w = await rows(await rest(env, `works_who_cache?select=name&user_id=eq.${enc(userId)}&name=not.is.null&limit=1`, {}, fetcher));
  if (w[0]?.name) {
    await rest(env, "expense_people?on_conflict=works_user_id", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ works_user_id: userId, name: w[0].name }),
    }, fetcher).then((r) => r.body?.cancel());
    return w[0].name;
  }
  // 웍스 구성원 정보에서 바로 (2026-12-09 석원: 본인이 쓴 걸 본인이 올리니 이름을 묻지 말고 올린 사람으로)
  const n = await worksUserName(env, userId, fetcher);
  if (n) {
    await rest(env, "expense_people?on_conflict=works_user_id", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ works_user_id: userId, name: n }),
    }, fetcher).then((r) => r.body?.cancel());
  }
  return n;
}
export async function worksUserName(env: FileEnv, userId: string, fetcher: typeof fetch = fetch): Promise<string> {
  if (!userId) return "";
  try {
    const tok = await worksToken(env, "user.read", fetcher);
    const r = await fetcher(`https://www.worksapis.com/v1.0/users/${enc(userId)}`, { headers: { Authorization: "Bearer " + tok } });
    if (!r.ok) { console.error("works user", r.status, (await r.text()).slice(0, 160)); return ""; }
    const u = await r.json();
    return [u?.userName?.lastName, u?.userName?.firstName].filter(Boolean).join("").trim().slice(0, 20);
  } catch (err) { console.error("works user", String(err).slice(0, 160)); return ""; }
}

// ── 공통: 건 고치기 ─────────────────────────────────────────────────────────
async function patchClaim(env: FileEnv, id: number, patch: Record<string, unknown>, fetcher: typeof fetch) {
  const r = await rest(env, `expense_claim?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, fetcher);
  if (!r.ok) throw new Error("건 수정 실패 " + r.status + " " + (await r.text()).slice(0, 120));
  return (await r.json())[0] as Claim;
}
async function getClaim(env: FileEnv, id: number, fetcher: typeof fetch): Promise<Claim | null> {
  return (await rows(await rest(env, `expense_claim?select=*&id=eq.${id}`, {}, fetcher)))[0] || null;
}
const periodOf = (d?: string | null) => (d ? d.slice(0, 7) : kstNow().slice(0, 7));
function kstNow() { return new Date(Date.now() + 9 * 3600e3).toISOString(); }

// 메모·OCR·버튼을 반영해 금액·상태·표시를 다시 계산
async function settle(env: FileEnv, c: Claim, extra: { ocr?: Ocr | null; memo?: Memo; noOcr?: boolean; dupeFile?: boolean }, fetcher: typeof fetch): Promise<Claim> {
  const o = extra.ocr ?? ((c as any).ocr as Ocr | null) ?? null;
  const m = extra.memo ?? (c.memo ? parseMemo(c.memo) : undefined);
  const next: Record<string, any> = {};
  const set = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== "" && (c as any)[k] == null) next[k] = v; };
  // 메모가 OCR보다 우선 (사람이 쓴 것)
  if (m?.pay && (!c.pay_method || extra.memo)) next.pay_method = m.pay;   // 새로 쓴 메모가 자동 판단보다 우선
  if (!next.pay_method && !m?.pay && c.channel_id && c.channel_id === await cashChannel(env, fetcher)) next.pay_method = "법인현금";   // 직원 방 = 법인 계좌 현금
  if (!next.pay_method && !c.pay_method && payFromOcr(o)) next.pay_method = payFromOcr(o);   // 영수증에 찍힌 결제수단
  if (m?.account) next.account = m.account;
  if (m?.caseNo) set("case_no", m.caseNo);
  if (m?.condolence && !c.evidence_type) next.evidence_type = "청첩장·부고";
  if (o) {
    set("spent_on", o.date || null);
    set("merchant", o.merchant);
    set("biz_no", o.biz_no);
    set("vat", o.vat || null);
    set("evidence_type", next.evidence_type ? null : o.evidence_type);
    if (!next.account && !c.account) next.account = o.account;
  }
  const ocrAmt = o?.amount || 0;
  if (!c.amount) next.amount = ocrAmt || m?.amount || null;
  const merged: Claim = { ...c, ...next };
  let noDate = false;
  if (!merged.spent_on) { merged.spent_on = next.spent_on = kstNow().slice(0, 10); noDate = true; }   // 못 읽으면 올린 날
  if (merged.pay_method) next.reimburse = !isCorp(merged.pay_method);
  next.period = periodOf(merged.spent_on);
  // 같은 날 같은 금액은 흔함(왕복 교통비, 열람복사 1만원 등) → 같은 파일을 다시 올린 경우만 중복으로 봄 (12/4 석원)
  const dupe = !!extra.dupeFile;
  const memoAmountDiff = !!(ocrAmt && m?.amount && Math.abs(ocrAmt - m.amount) > 0);
  const keep = (c.warnings || []).filter((x) => ["중복 의심", "날짜 못 읽음", "자동 읽기 못함", "마감 후 접수"].includes(x));
  const w = warningsFor(merged, { dupe, memoAmountDiff, noDate, noOcr: extra.noOcr });
  next.warnings = [...new Set([...keep, ...w])];
  next.status = nextStatus({ ...merged, status: c.status === "접수" ? "정보부족" : c.status });
  return await patchClaim(env, Number(c.id), next, fetcher);
}

// ── 영수증이 올라옴 ─────────────────────────────────────────────────────────
type Ev = { botId: string; channelId: string; userId: string; fileId: string; fileName?: string };

export async function onReceipt(env: ExpEnv, e: Ev, fetcher: typeof fetch = fetch): Promise<string> {
  const had = await rows(await rest(env, `expense_file?select=id&file_id=eq.${enc(e.fileId)}`, {}, fetcher));
  if (had.length) return "dup";
  const ins = await rest(env, "expense_claim", {
    method: "POST", headers: { Prefer: "return=representation" },
    body: JSON.stringify({ works_user_id: e.userId, bot_id: e.botId, channel_id: e.channelId, status: "접수" }),
  }, fetcher);
  if (!ins.ok) throw new Error("건 기록 실패 " + ins.status + " " + (await ins.text()).slice(0, 120));
  let c = (await ins.json())[0] as Claim;
  const id = Number(c.id);

  let ocr: Ocr | null = null, noOcr = false, dupeFile = false, extra: Ocr[] = [];
  let fileRow: Record<string, unknown> | null = null;
  try {
    const f = await downloadAttachment(env, e.botId, e.fileId, fetcher, e.fileName);
    const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", f.bytes as BufferSource)))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    // 같은 파일이 살아 있는 건에 붙어 있을 때만 중복 (취소하고 다시 올리는 건 정상)
    const same = (await rows(await rest(env, `expense_file?select=claim_id&limit=20&sha256=eq.${sha}`, {}, fetcher))).map((x: any) => Number(x.claim_id)).filter((n: number) => n > 0);
    dupeFile = same.length > 0 && (await rows(await rest(env, `expense_claim?select=id&limit=1&status=neq.취소&id=in.(${same.join(",")})`, {}, fetcher))).length > 0;
    const ext = (f.name.match(/\.([a-z0-9]{1,6})$/i)?.[1] || (f.ctype === "application/pdf" ? "pdf" : f.ctype.startsWith("image/") ? f.ctype.slice(6) : "bin")).toLowerCase();
    const path = `${kstNow().slice(0, 7)}/${id}_${crypto.randomUUID().slice(0, 8)}.${ext}`;
    const up = await fetcher(`${env.sbUrl}/storage/v1/object/${BUCKET}/${path}`, {
      method: "POST",
      headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": f.ctype, "x-upsert": "false" },
      body: f.bytes,
    });
    if (!up.ok) throw new Error("보관 실패 " + up.status + " " + (await up.text()).slice(0, 120));
    await up.body?.cancel();
    fileRow = { storage_path: path, file_name: f.name, content_type: f.ctype, size_bytes: f.bytes.length };
    const fr = await rest(env, "expense_file?on_conflict=file_id", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ claim_id: id, file_id: e.fileId, sha256: sha, ...fileRow }),
    }, fetcher);
    await fr.body?.cancel();
    const all = await readReceipts(env, f.bytes, f.ctype, fetcher).catch((x) => { console.error("ocr fail", String(x?.message || x).slice(0, 120)); return [] as Ocr[]; });
    ocr = all[0] || null;
    extra = all.slice(1);
    if (!ocr) noOcr = true;
  } catch (x) {
    console.error("expense file fail", String((x as Error)?.message || x).slice(0, 200));
    noOcr = true;
  }
  if (ocr) c = await patchClaim(env, id, { ocr }, fetcher);

  // 먼저 와 있던 메모 (5분 안, 아직 안 쓴 것)
  const since = new Date(Date.now() - PAIR_MS).toISOString();
  const memo = (await rows(await rest(env, `expense_memo?select=id,text&claim_id=is.null&works_user_id=eq.${enc(e.userId)}` +
    `&created_at=gte.${enc(since)}&order=created_at.desc&limit=1`, {}, fetcher)))[0];
  // 그새 메모가 이 건에 바로 붙었을 수도 있음 (onText)
  c = (await getClaim(env, id, fetcher)) || c;
  if (memo && !c.memo) {
    await rest(env, `expense_memo?id=eq.${memo.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: id }) }, fetcher).then((r) => r.body?.cancel());
    c = await patchClaim(env, id, { memo: memo.text }, fetcher);
  }
  c = await settle(env, c, { ocr, noOcr, dupeFile }, fetcher);

  // 한 사진에 영수증이 여러 장: 장마다 따로 1건 (같은 사진을 증빙으로 같이 씀)
  const made: Claim[] = [c];
  for (const o of extra) {
    const r2 = await rest(env, "expense_claim", {
      method: "POST", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ works_user_id: e.userId, bot_id: e.botId, channel_id: e.channelId, status: "정보부족", ocr: o, memo: c.memo ?? null,
        pay_method: (c.memo ? parseMemo(c.memo).pay : null) || null }),   // 메모에 쓴 결제수단만 물려받고, 나머지는 영수증마다 따로 판단
    }, fetcher);
    if (!r2.ok) { console.error("extra claim", r2.status); await r2.body?.cancel(); continue; }
    const c2 = (await r2.json())[0] as Claim;
    if (fileRow) await rest(env, "expense_file", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: c2.id, ...fileRow }) }, fetcher).then((x) => x.body?.cancel());
    made.push(await settle(env, c2, { ocr: o }, fetcher));
  }

  const who = await whoFor(env, e.userId, e.channelId, fetcher);
  if (made.length > 1) {
    const content = made.every((m) => m.pay_method) ? text(groupText(made, who || "이름 미등록", false)) : groupButtons(made, who || "이름 미등록");
    await sendWorks(env, e.botId, { channelId: e.channelId }, content, fetcher);
  } else {
    const content = c.pay_method ? text(summaryText(c, who || "이름 미등록")) : payButtons(c, who || "이름 미등록");
    await sendWorks(env, e.botId, { channelId: e.channelId }, content, fetcher);
  }
  return "receipt:" + made.map((m) => m.status).join(",");
}

// ── 글이 올라옴 ─────────────────────────────────────────────────────────────
async function latestClaims(env: FileEnv, userId: string, n: number, fetcher: typeof fetch): Promise<Claim[]> {
  return await rows(await rest(env, `expense_claim?select=*&hidden=is.false&status=neq.취소&works_user_id=eq.${enc(userId)}&order=created_at.desc&limit=${n}`, {}, fetcher));
}
// 직원 경비 방은 올린 사람 구분 없이 방 전체 건 (누가 올린 건이든 방 사람이 고칠 수 있게)
async function roomClaims(env: FileEnv, channelId: string, n: number, fetcher: typeof fetch): Promise<Claim[]> {
  return await rows(await rest(env, `expense_claim?select=*&hidden=is.false&status=neq.취소&channel_id=eq.${enc(channelId)}&order=created_at.desc&limit=${n}`, {}, fetcher));
}

export async function onText(env: ExpEnv, e: { botId: string; channelId: string; userId: string; text: string }, fetcher: typeof fetch = fetch): Promise<string> {
  // "@사건관리 도우미"로 부른 글은 무엇이든 답함 (12/14 석원 "앞으로 @사건관리도우미 이렇게 한 경우는 답변해 주는 것으로 하자")
  const mentioned = MENTION.test(e.text);
  const t = e.text.replace(MENTION_G, " ").replace(/<m\b[^>]*>(.*?)<\/m>/g, "$1").replace(/[ \t]+/g, " ").trim();
  const say = (s: string) => sendWorks(env, e.botId, { channelId: e.channelId }, text(s), fetcher);
  // 직원 경비 방: 영수증 저장·취소·수정 외에는 말하지 않음 (공지·대화에 답장 안 함, 12/4 석원) — 단 도우미를 부른 글은 답함
  const cashRoom = !!e.channelId && e.channelId === await cashChannel(env, fetcher);
  const answer = async () => {
    const r = await talk(env, e.userId, t || "안녕하세요", fetcher, cashRoom ? e.channelId : "", e.channelId);
    await say(r.reply);
    return r.tag;
  };

  if (CASH_ROOM_CMD.test(t)) {
    await say("이 방을 직원 경비 방으로 정했어요. 법인 계좌에서 뽑은 현금으로 낸 법원 비용(열람복사·인지·송달료 등) 영수증을 올려 주세요. 이 방 영수증은 직원에게 이체하지 않고 세무 증빙으로만 써요.");
    return "cash-room-set";
  }
  if (/^\s*경비\s*방\s*지정\s*$/.test(t)) {
    await say("이 방을 경비 방으로 정했어요. 영수증 사진이나 PDF를 올리고, 한 줄 메모(예: 야근 식대 12000 개인카드)를 함께 보내 주세요.");
    return "room-set";
  }
  const nm = t.match(/^이름\s*[:：]?\s*([가-힣A-Za-z][가-힣A-Za-z ]{0,19})$/);
  if (nm) {
    const name = nm[1].trim();
    const kind = /변호사/.test(name) ? "변호사" : "직원";
    const r = await rest(env, "expense_people?on_conflict=works_user_id", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ works_user_id: e.userId, name: name.replace(/\s*변호사$/, ""), kind }),
    }, fetcher);
    await r.body?.cancel();
    await say(`${name} 님으로 기억할게요.`);
    return "name";
  }
  if (/^(내\s*)?내역$/.test(t)) {
    const ym = kstNow().slice(0, 7);
    const list = await rows(await rest(env, `expense_claim?select=spent_on,amount,merchant,status,pay_method&hidden=is.false&status=neq.취소` +
      `&works_user_id=eq.${enc(e.userId)}&period=eq.${ym}&order=spent_on.asc`, {}, fetcher));
    const back = list.filter((x) => !isCorp(x.pay_method) && ["승인", "제출", "정보부족"].includes(x.status)).reduce((a, x) => a + Number(x.amount || 0), 0);
    const lines = list.slice(0, 30).map((x) => `${md(x.spent_on)} ${x.merchant || ""} ${won(x.amount)} · ${x.status}`);
    const body = list.length ? `${Number(ym.slice(5))}월 내역 ${list.length}건 (환급 예정 ${won(back) === "금액 모름" ? "0원" : won(back)})\n` + lines.join("\n") : `${Number(ym.slice(5))}월에 올린 영수증이 없어요.`;
    await sendWorks(env, e.botId, { userId: e.userId }, text(body), fetcher);   // 금액은 1:1로
    return "list";
  }
  if (/^(방금\s*)?(건\s*|거\s*|것\s*)?취소(해\s*(줘|주세요|요))?[.!]?$/.test(t)) {
    const [c] = await latestClaims(env, e.userId, 1, fetcher);
    if (!c || !["접수", "정보부족", "제출"].includes(String(c.status))) { await say("취소할 수 있는 건이 없어요. 이미 확인된 건은 회계 담당께 말씀해 주세요."); return "cancel:none"; }
    await patchClaim(env, Number(c.id), { status: "취소", hidden: true }, fetcher);
    await say(`취소했어요 · ${md(c.spent_on)} ${won(c.amount)}`);
    return "cancel";
  }
  // "15200도 취소해줘" · "12월 1일 15,200원 취소" · "방금 거 전부 취소" 처럼 말로 고르는 취소
  if (CANCEL_WORD.test(t) && t.length <= 60) {
    const r = await cancelBySpeech(env, e.userId, t, fetcher);
    if (r) { await say(r.reply); return r.tag; }
  }
  // 질문·인사 등 메모가 아닌 말 → 짧게 대답 (취소 요청도 여기서 알아들으면 처리)
  if (looksLikeTalk(t) || (mentioned && !parseMemo(t).amount)) {
    if (mentioned) return await answer();
    // 직원 경비 방: 취소·금액 고치기만 알아듣고 그 밖의 대화엔 답하지 않음 (12/14 석원 "2700원이야 수정해줘"에 무응답이던 것)
    if (cashRoom && !CANCEL_WORD.test(t) && !FIX_WORD.test(t)) return "talk:quiet";
    const r = await talk(env, e.userId, t, fetcher, cashRoom ? e.channelId : "", e.channelId);
    if (cashRoom && !/^(cancel|fix|spender|swap)/.test(r.tag) && !CANCEL_WORD.test(t) && !FIX_WORD.test(t)) return "talk:quiet";
    await say(r.reply);
    return r.tag;
  }
  if (/^앞\s*건(에)?\s*(추가|붙여|합쳐)/.test(t)) {
    const [nw, old] = await latestClaims(env, e.userId, 2, fetcher);
    if (!nw || !old || !["접수", "정보부족", "제출"].includes(String(old.status))) { await say("합칠 앞 건을 찾지 못했어요."); return "merge:none"; }
    await rest(env, `expense_file?claim_id=eq.${nw.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: old.id }) }, fetcher).then((r) => r.body?.cancel());
    await patchClaim(env, Number(nw.id), { status: "취소", hidden: true, memo: `앞 건(${old.id})에 합침` }, fetcher);
    const better = ["카드전표", "현금영수증", "세금계산서", "계산서"].includes(String(nw.evidence_type)) ? nw.evidence_type : old.evidence_type;
    const o2 = await patchClaim(env, Number(old.id), { evidence_type: better, biz_no: (old as any).biz_no || (nw as any).biz_no || null }, fetcher);
    const c = await settle(env, { ...o2, warnings: (o2.warnings || []).filter((x) => x !== "3만원 초과 간이영수증") }, {}, fetcher);
    await say(`앞 건에 합쳤어요 · ${md(c.spent_on)} ${won(c.amount)} · 증빙 ${c.evidence_type || "기타"}`);
    return "merge";
  }

  // 그 밖의 글 = 메모. 방금(5분 안) 올린 사진에 붙이거나, 금액을 못 읽은 건에 금액으로 쓰거나, 다음 사진을 기다림
  const m = parseMemo(t);
  if (cashRoom && !(m.amount || m.caseNo || m.account)) return mentioned ? await answer() : "talk:quiet";   // 직원 방의 그냥 대화는 메모로도 안 붙임
  const recent = (await latestClaims(env, e.userId, 3, fetcher)).filter((c) => Date.now() - Date.parse(String(c.created_at)) < PAIR_MS * 6);
  const noMemo = recent.find((c) => !c.memo && Date.now() - Date.parse(String(c.created_at)) < PAIR_MS && ["접수", "정보부족", "제출"].includes(String(c.status)));
  const noAmt = recent.find((c) => !c.amount && c.status === "정보부족");
  if (noMemo) {
    const c0 = await patchClaim(env, Number(noMemo.id), { memo: m.text }, fetcher);
    if (c0.status === "접수") return "memo:wait-ocr";       // 사진 처리 중 → 끝나면 메모까지 반영해 답함
    const before = c0.pay_method;
    const c = await settle(env, c0, { memo: m }, fetcher);
    const sibs = (await groupOf(env, c, fetcher)).filter((g) => g.id !== c.id && ["접수", "정보부족", "제출"].includes(String(g.status)));
    const all: Claim[] = [c];
    for (const g of sibs) {
      const p0 = await patchClaim(env, Number(g.id), { memo: g.memo || m.text, ...(m.pay ? { pay_method: m.pay, reimburse: !isCorp(m.pay) } : c.pay_method && !g.pay_method ? { pay_method: c.pay_method, reimburse: !isCorp(c.pay_method) } : {}) }, fetcher);
      all.push(await settle(env, p0, {}, fetcher));
    }
    const who = (await whoFor(env, e.userId, e.channelId, fetcher)) || "이름 미등록";
    if ((!cashRoom && ((!before && c.pay_method) || (m.pay && m.pay !== before))) || mentioned) await say(all.length > 1 ? groupText(all.sort((a, b) => Number(a.id) - Number(b.id)), who, false) : summaryText(c, who));
    return "memo:attached";
  }
  if (noAmt && m.amount && /^[\d,\s원만천]+$/.test(t)) {
    const c = await settle(env, await patchClaim(env, Number(noAmt.id), { amount: m.amount }, fetcher), {}, fetcher);
    const who = (await whoFor(env, e.userId, e.channelId, fetcher)) || "이름 미등록";
    await sendWorks(env, e.botId, { channelId: e.channelId }, c.pay_method ? text(summaryText(c, who)) : payButtons(c, who), fetcher);
    return "memo:amount";
  }
  const ins = await rest(env, "expense_memo", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ works_user_id: e.userId, channel_id: e.channelId, text: m.text }),
  }, fetcher);
  await ins.body?.cancel();
  if (mentioned) { await say("메모로 받아 뒀어요. 영수증 사진을 올리면 그 건에 붙일게요."); return "memo:waiting"; }
  return "memo:waiting";
}

// ── 말로 하는 취소·짧은 대화 ────────────────────────────────────────────────
const CANCEL_WORD = /(취소|지워|삭제|빼\s*줘|빼\s*주세요)/;
const OPEN_STATUS = ["접수", "정보부족", "제출"];
const DONE_STATUS = ["승인", "이체완료"];
// 웍스는 멘션을 <m userNo="…">@사건관리 도우미</m> 로 보냄
const MENTION = /@\s*사건관리\s*도우미/;
const MENTION_G = /(<m\b[^>]*>\s*)?@\s*사건관리\s*도우미(\s*<\/m>)?/g;
// 수정·변경 요청 (직원 경비 방에서도 이 말에는 꼭 답함, 12/14 석원 "다른 말엔 응답 안 해도 수정 변경 요청에는 응답해줘")
const FIX_WORD = /(수정|고쳐|고치|바꿔|바꾸|바꿨|변경|잘못|틀렸|틀려|아니라|아니고|정정|원이야|원이에요|원입니다|원임)/;
const shortLine = (c: Claim) => `${md(c.spent_on)} ${c.merchant || ""} ${won(c.amount)}`.replace(/\s+/g, " ");

async function cancelClaims(env: FileEnv, list: Claim[], fetcher: typeof fetch) {
  for (const c of list) await patchClaim(env, Number(c.id), { status: "취소", hidden: true }, fetcher);
}

// 새로 올린 건(nw)의 영수증 파일을 원래 건(od)으로 옮기고, 원래 파일은 nw 에 남겨 nw 를 숨김(취소). 금액·상태·이체는 그대로
async function swapReceipt(env: FileEnv, nw: Claim, od: Claim, fetcher: typeof fetch): Promise<string> {
  const filesOf = async (id: unknown) => (await rows(await rest(env, `expense_file?select=id&claim_id=eq.${id}`, {}, fetcher))).map((f) => f.id);
  const oldF = await filesOf(od.id), newF = await filesOf(nw.id);
  const move = async (ids: unknown[], to: unknown) => {
    if (!ids.length) return;
    const r = await rest(env, `expense_file?id=in.(${ids.join(",")})`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: to }) }, fetcher);
    if (!r.ok) throw new Error("영수증 옮기기 실패 " + r.status);
    await r.body?.cancel();
  };
  await move(newF, od.id);
  await move(oldF, nw.id);
  const no = (nw as any).ocr || {};
  await patchClaim(env, Number(od.id), {
    spent_on: nw.spent_on || od.spent_on, ocr: (nw as any).ocr ?? (od as any).ocr, evidence_type: (nw as any).evidence_type || (od as any).evidence_type,
    memo: [od.memo, `영수증 교체(${md(kstNow().slice(0, 10))}, 같은 금액 다시 결제, 예전 영수증은 #${nw.id})`].filter(Boolean).join(" / ").slice(0, 300),
  }, fetcher);
  await patchClaim(env, Number(nw.id), { status: "취소", hidden: true, memo: `영수증 교체로 #${od.id} 에 붙임 (여기엔 취소된 예전 영수증)` }, fetcher);
  for (const [id, a] of [[od.id, `영수증 교체 ← #${nw.id}`], [nw.id, `영수증 교체 → #${od.id}`]]) {
    await rest(env, "expense_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: id, action: a }) }, fetcher).then((r) => r.body?.cancel()).catch(() => {});
  }
  const items = no.items ? ` (${String(no.items).slice(0, 30)})` : "";
  const head = `영수증을 바꿨어요 · ${od.merchant || ""}${items}\n사용일 ${md(od.spent_on)} → ${md(nw.spent_on || od.spent_on)}`;
  const before = Number(od.amount || 0), after = Number(nw.amount || 0), diff = after - before;
  if (!diff) return `${head} · ${won(before)} 그대로, ${od.status === "이체완료" ? "이체도" : "처리 상태도"} 그대로예요. 방금 올린 건은 따로 청구되지 않아요.`;
  const paid = od.status === "이체완료";
  if (!paid) {
    // 아직 이체 전: 금액만 새 영수증대로 (승인된 건이면 회계 확인 대기로 되돌림)
    await patchClaim(env, Number(od.id), { amount: after, ...(od.status === "승인" ? { status: "제출" } : {}) }, fetcher);
    return `${head}\n금액 ${won(before)} → ${won(after)}${od.status === "승인" ? " · 회계 담당이 다시 확인해요" : ""}`;
  }
  if (diff > 0) {
    // 이미 이체됨 + 더 비쌈: 차액만 새 건으로 올려 다음 이체 때 받음 (장부 합계 = 새 영수증 금액)
    await rest(env, "expense_claim", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        works_user_id: od.works_user_id, bot_id: (od as any).bot_id, channel_id: (od as any).channel_id, spent_on: nw.spent_on || od.spent_on, period: (nw.spent_on || od.spent_on || kstNow()).slice(0, 7),
        amount: diff, merchant: od.merchant, account: od.account, pay_method: od.pay_method, reimburse: true, evidence_type: (nw as any).evidence_type || (od as any).evidence_type,
        status: "제출", spender: (od as any).spender ?? null, memo: `영수증 교체 차액 (#${od.id} ${won(before)} → ${won(after)}, 영수증은 #${od.id})`, warnings: [],
      }),
    }, fetcher).then((r) => r.body?.cancel());
    return `${head}\n금액 ${won(before)} → ${won(after)} · 이미 받은 ${won(before)} 말고 차액 ${won(diff)}을 새로 청구했어요. 회계 확인 뒤 다음 이체 때 들어가요.`;
  }
  // 이미 이체됨 + 더 쌈: 차액만큼 마이너스 건(승인, adjust)을 올려 다음 이체에서 자동으로 뺌 (12/14 석원 "그렇게 해줘")
  // 회계 화면은 승인 건을 고치지 않으므로 마이너스 금액이 그대로 이체 합계·장부 합계에 반영됨 (장부 합계 = 새 영수증 금액)
  await rest(env, "expense_claim", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      works_user_id: od.works_user_id, bot_id: (od as any).bot_id, channel_id: (od as any).channel_id, spent_on: nw.spent_on || od.spent_on, period: (nw.spent_on || od.spent_on || kstNow()).slice(0, 7),
      amount: diff, adjust: true, merchant: od.merchant, account: od.account, pay_method: od.pay_method, reimburse: true, evidence_type: (nw as any).evidence_type || (od as any).evidence_type,
      status: "승인", reviewed_at: new Date().toISOString(), spender: (od as any).spender ?? null, memo: `영수증 교체 차액 (#${od.id} ${won(before)} → ${won(after)}, 다음 이체에서 뺌)`, warnings: [],
    }),
  }, fetcher).then((r) => r.body?.cancel());
  return `${head}\n새 영수증이 ${won(-diff)} 적어요 (${won(before)} → ${won(after)}). 이미 ${won(before)}을 받으셔서, 차액 ${won(-diff)}은 다음 경비 이체 때 빼고 보내요.`;
}

// 금액·날짜·'전부'로 고르기. 못 고르면 null → talk()가 이어받음
export async function cancelBySpeech(env: ExpEnv, userId: string, t: string, fetcher: typeof fetch = fetch): Promise<{ reply: string; tag: string } | null> {
  const open = (await latestClaims(env, userId, 30, fetcher)).filter((c) => OPEN_STATUS.includes(String(c.status)));
  if (!open.length) return null;   // talk()가 이미 이체된 건 목록까지 보고 답함 (12/14 "KTX 취소해줘"에 '없어요'만 하던 것)
  // 날짜·가게·"어제 올린 거" 같은 말은 talk()가 목록을 보고 판단(사용일인지 올린 날인지 Claude가 구분)
  if (/(\d{1,2})\s*(월|[\/.])\s*\d{1,2}|어제|오늘|그제|올린|올렸/.test(t)) return null;
  const am = t.replace(/(\d),(\d{3})/g, "$1$2").match(/(\d{3,})\s*원?/);
  const amount = am ? Number(am[1]) : 0;
  const all = /(모두|전부|다\s*(취소|지워|삭제)|싹)/.test(t);
  if (amount) {
    const hit = open.filter((c) => Number(c.amount) === amount);
    if (!hit.length) return { reply: `${won(amount)} 건을 찾지 못했어요.\n취소할 수 있는 건:\n` + open.slice(0, 5).map(shortLine).join("\n"), tag: "cancel:notfound" };
    const pick = all ? hit : hit.slice(0, 1);       // 같은 금액이 여럿이면 가장 최근 것 하나
    await cancelClaims(env, pick, fetcher);
    const more = !all && hit.length > 1 ? `\n(같은 금액이 ${hit.length - 1}건 더 있어요. 그것도 지우려면 한 번 더 말씀해 주세요.)` : "";
    return { reply: `취소했어요 · ${pick.map(shortLine).join(", ")}${more}`, tag: "cancel:" + pick.length };
  }
  if (all) {
    const group = (await groupOf(env, open[0], fetcher)).filter((g) => OPEN_STATUS.includes(String(g.status)));
    const pick = group.length ? group : [open[0]];
    await cancelClaims(env, pick, fetcher);
    return { reply: `방금 올린 ${pick.length}건을 취소했어요 · 합계 ${won(pick.reduce((a, c) => a + Number(c.amount || 0), 0))}`, tag: "cancel:" + pick.length };
  }
  return null;
}

export function looksLikeTalk(t: string): boolean {
  if (CANCEL_WORD.test(t)) return true;
  if (/[?？]\s*$/.test(t)) return true;
  return /(아니라|아니고|잘못|바꿔|고쳐|수정|변경|대신|이용한|사용한|쓴\s*(거|것)|썼|안녕|고마워|감사|도움말|사용법|어떻게|뭐야|뭐예요|뭔가요|되나요|되니|돼\?|가능해|할\s*수\s*있|알려\s*줘|알려\s*주세요|얼마야|얼마예요)/.test(t);
}

const TALK_SCHEMA = {
  type: "object", additionalProperties: false, required: ["reply", "cancel_ids", "spender_ids", "spender_name", "fixes", "swap"],
  properties: {
    swap: {
      type: "object", additionalProperties: false, required: ["new_id", "old_id"], description: "영수증만 바꾸기(같은 금액으로 다시 결제). 없으면 둘 다 0",
      properties: { new_id: { type: "integer" }, old_id: { type: "integer" } },
    },
    fixes: {
      type: "array", description: "고칠 건. 사용자가 바른 값을 분명히 말한 항목만 채우고, 안 바꾸는 항목은 amount 0·나머지 빈 문자열",
      items: {
        type: "object", additionalProperties: false, required: ["id", "amount", "date", "merchant", "account"],
        properties: {
          id: { type: "integer" },
          amount: { type: "integer", description: "바른 금액(원), 안 바꾸면 0" },
          date: { type: "string", description: "바른 사용일 YYYY-MM-DD, 안 바꾸면 빈 문자열" },
          merchant: { type: "string", description: "바른 가게·기관 이름, 안 바꾸면 빈 문자열" },
          account: { type: "string", enum: ["", ...ACCOUNTS], description: "바른 계정과목, 안 바꾸면 빈 문자열" },
        },
      },
    },
    cancel_ids: { type: "array", items: { type: "integer" } },
    spender_ids: { type: "array", items: { type: "integer" }, description: "실제로 쓴 사람을 바꿀 건 번호" },
    spender_name: { type: "string", description: "실제로 쓴 사람 이름(직함 빼고, 예: 이예나). 올린 사람 본인으로 되돌리면 '본인'. 바꿀 게 없으면 빈 문자열" },
  },
};
const HELP = "영수증 사진이나 PDF를 올리고 한 줄 메모(예: 야근 식대 12000 개인카드)를 보내 주세요.\n" +
  "· 지우기: '취소'(방금 건) · '15200 취소' · '12월 1일 건 취소' · '방금 거 전부 취소'\n· 이번 달 내역: '내 내역'";

export async function talk(env: ExpEnv, userId: string, t: string, fetcher: typeof fetch = fetch, roomId = "", channelId = ""): Promise<{ reply: string; tag: string }> {
  const mine = await (roomId ? roomClaims(env, roomId, 40, fetcher) : latestClaims(env, userId, 40, fetcher));
  const open = mine.filter((c) => OPEN_STATUS.includes(String(c.status)));
  // 확인·이체 끝난 건: 영수증 바꾸기만. 이 방의 다른 사람 건도 (12/14 석원이 박종덕 건 영수증을 대신 바꾸려다 도움말만 받은 것)
  const done = (await (channelId ? roomClaims(env, channelId, 60, fetcher) : Promise.resolve(mine))).filter((c) => DONE_STATUS.includes(String(c.status)));
  const ppl = new Map<string, string>();
  const uids = [...new Set([...open, ...done].map((c) => String(c.works_user_id || "")).filter(Boolean))];
  if (uids.length) for (const p of await rows(await rest(env, `expense_people?select=works_user_id,name&works_user_id=in.(${uids.map(enc).join(",")})`, {}, fetcher))) ppl.set(String(p.works_user_id), String(p.name));
  const owner = (c: Claim) => (String(c.works_user_id) === userId ? "내 건" : `${ppl.get(String(c.works_user_id)) || "다른 직원"} 건`);
  if (!env.anthropicKey) return { reply: HELP, tag: "talk:help" };
  const upDay = (c: Claim) => md(new Date(Date.parse(String(c.created_at)) + 9 * 3600e3).toISOString().slice(0, 10));
  const line = (c: Claim) => `#${c.id} ${owner(c)} · 사용일 ${md(c.spent_on)} · ${c.merchant || "가게 모름"}${(c as any).ocr?.items ? " (" + String((c as any).ocr.items).slice(0, 40) + ")" : ""} · ${won(c.amount)} · 올린 때 ${upDay(c)} ${new Date(Date.parse(String(c.created_at)) + 9 * 3600e3).toISOString().slice(11, 16)} · ${c.pay_method || "결제수단 미정"} · ${c.status}`;
  const list = open.map(line).join("\n") || "(없음)";
  const doneList = done.map(line).join("\n") || "(없음)";
  try {
    const r = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json", "anthropic-beta": "server-side-fallback-2026-07-01" },
      body: JSON.stringify({
        model: env.ocrModel || "claude-opus-5-5",
        max_tokens: 1500,
        output_config: { effort: "low", format: { type: "json_schema", schema: TALK_SCHEMA } },
        fallbacks: "default",
        system: "당신은 법무법인 정서의 네이버웍스 '경비 방' 도우미입니다. 직원이 영수증을 올려 경비를 정산합니다. " +
          "짧고 친절한 존댓말로 2~4줄 안에 답하세요. 회사 경비·영수증·세무 처리와 상관없는 부탁은 정중히 이 방에서는 경비만 도와드린다고 하세요.\n" +
          "사용자가 특정 건을 취소·삭제해 달라고 분명히 말하면, 아래 목록에서 해당하는 건의 번호를 cancel_ids 에 넣으세요. '사진 잘못 올렸어'·'방금 거'처럼 말하면 가장 최근에 올린 건(목록 맨 위, 올린 시각이 같은 건 모두)입니다. 올린 사람이 아니라 다른 사람이 쓴 경비라고 하면(예: '이건 이예나 변호사가 이용한 내역이야') 해당 건 번호를 spender_ids 에, 그 사람 이름을 spender_name 에 넣으세요. 금액·사용일·가게 이름·계정과목을 고쳐 달라며 바른 값을 말하면(예: '이거 2700원이야 수정해줘', '날짜 12월 8일이야', '이건 여비교통비로 바꿔줘'. 도우미 글 한 줄을 인용했으면 그 줄의 건) fixes 에 넣으세요. 바른 값을 말하지 않았거나 어느 건인지 모르면 넣지 말고 reply 로 짧게 되물으세요. 결제수단을 바꿔 달라면 reply 로 회계 담당이 확인한다고 안내하세요. '이건·이 사진'은 가장 최근에 올린 건들입니다. '모두·전부'면 조건에 맞는 건을 모두 넣으세요. 날짜는 '올린/올렸던'이면 올린 날, 그 밖에는 사용일 기준입니다. 어느 건인지 애매하면 넣지 말고 되물으세요. 그 밖에는 빈 배열.\n" +
          "표를 취소하고 같은 금액으로 다시 결제했다며 영수증만 바꿔 달라고 하면(예: '방금 올린 건 12월 6일 KTX 다시 산 거야, 영수증만 바꿔줘'), 새로 올린 건 번호를 swap.new_id(취소 가능한 건 목록), 바꿀 원래 건 번호를 swap.old_id(두 목록 어디서든)에 넣으세요. 원래 건은 다른 직원의 건일 수도 있습니다(회계 담당이 대신 올린 경우). 원래 건을 목록에서 못 찾으면 swap 은 0 으로 두고 어느 건인지(사용일·구간·금액) 되물으세요. 새 영수증을 아직 안 올렸으면 swap 은 0 으로 두고 새 영수증을 먼저 올린 뒤 다시 말해 달라고 하세요. 아니면 swap 은 둘 다 0.\n" +
          "이 방에서 쓸 수 있는 말:\n" + HELP + "\n결제수단은 영수증에서 자동으로 봅니다(법인카드는 새마을금고 카드뿐, 다른 카드는 개인카드, 현금영수증은 개인현금, 법원 비용처럼 법인 계좌에서 뽑은 현금으로 낸 건은 '직원 경비 방'에 올리면 법인현금 = 환급 없이 세무 증빙만). 안 보이면 버튼으로 묻고, 메모에 쓰면 메모가 우선입니다. 법인카드로 낸 건은 원래 이 방에 올릴 필요가 없습니다. 확인·이체는 회계 담당이 합니다.",
        messages: [{ role: "user", content: `오늘은 ${md(kstNow().slice(0, 10))}입니다.\n내가 올린 취소 가능한 건:\n${list}\n\n이 방에서 이미 확인·이체된 건(영수증 바꾸기만 가능, 다른 직원 건 포함):\n${doneList}\n\n내 말: ${t}` }],
      }),
    });
    if (!r.ok) { console.error("talk http", r.status, (await r.text()).slice(0, 200)); return { reply: HELP, tag: "talk:help" }; }
    const j = await r.json();
    if (j?.stop_reason === "refusal" || j?.stop_reason === "max_tokens") return { reply: HELP, tag: "talk:help" };
    const out = JSON.parse((j?.content || []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join(""));
    const ids = new Set((Array.isArray(out?.cancel_ids) ? out.cancel_ids : []).map(Number));
    const pick = open.filter((c) => ids.has(Number(c.id)));      // 목록에 없는 번호는 무시
    if (pick.length) {
      await cancelClaims(env, pick, fetcher);
      return { reply: `취소했어요 · ${pick.map(shortLine).join(", ")}`, tag: "cancel:" + pick.length };
    }
    // 영수증만 바꾸기 (12/14 석원: 이미 이체된 KTX 표를 취소하고 같은 값으로 다시 결제 → 영수증만 변경)
    const nw = open.find((c) => Number(c.id) === Number(out?.swap?.new_id));
    const od = [...open, ...done].find((c) => Number(c.id) === Number(out?.swap?.old_id));
    if (nw && od && nw.id !== od.id) {
      if (!nw.amount) return { reply: "새 영수증 금액을 못 읽었어요. 금액을 숫자로 먼저 보내 주세요.", tag: "swap:noamount" };
      return { reply: await swapReceipt(env, nw, od, fetcher), tag: Number(nw.amount) === Number(od.amount || 0) ? "swap" : "swap:diff" };
    }
    const fixes = (Array.isArray(out?.fixes) ? out.fixes : []).map((x: any) => {
      const c = open.find((o) => Number(o.id) === Number(x?.id));
      if (!c) return null;
      const patch: Record<string, unknown> = {};
      const amt = Math.round(Number(x?.amount));
      if (Number.isFinite(amt) && amt > 0 && amt < 100_000_000 && amt !== Number(c.amount)) patch.amount = amt;
      const d = String(x?.date || "");
      if (/^20\d\d-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d)) && d !== c.spent_on) { patch.spent_on = d; patch.period = d.slice(0, 7); }
      const mer = String(x?.merchant || "").trim().slice(0, 60);
      if (mer && mer !== c.merchant) patch.merchant = mer;
      const acc = String(x?.account || "");
      if ((ACCOUNTS as readonly string[]).includes(acc) && acc !== c.account) patch.account = acc;
      return Object.keys(patch).length ? { c, patch } : null;
    }).filter(Boolean) as { c: Claim; patch: Record<string, any> }[];
    if (fixes.length) {
      const lines: string[] = [];
      let fixed: Claim | null = null;
      for (const { c, patch } of fixes) {
        fixed = await settle(env, await patchClaim(env, Number(c.id), patch, fetcher), {}, fetcher);
        const ch: string[] = [];
        if (patch.amount) ch.push(`${won(c.amount)} → ${won(patch.amount)}`);
        if (patch.spent_on) ch.push(`날짜 ${md(c.spent_on)} → ${md(patch.spent_on)}`);
        if (patch.merchant) ch.push(`${c.merchant || "상호 모름"} → ${patch.merchant}`);
        if (patch.account) ch.push(`${c.account || "계정 없음"} → ${patch.account}`);
        await rest(env, "expense_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ claim_id: c.id, action: `수정 ${ch.join(", ")} (웍스)`.slice(0, 200) }) }, fetcher).then((r) => r.body?.cancel()).catch(() => {});
        lines.push(`${md(c.spent_on)} ${c.merchant || ""} ${patch.amount ? "" : won(c.amount)} ${ch.join(" · ")}`.replace(/\s+/g, " ").trim());
      }
      const g = fixed ? (await groupOf(env, fixed, fetcher)).filter((c) => c.status !== "취소") : [];
      const amtChanged = fixes.some((x) => x.patch.amount);
      const sum = amtChanged && g.length > 1 ? `\n영수증 ${g.length}장 합계 ${won(g.reduce((a, c) => a + Number(c.amount || 0), 0))}` : "";
      return { reply: `고쳤어요 · ${lines.join("\n")}${sum}`, tag: "fix:" + fixes.length };
    }
    const sIds = new Set((Array.isArray(out?.spender_ids) ? out.spender_ids : []).map(Number));
    const sName = String(out?.spender_name || "").replace(/\s*(변호사|사무장|실장|과장|대리|주임|님)$/g, "").trim().slice(0, 20);
    const sPick = open.filter((c) => sIds.has(Number(c.id)));
    if (sPick.length && sName) {
      const back = sName === "본인";
      for (const c of sPick) await patchClaim(env, Number(c.id), { spender: back ? null : sName }, fetcher);
      const total = won(sPick.reduce((a, c) => a + Number(c.amount || 0), 0));
      return { reply: back ? `올린 분 경비로 되돌렸어요 · ${sPick.length}건 ${total}` : `${sName} 님 경비로 바꿨어요 · ${sPick.length}건 ${total}\n${sPick.map(shortLine).join("\n")}\n환급은 ${sName} 님 앞으로 잡혀요.`, tag: "spender:" + sPick.length };
    }
    const reply = String(out?.reply || "").trim().slice(0, 600);
    return { reply: reply || HELP, tag: "talk" };
  } catch (err) {
    console.error("talk", String(err).slice(0, 200));
    return { reply: HELP, tag: "talk:help" };
  }
}

// ── 결제수단 버튼 ───────────────────────────────────────────────────────────
export function parsePayPostback(data: unknown): { id: number; pay: string } | null {
  if (typeof data !== "string" || !data.startsWith("gb|pay|")) return null;
  const [, , id, pay] = data.split("|");
  if (!/^\d+$/.test(id || "") || !(PAYS as readonly string[]).includes(pay)) return null;
  return { id: Number(id), pay };
}

export async function onPay(env: ExpEnv, e: { botId: string; channelId: string; userId: string; id: number; pay: string }, fetcher: typeof fetch = fetch): Promise<string> {
  const c = await getClaim(env, e.id, fetcher);
  if (!c) return "pay:none";
  if (c.works_user_id !== e.userId) return "pay:not-owner";     // 다른 사람 건 버튼은 무시
  if (!["접수", "정보부족", "제출"].includes(String(c.status))) return "pay:locked";
  const group = (await groupOf(env, c, fetcher)).filter((g) => ["접수", "정보부족", "제출"].includes(String(g.status)));
  const done: Claim[] = [];
  for (const g of group.length ? group : [c]) {
    done.push(await settle(env, await patchClaim(env, Number(g.id), { pay_method: e.pay, reimburse: !isCorp(e.pay) }, fetcher), {}, fetcher));
  }
  const who = (await whoFor(env, e.userId, e.channelId, fetcher)) || "이름 미등록";
  const msg = done.length > 1 ? groupText(done, who, false) : summaryText(done[0], who).replace(/^접수했어요/, "접수 완료");
  await sendWorks(env, e.botId, { channelId: e.channelId }, text(msg), fetcher);
  return "pay:" + done.map((d) => d.status).join(",");
}

// ── 입구: 경비 방의 모든 신호 ───────────────────────────────────────────────
export async function handleExpenseEvent(env: ExpEnv, ev: any, botId: string, fetcher: typeof fetch = fetch): Promise<string> {
  const channelId = String(ev?.source?.channelId || "");
  const userId = String(ev?.source?.userId || "");
  const content = ev?.content || {};
  if (!botId) return "no-bot";
  if (ev?.type === "join" || ev?.type === "joined") {
    if (channelId && channelId === await cashChannel(env, fetcher)) return "join:quiet";   // 직원 경비 방은 안내 없이 (12/4 석원)
    await sendWorks(env, botId, { channelId }, text(
      "경비 도우미예요. 영수증 사진이나 PDF를 올리고 한 줄 메모를 보내 주세요.\n예) 야근 식대 12000 개인카드 · 택시 15000 개인카드\n" +
      "· 이번 달 내 내역은 '내 내역'\n· 잘못 올렸으면 '취소' 또는 '15200 취소'\n· 궁금한 건 그냥 물어보세요"), fetcher);
    return "join";
  }
  if (ev?.type !== "message" || !userId) return "skip";
  const pb = parsePayPostback(content.postback ?? ev?.data);
  if (pb) return await onPay(env, { botId, channelId, userId, ...pb }, fetcher);
  if ((content.type === "image" || content.type === "file") && content.fileId) {
    return await onReceipt(env, { botId, channelId, userId, fileId: String(content.fileId), fileName: content.fileName || undefined }, fetcher);
  }
  if (content.type === "text" && content.text) return await onText(env, { botId, channelId, userId, text: String(content.text) }, fetcher);
  return "skip";
}
