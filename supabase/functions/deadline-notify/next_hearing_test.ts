import { assertEquals } from "jsr:@std/assert@1";
import { nextHearingLines, witnessNames, withNext } from "./next_hearing.ts";

const H = (d: string, tm: string, c: string, r = "") => ({ lp_set: "기일", lp_appoint_date: d, lp_appoint_time: tm, lp_contents: c, lp_remark: r });

Deno.test("가장 빠른 앞으로의 기일 한 줄 (변경 기일·지난 시각은 건너뜀)", () => {
  const evs = [H("2027-02-11", "10:30", "공판기일(412호법정 10:30)"), H("2027-01-05", "10:00", "공판기일(412호법정 10:00)", "기일변경"), H("2027-01-20", "10:00", "공판기일(319호 법정 10:00)")];
  assertEquals(nextHearingLines(evs, [], new Set(), "2026-12-23", "11:00"), ["📅 다음 기일  공판기일 2027.1.20(수) 10:00 · 319호 법정"]);
  assertEquals(nextHearingLines([H("2026-12-23", "10:00", "공판기일(1호 10:00)"), H("2026-12-23", "14:00", "선고기일(1호 14:00)")], [], new Set(), "2026-12-23", "11:00"), ["📅 다음 기일  선고기일 2026.12.23(수) 14:00 · 1호"]);
});

Deno.test("불출석 기일은 건너뜀", () => {
  const evs = [H("2027-01-14", "11:00", "공판기일(412호법정 11:00)"), H("2027-04-15", "14:00", "선고기일(412호법정 14:00)")];
  assertEquals(nextHearingLines(evs, [], new Set(["2027-01-14"]), "2026-12-23", "11:00"), ["📅 다음 기일  선고기일 2027.4.15(목) 14:00 · 412호법정"]);
});

Deno.test("대법원 기일 정보에 증인이 있으면 증인신문기일로 크게", () => {
  const log = "2027.01.14 공판기일(412호법정 11:00)\n2027.01.14 - - 증인 홍OO\n2027.01.14 - - 증인 김OO\n";
  assertEquals([...witnessNames(log).get("2027-01-14")!], ["홍OO", "김OO"]);
  assertEquals(nextHearingLines([H("2027-01-14", "11:00", "공판기일(412호법정 11:00)")], [log], new Set(), "2026-12-23", "11:00"),
    ["🚨 다음 기일  ‼️증인신문기일‼️ 2027.1.14(목) 11:00 · 412호법정", "      증인 홍OO, 김OO"]);
});

Deno.test("재판 기일이 없으면 조사 일정, 그것도 없으면 없음", () => {
  const inv = [{ kind: "조사", ev_date: "2026-12-31", ev_time: "10:30", summary: "대전서부서 대질조사", state: "예정", msg_at: "2026-12-22" }, { kind: "기일", ev_date: "2026-12-25", summary: "항고 마감일" }];
  assertEquals(nextHearingLines([], [], new Set(), "2026-12-23", "11:00", inv), ["📅 다음 조사  2026.12.31(목) 10:30 · 대전서부서 대질조사"]);
  assertEquals(nextHearingLines([], [], new Set(), "2026-12-23", "11:00", []), ["📅 다음 기일  없음"]);
  assertEquals(withNext("📋 a", ["📅 다음 기일  없음"]), "📋 a\n\n📅 다음 기일  없음");
});
