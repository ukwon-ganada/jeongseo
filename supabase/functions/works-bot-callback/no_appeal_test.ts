import { assertEquals } from "jsr:@std/assert";
import { looksLikeNoAppeal } from "./no_appeal.ts";

Deno.test("항소 안 함 글 고르기 (박태은 2026고합100248)", () => {
  assertEquals(looksLikeNoAppeal("우리는 항소 안 하고요. 검사가 항소할 거예요. 그것만 확인해 주세요."), true);
  assertEquals(looksLikeNoAppeal("의뢰인과 상의했는데 항소하지 않기로 했습니다"), true);
  assertEquals(looksLikeNoAppeal("상고 포기합니다"), true);
  assertEquals(looksLikeNoAppeal("12/7일 항소 마감일 입니다"), false);
  assertEquals(looksLikeNoAppeal("메모) 판결문 만듦"), false);
});
