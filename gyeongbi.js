/* 법무법인 정서 — 경비정산 (gyeongbi.js)
   ───────────────────────────────────────────────────────────────
   목적: 웍스 '경비' 방에 변호사·직원이 올린 영수증(봇이 자동 접수)을 회계 담당이
         확인·승인·반려하고, 급여계좌 이체완료를 표시하고, 세무대리인께 보낼
         월·연 단위 자료(엑셀 + 증빙 ZIP)를 한 번에 내려받는 화면.

   권한: 회계 전용 계정(Supabase Auth, expense_admin 표)으로만 열린다.
         직원 공용 로그인과 섞이지 않게 이 화면만 따로 로그인한다(storageKey 'js_auth_gb').
         공용 계정은 홈 메뉴의 '확인 대기 건수'만 본다(expense_pending_count).

   탭:   확인 대기 · 이체 · 세무사 자료 · 전체 내역 · 사람
   의존: index.html 전역 SUPABASE_URL·SUPABASE_KEY·getSB() · supabase-js(CDN)
         SheetJS(xlsx, 필요할 때 cdnjs에서) · JSZip(필요할 때 jsdelivr에서)
   DB:   supabase/migrations/20261204a_expense.sql
   봇:   supabase/functions/works-bot-callback/expense.ts · 알림: supabase/functions/expense-notify
   진입: window.openExpense() / window.closeExpense()
   ─────────────────────────────────────────────────────────────── */
(function () {
  'use strict';

  var ROOT = 'gbScreen', STYLE = 'gb-style', BUCKET = 'expense-receipts';
  var ACCOUNTS = ['여비교통비', '복리후생비', '기업업무추진비', '지급수수료', '세금과공과', '통신비', '도서인쇄비', '소모품비', '차량유지비', '교육훈련비', '기타'];
  var PAYS = ['개인카드', '개인현금', '법인카드', '법인현금'];
  function isCorp(p) { return p === '법인카드' || p === '법인현금'; }   // 법인 돈 → 이체 안 함, 세무 증빙만
  var EVIDENCE = ['카드전표', '현금영수증', '세금계산서', '계산서', '간이영수증', '청첩장·부고', '공공기관 영수증', '기타'];
  var PENDING = ['접수', '정보부족', '제출'];
  var KEEP_WARN = ['중복 의심', '메모 금액과 다름', '날짜 못 읽음', '자동 읽기 못함', '마감 후 접수'];

  var gb = null;          // 회계 계정 전용 Supabase 클라이언트
  var S = { tab: 'wait', claims: [], people: {}, months: {}, sel: null, taxMode: 'month', taxPeriod: '', taxYear: '', allPeriod: '', picked: {}, busy: false };

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function won(n) { return n == null || n === '' ? '-' : Number(n).toLocaleString('ko-KR'); }
  function kstToday() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); }
  function ym(d) { return (d || kstToday()).slice(0, 7); }
  function prevYm(p, k) { var y = +p.slice(0, 4), m = +p.slice(5, 7) - k; while (m < 1) { m += 12; y--; } return y + '-' + String(m).padStart(2, '0'); }
  function md(d) { return d ? (+d.slice(5, 7)) + '/' + (+d.slice(8, 10)) : '-'; }
  // 실제 쓴 사람(spender)이 따로 적혀 있으면 그 사람 기준 ('n:이름' 키)
  // 법인현금(직원 경비 방·법원 비용)은 사람 구분 없이 '법인 재판비용' 하나로 (12/4 석원)
  function cKey(c) { return c.pay_method === '법인현금' ? 'n:법인 재판비용' : c.spender ? 'n:' + c.spender : c.works_user_id; }
  function byName(n) { for (var k in S.people) if (S.people[k].name === n) return S.people[k]; return null; }
  function nameOf(uid) { uid = String(uid || ''); if (uid.indexOf('n:') === 0) return uid.slice(2); var p = S.people[uid]; return p ? p.name : '이름 미등록'; }
  function kindOf(uid) { uid = String(uid || ''); var p = uid.indexOf('n:') === 0 ? byName(uid.slice(2)) : S.people[uid]; return p ? p.kind : ''; }
  function toast(msg) { if (typeof window.fsToast === 'function') window.fsToast(msg); else { var t = document.getElementById('gb-toast'); if (!t) return; t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show'); }, 2200); } }
  function closed(p) { return !!(S.months[p] && S.months[p].closed_at); }

  /* ── 세무 기준 표시 (봇 expense.ts warningsFor 와 같은 규칙) ── */
  function taxWarnings(c) {
    var w = [], amt = Number(c.amount || 0), personal = c.pay_method === '개인카드' || c.pay_method === '개인현금';
    if (amt > 30000 && c.evidence_type === '간이영수증' && c.account !== '세금과공과') w.push('3만원 초과 간이영수증');
    if (c.account === '기업업무추진비' && personal && amt > 30000 && c.evidence_type !== '청첩장·부고') w.push('개인 결제 접대비');
    if (c.evidence_type === '청첩장·부고' && amt > 200000) w.push('경조사비 20만원 초과');
    return w;
  }
  function chipClass(w) { return /접대비|중복|20만원/.test(w) ? 'red' : /간이|마감|다름/.test(w) ? 'amber' : 'gray'; }

  /* ── 스타일 ── */
  function injectStyle() {
    if (document.getElementById(STYLE)) return;
    var css = [
      '#' + ROOT + '{position:fixed;inset:0;z-index:9000;background:#f4f3f0;color:#111;display:none;flex-direction:column;font-family:"Noto Sans KR",var(--font,-apple-system,"Malgun Gothic",sans-serif);}',
      '#' + ROOT + '.open{display:flex;}',
      '.gb-head{display:flex;align-items:center;gap:22px;padding:14px 28px;background:#fff;border-bottom:1px solid #e6e4df;flex-wrap:wrap;}',
      '.gb-brand{display:flex;align-items:center;gap:9px;font-size:17px;font-weight:800;cursor:pointer;background:none;border:0;padding:0;color:inherit;font-family:inherit;}',
      '.gb-nav{display:flex;gap:4px;padding:4px;border-radius:12px;background:#f1f0ec;overflow-x:auto;}',
      '.gb-nav button{border:0;background:transparent;padding:8px 14px;border-radius:9px;color:#6b6860;font:600 13.5px inherit;font-family:inherit;cursor:pointer;white-space:nowrap;display:flex;align-items:center;gap:6px;}',
      '.gb-nav button.on{background:#fff;color:#111;font-weight:700;box-shadow:0 1px 2px rgba(0,0,0,.08);}',
      '.gb-cnt{padding:0 6px;border-radius:999px;background:#b8402d;color:#fff;font:600 11px/18px ui-monospace,monospace;}',
      '.gb-who{margin-left:auto;font-size:12.5px;color:#55524b;padding:6px 12px;border-radius:999px;background:#eef2f8;}',
      '.gb-x{border:0;background:#f1f0ec;width:36px;height:36px;border-radius:10px;cursor:pointer;font-size:18px;}',
      '.gb-body{flex:1;min-height:0;display:flex;gap:18px;padding:20px 28px;overflow:auto;}',
      '.gb-card{background:#fff;border-radius:18px;display:flex;flex-direction:column;min-width:0;}',
      '.gb-main{flex:1 1 0;overflow:hidden;}',
      '.gb-side{flex:0 0 380px;padding:18px;gap:12px;overflow:auto;}',
      '.gb-ttl{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 20px 10px;font-size:15px;font-weight:800;}',
      '.gb-sub{font-size:12.5px;color:#6b6860;font-weight:500;}',
      '.gb-list{overflow:auto;flex:1;}',
      '.gb-row{display:grid;grid-template-columns:1.1fr 1.4fr 1fr 96px 1.2fr;gap:12px;align-items:center;padding:11px 20px;font-size:13px;border-bottom:1px solid #f4f2ee;cursor:pointer;}',
      '.gb-row.hd{font-size:11.5px;color:#8a877f;font-weight:600;cursor:default;border-top:1px solid #f0eeea;}',
      '.gb-row.sel{background:#eef2f8;box-shadow:inset 3px 0 0 #16263f;}',
      '.gb-row small{display:block;font-size:11.5px;color:#6b6860;}',
      '.gb-num{text-align:right;font-family:"IBM Plex Mono",ui-monospace,monospace;font-weight:700;}',
      '.gb-chip{display:inline-block;padding:2px 8px;margin:1px 3px 1px 0;border-radius:999px;font-size:11px;font-weight:600;background:#eef0f3;color:#55524b;}',
      '.gb-chip.red{background:#fbebeb;color:#a02a1e;}.gb-chip.amber{background:#f9eeda;color:#7a4a0a;}.gb-chip.ok{background:#e7f1fb;color:#1a4ea2;}',
      '.gb-empty{padding:40px 20px;text-align:center;color:#8a877f;font-size:13.5px;}',
      '.gb-prev{height:260px;border-radius:14px;background:#f1f0ec;display:flex;align-items:center;justify-content:center;overflow:hidden;}',
      '.gb-prev img{max-width:100%;max-height:100%;object-fit:contain;cursor:zoom-in;}',
      '.gb-prev iframe{width:100%;height:100%;border:0;background:#fff;}',
      '.gb-form{display:grid;grid-template-columns:72px 1fr;row-gap:7px;column-gap:8px;align-items:center;font-size:13px;}',
      '.gb-form label{color:#6b6860;}',
      '.gb-form input,.gb-form select,.gb-form textarea,.gb-in{width:100%;box-sizing:border-box;height:34px;border:1px solid #dedbd4;border-radius:9px;padding:0 10px;font:inherit;font-size:13px;background:#fff;}',
      '.gb-form textarea{height:54px;padding:7px 10px;resize:vertical;}',
      '.gb-btns{display:grid;grid-template-columns:1fr 1fr 1.4fr;gap:8px;margin-top:auto;}',
      '.gb-btn{height:44px;border-radius:12px;border:1px solid #d9d6cf;background:#fff;color:#111;font:700 13.5px inherit;font-family:inherit;cursor:pointer;}',
      '.gb-btn.pri{border:0;background:#16263f;color:#fff;}.gb-btn.red{color:#a02a1e;}.gb-btn:disabled{opacity:.5;cursor:default;}',
      '.gb-note{font-size:11.5px;color:#6b6860;text-align:center;line-height:1.5;}',
      '.gb-pay{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px;padding:6px 20px 20px;}',
      '.gb-pp{display:flex;align-items:center;gap:10px;padding:14px;border-radius:14px;background:#f7f6f3;font-size:13.5px;cursor:pointer;border:1.5px solid transparent;}',
      '.gb-pp.on{border-color:#16263f;background:#eef2f8;}',
      '.gb-pp b.gb-num{margin-left:auto;}',
      '.gb-tax{display:grid;grid-template-columns:1.2fr 1fr;gap:18px;width:100%;align-items:start;}',
      '.gb-tax .gb-card{padding:22px;gap:16px;}',
      '.gb-seg{display:flex;gap:4px;padding:4px;border-radius:10px;background:#f1f0ec;}',
      '.gb-seg button{border:0;background:transparent;padding:6px 14px;border-radius:8px;color:#6b6860;font:600 12.5px inherit;font-family:inherit;cursor:pointer;}',
      '.gb-seg button.on{background:#fff;color:#111;font-weight:700;box-shadow:0 1px 2px rgba(0,0,0,.08);}',
      '.gb-months{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;}',
      '.gb-months button{height:40px;border-radius:10px;border:1px solid #e3e0da;background:#fff;color:#55524b;font:600 13px inherit;font-family:inherit;cursor:pointer;position:relative;}',
      '.gb-months button.on{border:0;background:#16263f;color:#fff;font-weight:700;}',
      '.gb-months button i{position:absolute;top:3px;right:6px;font-style:normal;font-size:10px;}',
      '.gb-sum{display:flex;align-items:flex-end;gap:28px;padding:16px 18px;border-radius:14px;background:#f7f6f3;flex-wrap:wrap;}',
      '.gb-sum span{display:block;font-size:12px;color:#6b6860;}.gb-sum b{font:700 24px "IBM Plex Mono",ui-monospace,monospace;}',
      '.gb-dl{height:56px;border-radius:14px;border:0;background:#16263f;color:#fff;font:700 15px inherit;font-family:inherit;cursor:pointer;}',
      '.gb-dl:disabled{opacity:.55;cursor:default;}',
      '.gb-li{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:12px;background:#f7f6f3;font-size:13px;line-height:1.55;}',
      '.gb-li span{color:#6b6860;}',
      '.gb-login{margin:auto;width:100%;max-width:340px;background:#fff;border-radius:20px;padding:30px 26px;display:flex;flex-direction:column;gap:10px;text-align:center;}',
      '.gb-login h2{margin:0 0 4px;font-size:20px;}.gb-login p{margin:0 0 10px;font-size:13px;color:#6b6860;line-height:1.6;}',
      '.gb-login input{height:48px;border:1px solid #ccc;border-radius:12px;padding:0 14px;font:inherit;font-size:15px;}',
      '.gb-err{min-height:16px;font-size:12px;color:#b8402d;}',
      '.gb-filter{display:flex;gap:8px;align-items:center;}',
      '.gb-filter select{height:32px;border:1px solid #dedbd4;border-radius:9px;padding:0 8px;font:inherit;font-size:13px;}',
      '.gb-people{display:grid;grid-template-columns:1fr 110px 90px 80px;gap:10px;align-items:center;padding:9px 20px;border-bottom:1px solid #f4f2ee;font-size:13px;}',
      '#gb-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:#111;color:#fff;padding:10px 16px;border-radius:12px;font-size:13px;opacity:0;pointer-events:none;transition:opacity .2s;z-index:9100;}',
      '#gb-toast.show{opacity:1;}',
      '#gb-zoom{position:fixed;inset:0;z-index:9200;background:rgba(0,0,0,.82);display:none;align-items:center;justify-content:center;cursor:zoom-out;}',
      '#gb-zoom.show{display:flex;}#gb-zoom img{max-width:94vw;max-height:94vh;}',
      '@media (max-width:900px){.gb-head{padding:12px 14px;gap:10px;}.gb-who{display:none;}.gb-body{flex-direction:column;padding:12px;}',
      '.gb-main{flex:none;max-height:60vh;}.gb-side{flex:none;}.gb-x{margin-left:auto;}.gb-nav{order:3;width:100%;}.gb-row{grid-template-columns:1fr 1fr 84px;}.gb-row>:nth-child(3),.gb-row>:nth-child(5){display:none;}',
      '.gb-tax{grid-template-columns:1fr;}.gb-months{grid-template-columns:repeat(4,minmax(0,1fr));}}'
    ].join('');
    var st = document.createElement('style'); st.id = STYLE; st.textContent = css; document.head.appendChild(st);
  }

  var ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#16263f" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>';

  function ensureUI() {
    injectStyle();
    if (document.getElementById(ROOT)) return;
    var d = document.createElement('div'); d.id = ROOT;
    d.innerHTML = '<div class="gb-head"><button type="button" class="gb-brand" data-act="home" title="새로고침 · 첫 화면">' + ICON + '경비정산</button><nav class="gb-nav" id="gb-nav"></nav>' +
      '<span class="gb-who" id="gb-who"></span><button class="gb-x" data-act="close" aria-label="닫기">✕</button></div>' +
      '<div class="gb-body" id="gb-body"></div><div id="gb-toast"></div><div id="gb-zoom" data-act="unzoom"></div>';
    document.body.appendChild(d);
    d.addEventListener('click', onClick);
    d.addEventListener('change', onChange);
  }

  function client() {
    if (gb) return gb;
    if (!(window.supabase && window.supabase.createClient) || typeof SUPABASE_URL === 'undefined') return null;
    gb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'js_auth_gb' } });
    return gb;
  }

  /* ── 로그인 (회계 계정) ── */
  function renderLogin(msg) {
    document.getElementById('gb-nav').innerHTML = '';
    document.getElementById('gb-who').textContent = '';
    document.getElementById('gb-body').innerHTML =
      '<form class="gb-login" id="gb-login"><h2>회계 계정으로 로그인</h2>' +
      '<p>경비 승인·이체완료는 회계 전용 계정만 할 수 있어요.<br>직원 공용 로그인은 그대로 유지돼요.</p>' +
      '<input type="email" id="gb-email" placeholder="회계 계정 이메일" autocomplete="username" required>' +
      '<input type="password" id="gb-pw" placeholder="비밀번호" autocomplete="current-password" required>' +
      '<div class="gb-err" id="gb-err">' + esc(msg || '') + '</div><button class="gb-btn pri" type="submit">로그인</button></form>';
    var f = document.getElementById('gb-login');
    try { var last = localStorage.getItem('js_gb_email'); if (last) document.getElementById('gb-email').value = last; } catch (e) {}
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var em = document.getElementById('gb-email').value.trim(), pw = document.getElementById('gb-pw').value;
      var err = document.getElementById('gb-err'); err.textContent = '확인 중…';
      client().auth.signInWithPassword({ email: em, password: pw }).then(function (r) {
        if (r.error) { err.textContent = '이메일 또는 비밀번호가 맞지 않아요.'; return; }
        try { localStorage.setItem('js_gb_email', em); } catch (x) {}
        start();
      });
    });
  }

  async function start() {
    var c = client();
    if (!c) { document.getElementById('gb-body').innerHTML = '<div class="gb-empty">잠시 뒤 다시 열어 주세요 (연결 준비 중).</div>'; return; }
    var s = await c.auth.getSession();
    if (!s.data || !s.data.session) return renderLogin();
    var a = await c.rpc('is_expense_admin');
    if (a.error || a.data !== true) { await c.auth.signOut(); return renderLogin('이 계정은 회계 계정으로 등록되지 않았어요.'); }
    document.getElementById('gb-who').innerHTML = esc(s.data.session.user.email || '회계 계정') + ' · <a href="#" data-act="logout" style="color:inherit">로그아웃</a>';
    await load();
  }

  async function load() {
    var c = client();
    document.getElementById('gb-body').innerHTML = '<div class="gb-empty" style="margin:auto">불러오는 중…</div>';
    var from = prevYm(ym(), 24);
    var q = await Promise.all([
      c.from('expense_claim').select('*, expense_file(id,storage_path,file_name,content_type,size_bytes)')
        .eq('hidden', false).or('period.gte.' + from + ',status.in.(접수,정보부족,제출,승인)').order('spent_on', { ascending: true }).order('id').limit(5000),
      c.from('expense_people').select('*'),
      c.from('expense_month').select('*')
    ]);
    if (q[0].error) { document.getElementById('gb-body').innerHTML = '<div class="gb-empty">불러오지 못했어요: ' + esc(q[0].error.message) + '</div>'; return; }
    S.claims = q[0].data || [];
    S.people = {}; (q[1].data || []).forEach(function (p) { S.people[p.works_user_id] = p; });
    S.months = {}; (q[2].data || []).forEach(function (m) { S.months[m.period] = m; });
    if (!S.taxPeriod) S.taxPeriod = prevYm(ym(), 1);
    if (!S.taxYear) S.taxYear = ym().slice(0, 4);
    if (!S.allPeriod) S.allPeriod = ym();
    render();
    syncBadge(S.claims.filter(function (x) { return x.status === '제출' || x.status === '정보부족'; }).length);
  }

  function byTab() {
    if (S.tab === 'wait') return S.claims.filter(function (c) { return PENDING.indexOf(c.status) >= 0; });
    if (S.tab === 'all') return S.claims.filter(function (c) { return c.period === S.allPeriod; });
    return [];
  }

  function render() {
    var nWait = S.claims.filter(function (c) { return PENDING.indexOf(c.status) >= 0; }).length;
    var nPay = S.claims.filter(function (c) { return c.status === '승인' && c.reimburse; }).length;
    var tabs = [['wait', '확인 대기', nWait], ['pay', '이체', nPay], ['tax', '세무사 자료'], ['all', '전체 내역'], ['people', '사람']];
    document.getElementById('gb-nav').innerHTML = tabs.map(function (t) {
      return '<button data-act="tab" data-tab="' + t[0] + '" class="' + (S.tab === t[0] ? 'on' : '') + '">' + t[1] + (t[2] ? ' <span class="gb-cnt">' + t[2] + '</span>' : '') + '</button>';
    }).join('');
    var body = document.getElementById('gb-body');
    if (S.tab === 'pay') body.innerHTML = payHtml();
    else if (S.tab === 'tax') body.innerHTML = taxHtml();
    else if (S.tab === 'people') body.innerHTML = peopleHtml();
    else { body.innerHTML = listHtml(); if (S.sel) loadPreview(S.sel); }
  }

  /* ── 확인 대기 · 전체 내역: 목록 + 오른쪽 상세 ── */
  function listHtml() {
    var list = byTab();
    if (S.sel && !list.some(function (c) { return c.id === S.sel; })) S.sel = null;
    if (!S.sel && list.length && S.tab === 'wait') S.sel = list[0].id;
    var title = S.tab === 'wait' ? '확인 대기 ' + list.length + '건' : '전체 내역';
    var filter = '';
    if (S.tab === 'all') {
      var opts = ''; for (var i = 0; i < 24; i++) { var p = prevYm(ym(), i); opts += '<option value="' + p + '"' + (p === S.allPeriod ? ' selected' : '') + '>' + p.replace('-', '년 ') + '월' + (closed(p) ? ' (마감)' : '') + '</option>'; }
      filter = '<span class="gb-filter"><select data-chg="allPeriod">' + opts + '</select><span class="gb-sub">' + list.length + '건 · ' + won(sum(list)) + '원</span></span>';
    } else filter = '<span class="gb-sub">웍스 경비 방에서 자동 접수</span>';
    var rows = list.map(function (c) {
      var chips = statusChip(c) + (c.warnings || []).map(function (w) { return '<span class="gb-chip ' + chipClass(w) + '">' + esc(w) + '</span>'; }).join('');
      return '<div class="gb-row' + (c.id === S.sel ? ' sel' : '') + '" data-act="pick" data-id="' + c.id + '">' +
        '<div><b>' + esc(nameOf(cKey(c))) + '</b><small>' + esc(kindOf(cKey(c)) || '') + ' · ' + md(c.spent_on) + '</small></div>' +
        '<div>' + esc(c.memo || c.merchant || '-') + '<small>' + esc((c.merchant || '상호 모름') + ' · ' + (c.account || '계정 미정')) + '</small></div>' +
        '<div>' + esc(c.pay_method || '결제 미정') + (c.pay_method ? (c.reimburse ? ' · 환급' : '') : '') + '</div>' +
        '<div class="gb-num">' + won(c.amount) + '</div><div>' + (chips || '<span class="gb-chip ok">문제 없음</span>') + '</div></div>';
    }).join('');
    var main = '<section class="gb-card gb-main"><div class="gb-ttl">' + title + filter + '</div>' +
      '<div class="gb-row hd"><span>제출자</span><span>메모 · 상호</span><span>결제</span><span style="text-align:right">금액</span><span>확인</span></div>' +
      '<div class="gb-list">' + (rows || '<div class="gb-empty">' + (S.tab === 'wait' ? '확인할 영수증이 없어요.' : '이 달 내역이 없어요.') + '</div>') + '</div></section>';
    return main + '<aside class="gb-card gb-side" id="gb-side">' + sideHtml(S.claims.find(function (c) { return c.id === S.sel; })) + '</aside>';
  }
  function statusChip(c) {
    if (c.status === '제출') return '';
    var cls = c.status === '반려' ? 'red' : c.status === '정보부족' || c.status === '접수' ? 'amber' : 'ok';
    return '<span class="gb-chip ' + cls + '">' + esc(c.status) + '</span>';
  }
  function sum(list) { return list.reduce(function (a, c) { return a + Number(c.amount || 0); }, 0); }
  function sel(name, list, v, empty) {
    return '<select name="' + name + '"><option value="">' + (empty || '선택') + '</option>' + list.map(function (x) { return '<option' + (x === v ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join('') + '</select>';
  }

  function sideHtml(c) {
    if (!c) return '<div class="gb-empty">왼쪽에서 영수증을 고르세요.</div>';
    var lock = closed(c.period), done = ['승인', '이체완료'].indexOf(c.status) >= 0;
    var ocr = c.ocr || {};
    return '<div class="gb-ttl" style="padding:0"><span>' + esc(nameOf(cKey(c))) + (c.spender ? ' (올린 사람 ' + esc(nameOf(c.works_user_id)) + ')' : '') + ' · ' + esc(c.memo || c.merchant || '영수증') + '</span>' +
      '<span class="gb-sub">' + esc(new Date(c.created_at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })) + ' 접수</span></div>' +
      '<div class="gb-prev" id="gb-prev"><span class="gb-sub">' + ((c.expense_file || []).length ? '불러오는 중…' : '증빙 파일 없음') + '</span></div>' +
      ((c.expense_file || []).length > 1 ? '<div class="gb-sub" id="gb-files"></div>' : '') +
      '<form class="gb-form" id="gb-form">' +
      '<label>날짜</label><input type="date" name="spent_on" value="' + esc(c.spent_on || '') + '">' +
      '<label>금액</label><input type="number" name="amount" min="0" step="1" value="' + esc(c.amount == null ? '' : c.amount) + '">' +
      '<label>상호</label><input name="merchant" value="' + esc(c.merchant || '') + '">' +
      '<label>사업자번호</label><input name="biz_no" value="' + esc(c.biz_no || '') + '" placeholder="000-00-00000">' +
      '<label>계정과목</label>' + sel('account', ACCOUNTS, c.account) +
      '<label>결제</label>' + sel('pay_method', PAYS, c.pay_method) +
      '<label>증빙</label>' + sel('evidence_type', EVIDENCE, c.evidence_type) +
      '<label>사건번호</label><input name="case_no" value="' + esc(c.case_no || '') + '">' +
      '<label>메모</label><textarea name="memo">' + esc(c.memo || '') + '</textarea>' +
      (c.reject_reason ? '<label>반려 사유</label><div>' + esc(c.reject_reason) + '</div>' : '') +
      (ocr.items ? '<label>자동 읽기</label><div class="gb-sub">' + esc([ocr.items, ocr.amount ? won(ocr.amount) + '원' : '', ocr.date].filter(Boolean).join(' · ')) + '</div>' : '') +
      '</form>' +
      '<div id="gb-reject" hidden><input class="gb-in" id="gb-reason" placeholder="반려 사유 (웍스로 본인에게 전달)"></div>' +
      (lock ? '<div class="gb-note">' + esc(c.period) + '은 마감된 달이라 고칠 수 없어요. 세무사 자료 탭에서 마감을 풀 수 있어요.</div>' :
        '<div class="gb-btns"><button class="gb-btn" data-act="save" data-id="' + c.id + '">저장</button>' +
        '<button class="gb-btn red" data-act="reject" data-id="' + c.id + '"' + (c.status === '이체완료' ? ' disabled' : '') + '>반려</button>' +
        '<button class="gb-btn pri" data-act="approve" data-id="' + c.id + '"' + (done ? ' disabled' : '') + '>' + (done ? esc(c.status) : '승인') + '</button></div>' +
        '<div class="gb-note">반려하면 사유가 웍스로 ' + esc(nameOf(c.works_user_id)) + ' 님에게 전달됩니다' + (c.status === '승인' ? ' · 승인 취소는 반려로' : '') + '</div>');
  }

  var _prevReq = 0;
  async function loadPreview(id) {
    var c = S.claims.find(function (x) { return x.id === id; });
    var box = document.getElementById('gb-prev');
    if (!c || !box || !(c.expense_file || []).length) return;
    var my = ++_prevReq;
    var files = c.expense_file.slice().sort(function (a, b) { return a.id - b.id; });
    var r = await client().storage.from(BUCKET).createSignedUrls(files.map(function (f) { return f.storage_path; }), 300);
    if (my !== _prevReq) return;
    if (r.error || !r.data) { box.innerHTML = '<span class="gb-sub">미리보기를 못 불러왔어요</span>'; return; }
    var urls = r.data.map(function (x) { return x.signedUrl; });
    var show = function (i) {
      var f = files[i], u = urls[i];
      if (!u) { box.innerHTML = '<span class="gb-sub">파일 없음</span>'; return; }
      if (/^image\/(jpeg|png|gif|webp)/.test(f.content_type || '')) box.innerHTML = '<img src="' + esc(u) + '" alt="영수증" data-act="zoom">';
      else if (f.content_type === 'application/pdf') box.innerHTML = '<iframe src="' + esc(u) + '" title="영수증 PDF"></iframe>';
      else box.innerHTML = '<a class="gb-btn" style="display:flex;align-items:center;padding:0 16px;text-decoration:none" href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(f.file_name || '파일') + ' 열기</a>';
    };
    show(0);
    var fl = document.getElementById('gb-files');
    if (fl) {
      fl.innerHTML = '증빙 ' + files.length + '장: ' + files.map(function (f, i) { return '<a href="#" data-act="file" data-i="' + i + '">' + (i + 1) + '</a>'; }).join(' · ');
      fl._show = show;
    }
  }

  function formVals() {
    var f = document.getElementById('gb-form'), o = {};
    ['spent_on', 'merchant', 'biz_no', 'account', 'pay_method', 'evidence_type', 'case_no', 'memo'].forEach(function (k) { var v = f.elements[k].value.trim(); o[k] = v || null; });
    var a = f.elements.amount.value.trim(); o.amount = a === '' ? null : Math.max(0, Math.round(Number(a)));
    if (o.spent_on) o.period = o.spent_on.slice(0, 7);
    if (o.pay_method) o.reimburse = !isCorp(o.pay_method);
    return o;
  }

  async function update(id, patch, action) {
    var r = await client().from('expense_claim').update(patch).eq('id', id).select('*, expense_file(id,storage_path,file_name,content_type,size_bytes)');
    if (r.error) { toast(/마감/.test(r.error.message) ? '마감된 달이라 고칠 수 없어요' : '저장 실패: ' + r.error.message); return null; }
    var n = r.data && r.data[0];
    if (!n) { toast('저장되지 않았어요 (권한 확인)'); return null; }
    var i = S.claims.findIndex(function (x) { return x.id === id; });
    if (i >= 0) S.claims[i] = n;
    client().from('expense_log').insert({ claim_id: id, action: action, detail: patch }).then(function () {});
    return n;
  }

  async function save(id, andThen) {
    var c = S.claims.find(function (x) { return x.id === id; }); if (!c) return null;
    var v = formVals(), merged = Object.assign({}, c, v);
    v.warnings = (c.warnings || []).filter(function (w) { return KEEP_WARN.indexOf(w) >= 0; }).concat(taxWarnings(merged));
    if (PENDING.indexOf(c.status) >= 0) v.status = merged.amount && merged.spent_on && merged.pay_method ? '제출' : '정보부족';
    var n = await update(id, v, andThen || '수정');
    if (n && !andThen) { toast('저장했어요'); render(); }
    return n;
  }

  async function approve(id) {
    var c = await save(id, '승인 전 저장'); if (!c) return;
    if (!c.amount || !c.spent_on || !c.pay_method || !c.account) { toast('날짜·금액·결제·계정과목을 채워야 승인할 수 있어요'); render(); return; }
    var n = await update(id, { status: '승인', reviewed_at: new Date().toISOString(), reject_reason: null, reimburse: !isCorp(c.pay_method) }, '승인');
    if (n) { toast(n.reimburse ? '승인 · 이체 탭에 올렸어요' : '승인 · 법인 결제라 이체 없음 (세무 증빙만)'); S.sel = null; render(); syncBadgeFromState(); }
  }

  async function reject(id) {
    var box = document.getElementById('gb-reject'), inp = document.getElementById('gb-reason');
    if (box.hidden) { box.hidden = false; inp.focus(); toast('사유를 쓰고 반려를 한 번 더 누르세요'); return; }
    var why = inp.value.trim(); if (!why) { inp.focus(); return; }
    var n = await update(id, { status: '반려', reject_reason: why, reviewed_at: new Date().toISOString() }, '반려');
    if (!n) return;
    notify('reject', [id]);
    toast('반려했어요 · 웍스로 알렸어요'); S.sel = null; render(); syncBadgeFromState();
  }

  async function notify(kind, ids) {
    try {
      var r = await client().functions.invoke('expense-notify', { body: { kind: kind, ids: ids } });
      if (r.error) toast('웍스 알림 실패 (처리는 저장됨)');
    } catch (e) { toast('웍스 알림 실패 (처리는 저장됨)'); }
  }

  /* ── 이체 ── */
  function payGroups() {
    var g = {};
    S.claims.forEach(function (c) {
      if (c.status !== '승인' || !c.reimburse) return;
      (g[cKey(c)] = g[cKey(c)] || []).push(c);
    });
    return g;
  }
  function payHtml() {
    var g = payGroups(), keys = Object.keys(g).sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b), 'ko'); });
    var total = 0, picked = 0;
    var cards = keys.map(function (k) {
      var s = sum(g[k]); total += s; if (S.picked[k]) picked += s;
      return '<div class="gb-pp' + (S.picked[k] ? ' on' : '') + '" data-act="pickpay" data-u="' + esc(k) + '"><input type="checkbox"' + (S.picked[k] ? ' checked' : '') + ' tabindex="-1">' +
        '<span><b>' + esc(nameOf(k)) + '</b> · ' + g[k].length + '건<br><small class="gb-sub">' + esc(g[k].map(function (c) { return md(c.spent_on); }).join(', ')) + '</small></span><b class="gb-num">' + won(s) + '원</b></div>';
    }).join('');
    return '<section class="gb-card gb-main" style="overflow:auto"><div class="gb-ttl">이체할 금액 (승인된 개인 결제)<span class="gb-sub">합계 ' + won(total) + '원</span></div>' +
      (cards ? '<div class="gb-pay">' + cards + '</div>' : '<div class="gb-empty">이체할 건이 없어요.</div>') +
      '<div style="padding:0 20px 20px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
      '<button class="gb-btn pri" style="padding:0 22px" data-act="paid"' + (picked ? '' : ' disabled') + '>선택한 사람 이체완료' + (picked ? ' · ' + won(picked) + '원' : '') + '</button>' +
      '<span class="gb-note">급여계좌로 보낸 뒤 누르세요. 웍스로 본인에게 "보냈어요"가 갑니다.</span></div></section>';
  }
  async function markPaid() {
    var g = payGroups(), ids = [];
    Object.keys(S.picked).forEach(function (k) { if (S.picked[k] && g[k]) g[k].forEach(function (c) { ids.push(c.id); }); });
    if (!ids.length) return;
    if (!window.confirm(ids.length + '건을 이체완료로 표시하고 웍스로 알릴까요?')) return;
    var now = new Date().toISOString();
    var r = await client().from('expense_claim').update({ status: '이체완료', paid_at: now }).in('id', ids).eq('status', '승인').select('id');
    if (r.error) { toast('실패: ' + r.error.message); return; }
    var done = (r.data || []).map(function (x) { return x.id; });
    S.claims.forEach(function (c) { if (done.indexOf(c.id) >= 0) { c.status = '이체완료'; c.paid_at = now; } });
    client().from('expense_log').insert(done.map(function (id) { return { claim_id: id, action: '이체완료' }; })).then(function () {});
    S.picked = {};
    notify('paid', done);
    toast(done.length + '건 이체완료 · 웍스로 알렸어요'); render();
  }

  /* ── 세무사 자료 ── */
  function taxSet() {
    var inSel = S.taxMode === 'month' ? function (c) { return c.period === S.taxPeriod; } : function (c) { return c.period.slice(0, 4) === S.taxYear; };
    var all = S.claims.filter(inSel);
    return {
      ok: all.filter(function (c) { return c.status === '승인' || c.status === '이체완료'; }),
      waiting: all.filter(function (c) { return PENDING.indexOf(c.status) >= 0; }).length
    };
  }
  function zipName() { return S.taxMode === 'month' ? '정서_경비자료_' + S.taxPeriod + '.zip' : '정서_경비자료_' + S.taxYear + '년.zip'; }
  function taxHtml() {
    var t = taxSet(), mbtn = '';
    if (S.taxMode === 'month') {
      for (var i = 11; i >= 0; i--) {
        var p = prevYm(ym(), i), cur = p === ym();
        mbtn += '<button data-act="taxp" data-p="' + p + '" class="' + (p === S.taxPeriod ? 'on' : '') + '">' + (+p.slice(5)) + '월' + (cur ? ' 진행 중' : '') + (closed(p) ? '<i>🔒</i>' : '') + '</button>';
      }
    } else {
      var y = +ym().slice(0, 4);
      for (var j = 0; j < 3; j++) mbtn += '<button data-act="taxy" data-y="' + (y - j) + '" class="' + (String(y - j) === S.taxYear ? 'on' : '') + '">' + (y - j) + '년</button>';
    }
    var lockBtn = S.taxMode === 'month' ? (closed(S.taxPeriod)
      ? '<button class="gb-btn" data-act="unlock">' + (+S.taxPeriod.slice(5)) + '월 마감 풀기</button>'
      : '<button class="gb-btn" data-act="lock"' + (t.waiting ? ' title="확인 대기 건이 있어요"' : '') + '>보낸 뒤 ' + (+S.taxPeriod.slice(5)) + '월 마감으로 잠그기</button>') : '';
    var ex = S.taxMode === 'month' && S.months[S.taxPeriod] && S.months[S.taxPeriod].exported_at;
    return '<div class="gb-tax"><section class="gb-card"><div style="display:flex;align-items:center;justify-content:space-between"><b style="font-size:17px">세무대리인께 보낼 자료</b>' +
      '<div class="gb-seg"><button data-act="taxmode" data-m="month" class="' + (S.taxMode === 'month' ? 'on' : '') + '">월 단위</button><button data-act="taxmode" data-m="year" class="' + (S.taxMode === 'year' ? 'on' : '') + '">연 단위</button></div></div>' +
      '<div class="gb-months">' + mbtn + '</div>' +
      '<div class="gb-sum"><div><span>담길 영수증</span><b>' + t.ok.length + '건</b></div><div><span>합계</span><b>' + won(sum(t.ok)) + '원</b></div>' +
      (t.waiting ? '<span class="gb-chip amber" style="margin-left:auto">확인 대기 ' + t.waiting + '건은 빠짐</span>' : '') + '</div>' +
      '<button class="gb-dl" data-act="download" id="gb-dl"' + (t.ok.length ? '' : ' disabled') + '>⬇ ' + esc(zipName()) + ' 내려받기</button>' +
      '<div class="gb-note">내려받은 파일을 그대로 세무대리인께 보내시면 됩니다' + (ex ? ' · 마지막 내려받기 ' + esc(new Date(ex).toLocaleDateString('ko-KR')) : '') + '</div>' + lockBtn + '</section>' +
      '<section class="gb-card"><b style="font-size:15px">ZIP 안에 들어가는 것</b>' +
      '<div class="gb-li"><div><b>경비자료 엑셀</b><br><span>경비 명세 · 계정과목별 합계 · 사람별 정산 합계 (시트 3개)</span></div></div>' +
      '<div class="gb-li"><div><b>증빙/</b><br><span>2026-11_001_김OO_복리후생비_12000.jpg 처럼 엑셀 번호와 같은 이름</span></div></div>' +
      '<div class="gb-li"><div><b>확인 필요 표시</b><br><span>3만원 초과 간이영수증, 개인 결제 접대비, 경조사비 20만원 초과 등은 엑셀 \'확인 필요\' 칸에 표시</span></div></div>' +
      '<div class="gb-note" style="text-align:left">연 단위를 고르면 월별 시트 12개와 1년 계정과목·사람별 합계, 월별 증빙 폴더가 한 파일로 묶입니다. 개인카드 결제분은 부가세 신고 때 \'신용카드매출전표등 수령명세서\'에 쓰이니 사업자번호를 채워 두면 좋아요.</div></section></div>';
  }

  function loadScript(src, globalName) {
    return new Promise(function (res, rej) {
      if (window[globalName]) return res(window[globalName]);
      var s = document.createElement('script'); s.src = src;
      s.onload = function () { res(window[globalName]); }; s.onerror = function () { rej(new Error(globalName + ' 로드 실패')); };
      document.head.appendChild(s);
    });
  }
  function safe(s) { return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 20) || '미상'; }
  function extOf(f) { var m = String(f.storage_path || f.file_name || '').match(/\.([a-z0-9]{1,6})$/i); return m ? m[1].toLowerCase() : 'bin'; }

  function detailRows(list, period) {
    return list.map(function (c, i) {
      var no = period + '_' + String(i + 1).padStart(3, '0');
      var files = (c.expense_file || []).slice().sort(function (a, b) { return a.id - b.id; });
      c._no = no;
      c._names = files.map(function (f, k) { return no + '_' + safe(nameOf(cKey(c))) + '_' + safe(c.account) + '_' + (c.amount || 0) + (k ? '_' + (k + 1) : '') + '.' + extOf(f); });
      return {
        '번호': no, '결제일': c.spent_on, '이름': nameOf(cKey(c)), '구분': kindOf(cKey(c)), '계정과목': c.account, '상호': c.merchant || '',
        '사업자번호': c.biz_no || '', '증빙': c.evidence_type || '', '결제수단': c.pay_method || '', '금액': Number(c.amount || 0), '부가세': c.vat ? Number(c.vat) : '',
        '환급': c.reimburse ? '환급' : '', '상태': c.status, '이체일': c.paid_at ? c.paid_at.slice(0, 10) : '', '사건번호': c.case_no || '', '메모': c.memo || '',
        '확인 필요': (c.warnings || []).join(', '), '증빙 파일': c._names.join(', ')
      };
    });
  }
  function accountRows(list) {
    var by = {};
    list.forEach(function (c) {
      var k = c.account || '기타', o = by[k] = by[k] || { '계정과목': k, '건수': 0, '합계': 0, '법인카드': 0, '법인현금': 0, '개인 결제(환급)': 0, '확인 필요 건수': 0 };
      o['건수']++; o['합계'] += Number(c.amount || 0);
      if (isCorp(c.pay_method)) o[c.pay_method] += Number(c.amount || 0); else o['개인 결제(환급)'] += Number(c.amount || 0);
      if ((c.warnings || []).length) o['확인 필요 건수']++;
    });
    var rows = ACCOUNTS.filter(function (a) { return by[a]; }).map(function (a) { return by[a]; });
    rows.push({ '계정과목': '합계', '건수': list.length, '합계': sum(list), '법인카드': sum(list.filter(function (c) { return c.pay_method === '법인카드'; })), '법인현금': sum(list.filter(function (c) { return c.pay_method === '법인현금'; })), '개인 결제(환급)': sum(list.filter(function (c) { return !isCorp(c.pay_method); })), '확인 필요 건수': list.filter(function (c) { return (c.warnings || []).length; }).length });
    return rows;
  }
  function personRows(list) {
    var by = {};
    list.forEach(function (c) {
      var o = by[cKey(c)] = by[cKey(c)] || { '이름': nameOf(cKey(c)), '구분': kindOf(cKey(c)), '건수': 0, '합계': 0, '환급액': 0, '이체완료액': 0, '법인 결제': 0 };
      var a = Number(c.amount || 0); o['건수']++; o['합계'] += a;
      if (c.reimburse) { o['환급액'] += a; if (c.status === '이체완료') o['이체완료액'] += a; } else o['법인 결제'] += a;
    });
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return a['이름'].localeCompare(b['이름'], 'ko'); });
  }
  function sheet(XLSX, rows, header) {
    var ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{}], { header: header });
    ws['!cols'] = header.map(function (h) { return { wch: /메모|증빙 파일|확인 필요/.test(h) ? 36 : /상호/.test(h) ? 18 : 12 }; });
    return ws;
  }
  var H_DETAIL = ['번호', '결제일', '이름', '구분', '계정과목', '상호', '사업자번호', '증빙', '결제수단', '금액', '부가세', '환급', '상태', '이체일', '사건번호', '메모', '확인 필요', '증빙 파일'];
  var H_ACC = ['계정과목', '건수', '합계', '법인카드', '법인현금', '개인 결제(환급)', '확인 필요 건수'];
  var H_PER = ['이름', '구분', '건수', '합계', '환급액', '이체완료액', '법인 결제'];

  async function download() {
    if (S.busy) return;
    var btn = document.getElementById('gb-dl'), label = btn.textContent;
    var t = taxSet(); if (!t.ok.length) return;
    S.busy = true; btn.disabled = true;
    try {
      btn.textContent = '도구 불러오는 중…';
      var XLSX = await loadScript('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js', 'XLSX');
      var JSZip = await loadScript('https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js', 'JSZip');
      var wb = XLSX.utils.book_new(), zip = new JSZip(), jobs = [];
      var sortFn = function (a, b) { return (a.spent_on || '').localeCompare(b.spent_on || '') || a.id - b.id; };
      if (S.taxMode === 'month') {
        var list = t.ok.slice().sort(sortFn);
        XLSX.utils.book_append_sheet(wb, sheet(XLSX, detailRows(list, S.taxPeriod), H_DETAIL), '경비 명세');
        XLSX.utils.book_append_sheet(wb, sheet(XLSX, accountRows(list), H_ACC), '계정과목별 합계');
        XLSX.utils.book_append_sheet(wb, sheet(XLSX, personRows(list), H_PER), '사람별 정산 합계');
        list.forEach(function (c) { (c.expense_file || []).slice().sort(function (a, b) { return a.id - b.id; }).forEach(function (f, k) { jobs.push({ path: f.storage_path, name: '증빙/' + c._names[k] }); }); });
      } else {
        for (var m = 1; m <= 12; m++) {
          var p = S.taxYear + '-' + String(m).padStart(2, '0');
          var ml = t.ok.filter(function (c) { return c.period === p; }).sort(sortFn);
          XLSX.utils.book_append_sheet(wb, sheet(XLSX, detailRows(ml, p), H_DETAIL), m + '월');
          ml.forEach(function (c) { (c.expense_file || []).slice().sort(function (a, b) { return a.id - b.id; }).forEach(function (f, k) { jobs.push({ path: f.storage_path, name: '증빙/' + p + '/' + c._names[k] }); }); });
        }
        XLSX.utils.book_append_sheet(wb, sheet(XLSX, accountRows(t.ok), H_ACC), '연간 계정과목 합계');
        XLSX.utils.book_append_sheet(wb, sheet(XLSX, personRows(t.ok), H_PER), '연간 사람별 합계');
      }
      var xname = S.taxMode === 'month' ? '경비자료_' + S.taxPeriod + '.xlsx' : '경비자료_' + S.taxYear + '년.xlsx';
      zip.file(xname, XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
      // 증빙 파일: 5분짜리 주소를 100개씩 받아 차례로 내려받음
      var miss = [];
      for (var i = 0; i < jobs.length; i += 100) {
        var part = jobs.slice(i, i + 100);
        var r = await client().storage.from(BUCKET).createSignedUrls(part.map(function (j) { return j.path; }), 600);
        var urls = (r.data || []).map(function (x) { return x.signedUrl; });
        for (var k = 0; k < part.length; k++) {
          btn.textContent = '증빙 모으는 중… ' + (i + k + 1) + '/' + jobs.length;
          try {
            var res = await fetch(urls[k]); if (!res.ok) throw new Error(res.status);
            zip.file(part[k].name, await res.arrayBuffer());
          } catch (e) { miss.push(part[k].name); }
        }
      }
      if (miss.length) zip.file('못 담은 증빙.txt', miss.join('\r\n'));
      btn.textContent = '압축하는 중…';
      var blob = await zip.generateAsync({ type: 'blob' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = zipName();
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
      if (S.taxMode === 'month') {
        var u = await client().from('expense_month').upsert({ period: S.taxPeriod, exported_at: new Date().toISOString(), closed_at: (S.months[S.taxPeriod] || {}).closed_at || null }).select();
        if (!u.error && u.data && u.data[0]) S.months[S.taxPeriod] = u.data[0];
      }
      toast(miss.length ? '내려받았어요 · 증빙 ' + miss.length + '개는 못 담았어요' : '내려받았어요');
    } catch (e) {
      toast('내려받기 실패: ' + (e && e.message || e));
    } finally {
      S.busy = false; btn.disabled = false; btn.textContent = label;
      if (S.tab === 'tax') render();
    }
  }

  async function setLock(on) {
    var p = S.taxPeriod;
    if (on && taxSet().waiting && !window.confirm('확인 대기 건이 있어요. 그래도 ' + (+p.slice(5)) + '월을 마감할까요?')) return;
    if (!on && !window.confirm((+p.slice(5)) + '월 마감을 풀까요? 세무사에게 보낸 뒤 고치면 다시 보내야 해요.')) return;
    var r = await client().from('expense_month').upsert({ period: p, closed_at: on ? new Date().toISOString() : null, exported_at: (S.months[p] || {}).exported_at || null }).select();
    if (r.error) { toast('실패: ' + r.error.message); return; }
    S.months[p] = r.data[0]; toast(on ? (+p.slice(5)) + '월을 마감했어요' : '마감을 풀었어요'); render();
  }

  /* ── 사람 (웍스 사용자 → 이름) ── */
  function peopleHtml() {
    var ids = {};
    Object.keys(S.people).forEach(function (k) { ids[k] = 1; });
    S.claims.forEach(function (c) { ids[c.works_user_id] = 1; });
    var rows = Object.keys(ids).map(function (k) {
      var p = S.people[k] || {}, n = S.claims.filter(function (c) { return c.works_user_id === k; }).length;
      return '<div class="gb-people"><input class="gb-in" data-pid="' + esc(k) + '" data-f="name" value="' + esc(p.name || '') + '" placeholder="이름 미등록">' +
        '<select class="gb-in" data-pid="' + esc(k) + '" data-f="kind"><option' + (p.kind === '변호사' ? ' selected' : '') + '>변호사</option><option' + (p.kind !== '변호사' ? ' selected' : '') + '>직원</option></select>' +
        '<span class="gb-sub">' + n + '건</span><button class="gb-btn" style="height:34px" data-act="psave" data-pid="' + esc(k) + '">저장</button></div>';
    }).join('');
    return '<section class="gb-card gb-main" style="overflow:auto"><div class="gb-ttl">올린 사람<span class="gb-sub">웍스 경비 방에서 \'이름 홍길동\'이라고 쓰면 자동으로 채워져요</span></div>' +
      (rows || '<div class="gb-empty">아직 올린 사람이 없어요.</div>') + '</section>';
  }
  async function savePerson(pid) {
    var name = document.querySelector('[data-pid="' + CSS.escape(pid) + '"][data-f="name"]').value.trim();
    var kind = document.querySelector('[data-pid="' + CSS.escape(pid) + '"][data-f="kind"]').value;
    if (!name) { toast('이름을 쓰세요'); return; }
    var r = await client().from('expense_people').upsert({ works_user_id: pid, name: name, kind: kind }).select();
    if (r.error) { toast('실패: ' + r.error.message); return; }
    S.people[pid] = r.data[0]; toast('저장했어요');
  }

  /* ── 이벤트 ── */
  function onClick(e) {
    var el = e.target.closest('[data-act]'); if (!el) return;
    var act = el.getAttribute('data-act'), id = Number(el.getAttribute('data-id'));
    if (act !== 'zoom' && act !== 'unzoom' && el.tagName === 'A') e.preventDefault();
    if (act === 'close') return window.closeExpense();
    if (act === 'home') {   // 제목 누르면 새로 불러와 첫 화면(확인 대기)으로
      S.tab = 'wait'; S.sel = null;
      client().auth.getSession().then(function (r) { if (!r.data.session) return renderLogin(); return load(); });
      return;
    }
    if (act === 'logout') { client().auth.signOut().then(function () { S.claims = []; renderLogin(); }); return; }
    if (act === 'tab') { S.tab = el.getAttribute('data-tab'); S.sel = null; return render(); }
    if (act === 'pick') { S.sel = id; document.querySelectorAll('.gb-row.sel').forEach(function (r) { r.classList.remove('sel'); }); el.classList.add('sel'); document.getElementById('gb-side').innerHTML = sideHtml(S.claims.find(function (c) { return c.id === id; })); loadPreview(id); return; }
    if (act === 'save') return save(id);
    if (act === 'approve') return approve(id);
    if (act === 'reject') return reject(id);
    if (act === 'file') { var fl = document.getElementById('gb-files'); if (fl && fl._show) fl._show(Number(el.getAttribute('data-i'))); return; }
    if (act === 'zoom') { var z = document.getElementById('gb-zoom'); z.innerHTML = '<img src="' + esc(el.getAttribute('src')) + '" alt="">'; z.classList.add('show'); return; }
    if (act === 'unzoom') { el.classList.remove('show'); el.innerHTML = ''; return; }
    if (act === 'pickpay') { var u = el.getAttribute('data-u'); S.picked[u] = !S.picked[u]; return render(); }
    if (act === 'paid') return markPaid();
    if (act === 'taxmode') { S.taxMode = el.getAttribute('data-m'); return render(); }
    if (act === 'taxp') { S.taxPeriod = el.getAttribute('data-p'); return render(); }
    if (act === 'taxy') { S.taxYear = el.getAttribute('data-y'); return render(); }
    if (act === 'download') return download();
    if (act === 'lock') return setLock(true);
    if (act === 'unlock') return setLock(false);
    if (act === 'psave') return savePerson(el.getAttribute('data-pid'));
  }
  function onChange(e) {
    var k = e.target.getAttribute('data-chg');
    if (k === 'allPeriod') { S.allPeriod = e.target.value; S.sel = null; render(); }
  }
  function onEsc(e) {
    if (e.key !== 'Escape') return;
    var z = document.getElementById('gb-zoom'); if (z && z.classList.contains('show')) { z.classList.remove('show'); return; }
    window.closeExpense();
  }

  /* ── 홈 메뉴 빨간 숫자 (공용 계정도 건수만) ── */
  function syncBadge(n) {
    var b = document.getElementById('hp-badge-gyeongbi');
    if (b) { b.textContent = n > 99 ? '99+' : String(n || ''); b.hidden = !n; }
    if (typeof window.hpSyncMenuDot === 'function') window.hpSyncMenuDot();
  }
  function syncBadgeFromState() { syncBadge(S.claims.filter(function (x) { return x.status === '제출' || x.status === '정보부족'; }).length); }
  function refreshBadge() {
    var sb = typeof getSB === 'function' ? getSB() : null; if (!sb) return;
    sb.auth.getSession().then(function (r) {
      if (!r || !r.data || !r.data.session) return;
      sb.rpc('expense_pending_count').then(function (x) { if (!x.error && typeof x.data === 'number') syncBadge(x.data); });
    });
  }

  window.openExpense = function () {
    ensureUI();
    document.getElementById(ROOT).classList.add('open');
    document.addEventListener('keydown', onEsc);
    start();
  };
  window.closeExpense = function () {
    var r = document.getElementById(ROOT); if (r) r.classList.remove('open');
    document.removeEventListener('keydown', onEsc);
    refreshBadge();
  };

  if (typeof document !== 'undefined') {
    var kick = function () { setTimeout(refreshBadge, 1500); setInterval(refreshBadge, 5 * 60e3); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', kick); else kick();
  }
  // 시험용
  if (typeof module !== 'undefined' && module.exports) module.exports = { taxWarnings: taxWarnings, prevYm: prevYm };
})();
