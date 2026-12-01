// ============================================================================
//  사건방 글로 "우리는 항소 안 함" 알아보기 (석원 2026-12-01, 박태은 2026고합100248)
//   유리한 판결이면 우리는 항소하지 않고 검사 항소 여부만 본다. 서고은 변호사가 방에
//   "우리는 항소 안 하고요. 검사가 항소할 거예요"처럼 분명히 말하면 그 방 사건의 항소·상고 기한 알림을 멈춘다.
//   · 말한 사람이 lw_settings.no_appeal_speakers(웍스 아이디, 쉼표)에 든 사람일 때만 (기본: 서고은 변호사)
//   · 항소·상고 낱말과 부정 낱말이 함께 있는 글만 AI에 보낸다(looksLikeNoAppeal)
//   · AI가 "우리 쪽이 상소하지 않기로 했다는 분명한 말"이라고 보면 appeal_waive 에 남긴다.
//     기한 알림(deadline-notify)이 이 기록을 보고 [상소 안 함] 확정으로 바꾸고, 검사 항소 여부만 알린다.
// ============================================================================
export type NoAppealEnv = { sbUrl: string; sbKey: string; anthropicKey?: string; model?: string };

// 기본 화자: 서고은 변호사 (case_view_log 로 확인한 웍스 아이디)
export const DEFAULT_SPEAKERS = ["58800f70-53dc-4f56-13f5-034e367fba03"];

const APPEAL_CUE = /(항소|상고|상소)/;
const NEG_CUE = /(안\s*(하|할|해|합|함|갑|가|낼|내)|하지\s*않|않(겠|을|기로|습|아요|고)|포기|없(습|어|음|이)|생략|접)/;
export function looksLikeNoAppeal(text: string): boolean {
  const t = String(text || "");
  return t.length >= 4 && t.length <= 800 && APPEAL_CUE.test(t) && NEG_CUE.test(t);
}

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["no_appeal", "reason"],
  properties: {
    no_appeal: { type: "boolean", description: "우리 쪽(우리 의뢰인·우리 변호인)이 이번 판결에 상소(항소·상고)하지 않기로 했다고 분명히 말하면 true" },
    reason: { type: "string", description: "한 줄 이유" },
  },
};

const SYSTEM = `너는 법무법인 사건방 글을 읽는 도우미다. 글을 쓴 사람은 우리 법인 변호사다.
이 글이 "우리 쪽(우리 의뢰인)은 이번 판결에 항소·상고하지 않는다"는 분명한 결정을 말하는지만 판단한다.
- true: "우리는 항소 안 하고요", "항소하지 않기로 했습니다", "의뢰인이 항소 포기했어요", "상고 안 합니다"
- false: 검사·상대방이 항소하지 않는다는 말("검사가 항소 안 하면 확정"), 질문("항소 안 해요?"), 조건·고민("항소 안 할 수도", "항소할지 고민"), 다른 사건 이야기, 이미 끝난 과거 사건 설명
애매하면 false.`;

export async function classifyNoAppeal(env: NoAppealEnv, text: string, fetcher: typeof fetch = fetch): Promise<{ no_appeal: boolean; reason: string }> {
  if (!env.anthropicKey) throw new Error("ANTHROPIC_API_KEY 없음");
  const model = env.model || "claude-sonnet-5-5";
  const haiku = model.includes("haiku");
  const res = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json",
      ...(haiku ? {} : { "anthropic-beta": "server-side-fallback-2026-07-01" }),
    },
    body: JSON.stringify({
      model,
      max_tokens: 300,
      system: SYSTEM,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      ...(haiku ? {} : { fallbacks: "default" }),
      messages: [{ role: "user", content: "글:\n" + text }],
    }),
  });
  if (!res.ok) throw new Error("anthropic " + res.status + " " + (await res.text().catch(() => "")).slice(0, 200));
  const data = await res.json();
  if (data?.stop_reason === "refusal") return { no_appeal: false, reason: "refusal" };
  const out = (Array.isArray(data?.content) ? data.content : []).filter((b: any) => b?.type === "text").map((b: any) => b.text || "").join("").trim();
  const j = out ? JSON.parse(out) : {};
  return { no_appeal: j?.no_appeal === true, reason: String(j?.reason || "").slice(0, 200) };
}

async function rest(env: NoAppealEnv, path: string, init: RequestInit = {}, fetcher: typeof fetch = fetch) {
  return fetcher(env.sbUrl + "/rest/v1/" + path, {
    ...init,
    headers: { apikey: env.sbKey, Authorization: "Bearer " + env.sbKey, "Content-Type": "application/json", ...(init.headers || {}) },
  });
}

export async function speakers(env: NoAppealEnv, fetcher: typeof fetch = fetch): Promise<string[]> {
  const r = await rest(env, "lw_settings?select=value&key=eq.no_appeal_speakers", {}, fetcher).catch(() => null);
  const v = r && r.ok ? String((await r.json())?.[0]?.value || "") : (await r?.body?.cancel(), "");
  const list = v.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_SPEAKERS;
}

export async function handleNoAppealText(env: NoAppealEnv, m: { channelId: string; text: string; sentAt?: string | number; userId?: string },
  fetcher: typeof fetch = fetch): Promise<{ how: string }> {
  if (!m.userId || !looksLikeNoAppeal(m.text)) return { how: "skip" };
  if (!(await speakers(env, fetcher)).includes(m.userId)) return { how: "not-speaker" };
  const c = await classifyNoAppeal(env, m.text, fetcher);
  if (!c.no_appeal) return { how: "no" };
  const at = m.sentAt ? new Date(typeof m.sentAt === "number" ? m.sentAt : String(m.sentAt)) : new Date();
  const ins = await rest(env, "appeal_waive", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ channel_id: m.channelId, works_user_id: m.userId, said_at: (isNaN(at.getTime()) ? new Date() : at).toISOString(), text: m.text.slice(0, 300), reason: c.reason }),
  }, fetcher);
  if (!ins.ok) throw new Error("appeal_waive " + ins.status + " " + (await ins.text()).slice(0, 120));
  await ins.body?.cancel();
  return { how: "saved" };
}
