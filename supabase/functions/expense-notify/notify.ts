// expense-notify 본체 (설명은 index.ts 맨 위)
import type { FileEnv } from "../works-bot-callback/room_file.ts";
import { sendWorks, won } from "../works-bot-callback/expense.ts";

async function rest(env: FileEnv, path: string, fetcher: typeof fetch) {
  return fetcher(env.sbUrl + "/rest/v1/" + path, { headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey } });
}

// 로그인한 사람이 회계 계정인가
async function adminOf(req: Request, env: FileEnv, fetcher: typeof fetch): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/.test(auth)) return null;
  const u = await fetcher(env.sbUrl + "/auth/v1/user", { headers: { apikey: env.sbKey, Authorization: auth } });
  if (!u.ok) { await u.body?.cancel(); return null; }
  const id = String((await u.json())?.id || "");
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const a = await rest(env, `expense_admin?select=user_id&user_id=eq.${id}`, fetcher);
  const rows = a.ok ? await a.json() : [];
  return rows.length ? id : null;
}

const md = (d?: string | null) => (d ? `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일` : "");

export async function notify(req: Request, env: FileEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  if (!(await adminOf(req, env, fetcher))) return Response.json({ error: "회계 계정만 쓸 수 있어요" }, { status: 403 });
  let b: any = {};
  try { b = await req.json(); } catch { /* */ }
  const kind = String(b?.kind || "");
  const ids = (Array.isArray(b?.ids) ? b.ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 300);
  if (!["reject", "paid"].includes(kind) || !ids.length) return Response.json({ error: "kind·ids" }, { status: 400 });

  const r = await rest(env, `expense_claim?select=id,works_user_id,bot_id,spent_on,amount,merchant,status,reject_reason,period&id=in.(${ids.join(",")})`, fetcher);
  const claims: any[] = r.ok ? await r.json() : [];
  let sent = 0;
  const failed: { user: string; status: number; why: string }[] = [];
  const note = (user: string, r: { ok: boolean; status: number; why: string }) => { if (r.ok) sent++; else failed.push({ user, status: r.status, why: r.why }); };
  if (kind === "reject") {
    for (const c of claims.filter((x) => x.status === "반려" && x.bot_id)) {
      note(c.works_user_id, await sendWorks(env, c.bot_id, { userId: c.works_user_id }, {
        type: "text",
        text: `경비 반려 안내 · ${md(c.spent_on)} ${c.merchant || ""} ${won(c.amount)}\n사유: ${c.reject_reason || "회계 담당께 문의해 주세요"}\n고칠 수 있으면 경비 방에 다시 올려 주세요.`,
      }, fetcher));
    }
  } else {
    const byUser = new Map<string, any[]>();
    for (const c of claims.filter((x) => x.status === "이체완료" && x.bot_id)) byUser.set(c.works_user_id, [...(byUser.get(c.works_user_id) || []), c]);
    for (const [user, list] of byUser) {
      const sum = list.reduce((a, c) => a + Number(c.amount || 0), 0);
      const months = [...new Set(list.map((c) => Number(String(c.period).slice(5)) + "월"))].join("·");
      note(user, await sendWorks(env, list[0].bot_id, { userId: user }, {
        type: "text", text: `${months} 경비 ${list.length}건 ${won(sum)}을 급여계좌로 보냈어요.`,
      }, fetcher));
    }
  }
  // 한 명이라도 못 보냈으면 화면에 '웍스 알림 실패'가 뜨도록 502 (처리 자체는 이미 저장됨)
  if (failed.length) console.error("expense-notify failed", kind, JSON.stringify(failed).slice(0, 400));
  console.log("expense-notify", kind, "ids", ids.length, "claims", claims.length, "sent", sent, "failed", failed.length);
  return Response.json({ sent, failed }, { status: failed.length ? 502 : 200 });
}
