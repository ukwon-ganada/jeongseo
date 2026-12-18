import { assertEquals } from "jsr:@std/assert@1";
import { inheritFrom } from "./handler.ts";

Deno.test("같은 심급 다른 사건은 사건정보를 이어받지 않음 (김태율 2026노3700·2026노337)", () => {
  const codes = new Map([[3140, "2026노337"], [3139, "2026노3700"]]);
  assertEquals(inheritFrom("2026노3700", [3140], codes), []);
  assertEquals(inheritFrom("2026노337", [3139], codes), []);
});
Deno.test("수사 사건·아랫심급 사건에서는 이어받음", () => {
  const codes = new Map([[100, "2026고단123"], [200, "2026노5"]]);
  assertEquals(inheritFrom("2026노5", [-100064, 100], codes), [-100064, 100]);
  assertEquals(inheritFrom("2026고단123", [-1, 200], codes), [-1]);
});
