// ============================================================================
//  기한 웍스 알림 — 무엇을, 언제, 어떻게 보낼지 (순수 함수, 시험 가능)
//
//  2026-11-20 석원: "기한계산기 두 벌 문제는 해결해야 한다. 슈파베이스 쪽으로 몰아 일원화하자"
//  → 사건 화면과 같은 계산(case-view/deadlines.ts, inv_deadlines.ts)으로 알림을 보낸다.
//     사무실 PC notify.py의 알림 규칙을 그대로 옮겼다.
//
//  대상: 서고은 변호사 팀 사건만(석원 2026-11-20). 정필성 변호사 팀은 빼고, 팀 이름이 하나라도 있어야 한다.
//  주기(석원 2026-11-19 선택): 마감일이 처음 계산된 날 1회, D-7 무렵 1회(D-7~D-4 중 아직 안 보냈으면), D-3부터 마감일까지 매일. 마감 지나면 안 보냄(2026-12-09).
//        50일 넘게 지난 기한은 보내지 않는다(이미 아는 일이라 매일 울리면 알림 전체 신뢰가 떨어짐).
//  사람 확정(R17): [제출함] → 더 안 보냄. [상소 안 함][종결·사임] → 마감 전날 한 번만 더.
//  종류: 항소·상고(선고 7일), 항소이유서·상고이유서(기록접수통지 20일), 수사 단계(항고·재정신청·재항고·즉시항고·이의신청·정식재판청구, 석원 2026-11-20 "함께 보내기")
// ============================================================================
import type { Deadline } from "../case-view/deadlines.ts";

export const TEAM = ["서고은", "이예나", "양선화", "강현구", "박종덕"];
export const FORMER = ["우숭민"]; // 퇴직: 송달 판별엔 넣고 '담당' 표시엔 뺀다
export const DAILY_FROM = 3;
export const WINDOW = 7;
export const OVERDUE_LIMIT = 50;

// 알림 본문에 쓰는 이름. 이유서 두 종류는 사무실 PC와 같은 글자라 지난 발송기록(sent)으로 주기가 이어진다.
export const LABEL: Record<string, string> = {
  항소: "항소장", 상고: "상고장", 항소이유서: "항소이유서", 상고이유서: "상고이유서",
  항고: "항고장", 재항고: "재항고장", 재정신청: "재정신청서", 즉시항고: "즉시항고장", 이의신청: "이의신청서", 정식재판청구: "정식재판청구서",
};
const WK = "일월화수목금토";
const nz = (v: unknown) => (v == null ? "" : String(v).trim());
export const days = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const wk = (d: string) => WK[new Date(d + "T00:00:00Z").getUTCDay()];

export function isTeamCase(charge: unknown): boolean {
  const c = nz(charge);
  return TEAM.some((n) => c.includes(n));
}

export function lawyersLine(charge: unknown): string {
  const got = nz(charge).replace(/√|\[|\]/g, "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const keep = got.filter((n) => !FORMER.includes(n));
  return (keep.length ? keep : got).map((n) => /변호사$/.test(n) ? n : n + "변호사").join(", ");
}

// 이 기한(사건·종류·만료일)을 언제 이미 알렸는지 — 발송기록 본문으로 찾는다(사무실 PC _announced와 같은 방식)
export function announcedKey(code: string, kind: string, due: string) {
  return { code, line: (LABEL[kind] || kind) + " 제출기한  " + due };
}
export type SentRow = { body: string; sent_at: string };
export function announced(rows: SentRow[], code: string, kind: string, due: string, since?: string): boolean {
  const k = announcedKey(code, kind, due);
  return rows.some((r) => r.body.includes(k.code) && r.body.includes(k.line) && (!since || r.sent_at.slice(0, 10) >= since));
}

export type Confirm = { action: string };
export type Pick = { send: boolean; why: string };

// 오늘 이 기한을 보낼지
// ── 소송기록접수통지가 발송됐는데 도달일이 며칠째 안 들어온 경우 (2026-12-29 석원 "둘 다 고치기") ──
//  항소심 사건 2건(2026-12-29): 로웨어 형사 갱신이 멈춰 도달일이 안 들어오자 기한 알림이 '도달 전'으로 조용히 멈췄다.
//  불변기한이라, 발송 뒤 PENDING_FROM일이 지나도 도달일이 없으면 방에 "도달일 확인 필요"를 PENDING_EVERY일마다 보낸다(발송 뒤 PENDING_UNTIL일까지).
export const PENDING_FROM = 3;
export const PENDING_EVERY = 3;
export const PENDING_UNTIL = 21;
export const pendingHead = (kind: string, sentOn: string) => "🟠 " + (LABEL[kind] || kind) + " · 소송기록접수통지 발송 " + sentOn + " · 도달일 미확인";
export function pendingPick(dl: Deadline, code: string, today: string, sent: SentRow[]): Pick | null {
  if (dl.d || dl.st !== "expected" || !dl.sentOn || !/이유서/.test(dl.kind)) return null;
  const n = days(dl.sentOn, today);
  if (n < PENDING_FROM) return { send: false, why: "도달 전(발송 " + n + "일째)" };
  if (n > PENDING_UNTIL) return { send: false, why: "도달 전(발송 " + n + "일째, 알림 기간 지남)" };
  const head = pendingHead(dl.kind, dl.sentOn);
  const recent = sent.some((r) => r.body.includes(code) && r.body.includes(head) && r.sent_at.slice(0, 10) > addDays(today, -PENDING_EVERY));
  if (recent) return { send: false, why: "도달일 미확인 · " + PENDING_EVERY + "일마다" };
  return { send: true, why: "도달일 미확인(발송 " + n + "일째)" };
}
export function pendingLines(dl: Deadline, today: string): string[] {
  const n = days(dl.sentOn || today, today);
  return [pendingHead(dl.kind, dl.sentOn || ""), "    발송 " + n + "일째 도달 기록이 없습니다 · 나의사건에서 도달일을 확인해 주세요(도달일부터 20일)"];
}

export function pick(dl: Deadline, code: string, today: string, sent: SentRow[], confirm?: Confirm): Pick {
  const pp = confirm ? null : pendingPick(dl, code, today, sent);
  if (pp) return pp;
  if (!dl.d) return { send: false, why: "도달 전" };
  if (dl.st === "expected") return { send: false, why: "선고 전" };
  if (dl.st === "done") return { send: false, why: dl.hold || "제출 " + (dl.doneOn || "") };
  const dday = days(today, dl.d);
  if (confirm) {
    if (confirm.action === "제출함") return { send: false, why: "[제출함] 확인" };
    if (dday !== 1) return { send: false, why: "[" + confirm.action + "] 확인 · 전날만 다시" };
    return { send: true, why: "[" + confirm.action + "] 확인 · 마감 전날" };
  }
  // 상소장(선고 7일)·수사 단계 서류는 마감이 지나면 확정·종결이라 지난 뒤 다시 울릴 일이 없다.
  // 마감이 지나면 모든 기한 알림을 멈춘다 (석원 2026-12-09 "멈춰줘 기간 지나면", 박큰별 2026노101087 경과 알림이 계기)
  //  예전엔 이유서만 경과 뒤 50일까지 매일 알렸다(연장 신청 등 할 일, 2025마7481)
  if (dday < 0) return { send: false, why: "마감 지남" };
  if (-dday > OVERDUE_LIMIT) return { send: false, why: OVERDUE_LIMIT + "일 넘게 지남" };
  if (dday > DAILY_FROM) {
    const first = !announced(sent, code, dl.kind, dl.d);
    const week = dday <= WINDOW && !announced(sent, code, dl.kind, dl.d, addDays(dl.d, -WINDOW));
    if (!first && !week) return { send: false, why: "쉬는 날(첫날·7일 전·3일 전부터 매일)" };
    return { send: true, why: first ? "처음 계산됨" : "7일 전" };
  }
  return { send: true, why: dday >= 0 ? "3일 이내" : "경과" };
}

export function deadlineLines(dl: Deadline, today: string, confirm?: Confirm): string[] {
  const dday = days(today, dl.d);
  const when = dday > 0 ? "D-" + dday : dday === 0 ? "오늘 마감" : -dday + "일 경과";
  const warn = !!dl.warn;
  const out = [(warn ? "🟡 " : "🔴 ") + (LABEL[dl.kind] || dl.kind) + " 제출기한  " + dl.d + "(" + wk(dl.d) + ")  · " + when, "    " + dl.why];
  if (dl.warn) out.push("    ⚠️ " + dl.warn);
  if (confirm) out.push("    ※ [" + confirm.action + "]로 확인된 기한입니다 — 마감 전날 한 번 더 알립니다");
  return out;
}

export function card(code: string, kind: string, due: string) {
  // 버튼 글자는 사무실 PC 카드와 같다(웍스 콜백·사건 화면이 이 세 가지로 기록·표시)
  const acts: [string, string][] = [["제출함", "f"], ["상소 안 함", "n"], ["종결·사임", "c"]];
  return {
    title: (code + " " + (LABEL[kind] || kind)).slice(0, 40),
    text: "마감 " + due.slice(5) + "(" + wk(due) + ")",
    actions: acts.map(([label, a]) => ({ type: "postback", label, data: `dl|${a}|${code}|${kind}|${due}` })),
  };
}

export function roomMessage(code: string, client: string, charge: string, lines: string[]): string {
  const head = "📋 " + (code || "사건관리 알림") + (client ? " · " + client : "");
  const lw = lawyersLine(charge);
  return [head, ...(lw ? ["담당 " + lw] : []), "", ...lines].join("\n").trimEnd();
}

// ── 우리는 상소 안 함 → 검사 상소 여부만 확인 (2026-12-01 석원, 박태은 2026고합100248) ──
//  변호사가 방에 "우리는 항소 안 함"이라고 분명히 말했거나(appeal_waive) [상소 안 함]으로 확정한 항소·상고 기한은
//  더 알리지 않는다(마감 전날 다시 알림도 없음). 대신 검사 상소장이 들어오면 한 번, 마감 뒤 3일까지 없으면 한 번 알린다.
export type Waive = { channel_id: string; works_user_id: string; said_at: string };
export const APPEAL_KINDS = new Set(["항소", "상고"]);
export const NO_PROS_AFTER = 3; // 마감 뒤 며칠까지 검사 상소장이 안 보이면 "없음"으로 알림 (로웨어 반영이 늦을 수 있어서)

// 선고 뒤(마감 10일 전부터) 마감일까지 그 방에서 한 말만 이 기한에 쓴다
export function waiveFor(waives: Waive[], channels: string[], due: string): Waive | undefined {
  const from = addDays(due, -10);
  return waives.filter((w) => channels.includes(w.channel_id))
    .map((w) => ({ w, d: new Date(Date.parse(w.said_at) + 9 * 3600e3).toISOString().slice(0, 10) }))
    .filter((x) => x.d >= from && x.d <= due)
    .sort((a, b) => a.d.localeCompare(b.d))[0]?.w;
}

export function prosAppeal(evs: any[], kind: string, due: string): any | undefined {
  const re = new RegExp(kind + "장\\s*제출");
  const from = addDays(due, -8);
  return (evs || []).find((e) => /^\s*검사/.test(String(e.lp_contents || "")) && re.test(String(e.lp_contents || "")) && String(e.lp_appoint_date || "").slice(0, 10) >= from);
}

// 검사 상소 확인 줄: 들어왔으면 "검사 항소장 제출", 마감 3일 뒤까지 없으면 "검사 항소 기록 없음". 각각 한 번만
export function prosTrackLines(code: string, kind: string, due: string, today: string, evs: any[], sent: SentRow[]): string[] {
  const p = prosAppeal(evs, kind, due);
  const md = (d: string) => Number(d.slice(5, 7)) + "." + Number(d.slice(8, 10));
  if (p) {
    const head = "⚖️ 검사 " + kind + "장 제출  " + String(p.lp_appoint_date).slice(0, 10);
    if (sent.some((r) => r.body.includes(code) && r.body.includes("⚖️ 검사 " + kind + "장 제출"))) return [];
    return [head + "(" + wk(String(p.lp_appoint_date).slice(0, 10)) + ")", "    우리는 " + kind + "하지 않음 · " + kind + " 마감 " + md(due)];
  }
  if (today < addDays(due, NO_PROS_AFTER)) return [];
  const head = "⚖️ 검사 " + kind + " 기록 없음";
  if (sent.some((r) => r.body.includes(code) && r.body.includes(head))) return [];
  return [head + "  (" + kind + " 마감 " + md(due) + " 지남)", "    나의사건에 검사 " + kind + "장이 아직 보이지 않습니다"];
}

// ── 윗심급 사건이 로웨어에 없을 때 (2026-12-30 석원 "로웨어 입력하라는 경고, 반영해줘") ──
//  기한 알림은 로웨어 사건·진행내역으로만 계산한다. 항소심 사건이 로웨어에 등록되지 않으면 소송기록접수통지가 와도
//  이유서 기한을 계산할 사건이 없어 알림이 조용히 빠진다(우리 법인 대신 피고인 본인에게만 통지가 간 사건).
//  → 아랫심급 기록에 "항소기록송부/상고기록송부"가 찍혔거나, 우리 쪽·검사 상소장 제출 뒤 UNREG_WAIT일이 지났는데
//    같은 방에 윗심급 사건이 없고 로웨어에도 같은 의뢰인의 윗심급 사건이 없으면, 방에 "로웨어 등록 필요"를 UNREG_EVERY일마다 보낸다.
//    시작점에서 UNREG_UNTIL일이 지나면 멈춘다.
export const UNREG_WAIT = 14;
export const UNREG_EVERY = 3;
export const UNREG_UNTIL = 30;
export const unregTag = "사건 로웨어 미등록";
export type Unreg = { send: boolean; why: string; lines: string[] };
const mdd = (d: string) => Number(d.slice(5, 7)) + "." + Number(d.slice(8, 10));
// upperAccepts: 로웨어에 있는 같은 의뢰인 윗심급 사건들의 접수일. 이 심급 선고 뒤 접수된 게 있으면 등록된 것으로 본다
export function unregisteredCheck(code: string, stage: number, evs: any[], today: string, sent: SentRow[], upperAccepts: string[] = []): Unreg | null {
  if (stage !== 1 && stage !== 2) return null;
  const upper = stage === 1 ? "항소심" : "상고심";
  const what = stage === 1 ? "항소" : "상고";
  const list = (evs || []).map((e) => ({ d: nz(e.lp_appoint_date).slice(0, 10), c: nz(e.lp_contents), set: nz(e.lp_set), r: nz(e.lp_remark) }))
    .filter((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.d)).sort((a, b) => a.d.localeCompare(b.d));
  // 마지막 선고 뒤의 일만 본다(지난 심급의 상소는 이미 끝난 일)
  const verdict = [...list].reverse().find((e) => (e.set === "접수" && /종국\s*:\s*선고/.test(e.c)) || (e.set === "기일" && /선고/.test(e.c) && /선고/.test(e.r) && !/연기|변경|취소|추정/.test(e.r)));
  if (!verdict) return null;
  if (upperAccepts.some((d) => nz(d).slice(0, 10) >= verdict.d)) return null;
  const after = list.filter((e) => e.d >= verdict.d);
  if (after.some((e) => /(상소|항소|상고)\s*(포기|취하)/.test(e.c))) return null;
  const sendLine = after.find((e) => new RegExp(what + "기록송부").test(e.c));
  const appeal = after.find((e) => new RegExp(what + "장").test(e.c) && /제출/.test(e.c));
  let from = "", head = "";
  if (sendLine) { from = sendLine.d; head = "🟠 " + upper + " " + unregTag + " · " + what + "기록송부 " + mdd(from); }
  else if (appeal && days(appeal.d, today) >= UNREG_WAIT) { from = addDays(appeal.d, UNREG_WAIT); head = "🟠 " + upper + " " + unregTag + " · " + what + "장 제출 " + mdd(appeal.d) + " 뒤 " + upper + " 사건 없음"; }
  else return null;
  const n = days(from, today);
  if (n < 1) return { send: false, why: upper + " 미등록(" + what + "기록송부 당일)", lines: [] };
  if (n > UNREG_UNTIL) return { send: false, why: upper + " 미등록(알림 기간 지남)", lines: [] };
  const lines = [head, "    로웨어에 " + upper + " 사건을 등록해야 이유서 기한(기록접수통지 도달 + 20일)을 알려 드릴 수 있습니다"];
  const recent = sent.some((r) => r.body.includes(code) && r.body.includes(upper + " " + unregTag) && r.sent_at.slice(0, 10) > addDays(today, -UNREG_EVERY));
  if (recent) return { send: false, why: upper + " 미등록 · " + UNREG_EVERY + "일마다", lines };
  return { send: true, why: upper + " 미등록", lines };
}
