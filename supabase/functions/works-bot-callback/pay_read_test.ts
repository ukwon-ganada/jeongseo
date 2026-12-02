import { assertEquals } from "jsr:@std/assert@1";
import { checkPay, samePay } from "./pay_read.ts";

const ok = { found: true, court: "수원지법 안산지원", caseNo: "2026가단65028", bank: "농협은행", account: "79033587211232", holder: "대법원 전자소송", stamp: 769500, service: 169200, deposit: 0, total: 938700 };

Deno.test("가상계좌 읽기 검사", () => {
  assertEquals(checkPay(ok, "2026가단65028")?.total, 938700);
  assertEquals(checkPay({ ...ok, total: 938000 }), null); // 합계 안 맞음
  assertEquals(checkPay({ ...ok, account: "7903358" }), null); // 계좌 짧음
  assertEquals(checkPay({ ...ok, account: "7903-3587-2112-32" })?.account, "79033587211232");
  assertEquals(checkPay(ok, "2026가단65029"), null); // 다른 사건
  assertEquals(checkPay({ ...ok, found: false }), null);
  assertEquals(checkPay({ ...ok, bank: "" }), null);
  assertEquals(checkPay({ ...ok, stamp: 769500.5 }), null);
});

Deno.test("두 번 읽어 같을 때만", () => {
  const a = checkPay(ok), b = checkPay({ ...ok, court: "수원지방법원 안산지원" });
  assertEquals(samePay(a, b)?.account, "79033587211232");
  assertEquals(samePay(a, checkPay({ ...ok, account: "79033587211233" })), null);
  assertEquals(samePay(a, null), null);
});
