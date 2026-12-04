// ============================================================================
//  expense-notify — 경비정산 결과를 웍스로 본인에게 알리기 (Supabase Edge Function, Deno)
//
//  사이트 '경비정산'(gyeongbi.js)에서 회계 계정이 [반려] 또는 [이체완료]를 누르면 부른다.
//    { kind: "reject", ids: [12] }     → "반려됐어요 · 사유" (1:1)
//    { kind: "paid",   ids: [3,4,5] }  → 사람별로 묶어 "11월 경비 3건 58,400원을 보냈어요" (1:1)
//  DB 고치기는 사이트가 RLS(회계 계정만)로 먼저 하고, 이 함수는 알림만 보낸다.
//  누른 사람이 회계 계정(expense_admin)인지 여기서도 다시 확인한다.
//
//  시크릿: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY(기본), WORKS_CLIENT_ID/SECRET, WORKS_SERVICE_ACCOUNT, WORKS_PRIVATE_KEY
//  배포:  supabase functions deploy expense-notify   (JWT 확인 켠 채로)
// ============================================================================
import { notify } from "./notify.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const r = await notify(req, {
    sbUrl: Deno.env.get("SUPABASE_URL")!,
    sbKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    clientId: Deno.env.get("WORKS_CLIENT_ID"),
    clientSecret: Deno.env.get("WORKS_CLIENT_SECRET"),
    serviceAccount: Deno.env.get("WORKS_SERVICE_ACCOUNT"),
    privateKey: Deno.env.get("WORKS_PRIVATE_KEY"),
  });
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(r.body, { status: r.status, headers: h });
});
