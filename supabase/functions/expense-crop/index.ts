// ============================================================================
//  expense-crop — 한 사진(또는 스캔 PDF)에 영수증이 여러 장일 때, 건마다 자기 영수증 위치 찾기
//  (Supabase Edge Function, Deno)
//
//  사이트 '경비정산'(gyeongbi.js) 회계 화면이 부른다.
//    { path: "2026-12/39_9d52d823.jpg", image?: "<base64 jpeg>" }
//  - path 를 같이 쓰는 경비 건(숨김 제외)이 2건 이상일 때만 일한다.
//  - 사진이면 사이트가 화면에 보이는 방향 그대로 줄인 JPEG(image)를 보내고, PDF면 저장소에서 직접 읽는다.
//  - Claude에게 건 목록(번호·날짜·금액·상호)을 주고 각 건의 영수증 위치(쪽, 0~1000 비율 상자)를 받아
//    expense_claim.ocr.crop = { page, box:[x1,y1,x2,y2], by:"auto" } 로 저장한다. 손으로 고친 것(by:"manual")은 그대로 둔다.
//  원본 파일은 건드리지 않는다(자르기는 화면·ZIP 만들 때 브라우저가 한다).
//  누른 사람이 회계 계정(expense_admin)인지 확인한다.
//
//  시크릿: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY(기본), ANTHROPIC_API_KEY, (선택) EXPENSE_OCR_MODEL
//  배포:  supabase functions deploy expense-crop   (JWT 확인 켠 채로)
// ============================================================================
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const SB = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const AKEY = Deno.env.get("ANTHROPIC_API_KEY") || "";
const MODEL = Deno.env.get("EXPENSE_OCR_MODEL") || "claude-opus-5-5";
const BUCKET = "expense-receipts";
const enc = encodeURIComponent;
const svc = { apikey: KEY, Authorization: "Bearer " + KEY };

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });

async function isAdmin(req: Request): Promise<boolean> {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/.test(auth)) return false;
  const u = await fetch(SB + "/auth/v1/user", { headers: { apikey: KEY, Authorization: auth } });
  if (!u.ok) { await u.body?.cancel(); return false; }
  const id = String((await u.json())?.id || "");
  if (!/^[0-9a-f-]{36}$/.test(id)) return false;
  const a = await fetch(SB + `/rest/v1/expense_admin?select=user_id&user_id=eq.${id}`, { headers: svc });
  return a.ok && (await a.json()).length > 0;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const SCHEMA = {
  type: "object", additionalProperties: false, required: ["found"],
  properties: {
    found: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["id", "page", "x1", "y1", "x2", "y2"],
        properties: {
          id: { type: "integer", description: "목록에 있는 건 번호" },
          page: { type: "integer", description: "PDF면 몇 쪽인지(1부터), 사진이면 1" },
          x1: { type: "integer", description: "영수증 왼쪽 끝. 쪽(사진) 너비를 1000으로 본 위치" },
          y1: { type: "integer", description: "영수증 위쪽 끝. 쪽(사진) 높이를 1000으로 본 위치" },
          x2: { type: "integer", description: "영수증 오른쪽 끝 (0~1000)" },
          y2: { type: "integer", description: "영수증 아래쪽 끝 (0~1000)" },
        },
      },
    },
  },
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!(await isAdmin(req))) return json({ error: "회계 계정만 쓸 수 있어요" }, 403);
  if (!AKEY) return json({ error: "ANTHROPIC_API_KEY 없음" }, 500);
  let b: any = {};
  try { b = await req.json(); } catch { /* */ }
  const path = String(b?.path || "");
  if (!/^[\w\-./]{3,200}$/.test(path) || path.includes("..")) return json({ error: "path" }, 400);

  // 이 파일을 같이 쓰는 건들
  const fr = await fetch(SB + `/rest/v1/expense_file?select=claim_id,content_type&storage_path=eq.${enc(path)}`, { headers: svc });
  const files: any[] = fr.ok ? await fr.json() : [];
  const ids = [...new Set(files.map((f) => Number(f.claim_id)).filter((n) => n > 0))];
  if (ids.length < 2) return json({ crops: {} });
  const cr = await fetch(SB + `/rest/v1/expense_claim?select=id,spent_on,amount,merchant,memo,ocr,hidden&id=in.(${ids.join(",")})&order=id`, { headers: svc });
  const claims: any[] = (cr.ok ? await cr.json() : []).filter((c: any) => !c.hidden);
  if (claims.length < 2) return json({ crops: {} });

  const ctype = String(files[0]?.content_type || "");
  let media: unknown;
  if (ctype === "application/pdf") {
    const o = await fetch(SB + `/storage/v1/object/${BUCKET}/${path.split("/").map(enc).join("/")}`, { headers: svc });
    if (!o.ok) return json({ error: "파일 못 읽음 " + o.status }, 502);
    media = { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(new Uint8Array(await o.arrayBuffer())) } };
  } else {
    const img = String(b?.image || "").replace(/^data:image\/jpeg;base64,/, "");
    if (!img || img.length > 8_000_000) return json({ error: "image" }, 400);
    media = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: img } };
  }

  const list = claims.map((c) => `- ${c.id}번: ${c.spent_on || "날짜 모름"} · ${c.amount ? Number(c.amount).toLocaleString("ko-KR") + "원" : "금액 모름"} · ${c.merchant || c.ocr?.merchant || "상호 모름"}${c.ocr?.items ? " · " + c.ocr.items : ""}`).join("\n");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json",
      "anthropic-beta": "server-side-fallback-2026-07-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 6000,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      fallbacks: "default",
      system: "당신은 한 장의 사진(또는 스캔 PDF)에 함께 찍힌 영수증들 가운데 각 경비 건에 해당하는 영수증이 어디 있는지 찾는 도우미입니다. " +
        "날짜·금액·상호를 영수증 글자와 맞춰 보고, 그 영수증 종이 전체(가장자리까지)를 감싸는 상자를 주세요. 다른 영수증과 겹치지 않게 하세요. 찾지 못한 건은 빼세요.",
      messages: [{ role: "user", content: [media, { type: "text", text: "아래 건마다 해당 영수증의 위치를 알려 주세요.\n" + list }] }],
    }),
  });
  if (!r.ok) return json({ error: "AI " + r.status, detail: (await r.text()).slice(0, 200) }, 502);
  const j = await r.json();
  const txt = (j?.content || []).filter((x: any) => x?.type === "text").map((x: any) => x.text).join("");
  let parsed: any = null;
  try { parsed = JSON.parse(txt); } catch { return json({ error: "AI 답 해석 실패" }, 502); }

  const clamp = (n: unknown) => Math.max(0, Math.min(1000, Math.round(Number(n) || 0)));
  const crops: Record<string, unknown> = {};
  for (const f of Array.isArray(parsed?.found) ? parsed.found : []) {
    const c = claims.find((x) => x.id === Number(f.id));
    if (!c) continue;
    const box = [clamp(Math.min(f.x1, f.x2)), clamp(Math.min(f.y1, f.y2)), clamp(Math.max(f.x1, f.x2)), clamp(Math.max(f.y1, f.y2))];
    if (box[2] - box[0] < 30 || box[3] - box[1] < 30) continue;   // 너무 작으면 잘못 찾은 것
    if (c.ocr?.crop?.by === "manual") { crops[c.id] = c.ocr.crop; continue; }
    const crop = { page: Math.max(1, Math.round(Number(f.page) || 1)), box, by: "auto" };
    const up = await fetch(SB + `/rest/v1/expense_claim?id=eq.${c.id}`, {
      method: "PATCH", headers: { ...svc, "content-type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ ocr: { ...(c.ocr || {}), crop } }),
    });
    await up.body?.cancel();
    crops[c.id] = crop;   // 마감된 달이라 저장이 막혀도 이번 화면·ZIP 에는 씀
  }
  // 못 찾은 건은 표시해 두어 화면을 열 때마다 다시 묻지 않게 (손으로 '영역 고치기'는 언제든 가능)
  for (const c of claims) {
    if (crops[c.id] || c.ocr?.crop_tried) continue;
    const up = await fetch(SB + `/rest/v1/expense_claim?id=eq.${c.id}`, {
      method: "PATCH", headers: { ...svc, "content-type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ ocr: { ...(c.ocr || {}), crop_tried: true } }),
    });
    await up.body?.cancel();
  }
  return json({ crops });
});
