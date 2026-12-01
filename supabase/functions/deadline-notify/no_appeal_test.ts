import { assertEquals } from "jsr:@std/assert";
import { prosTrackLines, waiveFor } from "./plan.ts";

Deno.test("우리는 항소 안 함 → 검사 항소만 확인 (박태은 2026고합100248, 2026-12-01 석원)", () => {
  const w = [{ channel_id: "A", works_user_id: "u", said_at: "2026-11-30T07:39:00Z" }];
  assertEquals(!!waiveFor(w, ["A"], "2026-12-07"), true);
  assertEquals(!!waiveFor(w, ["B"], "2026-12-07"), false); // 다른 방
  assertEquals(!!waiveFor(w, ["A"], "2027-01-20"), false); // 다음 선고의 기한에는 안 씀
  // 검사 항소장 전: 아무것도 안 보냄
  assertEquals(prosTrackLines("2026고합100248", "항소", "2026-12-07", "2026-12-02", [], []), []);
  // 검사 항소장 들어옴 → 한 번
  const evs = [{ lp_appoint_date: "2026-12-04", lp_contents: "검사  인천지방공소청 항소장 제출" }];
  const l = prosTrackLines("2026고합100248", "항소", "2026-12-07", "2026-12-05", evs, []);
  assertEquals(l[0], "⚖️ 검사 항소장 제출  2026-12-04(금)");
  assertEquals(prosTrackLines("2026고합100248", "항소", "2026-12-07", "2026-12-06", evs, [{ body: "📋 2026고합100248 · 박태은\n\n" + l.join("\n"), sent_at: "2026-12-05" }]), []);
  // 마감 3일 뒤까지 없으면 한 번
  assertEquals(prosTrackLines("2026고합100248", "항소", "2026-12-07", "2026-12-09", [], []), []);
  assertEquals(prosTrackLines("2026고합100248", "항소", "2026-12-07", "2026-12-10", [], [])[0], "⚖️ 검사 항소 기록 없음  (항소 마감 12.7 지남)");
});
