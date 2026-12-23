// ============================================================================
//  알림 맨 아래 "다음 기일" 한 줄 (2026-12-23 석원)
//   "사건관리 도우미 알림 밑에 다음 기일 정보를 항상 함께 올려줘 (예: 증인신문기일 2027.1.1 0000)"
//   "공판기일 중 증인신문기일은 중요하니 이것도 잘 보여야 해"
//   "(수사 단계) 만약 조사일정이 있으면 넣어줘"
//
//  재판 단계: 로웨어 진행내역 기일 줄(lp_set 기일) 중 오늘 이후 가장 빠른 것
//    - 변경·연기·취소된 기일, 우리가 불출석으로 표시한 기일(hearing_attend)은 건너뛴다
//    - 오늘 기일은 시각이 지났으면 건너뛴다
//    - 대법원 기일 정보(scourt_appoint_log)에 그날 "증인 ○○○"이 있으면 증인신문기일로 크게(웍스 글은 굵게·색이 안 돼 이모지로)
//  수사 단계(재판 기일이 없을 때): 방 글에서 뽑은 조사 일정(room_event 조사, 예정)
//  둘 다 없으면 "📅 다음 기일  없음"
//  웍스 글 모양 시안: https://claude.ai/artifact/2ujtHgsyFm6ejjoWqfUKNB
// ============================================================================
const nz = (v: unknown) => (v == null ? "" : String(v).trim());
const WK = "일월화수목금토";

export type HearingEv = { l_num?: number; lp_set?: string; lp_appoint_date?: string; lp_appoint_time?: string; lp_contents?: string; lp_remark?: string };
export type InvEv = { kind?: string; ev_date?: string; ev_time?: string; summary?: string; state?: string; msg_at?: string };

// 사건 화면 hearing_attend.ts와 같은 낱말
const MOVED = /변론재개|선고연기|재판연기|기일변경|기일연기|연기|추정|취소/;
const HELD = /(변론종결|속행)\s*\(\s*추정\s*\)/;
const moved = (t: string) => MOVED.test(t) && !(HELD.test(t) && !/변론재개|선고연기|기일변경|연기\(/.test(t));

// "2027.1.14(목)"
export function dot(d: string): string {
  const [y, m, dd] = d.split("-").map(Number);
  return `${y}.${m}.${dd}(${WK[new Date(d + "T00:00:00Z").getUTCDay()]})`;
}

// 대법원 기일 정보에서 날짜별 증인 이름: "2027.01.14 - - 증인 홍길동"
export function witnessNames(log: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of nz(log).matchAll(/(\d{4})\.(\d{2})\.(\d{2})\s+-\s*-\s*증인\s+([^\n\r]+)/g)) {
    const d = `${m[1]}-${m[2]}-${m[3]}`;
    const name = m[4].trim().split(/\s{2,}|\t/)[0];
    const a = out.get(d) || out.set(d, []).get(d)!;
    if (name && !a.includes(name)) a.push(name);
  }
  return out;
}

// "공판기일(319호 법정 10:00)" → 종류 "공판기일", 장소 "319호 법정"
function split(contents: string, time: string): { kind: string; place: string } {
  const c = nz(contents);
  const kind = (c.match(/^[^(]+/)?.[0] || "기일").trim();
  const inner = (c.match(/\(([^)]*)\)/)?.[1] || "").replace(time, "").replace(/\d{1,2}:\d{2}/, "").trim();
  return { kind, place: inner };
}

export function nextHearingLines(
  evs: HearingEv[], logs: string[], absent: Set<string>, today: string, nowHM: string, inv: InvEv[] = [],
): string[] {
  const wit = new Map<string, string[]>();
  for (const l of logs) for (const [d, ns] of witnessNames(l)) wit.set(d, [...new Set([...(wit.get(d) || []), ...ns])]);

  const cands = evs
    .filter((e) => nz(e.lp_set) === "기일")
    .map((e) => ({ d: nz(e.lp_appoint_date).slice(0, 10), tm: (nz(e.lp_appoint_time).match(/\d{1,2}:\d{2}/) || [""])[0], c: nz(e.lp_contents), r: nz(e.lp_remark) }))
    .filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h.d) && h.d >= today && !(h.d === today && h.tm && h.tm <= nowHM))
    .filter((h) => !moved(h.c + " " + h.r) && !absent.has(h.d))
    .sort((a, b) => (a.d + a.tm).localeCompare(b.d + b.tm));
  const h = cands[0];
  if (h) {
    const { kind, place } = split(h.c, h.tm);
    const when = dot(h.d) + (h.tm ? " " + h.tm : "") + (place ? " · " + place : "");
    const names = wit.get(h.d);
    if (names?.length && /공판/.test(kind)) {
      return ["🚨 다음 기일  ‼️증인신문기일‼️ " + when, "      증인 " + names.join(", ")];
    }
    return ["📅 다음 기일  " + kind + " " + when];
  }

  // 수사 단계: 조사 일정 (같은 날 여러 줄이면 나중에 말한 것)
  const inq = inv
    .filter((e) => nz(e.kind) === "조사" && nz(e.state) !== "완료" && /^\d{4}-\d{2}-\d{2}/.test(nz(e.ev_date)))
    .map((e) => ({ d: nz(e.ev_date).slice(0, 10), tm: (nz(e.ev_time).match(/\d{1,2}:\d{2}/) || [""])[0], s: nz(e.summary), at: nz(e.msg_at) }))
    .filter((e) => e.d >= today && !(e.d === today && e.tm && e.tm <= nowHM) && !/취소|연기/.test(e.s))
    .sort((a, b) => a.d.localeCompare(b.d) || b.at.localeCompare(a.at));
  const q = inq[0];
  if (q) return ["📅 다음 조사  " + dot(q.d) + (q.tm ? " " + q.tm : "") + (q.s ? " · " + q.s : "")];

  return ["📅 다음 기일  없음"];
}

// 기존 알림 본문 끝에 붙이기(구분 빈 줄 하나)
export function withNext(text: string, next: string[]): string {
  return next.length ? text + "\n\n" + next.join("\n") : text;
}
