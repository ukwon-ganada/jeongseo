import { assertEquals } from "jsr:@std/assert";
import { pendingPick, pendingLines, pick } from "./plan.ts";
import { prevWeekday } from "./handler.ts";
import type { Deadline } from "../case-view/deadlines.ts";

const dl: Deadline = { t: "항소이유서 마감", d: "", kind: "항소이유서", st: "expected", why: "기록접수통지 발송 12.22 · 아직 도달 전", sentOn: "2026-12-22" };

Deno.test("통지 발송 뒤 3일째부터 도달 미확인 알림, 3일마다 (2026-12-29)", () => {
  assertEquals(pendingPick(dl, "2026노1", "2026-12-24", [])!.send, false);
  assertEquals(pick(dl, "2026노1", "2026-12-29", []).send, true);
  const body = "📋 2026노1\n" + pendingLines(dl, "2026-12-29").join("\n");
  const sent = [{ body, sent_at: "2026-12-29T02:00:00Z" }];
  assertEquals(pick(dl, "2026노1", "2026-12-30", sent).send, false);
  assertEquals(pick(dl, "2026노1", "2027-01-01", sent).send, true);
  assertEquals(pick(dl, "2026노1", "2027-01-20", []).send, false); // 발송 21일 넘음
  assertEquals(pick({ ...dl, kind: "항소" }, "2026노1", "2026-12-29", []).send, false); // 선고 예정은 해당 없음
});

Deno.test("직전 평일", () => {
  assertEquals(prevWeekday("2026-12-29"), "2026-12-28");
  assertEquals(prevWeekday("2026-12-28"), "2026-12-25");
});

import { computeDeadlines } from "../case-view/deadlines.ts";
Deno.test("항소심 국선만 송달됨 → 국선 수령일로 이유서 기한 (2026-12-29)", () => {
  const evs = [
    { lp_num: 1, lp_set: "접수", lp_appoint_date: "2026-12-18", lp_contents: "사건접수" },
    { lp_num: 2, lp_set: "송달", lp_appoint_date: "2026-12-22", lp_contents: "피고인1 변호인  한OO 소송기록접수통지서/항소이유서 발송", lp_remark: "2026.12.24 송달됨", delivered_date: "2026-12-24" },
    { lp_num: 3, lp_set: "송달", lp_appoint_date: "2026-12-22", lp_contents: "피고인1  신OO 소송기록접수통지서/항소이유서 발송" },
    { lp_num: 4, lp_set: "송달", lp_appoint_date: "2026-12-22", lp_contents: "검사  공소청장 소송기록접수통지서 발송", delivered_date: "2026-12-22" },
  ];
  const d = computeDeadlines("2026노1", evs, "2026-12-29").find((x) => x.kind === "항소이유서")!;
  assertEquals(d.d, "2027-01-13");
  assertEquals(d.who, "국선 등 변호인");
});
