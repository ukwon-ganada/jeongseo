// 실행: deno test supabase/functions/works-bot-callback/expense_test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import { _resetExpenseCache, handleExpenseEvent, isExpenseRoom, isExpenseTitle, parseMemo, parsePayPostback, warningsFor } from "./expense.ts";
import { handle, hmacBase64 } from "./handler.ts";

Deno.test("메모 읽기: 금액·결제수단·사건번호·계정과목", () => {
  const a = parseMemo("야근 식대 12000 개인카드");
  assertEquals([a.amount, a.pay, a.account], [12000, "개인카드", "복리후생비"]);
  const b = parseMemo("열람복사 2023고단1234 법인카드");
  assertEquals([b.amount, b.pay, b.caseNo, b.account], [undefined, "법인카드", "2023고단1234", "지급수수료"]);
  const c = parseMemo("의뢰인 식사 86,000원 법카");
  assertEquals([c.amount, c.pay, c.account], [86000, "법인카드", "기업업무추진비"]);
  assertEquals(parseMemo("택시 1만2천원 현금").amount, 12000);
  assertEquals(parseMemo("12/3 택시 15000").amount, 15000);
  const d = parseMemo("거래처 대표 부친상 부의 100000");
  assertEquals([d.condolence, d.account], [true, "기업업무추진비"]);
});

Deno.test("세무 기준 표시", () => {
  assertEquals(warningsFor({ amount: 35000, evidence_type: "간이영수증", account: "여비교통비" }), ["3만원 초과 간이영수증"]);
  assertEquals(warningsFor({ amount: 35000, evidence_type: "간이영수증", account: "세금과공과" }), []);
  assertEquals(warningsFor({ amount: 86000, evidence_type: "카드전표", account: "기업업무추진비", pay_method: "개인카드" }), ["개인 결제 접대비"]);
  assertEquals(warningsFor({ amount: 86000, evidence_type: "카드전표", account: "기업업무추진비", pay_method: "법인카드" }), []);
  assertEquals(warningsFor({ amount: 300000, evidence_type: "청첩장·부고", account: "기업업무추진비", pay_method: "개인현금" }), ["경조사비 20만원 초과"]);
});

Deno.test("경비 방 제목·버튼 값", () => {
  assert(isExpenseTitle("경비"));
  assert(isExpenseTitle("[정서] 경비정산"));
  assert(!isExpenseTitle("(형)홍길동 경비 2026고단123"));
  assert(!isExpenseTitle("홍길동-사기"));
  assertEquals(parsePayPostback("gb|pay|12|법인카드"), { id: 12, pay: "법인카드" });
  assertEquals(parsePayPostback("gb|pay|x|법인카드"), null);
  assertEquals(parsePayPostback("gb|pay|3|상품권"), null);
});

// ── 아주 작은 가짜 서버: PostgREST·저장소·웍스·Claude ──
type Db = Record<string, any[]>;
function fake(db: Db, opt: { title?: string; ocr?: any; ocrs?: any[]; worksNames?: Record<string, string[]> } = {}) {
  const sent: any[] = [];
  const calls: string[] = [];
  let seq = 100;
  const match = (row: any, k: string, v: string) => {
    const [op, ...rest] = v.split(".");
    const val = rest.join(".");
    const cur = row[k];
    if (op === "eq") return String(cur ?? "") === val;
    if (op === "neq") return String(cur ?? "") !== val;
    if (op === "is") return val === "null" ? cur == null : String(cur) === val;
    if (op === "gte") return String(cur) >= val;
    if (op === "not") return cur != null;
    if (op === "in") return val.replace(/^\(|\)$/g, "").split(",").includes(String(cur ?? ""));
    return true;
  };
  const filt = (rows: any[], u: URL) => rows.filter((r) => [...u.searchParams].every(([k, v]) =>
    ["select", "order", "limit", "on_conflict"].includes(k) || match(r, k, v)));
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method || "GET";
    calls.push(method + " " + u.host + u.pathname);
    if (u.host === "auth.worksmobile.com") return Response.json({ access_token: "t", expires_in: 3600 });
    if (u.host === "www.worksapis.com") {
      if (u.pathname.includes("/attachments/")) return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "image/jpeg" } });
      if (u.pathname.endsWith("/messages")) { sent.push({ to: u.pathname.split("/").slice(-3, -1).join("/"), ...JSON.parse(String(init!.body)).content }); return new Response(null, { status: 201 }); }
      if (u.pathname.includes("/channels/")) return Response.json({ title: opt.title ?? "" });
      if (u.pathname.startsWith("/v1.0/users/") && method === "GET") {
        const id = decodeURIComponent(u.pathname.split("/")[3]);
        const nm = (opt.worksNames ?? { u1: ["박", "종덕"] })[id];
        return nm ? Response.json({ userId: id, userName: { lastName: nm[0], firstName: nm[1] } }) : Response.json({ code: "NOT_FOUND" }, { status: 404 });
      }
    }
    if (u.host === "api.anthropic.com") {
      const body = JSON.parse(String(init!.body));
      if (body.tool_choice) return Response.json({ error: "forced tool not supported" }, { status: 400 });
      const list = opt.ocrs ?? [opt.ocr ?? {}];
      return Response.json({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify({ receipts: list }) }] });
    }
    if (u.pathname.startsWith("/storage/")) return new Response("{}", { status: 200 });
    const table = u.pathname.split("/").pop()!;
    db[table] ??= [];
    if (method === "GET") {
      let out = filt(db[table], u);
      const ord = u.searchParams.get("order");
      if (ord) { const [k, dir] = ord.split("."); out = [...out].sort((a, b) => (a[k] > b[k] ? 1 : -1) * (dir === "desc" ? -1 : 1)); }
      const lim = u.searchParams.get("limit");
      return Response.json(lim ? out.slice(0, Number(lim)) : out);
    }
    if (method === "POST") {
      const body = JSON.parse(String(init!.body));
      const list = Array.isArray(body) ? body : [body];
      const key = u.searchParams.get("on_conflict");
      const out: any[] = [];
      for (const b of list) {
        const ex = key ? db[table].find((r) => r[key] === b[key]) : null;
        if (ex) { if (String((init!.headers as any)?.Prefer || "").includes("merge")) Object.assign(ex, b); continue; }
        const row = { id: ++seq, created_at: new Date().toISOString(), warnings: [], status: "접수", hidden: false, ...b };
        db[table].push(row); out.push(row);
      }
      return Response.json(out, { status: 201 });
    }
    if (method === "PATCH") {
      const body = JSON.parse(String(init!.body));
      const hit = filt(db[table], u);
      hit.forEach((r) => Object.assign(r, body));
      return Response.json(hit);
    }
    return new Response("?", { status: 404 });
  };
  return { f, sent, calls };
}
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pk = "-----BEGIN PRIVATE KEY-----\n" + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)))) + "\n-----END PRIVATE KEY-----";
const ENV = { sbUrl: "http://db", sbKey: "k", clientId: "a", clientSecret: "b", serviceAccount: "s", privateKey: pk, anthropicKey: "x" };
const msg = (content: any, user = "u1") => ({ type: "message", source: { userId: user, channelId: "EXP" }, content });

Deno.test("사진 → AI 읽기 → 결제수단 버튼 → 누르면 제출", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "김OO" }] };
  const { f, sent } = fake(db, { ocr: { is_receipt: true, date: "2026-12-03", amount: 12000, vat: 1091, merchant: "OO식당", biz_no: "1234567890", evidence_type: "간이영수증", paid_with: "모름", account: "복리후생비", items: "식사" } });
  const r = await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F1" }), "B", f);
  assertEquals(r, "receipt:정보부족");
  const c = db.expense_claim[0];
  assertEquals([c.amount, c.spent_on, c.merchant, c.biz_no, c.account, c.period], [12000, "2026-12-03", "OO식당", "123-45-67890", "복리후생비", "2026-12"]);
  assertEquals(db.expense_file.length, 1);
  assertEquals(sent[0].type, "button_template");
  assertEquals(sent[0].actions.map((a: any) => a.label), ["개인카드", "개인현금", "법인카드", "법인현금"]);
  // 다른 사람이 누르면 무시
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "개인카드", postback: `gb|pay|${c.id}|개인카드` }, "u2"), "B", f), "pay:not-owner");
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "개인카드", postback: `gb|pay|${c.id}|개인카드` }), "B", f), "pay:제출");
  assertEquals([c.pay_method, c.reimburse, c.status], ["개인카드", true, "제출"]);
  // 같은 파일 신호가 또 오면 한 번만
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F1" }), "B", f), "dup");
});

Deno.test("메모가 먼저 오면 다음 사진과 짝지음 (법인카드 → 환급 없음, 바로 제출)", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "원OO" }] };
  const { f, sent } = fake(db, { ocr: { date: "2026-12-04", amount: 4500, merchant: "서울중앙지방법원", evidence_type: "공공기관 영수증", paid_with: "카드", account: "지급수수료" } });
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "열람복사 2023고단1234 법인카드" }), "B", f), "memo:waiting");
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "file", fileId: "F2", fileName: "열람복사_1204.pdf" }), "B", f), "receipt:제출");
  const c = db.expense_claim[0];
  assertEquals([c.pay_method, c.reimburse, c.case_no, c.account, c.amount], ["법인카드", false, "2023고단1234", "지급수수료", 4500]);
  assertEquals(db.expense_memo[0].claim_id, c.id);
  assertEquals(sent[0].type, "text");
});

Deno.test("3만원 초과 간이영수증 → 표시, 사진 뒤 메모로 결제수단 채움", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "최OO" }] };
  const { f, sent } = fake(db, { ocr: { date: "2026-12-02", amount: 35000, merchant: "", evidence_type: "간이영수증", paid_with: "현금", account: "여비교통비" } });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F3" }), "B", f);
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "택시 현금" }), "B", f), "memo:attached");
  const c = db.expense_claim[0];
  assertEquals([c.pay_method, c.status], ["개인현금", "제출"]);
  assert(c.warnings.includes("3만원 초과 간이영수증"));
  assert(String(sent.at(-1).text).includes("간이영수증"));
});

Deno.test("처음 올린 사람: 이름을 묻지 않고 웍스 구성원 이름으로 접수, '이름'으로 바꾸기·취소", async () => {
  const db: Db = {};
  const { f, sent } = fake(db, { ocr: { date: "2026-12-01", amount: 9000, evidence_type: "카드전표", account: "복리후생비" } });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F4" }), "B", f);
  assert(!sent.some((s) => String(s.text || "").includes("이름 홍길동")));
  assert(!sent.some((s) => String(s.text || "").includes("미등록")));
  assert(sent.some((s) => JSON.stringify(s).includes("접수했어요 · 박종덕") || JSON.stringify(s).includes("박종덕")));
  assertEquals(db.expense_people[0].name, "박종덕");
  db.expense_people = [];
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "이름 박OO 변호사" }), "B", f), "name");
  assertEquals([db.expense_people[0].name, db.expense_people[0].kind], ["박OO", "변호사"]);
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "취소" }), "B", f), "cancel");
  assertEquals([db.expense_claim[0].status, db.expense_claim[0].hidden], ["취소", true]);
});

Deno.test("경비 방 찾기: 제목이 '경비'인 방에 초대되면 자동 지정", async () => {
  _resetExpenseCache();
  const db: Db = { lw_settings: [] };
  const { f } = fake(db, { title: "경비" });
  assert(await isExpenseRoom(ENV, { type: "join", source: { channelId: "EXP" } }, "B", f));
  assertEquals(db.lw_settings[0], { id: db.lw_settings[0].id, created_at: db.lw_settings[0].created_at, warnings: [], status: "접수", hidden: false, key: "expense_channel_id", value: "EXP" });
  assert(!(await isExpenseRoom(ENV, { type: "join", source: { channelId: "OTHER" } }, "B", f)));
  _resetExpenseCache();
  const db2: Db = { lw_settings: [] };
  const g = fake(db2, { title: "(형)홍길동-사기 2026고단1" });
  assert(!(await isExpenseRoom(ENV, { type: "join", source: { channelId: "C9" } }, "B", g.f)));
  assertEquals(db2.lw_settings.length, 0);
});

Deno.test("경비 방 신호는 사건 연결·사건 파일 보관을 하지 않는다", async () => {
  _resetExpenseCache();
  const db: Db = { lw_settings: [{ key: "expense_channel_id", value: "EXP" }], expense_people: [{ works_user_id: "u1", name: "김OO" }] };
  const { f, calls } = fake(db, { ocr: { date: "2026-12-03", amount: 1000, evidence_type: "카드전표", account: "복리후생비" } });
  // deno-lint-ignore no-explicit-any
  const waits: Promise<unknown>[] = [];
  (globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
  const body = JSON.stringify(msg({ type: "image", fileId: "F9" }));
  const req = new Request("http://x", { method: "POST", body, headers: { "x-works-signature": await hmacBase64(body, "sec"), "x-works-botid": "B" } });
  const res = await handle(req, { ...ENV, botSecret: "sec" }, f);
  assertEquals(res.status, 200);
  await Promise.all(waits);
  delete (globalThis as any).EdgeRuntime;
  assert(!calls.some((c) => c.includes("works_room_case") || c.includes("case_file")), calls.join("\n"));
  assertEquals(db.expense_claim.length, 1);
});

Deno.test("사진 한 장에 영수증 두 장 → 2건, 같은 사진을 증빙으로", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f, sent } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", biz_no: "314-82-10024", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비", items: "ITX 청주→광명" },
    { date: "2026-11-18", amount: 15000, merchant: "한국철도공사", biz_no: "314-82-10024", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비", items: "KTX 광명→청주" },
  ] });
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F7" }), "B", f), "receipt:제출,제출");
  assertEquals(db.expense_claim.map((c) => [c.amount, c.spent_on, c.period]), [[15200, "2026-12-01", "2026-12"], [15000, "2026-11-18", "2026-11"]]);
  assertEquals(db.expense_file.map((x) => x.claim_id), db.expense_claim.map((c) => c.id));
  // 카드결제라고 찍혀 있으면 묻지 않고 개인카드, 도우미 말은 한 번
  assertEquals(db.expense_claim.map((c) => [c.pay_method, c.status]), [["개인카드", "제출"], ["개인카드", "제출"]]);
  assertEquals(sent.length, 1);
  assert(String(sent[0].text).includes("영수증 2장 합계 30,200원"));
});

Deno.test("여러 장 사진 뒤 메모로 결제수단 → 모두에 적용, 답은 한 번", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f, sent } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 5000, merchant: "A", evidence_type: "카드전표", account: "복리후생비" },
    { date: "2026-12-01", amount: 6000, merchant: "B", evidence_type: "카드전표", account: "복리후생비" },
    { date: "2026-12-02", amount: 7000, merchant: "C", evidence_type: "카드전표", account: "복리후생비" },
  ] });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F8" }), "B", f);
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "야근 간식 법인카드" }), "B", f), "memo:attached");
  assertEquals(db.expense_claim.map((c) => [c.pay_method, c.status]), [["법인카드", "제출"], ["법인카드", "제출"], ["법인카드", "제출"]]);
  assertEquals(sent.length, 2);
  assert(String(sent[1].text).includes("영수증 3장 합계 18,000원"));
});

Deno.test("같은 날 같은 금액(왕복 교통비)은 중복 의심이 아니다", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", account: "여비교통비" },
    { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", account: "여비교통비" },
  ] });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F9" }), "B", f);
  assertEquals(db.expense_claim.map((c) => c.warnings.includes("중복 의심")), [false, false]);
});

Deno.test("말로 하는 취소: '15200도 취소해줘'", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f, sent } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", account: "여비교통비" },
    { date: "2026-11-18", amount: 15000, merchant: "한국철도공사", evidence_type: "카드전표", account: "여비교통비" },
  ] });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F10" }), "B", f);
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "15200도 취소해줘" }), "B", f), "cancel:1");
  assertEquals(db.expense_claim.map((c) => c.status === "취소"), [true, false]);
  assert(String(sent.at(-1).text).includes("15,200원"));
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "9999원 취소" }), "B", f), "cancel:notfound");
});

Deno.test("AI 대화: 애매한 취소는 AI가 고른 번호만, 질문엔 대답", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f } = fake(db, { ocr: { date: "2026-12-01", amount: 9000, merchant: "A", evidence_type: "카드전표", account: "복리후생비" } });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F11" }), "B", f);
  const id = db.expense_claim[0].id;
  let answer: any = { reply: "네", cancel_ids: [id, 99999] };
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }] });
    return f(input, init);
  };
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "사진 잘못 올렸어 취소해줘 다시 올릴게" }), "B", f2), "cancel:1");
  assertEquals(db.expense_claim[0].status, "취소");
  answer = { reply: "법인카드면 환급 없이 바로 제출돼요.", cancel_ids: [] };
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "법인카드로 낸 건 어떻게 돼?" }), "B", f2), "talk");
});

Deno.test("같은 사진: 취소 뒤 다시 올리면 정상, 그냥 또 올리면 중복 의심", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f } = fake(db, { ocr: { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", account: "여비교통비" } });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F12" }), "B", f);
  await handleExpenseEvent(ENV, msg({ type: "text", text: "취소" }), "B", f);
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F13" }), "B", f);
  assertEquals(db.expense_claim[1].warnings.includes("중복 의심"), false);
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F14" }), "B", f);
  assertEquals(db.expense_claim[2].warnings.includes("중복 의심"), true);
});

Deno.test("결제수단 자동: 새마을금고 카드만 법인카드, 다른 카드는 개인카드, 현금영수증은 개인현금", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 8000, merchant: "A", evidence_type: "카드전표", paid_with: "카드", card_issuer: "MG새마을금고체크", account: "복리후생비" },
    { date: "2026-12-01", amount: 9000, merchant: "B", evidence_type: "카드전표", paid_with: "카드", card_issuer: "신한", account: "복리후생비" },
    { date: "2026-12-01", amount: 7000, merchant: "C", evidence_type: "현금영수증", paid_with: "현금", account: "복리후생비" },
  ] });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F15" }), "B", f);
  assertEquals(db.expense_claim.map((c) => [c.pay_method, c.reimburse]), [["법인카드", false], ["개인카드", true], ["개인현금", true]]);
});

Deno.test("AI 대화: '이건 이예나 변호사가 이용한 내역이야' → 쓴 사람 바꿈", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f } = fake(db, { ocrs: [
    { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비" },
    { date: "2026-11-18", amount: 15000, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비" },
  ] });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F16" }), "B", f);
  const ids = db.expense_claim.map((c) => c.id);
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "", cancel_ids: [], spender_ids: ids, spender_name: "이예나 변호사" }) }] });
    return f(input, init);
  };
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "서석원이 아니라 이건 이예나 변호사가 이용한 내역이야" }), "B", f2), "spender:2");
  assertEquals(db.expense_claim.map((c) => [c.spender, c.memo ?? null]), [["이예나", null], ["이예나", null]]);
});

Deno.test("직원 경비 방: '직원 경비방 지정' → 이 방 영수증은 모두 법인현금(이체 없음), 원래 경비 방은 그대로", async () => {
  _resetExpenseCache();
  const db: Db = { lw_settings: [{ key: "expense_channel_id", value: "EXP" }], expense_people: [{ works_user_id: "u1", name: "석원" }, { works_user_id: "u9", name: "박직원" }] };
  const { f, sent } = fake(db, { ocrs: [
    { date: "2026-12-02", amount: 10000, merchant: "청주지방법원", evidence_type: "공공기관 영수증", paid_with: "현금", account: "지급수수료", items: "열람복사" },
    { date: "2026-12-02", amount: 9000, merchant: "김밥집", evidence_type: "현금영수증", paid_with: "현금", account: "복리후생비", items: "점심" },
  ] });
  const inCash = (content: any) => ({ type: "message", source: { userId: "u8", channelId: "CASH" }, content });
  const body = (ev: any) => JSON.stringify({ ...ev });
  // 다른 방에서 그냥 사진은 무시, 지정하면 그 방이 직원 방
  assertEquals(await isExpenseRoom(ENV, inCash({ type: "image", fileId: "X" }), "B", f), false);
  assert(await isExpenseRoom(ENV, inCash({ type: "text", text: "직원 경비방 지정" }), "B", f));
  assertEquals(db.lw_settings.find((r) => r.key === "expense_cash_channel_id")?.value, "CASH");
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "직원 경비방 지정" }), "B", f), "cash-room-set");
  assert(await isExpenseRoom(ENV, inCash({ type: "image", fileId: "F18" }), "B", f));
  await handleExpenseEvent(ENV, inCash({ type: "image", fileId: "F18" }), "B", f);
  assertEquals(db.expense_claim.map((c) => [c.pay_method, c.reimburse]), [["법인현금", false], ["법인현금", false]]);
  assert(String(sent.at(-1).text).includes("법인현금(환급 없음)"));
  // 올린 사람은 묻지도 표시하지도 않음 (법인 재판비용)
  assert(String(sent.at(-1).text).includes("법인 재판비용"));
  assert(!sent.some((x) => String(x.text || "").includes("이름 홍길동")));
  // 원래 경비 방: 현금은 개인현금(이체 대상)
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F19" }), "B", f);
  assertEquals(db.expense_claim.slice(2).map((c) => [c.pay_method, c.reimburse]), [["개인현금", true], ["개인현금", true]]);
  // 직원 방: 공지·대화에는 답장 안 함, 취소는 답함
  const n1 = sent.length;
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "공지 내용 잘 확인했습니다. 현금 영수증은 이 방에 올려 주세요?" }), "B", f), "talk:quiet");
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "다들 수고하셨습니다" }), "B", f), "talk:quiet");
  assertEquals(sent.length, n1);
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "9000 취소" }), "B", f), "cancel:1");
  assertEquals(sent.length, n1 + 1);
  // 직원 방은 사람이 들어와도 사용법 안내 없음
  const n0 = sent.length;
  assertEquals(await handleExpenseEvent(ENV, { type: "joined", source: { userId: "u7", channelId: "CASH" } }, "B", f), "join:quiet");
  assertEquals(sent.length, n0);
  assertEquals(parseMemo("열람복사 시재 10000").pay, "법인현금");
  void body;
  _resetExpenseCache();
});

Deno.test("웍스에서 이름을 못 찾으면 '이름 미등록'으로 접수하되 이름을 묻는 글은 보내지 않음", async () => {
  const db: Db = {};
  const { f, sent } = fake(db, { ocr: { date: "2026-12-01", amount: 9000, evidence_type: "카드전표", account: "복리후생비" }, worksNames: {} });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F40" }), "B", f);
  assert(!sent.some((s) => String(s.text || "").includes("이름 홍길동")));
  assertEquals(db.expense_claim.length, 1);
});

Deno.test("직원 경비 방: 다른 사람이 '이거 2700원이야 수정해줘' → 금액 고치고 방에 알림 (12/14)", async () => {
  _resetExpenseCache();
  const db: Db = { lw_settings: [{ key: "expense_cash_channel_id", value: "CASH" }] };
  const { f, sent } = fake(db, { ocrs: [
    { date: "2026-12-09", amount: 21700, merchant: "KB국민은행 인천법원", evidence_type: "공공기관 영수증", paid_with: "현금", account: "세금과공과" },
    { date: "2026-12-09", amount: 10000, merchant: "인천지방변호사회", evidence_type: "공공기관 영수증", paid_with: "현금", account: "지급수수료" },
  ] });
  const inCash = (userId: string, content: any) => ({ type: "message", source: { userId, channelId: "CASH" }, content });
  await handleExpenseEvent(ENV, inCash("u8", { type: "image", fileId: "F50" }), "B", f);
  const first = db.expense_claim.find((c) => c.amount === 21700)!;
  let ai: any = { reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [{ id: first.id, amount: 2700, date: "", merchant: "", account: "" }] };
  let asked = "";
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") { asked = String(init!.body); return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(ai) }] }); }
    return f(input, init);
  };
  const n = sent.length;
  assertEquals(await handleExpenseEvent(ENV, inCash("u1", { type: "text", text: "@사건관리 도우미\n1) 12월 9일 KB국민은행 인천법원 21,700원 · 세금과공과\n\n이거 2700원이야 수정해줘" }), "B", f2), "fix:1");
  assert(asked.includes(`#${first.id}`));            // 올린 사람이 달라도 방의 건을 보고 고름
  assertEquals(db.expense_claim.find((c) => c.id === first.id)!.amount, 2700);
  assertEquals(sent.length, n + 1);
  const t = String(sent.at(-1).text);
  assert(t.includes("21,700원 → 2,700원"), t);
  assert(t.includes("합계 12,700원"), t);
  // 고칠 게 없는 대화는 여전히 조용히
  // 수정 요청인데 값이 없으면 되묻기 (직원 방이어도 답함)
  ai = { reply: "몇 원으로 고칠까요?", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [] };
  assertEquals(await handleExpenseEvent(ENV, inCash("u1", { type: "text", text: "이거 잘못 나왔네" }), "B", f2), "talk");
  assertEquals(String(sent.at(-1).text), "몇 원으로 고칠까요?");
  // 날짜·계정과목 바꾸기
  ai = { reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [{ id: first.id, amount: 0, date: "2026-12-08", merchant: "", account: "지급수수료" }] };
  assertEquals(await handleExpenseEvent(ENV, inCash("u1", { type: "text", text: "그거 날짜 12월 8일이고 지급수수료로 바꿔줘" }), "B", f2), "fix:1");
  const c1 = db.expense_claim.find((c) => c.id === first.id)!;
  assertEquals([c1.spent_on, c1.period, c1.account, c1.amount], ["2026-12-08", "2026-12", "지급수수료", 2700]);
  assert(String(sent.at(-1).text).includes("날짜 12월 9일 → 12월 8일"));
  // 수정과 상관없는 대화는 여전히 조용히
  const n2 = sent.length;
  assertEquals(await handleExpenseEvent(ENV, inCash("u1", { type: "text", text: "다들 수고하셨습니다" }), "B", f2), "talk:quiet");
  assertEquals(sent.length, n2);
  _resetExpenseCache();
});

Deno.test("일반 경비 방: '15200원 아니라 1520원이야 수정' → 금액 고침", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "석원" }] };
  const { f, sent } = fake(db, { ocr: { date: "2026-12-01", amount: 15200, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비" } });
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F51" }), "B", f);
  const id = db.expense_claim[0].id;
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [{ id, amount: 1520, date: "", merchant: "", account: "" }] }) }] });
    return f(input, init);
  };
  assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "15200원 아니라 1520원이야 수정해줘" }), "B", f2), "fix:1");
  assertEquals(db.expense_claim[0].amount, 1520);
  assert(String(sent.at(-1).text).includes("→ 1,520원"));
});

Deno.test("'@사건관리 도우미'로 부른 글은 직원 경비 방에서도 답함 (12/14)", async () => {
  _resetExpenseCache();
  const db: Db = { lw_settings: [{ key: "expense_cash_channel_id", value: "CASH" }] };
  const { f, sent } = fake(db, { ocrs: [{ date: "2026-12-09", amount: 10000, merchant: "인천지방변호사회", evidence_type: "공공기관 영수증", paid_with: "현금", account: "지급수수료" }] });
  const inCash = (content: any) => ({ type: "message", source: { userId: "u1", channelId: "CASH" }, content });
  await handleExpenseEvent(ENV, inCash({ type: "image", fileId: "F60" }), "B", f);
  let asked = "";
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") { asked = String(init!.body); return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "네, 이 방 영수증은 세무 증빙으로만 써요.", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [] }) }] }); }
    return f(input, init);
  };
  const n = sent.length;
  // 부르지 않은 그냥 대화는 조용히
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "이 영수증 어디에 쓰여요?" }), "B", f2), "talk:quiet");
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "다들 수고하셨습니다" }), "B", f2), "talk:quiet");
  assertEquals(sent.length, n);
  // 부르면 답함 (질문이 아니어도)
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "@사건관리 도우미 이 영수증 어디에 쓰여요?" }), "B", f2), "talk");
  assertEquals(sent.length, n + 1);
  assert(!asked.includes("@사건관리"));
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "<m userNo=\"100012\">@사건관리 도우미</m>\n수고하셨습니다" }), "B", f2), "talk");
  assert(!asked.includes("<m "));
  assertEquals(sent.length, n + 2);
  // 불러서 한 '취소'도 그대로 알아들음
  assertEquals(await handleExpenseEvent(ENV, inCash({ type: "text", text: "<m userNo=\"100012\">@사건관리 도우미</m> 취소" }), "B", f2), "cancel");
  _resetExpenseCache();
});

Deno.test("이미 이체된 KTX 표를 같은 값으로 다시 결제 → 새 영수증 올리고 '영수증만 바꿔줘' (12/14)", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "박종덕" }] };
  const o: any = { ocr: { date: "2026-12-06", amount: 19400, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비", items: "KTX 대전→광명" } };
  const { f, sent } = fake(db, o);
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F70" }), "B", f);
  const old = db.expense_claim[0];
  Object.assign(old, { status: "이체완료", paid_at: "2026-12-09T08:20:24Z" });
  const oldFile = db.expense_file.find((x) => x.claim_id === old.id)!;
  // 새로 산 표 올림 → 평소처럼 접수됨
  o.ocr = { date: "2026-12-10", amount: 19400, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비", items: "KTX 대전→광명" };
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F71" }), "B", f);
  const nw = db.expense_claim.at(-1)!;
  const newFile = db.expense_file.find((x) => x.claim_id === nw.id)!;
  let asked = "";
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") { asked = String(init!.body); return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [], swap: { new_id: nw.id, old_id: old.id } }) }] }); }
    return f(input, init);
  };
  const r = await handleExpenseEvent(ENV, msg({ type: "text", text: "<m userNo=\"1\">@사건관리 도우미</m> 방금 올린 건 12월 6일 대전→광명 KTX 취소하고 다시 산 거야. 영수증만 바꿔줘" }), "B", f2);
  assertEquals(r, "swap");
  assert(asked.includes("이미 확인·이체된 건") && asked.includes(`#${old.id}`) && asked.includes("KTX 대전→광명"));
  assertEquals([old.status, old.amount, old.spent_on], ["이체완료", 19400, "2026-12-10"]);
  assertEquals([newFile.claim_id, oldFile.claim_id], [old.id, nw.id]);      // 파일만 서로 바뀜
  assertEquals([nw.status, nw.hidden], ["취소", true]);
  assert(String(sent.at(-1).text).includes("영수증을 바꿨어요"));
});

for (const [label, newAmt, want] of [["더 비쌈 → 차액 새 청구", 21000, "up"], ["더 쌈 → 회수 필요 기록", 18000, "down"]] as const) {
  Deno.test(`이체된 건 영수증 교체, ${label}`, async () => {
    const db: Db = { expense_people: [{ works_user_id: "u1", name: "박종덕" }] };
    const o: any = { ocr: { date: "2026-12-06", amount: 19400, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비" } };
    const { f } = fake(db, o);
    await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F80" }), "B", f);
    const old = db.expense_claim[0];
    Object.assign(old, { status: "이체완료" });
    o.ocr = { date: "2026-12-10", amount: newAmt, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비" };
    await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F81" }), "B", f);
    const nw = db.expense_claim.at(-1)!;
    const f2: typeof fetch = async (input, init) => {
      if (new URL(String(input)).host === "api.anthropic.com") return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [], swap: { new_id: nw.id, old_id: old.id } }) }] });
      return f(input, init);
    };
    assertEquals(await handleExpenseEvent(ENV, msg({ type: "text", text: "방금 거 다시 산 표야 영수증 바꿔줘" }), "B", f2), "swap:diff");
    assertEquals([old.amount, old.status, nw.status], [19400, "이체완료", "취소"]);
    const extra = db.expense_claim.filter((c) => c.id !== old.id && c.id !== nw.id);
    if (want === "up") {
      assertEquals(extra.map((c) => [c.amount, c.status, c.reimburse, c.pay_method]), [[1600, "제출", true, old.pay_method]]);
    } else {
      assertEquals(extra.map((c) => [c.amount, c.status, c.reimburse, c.adjust]), [[-1400, "승인", true, true]]);
    }
  });
}

Deno.test("회계 담당(다른 사람)이 새 영수증을 올리고 '영수증만 바꿔줘' → 다른 직원의 이체된 건도 바꿈 (12/14 석원·박종덕 건)", async () => {
  const db: Db = { expense_people: [{ works_user_id: "u1", name: "박종덕" }, { works_user_id: "u2", name: "서석원" }] };
  const o: any = { ocr: { date: "2026-12-06", amount: 19400, merchant: "한국철도공사", evidence_type: "카드전표", paid_with: "카드", account: "여비교통비", items: "KTX 대전→광명" } };
  const { f, sent } = fake(db, o);
  await handleExpenseEvent(ENV, msg({ type: "image", fileId: "F90" }), "B", f);
  const old = db.expense_claim[0];
  Object.assign(old, { status: "이체완료" });
  const m2 = (content: any) => { const ev: any = msg(content); ev.source = { ...ev.source, userId: "u2" }; return ev; };
  o.ocr = { ...o.ocr, date: "2026-12-10" };
  await handleExpenseEvent(ENV, m2({ type: "image", fileId: "F91" }), "B", f);
  const nw = db.expense_claim.at(-1)!;
  assertEquals(nw.works_user_id, "u2");
  let asked = "";
  const f2: typeof fetch = async (input, init) => {
    if (new URL(String(input)).host === "api.anthropic.com") { asked = String(init!.body); return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "", cancel_ids: [], spender_ids: [], spender_name: "", fixes: [], swap: { new_id: nw.id, old_id: old.id } }) }] }); }
    return f(input, init);
  };
  assertEquals(await handleExpenseEvent(ENV, m2({ type: "text", text: "<m userNo=\"1\">@사건관리 도우미</m> 방금 올린 건 KTX 다시 산 거야, 영수증만 바꿔줘" }), "B", f2), "swap");
  assert(asked.includes(`#${old.id} 박종덕 건`), asked.slice(0, 2000));
  assertEquals([old.status, old.spent_on, nw.status], ["이체완료", "2026-12-10", "취소"]);
  assert(String(sent.at(-1).text).includes("영수증을 바꿨어요"));
});
