// ============================================================================
//  deadline-notify — 기한 웍스 알림 (사무실 PC notify.py 기한 알림을 대신, 2026-11-20 석원 "슈파베이스로 일원화")
//
//  계산은 사건 화면과 같은 파일(case-view/deadlines.ts, inv_deadlines.ts)을 쓴다 → 화면과 알림이 항상 같다.
//  무엇을·언제 보낼지는 plan.ts.
//
//  부르는 법 (예약 작업과 같은 열쇠 x-cron-secret = lw_settings.cron_secret):
//    { "dryRun": true }                       → 보낼 내용만 돌려준다(발송·기록 없음). 기본값
//    { "dryRun": true, "today": "2026-11-17" } → 그날 기준으로 계산
//    { "dryRun": false }                      → 실제 발송 + sent 표 기록 (lw_settings.dl_notify_send = 'on'일 때만)
//
//  배포: verify_jwt=false. 시크릿: WORKS_CLIENT_ID, WORKS_CLIENT_SECRET, WORKS_SERVICE_ACCOUNT, WORKS_PRIVATE_KEY (봇 함수와 같음)
// ============================================================================
import { computeDeadlines, courtStage, NOT_APPELLANT, type Deadline, type OtherCase } from "../case-view/deadlines.ts";
import { computeInvDeadlines } from "../case-view/inv_deadlines.ts";
import { worksToken, type AuthEnv } from "../meet-sync/works_auth.ts";
import { nextHearingLines, withNext } from "./next_hearing.ts";
import { APPEAL_KINDS, card, isTeamCase, pendingLines, pick, prosTrackLines, roomMessage, deadlineLines, unregisteredCheck, waiveFor, type SentRow, type Waive } from "./plan.ts";

export type Env = AuthEnv & { sbUrl: string; sbKey: string; bots?: string[] };
const API = "https://www.worksapis.com/v1.0";
const nz = (v: unknown) => (v == null ? "" : String(v).trim());
const enc = encodeURIComponent;
// 방 제목 맨 앞 [종결]·(종결/병합) 같은 표시
export const isClosedTitle = (t: unknown) => /^\s*[\[(]\s*종결/.test(String(t ?? ""));
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const kstHM = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

async function rest(env: Env, path: string, init: RequestInit = {}, fetcher: typeof fetch = fetch): Promise<any> {
  const r = await fetcher(env.sbUrl + "/rest/v1/" + path, {
    ...init,
    headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(path.split("?")[0] + " " + r.status + " " + t.slice(0, 160));
  return t ? JSON.parse(t) : null;
}
async function restAll(env: Env, path: string, fetcher: typeof fetch): Promise<any[]> {
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const b = await rest(env, path + "&limit=1000&offset=" + off, {}, fetcher) || [];
    out.push(...b);
    if (b.length < 1000) return out;
  }
}
const inList = (xs: (string | number)[]) => "(" + xs.map((x) => typeof x === "number" ? x : '"' + String(x).replace(/"/g, "") + '"').join(",") + ")";

export type Item = { room: string; code: string; head: string; kind: string; due: string; send: boolean; why: string; lines?: string[] };
export type Plan = { today: string; rooms: { channel: string; text: string; cards: any[] }[]; items: Item[]; noRoom: { code: string; client: string; charge: string; kind: string; due: string; why: string }[]; all: AllItem[]; toConfirm: { l_code: string; kind: string; due: string; works_user_id: string; channel_id: string }[] };
// 관리 화면용: 계산된 기한 전부(보내든 안 보내든, 방이 있든 없든)
export type AllItem = { lNum: number; lCode: string; code: string; client: string; charge: string; room: string | null; kind: string; due: string; st: string; dlWhy: string; send: boolean; why: string; muted: boolean };

// 관리 화면에서 끈 알림 (deadline_mute, 2026-11-25 석원 "사건을 조회해서 알람을 끄거나")
//   kind = '' 이면 그 사건 전체, 아니면 그 기한(종류·만료일) 하나
export type Mute = { l_code: string; kind: string; due: string | null };
export function isMuted(mutes: Mute[], code: string, kind: string, due: string): boolean {
  return mutes.some((m) => m.l_code === code && (!m.kind || (m.kind === kind && (!m.due || m.due.slice(0, 10) === due))));
}

export async function buildPlan(env: Env, today: string, fetcher: typeof fetch = fetch, nowHM = kstHM()): Promise<Plan> {
  // 1) 기한이 생길 수 있는 사건: 최근 선고·기록접수통지가 있는 사건 (7일 + 50일 경과 + 여유)
  const since = addDays(today, -90);
  const trig = await restAll(env, `lw_process_events?select=l_num&lp_appoint_date=gte.${since}&or=(lp_contents.like.*선고*,lp_contents.like.*소송기록접수통지*)`, fetcher);
  const trigNums = [...new Set(trig.map((x) => Number(x.l_num)).filter(Boolean))];

  // 2) 방 목록(종결 방 제외)과 사건 정보
  // 방 제목이 [종결]로 바뀌어도 status가 '대상'으로 남는 방이 있다 → 제목으로도 뺀다 (석원 2026-12-16, 김종근 [종결] 방 항고 알림)
  const allRooms = await restAll(env, `works_room_case?select=channel_id,l_num,case_no,is_primary,status,room_title&status=eq.대상&order=is_primary.desc,updated_at.desc`, fetcher);
  const closedNums = new Set(allRooms.filter((r) => isClosedTitle(r.room_title)).map((r) => Number(r.l_num)).filter(Boolean));
  const rooms = allRooms.filter((r) => !isClosedTitle(r.room_title));
  const roomNums = [...new Set(rooms.map((r) => Number(r.l_num)).filter((n) => n && Number.isFinite(n)))];
  const nums = [...new Set([...trigNums, ...roomNums])];
  const cases: any[] = [];
  for (let i = 0; i < nums.length; i += 150) {
    cases.push(...await rest(env, `case_all?select=l_num,l_code,l_client,l_kind,charge_lawyer,client_position,state&l_num=in.${inList(nums.slice(i, i + 150))}`, {}, fetcher) || []);
  }
  const caseBy = new Map(cases.map((c) => [Number(c.l_num), c]));
  const roomsOf = new Map<number, any[]>();
  for (const r of rooms) if (r.l_num) (roomsOf.get(Number(r.l_num)) || roomsOf.set(Number(r.l_num), []).get(Number(r.l_num))!).push(r);

  // 3) 재판 단계 대상 사건: 형사·진행·서고은 팀(또는 담당 칸이 비었는데 우리 방이 있는 사건)
  // [종결] 방에만 연결된 사건은 '방 없는 기한'으로도 보내지 않는다
  const courtCases = trigNums.map((n) => caseBy.get(n)).filter((c) => c && /형사/.test(nz(c.l_kind)) && nz(c.state) !== "종결" &&
    !(closedNums.has(Number(c.l_num)) && !roomsOf.has(Number(c.l_num))) &&
    (isTeamCase(c.charge_lawyer) || (!nz(c.charge_lawyer) && roomsOf.has(Number(c.l_num)))));
  // 같은 방에 함께 연결된 다른 사건(병합 판단용)도 진행내역을 읽는다
  const otherNums = new Map<number, number[]>();
  for (const c of courtCases) {
    const chans = new Set((roomsOf.get(Number(c.l_num)) || []).map((r) => r.channel_id));
    const os = [...new Set(rooms.filter((r) => chans.has(r.channel_id) && r.l_num && Number(r.l_num) !== Number(c.l_num) && Number(r.l_num) > 0).map((r) => Number(r.l_num)))];
    if (os.length) otherNums.set(Number(c.l_num), os);
  }
  const evNums = [...new Set([...courtCases.map((c) => Number(c.l_num)), ...[...otherNums.values()].flat()])];
  const evBy = new Map<number, any[]>();
  for (let i = 0; i < evNums.length; i += 25) {
    const rows = await restAll(env, `lw_process_events?select=lp_num,l_num,lp_set,lp_appoint_date,lp_contents,lp_remark,delivered_date&l_num=in.${inList(evNums.slice(i, i + 25))}&order=lp_appoint_date.asc,lp_num.asc`, fetcher);
    for (const e of rows) (evBy.get(Number(e.l_num)) || evBy.set(Number(e.l_num), []).get(Number(e.l_num))!).push(e);
  }

  // 4) 사람 확정 기록, 지난 발송기록(주기 판단, 사무실 PC 기록 포함)
  const confirms = await restAll(env, `deadline_confirm?select=l_code,kind,due,action,created_at&undone_at=is.null&order=created_at.asc`, fetcher);
  const cfKey = (code: string, kind: string, due: string) => code + "|" + kind + "|" + due;
  const cf = new Map<string, { action: string }>();
  for (const r of confirms) {
    const k = cfKey(nz(r.l_code), nz(r.kind), nz(r.due).slice(0, 10));
    if (cf.get(k)?.action !== "제출함") cf.set(k, { action: nz(r.action) });
  }
  const sent: SentRow[] = (await restAll(env, `sent?select=body,sent_at&sent_at=gte.${addDays(today, -120)}`, fetcher)).map((r) => ({ body: nz(r.body), sent_at: nz(r.sent_at) }));

  const mutes: Mute[] = (await restAll(env, `deadline_mute?select=l_code,kind,due&undone_at=is.null`, fetcher).catch(() => [])).map((m) => ({ l_code: nz(m.l_code), kind: nz(m.kind), due: m.due ? nz(m.due) : null }));

  // 변호사가 방에 "우리는 항소 안 함"이라고 한 기록 (works-bot-callback no_appeal.ts, 2026-12-01 석원)
  const waives: Waive[] = (await restAll(env, `appeal_waive?select=channel_id,works_user_id,said_at&said_at=gte.${addDays(today, -60)}`, fetcher).catch(() => []))
    .map((w) => ({ channel_id: nz(w.channel_id), works_user_id: nz(w.works_user_id), said_at: nz(w.said_at) }));

  const plan: Plan = { today, rooms: [], items: [], noRoom: [], all: [], toConfirm: [] };
  const perRoom = new Map<string, { code: string; client: string; charge: string; lines: string[]; cards: any[] }>();
  const add = (c: any, room: any | null, dls: Deadline[], codeShown: string) => {
    for (const dl of dls) {
      const code = nz(c.l_code);
      const muted = isMuted(mutes, code, dl.kind, dl.d);
      // 우리는 상소 안 함(방 글 또는 [상소 안 함] 확정) → 상소 기한은 더 알리지 않고 검사 상소 여부만 알린다
      const conf = cf.get(cfKey(code, dl.kind, dl.d));
      const chans = (roomsOf.get(Number(c.l_num)) || []).map((r: any) => nz(r.channel_id));
      const wv = APPEAL_KINDS.has(dl.kind) && dl.d && dl.st !== "done" && dl.st !== "expected" && !conf ? waiveFor(waives, chans, dl.d) : undefined;
      if (wv) plan.toConfirm.push({ l_code: code, kind: dl.kind, due: dl.d, works_user_id: wv.works_user_id, channel_id: wv.channel_id });
      const noAppeal = APPEAL_KINDS.has(dl.kind) && dl.d && dl.st !== "done" && (!!wv || conf?.action === "상소 안 함");
      if (noAppeal) {
        plan.all.push({ lNum: Number(c.l_num), lCode: code, code: codeShown, client: nz(c.l_client), charge: nz(c.charge_lawyer), room: room ? room.channel_id : null, kind: dl.kind, due: dl.d, st: nz(dl.st), dlWhy: nz(dl.why), send: false, why: wv ? "변호사 방 글: 상소 안 함" : "[상소 안 함] 확인", muted });
        const lines = room ? prosTrackLines(codeShown, dl.kind, dl.d, today, evBy.get(Number(c.l_num)) || [], sent) : [];
        if (lines.length) {
          const g = perRoom.get(room.channel_id) || perRoom.set(room.channel_id, { code: codeShown, client: nz(c.l_client), charge: nz(c.charge_lawyer), lines: [], cards: [] }).get(room.channel_id)!;
          g.lines.push(...lines);
        }
        continue;
      }
      const p0 = pick(dl, code, today, sent, conf);
      const p = muted && p0.send ? { send: false, why: "알림 끔" } : p0;
      plan.all.push({ lNum: Number(c.l_num), lCode: code, code: codeShown, client: nz(c.l_client), charge: nz(c.charge_lawyer), room: room ? room.channel_id : null, kind: dl.kind, due: dl.d, st: nz(dl.st), dlWhy: nz(dl.why), send: p.send, why: p.why, muted });
      if (!room) {
        if (p.send) plan.noRoom.push({ code: codeShown, client: nz(c.l_client), charge: nz(c.charge_lawyer), kind: dl.kind, due: dl.d, why: dl.why });
        continue;
      }
      const it: Item = { room: room.channel_id, code: codeShown, head: nz(c.l_client), kind: dl.kind, due: dl.d, send: p.send, why: p.why };
      plan.items.push(it);
      if (!p.send) continue;
      const g = perRoom.get(room.channel_id) || perRoom.set(room.channel_id, { code: codeShown, client: nz(c.l_client), charge: nz(c.charge_lawyer), lines: [], cards: [] }).get(room.channel_id)!;
      if (!dl.d) { it.lines = pendingLines(dl, today); g.lines.push(...it.lines); continue; }
      it.lines = deadlineLines(dl, today, cf.get(cfKey(code, dl.kind, dl.d)));
      g.lines.push(...it.lines);
      if (g.cards.length < 10) g.cards.push(card(code, dl.kind, dl.d));
    }
  };

  for (const c of courtCases) {
    const ln = Number(c.l_num);
    const others: OtherCase[] = (otherNums.get(ln) || []).map((n) => ({ code: nz(caseBy.get(n)?.l_code), evs: evBy.get(n) || [] }));
    const dls = computeDeadlines(nz(c.l_code), evBy.get(ln) || [], today, others, nz(c.client_position));
    const rs = roomsOf.get(ln) || [];
    // 사건 화면처럼 방마다 사건 하나: 이 사건이 주 사건인 방을 먼저, 없으면 첫 방
    add(c, rs.find((r) => r.is_primary) || rs[0] || null, dls, nz(c.l_code));
  }

  // 4-2) 윗심급 사건이 로웨어에 없으면 방에 "로웨어 등록 필요" (2026-12-30 석원)
  //  같은 방에 윗심급 사건이 붙어 있거나, 로웨어에 같은 의뢰인의 윗심급 사건(최근 접수)이 있으면 보내지 않는다(방 연결 문제는 따로)
  const upperCases = await restAll(env, `case_all?select=l_client,l_code,accept_date&accept_date=gte.${addDays(today, -150)}&or=(l_code.like.*노*,l_code.like.*도*)`, fetcher).catch(() => []);
  for (const c of courtCases) {
    const ln = Number(c.l_num);
    const stage = courtStage(nz(c.l_code));
    if ((stage !== 1 && stage !== 2) || NOT_APPELLANT.has(nz(c.client_position))) continue;
    const rs = roomsOf.get(ln) || [];
    const room = rs.find((r) => r.is_primary) || rs[0];
    if (!room) continue;
    const inRoom = rooms.some((r) => r.channel_id === room.channel_id && r.l_num && courtStage(nz(caseBy.get(Number(r.l_num))?.l_code || r.case_no)) > stage);
    if (inRoom) continue;
    const client = nz(c.l_client).replace(/\s/g, "");
    const ups = client ? upperCases.filter((u: any) => nz(u.l_client).replace(/\s/g, "") === client && courtStage(nz(u.l_code)) > stage).map((u: any) => nz(u.accept_date)) : [];
    const u = unregisteredCheck(nz(c.l_code), stage, evBy.get(ln) || [], today, sent, ups);
    if (!u) continue;
    plan.items.push({ room: room.channel_id, code: nz(c.l_code), head: nz(c.l_client), kind: stage === 1 ? "항소심 미등록" : "상고심 미등록", due: "", send: u.send, why: u.why, lines: u.lines });
    if (!u.send) continue;
    const g = perRoom.get(room.channel_id) || perRoom.set(room.channel_id, { code: nz(c.l_code), client: nz(c.l_client), charge: nz(c.charge_lawyer), lines: [], cards: [] }).get(room.channel_id)!;
    g.lines.push(...u.lines);
  }

  // 5) 수사 단계 기한: 방 대화에서 뽑은 처분·통지 줄(room_event)로 방마다 계산 (사건 화면 applyInvDeadlines와 같음)
  const evRows = await restAll(env, `room_event?select=channel_id,l_num,kind,ev_date,summary,state,source,filed&hidden=eq.false&order=ev_date.asc`, fetcher);
  // 사건 화면(roomEvents)처럼 '이 방' 줄 + '이 사건(l_num)' 줄을 함께 본다. 대화 가져오기 줄은 방 없이 사건 번호로만 남는다
  const seen = new Set<string>();
  for (const r of rooms) {
    if (seen.has(r.channel_id)) continue;
    seen.add(r.channel_id);
    const c = caseBy.get(Number(r.l_num));
    if (!c || nz(c.state) === "종결" || (nz(c.charge_lawyer) && !isTeamCase(c.charge_lawyer))) continue;
    const nums = new Set(rooms.filter((x) => x.channel_id === r.channel_id && x.l_num).map((x) => Number(x.l_num)));
    const mine = evRows.filter((e) => e.channel_id === r.channel_id || nums.has(Number(e.l_num)));
    if (!mine.length) continue;
    const dls = computeInvDeadlines(mine, nz(r.room_title), today).map(({ strip: _s, ...d }) => d as Deadline);
    if (!dls.length) continue;
    const shown = nz(r.case_no) && !/^수사-/.test(nz(c.l_code)) ? nz(c.l_code) : (nz(r.room_title).match(/\d{4}\s*형제\s*\d+|\d{4}-\d+/)?.[0] || nz(c.l_code));
    add(c, r, dls, shown);
  }

  // 6) 알림 맨 아래 다음 기일 한 줄 (2026-12-23 석원): 방에 연결된 사건 전부의 가장 빠른 기일, 없으면 조사 일정, 없으면 "없음"
  const next = await nextByRoom(env, [...perRoom.keys()], rooms, today, nowHM, fetcher).catch(() => new Map<string, string[]>());
  for (const [channel, g] of perRoom) plan.rooms.push({ channel, text: withNext(roomMessage(g.code, g.client, g.charge, g.lines), next.get(channel) || ["📅 다음 기일  없음"]), cards: g.cards });
  return plan;
}

async function nextByRoom(env: Env, channels: string[], rooms: any[], today: string, nowHM: string, fetcher: typeof fetch): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!channels.length) return out;
  const numsOf = new Map<string, number[]>();
  for (const ch of channels) numsOf.set(ch, [...new Set(rooms.filter((r) => r.channel_id === ch && r.l_num).map((r) => Number(r.l_num)).filter((n) => Number.isFinite(n)))]);
  const all = [...new Set([...numsOf.values()].flat())];
  const court = all.filter((n) => n > 0);
  const evs: any[] = [], logs: any[] = [], abs: any[] = [];
  for (let i = 0; i < court.length; i += 50) {
    const part = inList(court.slice(i, i + 50));
    evs.push(...await restAll(env, `lw_process_events?select=l_num,lp_set,lp_appoint_date,lp_appoint_time,lp_contents,lp_remark&lp_set=eq.기일&lp_appoint_date=gte.${today}&l_num=in.${part}`, fetcher));
    logs.push(...await restAll(env, `lw_case_detail?select=l_num,scourt_appoint_log&l_num=in.${part}`, fetcher).catch(() => []));
    abs.push(...await restAll(env, `hearing_attend?select=l_num,hdate&attend=eq.false&hdate=gte.${today}&l_num=in.${part}`, fetcher).catch(() => []));
  }
  const inv = await restAll(env, `room_event?select=channel_id,l_num,kind,ev_date,ev_time,summary,state,msg_at&hidden=eq.false&kind=eq.조사&ev_date=gte.${today}`, fetcher).catch(() => []);
  for (const ch of channels) {
    const ns = new Set(numsOf.get(ch) || []);
    out.set(ch, nextHearingLines(
      evs.filter((e) => ns.has(Number(e.l_num))),
      logs.filter((l) => ns.has(Number(l.l_num))).map((l) => nz(l.scourt_appoint_log)),
      new Set(abs.filter((a) => ns.has(Number(a.l_num))).map((a) => nz(a.hdate).slice(0, 10))),
      today, nowHM,
      inv.filter((e: any) => e.channel_id === ch || ns.has(Number(e.l_num))),
    ));
  }
  return out;
}

// ── 로웨어 형사 자동 갱신이 멈췄는지 (2026-12-29 석원 "둘 다 고치기") ──
//  나의사건 갱신(ⓐ 표시 줄)과 송달 변경(lw_process_event_changes)이 직전 평일 0시(KST)부터 하나도 없으면 멈춘 것으로 본다.
//  2026-12-24 17시 뒤로 갱신이 없어 소송기록접수통지 도달일이 안 들어온 것이 계기.
export function prevWeekday(today: string): string {
  let d = addDays(today, -1);
  while ([0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay())) d = addDays(d, -1);
  return d;
}
export async function feedStale(env: Env, today: string, fetcher: typeof fetch = fetch): Promise<{ stale: boolean; last: string; since: string }> {
  const since = prevWeekday(today);
  // 형사 사건번호(고단·고합·고정·노·도 등)만 본다. 민사 직원 수동 갱신(ⓐ)이 섞이면 형사 멈춤을 못 알아본다
  const crim = enc("(l_code.like.*고*,l_code.like.*노*,l_code.like.*도*,l_code.like.*초*)");
  const crimNew = enc("(new_row->>l_code.like.*고*,new_row->>l_code.like.*노*,new_row->>l_code.like.*도*,new_row->>l_code.like.*초*)");
  const a = await rest(env, `lw_process_event_changes?select=changed_at&or=${crimNew}&order=changed_at.desc&limit=1`, {}, fetcher).catch(() => []);
  const b = await rest(env, `lw_process_events?select=first_seen_at&lp_regdatetime=like.${enc("*ⓐ*")}&or=${crim}&order=first_seen_at.desc&limit=1`, {}, fetcher).catch(() => []);
  const ts = [nz(a?.[0]?.changed_at), nz(b?.[0]?.first_seen_at)].filter(Boolean).map((t) => Date.parse(t.replace(" ", "T"))).filter(Number.isFinite);
  if (!ts.length) return { stale: false, last: "", since };
  const lastMs = Math.max(...ts);
  const last = new Date(lastMs + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  return { stale: lastMs < Date.parse(since + "T00:00:00+09:00"), last, since };
}
export const staleText = (last: string) =>
  "⚠️ 로웨어 형사 나의사건 자동 갱신이 멈춘 것 같습니다\n마지막 갱신 " + last + " (KST)\n송달 도달일이 안 들어오면 이유서 기한 알림이 나가지 않습니다. 로웨어에서 형사 나의사건 갱신을 한 번 돌려 주세요.";

async function fingerprint(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function sendRoom(env: Env, token: string, channel: string, content: unknown, fetcher: typeof fetch): Promise<string> {
  let last = "";
  for (const bot of env.bots || ["12905890", "13580302"]) {
    const r = await fetcher(`${API}/bots/${bot}/channels/${channel}/messages`, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ content }),
    });
    if (r.ok) return bot;
    last = r.status + " " + (await r.text()).slice(0, 120);
  }
  throw new Error(last);
}

async function sendUser(env: Env, token: string, userId: string, content: unknown, fetcher: typeof fetch): Promise<string> {
  let last = "";
  for (const bot of env.bots || ["12905890", "13580302"]) {
    const r = await fetcher(`${API}/bots/${bot}/users/${userId}/messages`, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ content }),
    });
    if (r.ok) return bot;
    last = r.status + " " + (await r.text()).slice(0, 120);
  }
  throw new Error(last);
}

export async function handle(req: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const set = await rest(env, "lw_settings?select=key,value&key=in.(cron_secret,dl_notify_send)", {}, fetcher).catch(() => []) || [];
  const val = (k: string) => nz(set.find((x: any) => x.key === k)?.value);
  if (!val("cron_secret") || req.headers.get("x-cron-secret") !== val("cron_secret")) return json({ error: "forbidden" }, 403);
  const b = await req.json().catch(() => ({}));
  const today = /^\d{4}-\d{2}-\d{2}$/.test(nz(b?.today)) ? nz(b.today) : kstToday();
  const plan = await buildPlan(env, today, fetcher);
  const fs = await feedStale(env, today, fetcher).catch(() => ({ stale: false, last: "", since: "" }));
  if (b?.dryRun !== false) return json({ dryRun: true, feed: fs, ...plan });
  if (val("dl_notify_send") !== "on") return json({ error: "발송 스위치(lw_settings.dl_notify_send)가 꺼져 있습니다", ...plan }, 409);
  if (b?.today) return json({ error: "실제 발송은 오늘 기준으로만" }, 400);

  const token = await worksToken(env, "bot", fetcher);
  const result: any[] = [];
  for (const r of plan.rooms) {
    const fp = await fingerprint(r.channel + "|" + r.text);
    const dup = await rest(env, `sent?select=id&fingerprint=eq.${fp}&limit=1`, {}, fetcher).catch(() => []);
    if (dup?.length) { result.push({ channel: r.channel, skip: "같은 내용 이미 보냄" }); continue; }
    try {
      const bot = await sendRoom(env, token, r.channel, { type: "text", text: r.text }, fetcher);
      // 확정 버튼 카드는 보내지 않는다 (2026-11-24 석원 "버튼기능 삭제"): 웍스 카드는 눌러도 반응을 보여 줄 수 없어서.
      //   기한 확정은 사건 화면 기한 탭 [수정]에서 한다.
      await rest(env, "sent", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ fingerprint: fp, channel_id: r.channel, l_code: null, sent_at: new Date().toISOString(), body: r.text, sent_by: "supabase:" + bot }) }, fetcher);
      result.push({ channel: r.channel, ok: true });
    } catch (e) {
      result.push({ channel: r.channel, error: String((e as Error)?.message || e) });
    }
  }
  // 로웨어 갱신이 멈췄으면 관리자(admin_user)에게 하루 한 번 개인 메시지
  let feedAlert: any = null;
  if (fs.stale) {
    const text = staleText(fs.last);
    const admins = await rest(env, `admin_user?select=works_user_id,name`, {}, fetcher).catch(() => []) || [];
    feedAlert = [];
    for (const a of admins) {
      const uid = nz(a.works_user_id);
      if (!uid) continue;
      const fp = await fingerprint("admin|" + uid + "|" + today + "|" + text);
      const dup = await rest(env, `sent?select=id&fingerprint=eq.${fp}&limit=1`, {}, fetcher).catch(() => []);
      if (dup?.length) { feedAlert.push({ to: nz(a.name), skip: "오늘 이미 보냄" }); continue; }
      try {
        const bot = await sendUser(env, token, uid, { type: "text", text }, fetcher);
        await rest(env, "sent", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ fingerprint: fp, channel_id: "user:" + uid, l_code: null, sent_at: new Date().toISOString(), body: text, sent_by: "supabase:" + bot }) }, fetcher);
        feedAlert.push({ to: nz(a.name), ok: true });
      } catch (e) {
        feedAlert.push({ to: nz(a.name), error: String((e as Error)?.message || e) });
      }
    }
  }
  // 방 글로 알아본 "상소 안 함"을 사람 확정 기록으로도 남겨 사건 화면 기한 탭에 회색 [상소 안 함]으로 보이게
  for (const t of plan.toConfirm) {
    const r = await fetcher(env.sbUrl + "/rest/v1/deadline_confirm", { method: "POST", headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ l_code: t.l_code, kind: t.kind, due: t.due, action: "상소 안 함", works_user_id: t.works_user_id, channel_id: t.channel_id }) }).catch(() => null);
    await r?.body?.cancel();
  }
  return json({ dryRun: false, today, sent: result, noRoom: plan.noRoom, confirmed: plan.toConfirm.length, feed: fs, feedAlert });
}
