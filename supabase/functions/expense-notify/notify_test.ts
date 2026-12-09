// 실행: deno test supabase/functions/expense-notify/notify_test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { notify } from "./notify.ts";

const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pk = "-----BEGIN PRIVATE KEY-----\n" + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)))) + "\n-----END PRIVATE KEY-----";
const ENV = { sbUrl: "http://db", sbKey: "k", clientId: "a", clientSecret: "b", serviceAccount: "s", privateKey: pk };
const ADMIN = "11111111-2222-3333-4444-555555555555";

function fake(admin: boolean, failUser = "") {
  const sent: any[] = [];
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    if (u.pathname === "/auth/v1/user") return Response.json({ id: ADMIN });
    if (u.pathname.endsWith("/expense_admin")) return Response.json(admin ? [{ user_id: ADMIN }] : []);
    if (u.pathname.endsWith("/expense_claim")) return Response.json([
      { id: 1, works_user_id: "u1", bot_id: "B", channel_id: "R", amount: 12000, status: "이체완료", period: "2026-11" },
      { id: 2, works_user_id: "u1", bot_id: "B", channel_id: "R", amount: 3000, status: "이체완료", period: "2026-11" },
      { id: 3, works_user_id: "u2", bot_id: "B", amount: 5000, status: "이체완료", period: "2026-11" },
    ]);
    if (u.pathname.endsWith("/expense_people")) return Response.json([{ works_user_id: "u1", name: "박종덕" }]);
    if (u.host === "auth.worksmobile.com") return Response.json({ access_token: "t", expires_in: 3600 });
    if (failUser && u.pathname.includes(`/users/${failUser}/`)) return Response.json({ code: "FORBIDDEN" }, { status: 403 });
    if (u.pathname.endsWith("/messages")) { sent.push({ to: u.pathname, ...JSON.parse(String(init!.body)).content }); return new Response(null, { status: 201 }); }
    return new Response("?", { status: 404 });
  };
  return { f, sent };
}
const req = (b: unknown) => new Request("http://x", { method: "POST", headers: { authorization: "Bearer jwt" }, body: JSON.stringify(b) });

Deno.test("회계 계정이 아니면 거절", async () => {
  const { f, sent } = fake(false);
  assertEquals((await notify(req({ kind: "paid", ids: [1] }), ENV, f)).status, 403);
  assertEquals(sent.length, 0);
});

Deno.test("이체완료: 사람별로 묶어 올린 방에 알림 (방 모르는 옛 건은 1:1)", async () => {
  const { f, sent } = fake(true);
  const r = await notify(req({ kind: "paid", ids: [1, 2, 3] }), ENV, f);
  assertEquals(await r.json(), { sent: 2, failed: [] });
  assertEquals(sent[0].to, "/v1.0/bots/B/channels/R/messages");
  assertEquals(sent[0].text, "박종덕님 11월 경비 2건 15,000원을 급여계좌로 보냈어요.");
  assertEquals(sent[1].to, "/v1.0/bots/B/users/u2/messages");
  assertEquals(sent[1].text, "11월 경비 1건 5,000원을 급여계좌로 보냈어요.");
});

Deno.test("웍스가 거절하면 502와 실패 목록 (화면에 '웍스 알림 실패')", async () => {
  const { f, sent } = fake(true, "u2");
  const r = await notify(req({ kind: "paid", ids: [1, 2, 3] }), ENV, f);
  assertEquals(r.status, 502);
  const j = await r.json();
  assertEquals([j.sent, j.failed.length, j.failed[0].user, j.failed[0].status], [1, 1, "u2", 403]);
  assertEquals(sent.length, 1);
});
