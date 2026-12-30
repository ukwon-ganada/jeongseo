import { assertEquals } from "jsr:@std/assert@1";
import { unregisteredCheck } from "./plan.ts";

const ev = (d: string, set: string, c: string, r = "") => ({ lp_appoint_date: d, lp_set: set, lp_contents: c, lp_remark: r });
const base = [
  ev("2026-11-30", "기일", "선고기일(제1호 법정 14:00)", "판결선고"),
  ev("2026-12-03", "서면", "피고인1 변호인  법OOOOOO 항소장 제출"),
  ev("2026-12-17", "송달", "법원  인천지법 항소기록송부 발송"),
];

Deno.test("항소기록송부 뒤 항소심 사건이 없으면 다음 날부터 3일마다 경고 (2026-12-30)", () => {
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2026-12-17", [])?.send, false);
  const u = unregisteredCheck("2026고단1", 1, base, "2026-12-18", [])!;
  assertEquals(u.send, true);
  assertEquals(u.lines[0], "🟠 항소심 사건 로웨어 미등록 · 항소기록송부 12.17");
  const sent = [{ body: "2026고단1 ... " + u.lines[0], sent_at: "2026-12-18T09:00:00Z" }];
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2026-12-19", sent)?.send, false);
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2026-12-21", sent)?.send, true);
  // 30일 지나면 멈춤
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2027-01-20", [])?.send, false);
});

Deno.test("로웨어에 선고 뒤 접수된 같은 의뢰인 항소심 사건이 있으면 안 보냄", () => {
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2026-12-18", [], ["2026-12-16"]), null);
  // 선고 전 접수된 다른 항소심은 이 사건과 무관
  assertEquals(unregisteredCheck("2026고단1", 1, base, "2026-12-18", [], ["2026-05-08"])?.send, true);
});

Deno.test("기록송부 줄이 없으면 상소장 제출 14일 뒤부터, 취하·포기면 안 보냄", () => {
  const noSend = base.slice(0, 2);
  assertEquals(unregisteredCheck("2026고단1", 1, noSend, "2026-12-16", []), null);
  const u = unregisteredCheck("2026고단1", 1, noSend, "2026-12-18", [])!;
  assertEquals([u.send, u.lines[0]], [true, "🟠 항소심 사건 로웨어 미등록 · 항소장 제출 12.3 뒤 항소심 사건 없음"]);
  assertEquals(unregisteredCheck("2026고단1", 1, [...noSend, ev("2026-12-05", "서면", "피고인  조OO 항소취하서 제출")], "2026-12-18", []), null);
  // 선고 전 상소장은 무관, 선고 없으면 안 봄
  assertEquals(unregisteredCheck("2026고단1", 1, [base[1]], "2026-12-18", []), null);
});

Deno.test("2심은 상고기록송부 → 상고심 미등록", () => {
  const ev2 = [ev("2026-12-01", "접수", "피고인 김OO 종국 : 선고"), ev("2026-12-12", "송달", "법원  대법원 상고기록송부 발송")];
  assertEquals(unregisteredCheck("2026노1", 2, ev2, "2026-12-14", [])?.lines[0], "🟠 상고심 사건 로웨어 미등록 · 상고기록송부 12.12");
  assertEquals(unregisteredCheck("2026도1", 3, ev2, "2026-12-14", []), null);
});
