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
