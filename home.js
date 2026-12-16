/* ═══════════════════════════════════════════════════════════════
   home.js — 홈 메뉴 데이터 기반 렌더링 (C 리팩터링 1단계)

   [개념]
   - 메뉴 항목을 MENU 한 곳에 정의(창고)하고,
     PC 그리드 / 폰 리스트 / 전체 기능 화면이 각자 순서를 참조해 그린다.
   - 새 서면 추가 = MENU에 한 줄 + 아래 순서 배열에 id 하나.
   - 겉모습은 기존(v97)과 100% 동일하게 재현하는 것이 목표.

   [범위] 메인 카드 영역만 (사이드바 sb-nav 는 이번 대상 아님, HTML 그대로 유지)
   ═══════════════════════════════════════════════════════════════ */

/* ── 아이콘 SVG 조각 (기존 홈에서 쓰던 것 그대로) ── */
var HOME_ICON = {
  file:    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14,2 14,8 20,8"/>',
  printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  copy:    '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  doc:     '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 11h8M8 15h5"/>',
  list:    '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
  check:   '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  users:   '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>',
  grid:    '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>'
};
function homeIconCls(key, cls, sw) {
  return '<svg class="' + cls + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (sw || '1.8') + '">' + HOME_ICON[key] + '</svg>';
}

/* ── ① 창고: 메뉴 항목 기본 정의 (키커·이름·설명·아이콘·동작) ──
   kicker = PC 스카이/글래스 카드 상단의 카테고리 라벨 */
var MENU = {
  seonim:        { kicker: '소송 · 대리', name: '선임계 작성',   desc: '변호인 선임을 통지해요.',           icon: 'file',    action: 'openSeonimType()' },
  dojang:        { kicker: '형사 · 출력', name: '형사서면 출력', desc: '증거·참고자료 서면을 출력해요.',     icon: 'printer', action: 'openDojang()' },
  yeollam:       { kicker: '기록 · 열람', name: '열람·복사',     desc: '사건 기록을 보고 복사해요.',         icon: 'copy',    action: 'goYeollam()' },
  gukseon:       { kicker: '보수 · 증액', name: '국선보수증액',   desc: '국선변호 보수 증액을 청구해요.',     icon: 'file',    action: 'goGukseon()' },
  pankyul:       { kicker: '판결 · 수령', name: '판결등본교부',   desc: '확정된 판결등본을 받아요.',           icon: 'check',   action: 'goPankyul()' },
  yeongi:        { kicker: '기일 · 연기', name: '기일 연기·보정',   desc: '기일 연기·변경, 보정기한 연기를 신청해요(AI 사유작성).', icon: 'doc',     action: 'goYeongi()', since: '2026-07-11', ai: true },
  chamgo:        { kicker: '형사 · 참고', name: '참고자료',   desc: '탄원서·반성문·합의서 등 참고자료를 제출해요(AI 본문작성).', icon: 'doc',     action: 'goChamgo()', since: '2026-07-11', ai: true },
  contractWrite: { kicker: '거래 · 계약', name: '계약서 작성',   desc: '거래 조건과 책임을 문서로 남겨요.', icon: 'doc',     action: 'openTypeSheet()' },
  contractList:  { kicker: '관리 · 보관', name: '계약서 목록',   desc: '저장된 계약서를 관리해요.',           icon: 'list',    action: 'openContractList()' },
  appeal:        { kicker: '소송 · 불복', name: '항소·상고장',   desc: '판결에 불복해 다시 다퉈요(민가사 AI 취지작성).', icon: 'check',   action: 'goHangso()', ai: true },
  caseManager:   { kicker: '사건 · 관리', name: '사건 관리',     desc: '진행 중인 사건을 한눈에 관리해요.', icon: 'grid',    action: 'goCaseManager()' },
  agreement:     { kicker: '합의 · 조정', name: '합의서 작성',   desc: '합의서 및 처벌불원서를 작성해요.',   icon: 'users',   action: 'goAgreement()', since: '2026-07-23' },
  sasiljo:       { kicker: '조회 · 통신', name: '사실조회신청서', desc: '통신사에 가입자 인적사항을 조회해요(통신사 자동선택).', icon: 'doc', action: 'goSasiljo()', since: '2026-07-24' },
  gyeongbi:      { kicker: '회계 · 경비', name: '경비정산',     desc: '웍스 경비 방 영수증 확인·이체·세무사 자료(회계 계정).', icon: 'list', action: 'openExpense()', since: '2026-12-04' }
};

/* ── ② 화면별 진열 순서 (+ 화면마다 다른 글자는 여기서 지정) ──
   name·desc 를 적어주면 그 화면에서만 기본값을 덮어씀 (미세한 표기 차이 재현용) */

/* PC 홈: 하늘 위 글래스 카드 그리드 (3열 → 좁아지면 자동 줄바꿈).
   계약서 목록·국선(사건 관리)은 상단 필로 옮겨 그리드에서 제외.
   새 서면 추가 = MENU 에 한 줄 + 아래 배열에 id 하나 → 카드가 그대로 늘어남 */
var PC_ORDER = [
  { id: 'seonim' },
  { id: 'contractWrite' },
  { id: 'yeollam' },
  { id: 'appeal' },
  { id: 'pankyul' },
  { id: 'yeongi' },
  { id: 'chamgo' },
  { id: 'agreement' },
  { id: 'sasiljo' },
  { id: 'dojang', kicker: '자료 · 출력', name: '자료출력' },
  { id: 'gukseon' }
];

/* 폰 홈: 계약서 종류 풀스크린 스와이프 카드 (민사–형사–가사–자문, 형사에서 시작) */
var CONTRACT_CARDS = [
  { type: '민사', img: './civil.jpg',    sub: '민사사건 송무위임계약서' },
  { type: '형사', img: './criminal.jpg', sub: '형사사건 송무위임계약서' },
  { type: '가사', img: './family.jpg',   sub: '가사사건 송무위임계약서' },
  { type: '자문', img: './jamun.jpg',    sub: '법률자문계약서' }
];

/* 전체 기능 화면: 폰 홈에 안 올린 나머지 (표기가 조금 다른 것은 name/desc 덮어씀) */
var MORE_ORDER = [
  { id: 'seonim' },
  { id: 'appeal',  name: '항소·상고장 작성' },
  { id: 'yeollam', name: '열람·복사 신청서', desc: '재판기록 열람·복사' },
  { id: 'gukseon', name: '국선보수증액 신청서', desc: '국선변호보수증액등' },
  { id: 'pankyul', name: '판결등본교부청구', desc: '판결등본 교부 청구' },
  { id: 'yeongi', name: '기일 연기·보정', desc: '기일 연기·변경, 보정기한 연기 (AI 사유작성)' },
  { id: 'chamgo', name: '참고자료', desc: '탄원서·반성문·합의서 등 (AI 본문작성)' },
  { id: 'agreement', name: '합의서 작성', desc: '합의서 및 처벌불원서' },
  { id: 'sasiljo', name: '사실조회신청서', desc: '통신사 가입자 인적사항 조회' },
  { id: 'dojang' },
  { id: 'gyeongbi', desc: '회계 담당용 · 승인·이체는 PC 권장' }
];

/* ── 공통: 항목의 최종 이름/설명 계산 (덮어쓰기 반영) ── */
function homeName(item, m) { return item.name !== undefined ? item.name : m.name; }
function homeDesc(item, m) { return item.desc !== undefined ? item.desc : m.desc; }

/* ── NEW 뱃지: 출시일(since)로부터 NEW_DAYS 이내에만 표시(자동 만료) ── */
var NEW_DAYS = 7;
function homeIsNew(m) {
  if (!m || !m.since) return false;
  var t = Date.parse(m.since + 'T00:00:00');
  if (isNaN(t)) return false;
  return (Date.now() - t) < NEW_DAYS * 86400000;
}
/* ── AI 활용 표식(조용한 역량 태그): 모노크롬 스파클 + AI ── */
var AI_SPARK = '<svg class="dc-ai-ic" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.7 6.1a3 3 0 0 0 2.2 2.2L22 12l-6.1 1.7a3 3 0 0 0-2.2 2.2L12 22l-1.7-6.1a3 3 0 0 0-2.2-2.2L2 12l6.1-1.7a3 3 0 0 0 2.2-2.2z"/></svg>';

/* ── ③-A PC 그리드 렌더 (스카이/글래스 카드) ── */
function renderPcGrid() {
  var box = document.getElementById('doc-grid');
  if (!box) return;
  var html = '';
  for (var i = 0; i < PC_ORDER.length; i++) {
    var item = PC_ORDER[i], m = MENU[item.id];
    var name = homeName(item, m), desc = homeDesc(item, m);
    var kicker = item.kicker !== undefined ? item.kicker : (m.kicker || '');
    var dis = m.soon ? ' dc-soon' : '';
    var click = m.soon ? '' : ' onclick="' + m.action + '"';
    var cta = m.soon
      ? '<span class="dc-badge">준비중</span>'
      : '<span class="dc-cta">작성 시작 →</span>';
    var newTag = homeIsNew(m) ? '<span class="dc-new">NEW</span>' : '';
    var aiTag = m.ai ? '<span class="dc-ai">' + AI_SPARK + 'AI</span>' : '';
    html +=
      '<div class="doc-card' + dis + '"' + click + '>' +
        newTag +
        '<span class="dc-kicker">' + kicker + '</span>' +
        '<div class="dc-name">' + name + '</div>' +
        '<div class="dc-rule"></div>' +
        '<p class="dc-desc">' + desc + '</p>' +
        '<div class="dc-foot">' + cta + aiTag + '</div>' +
      '</div>';
  }
  box.innerHTML = html;
}

/* ── ③-B 폰 스와이프 카드 렌더 (계약서 종류 선택) ── */
function renderContractSwipe() {
  var box = document.getElementById('sw-swipe');
  if (!box) return;
  var chevron = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9,6 15,12 9,18"/></svg>';
  var html = '';
  for (var i = 0; i < CONTRACT_CARDS.length; i++) {
    var c = CONTRACT_CARDS[i];
    html +=
      '<div class="sw-card" style="background-image:url(\'' + c.img + '\')" onclick="goContract(\'' + c.type + '\')">' +
        '<div class="sw-card-inner">' +
          '<div class="sw-pill">#' + c.type + ' ' + chevron + '</div>' +
          '<div><div class="sw-ctitle">' + c.type + '<br>계약서</div><div class="sw-csub">' + c.sub + '</div></div>' +
        '</div>' +
      '</div>';
  }
  box.innerHTML = html;
  // 형사(가운데 카드)가 처음 보이도록 초기 스크롤
  var mid = box.children[1];
  if (mid) { box.scrollLeft = mid.offsetLeft - (box.clientWidth - mid.offsetWidth) / 2; }
}

/* ── 폰 홈 테마(화이트/블랙) — 선택을 기억 ── */
function paintHomeKnob() {
  var knob = document.getElementById('sw-knob');
  if (!knob) return;
  var m = document.querySelector('.hm-mobile');
  var dark = m && m.getAttribute('data-theme') === 'dark';
  var SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 3v1.5M12 19.5V21M5.2 5.2l1 1M17.8 17.8l1 1M3 12h1.5M19.5 12H21M5.2 18.8l1-1M17.8 6.2l1-1"/>';
  var MOON = '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>';
  knob.innerHTML = '<svg viewBox="0 0 24 24" stroke-width="1.8">' + (dark ? SUN : MOON) + '</svg>';
}
function initHomeTheme() {
  var m = document.querySelector('.hm-mobile');
  if (!m) return;
  var saved = 'light';
  try { saved = localStorage.getItem('homeTheme') || 'light'; } catch (e) {}
  m.setAttribute('data-theme', saved);
  paintHomeKnob();
}
window.toggleHomeTheme = function () {
  var m = document.querySelector('.hm-mobile');
  if (!m) return;
  var dark = m.getAttribute('data-theme') !== 'dark';
  m.setAttribute('data-theme', dark ? 'dark' : 'light');
  try { localStorage.setItem('homeTheme', dark ? 'dark' : 'light'); } catch (e) {}
  paintHomeKnob();
};

/* ── 합의서(준비중) 안내 토스트 ── */
var _homeToastTimer;
window.homeDevToast = function () {
  var t = document.getElementById('sw-toast');
  if (!t) return;
  t.classList.add('show');
  clearTimeout(_homeToastTimer);
  _homeToastTimer = setTimeout(function () { t.classList.remove('show'); }, 1600);
};

/* ── 합의 관리 시스템으로 이동 (하단바 합의 탭) ── */
/* 예전엔 이 창 자체를 합의 사이트로 바꿨음(location.href) → 돌아올 때 정서 앱을 처음부터 다시 읽느라 느리고,
   아이폰 홈 화면 앱에서는 돌아온 뒤 화면 높이가 잘못 계산돼 하단바 아래에 흰 공간이 남는 문제가 있었음.
   이제 새 창(아이폰 앱이면 위로 뜨는 브라우저 화면)으로 열어, 정서 앱은 그대로 둔 채 '완료'/닫기로 바로 돌아옴.
   새 창이 막히면(팝업 차단) 예전 방식으로 이동. */
window.goSettlement = function () {
  var url = 'https://settlement-system-ivory.vercel.app';
  var w = null;
  try { w = window.open(url, '_blank'); } catch (e) {}
  if (w) { try { w.opener = null; } catch (e) {} }   // 열린 사이트가 이 창을 건드리지 못하게
  else window.location.href = url;
};

/* 다른 화면(앱 밖)에서 돌아왔을 때 화면이 아래로 밀려 있지 않게 맨 위로 */
window.addEventListener('pageshow', function (e) {
  if (e.persisted) { try { window.scrollTo(0, 0); } catch (err) {} }
});

/* ── ③-C 전체 기능 화면 렌더 ── */
function renderMoreScreen() {
  var box = document.getElementById('more-list');
  if (!box) return;
  // 공유·서명 메뉴와 동일한 언어: 그룹 카드 · 텍스트 좌 · 기호 우
  var html = '<div class="asheet-group">';
  for (var i = 0; i < MORE_ORDER.length; i++) {
    var item = MORE_ORDER[i], m = MENU[item.id];
    var name = homeName(item, m);
    var newTag = homeIsNew(m) ? '<span class="asheet-new">NEW</span>' : '';
    html +=
      '<div class="asheet-item" onclick="closeMoreSheet();' + m.action + '">' +
        '<span class="asheet-label">' + name + newTag + '</span>' +
        homeIconCls(m.icon, 'asheet-ico') +
      '</div>';
  }
  html += '</div>';
  box.innerHTML = html;
}

/* ── 라이브 배경(iframe) — PC 홈에서만 로드 (모바일은 히어로가 숨김이라 3.4MB 낭비 방지) ── */
function initHeroLive() {
  var f = document.getElementById('hp-bg-live');
  if (!f || f.getAttribute('src')) return;
  try {
    var pc = window.matchMedia && window.matchMedia('(min-width:768px)').matches;
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion:reduce)').matches;
    // PC에서만, 모션 최소화가 아닐 때만 라이브 배경 로드(아니면 정지 하늘 폴백 유지)
    if (pc && !reduce) f.setAttribute('src', f.getAttribute('data-src'));
  } catch (e) {}
}

/* ── 실행: 홈 컨테이너가 있으면 그려 넣는다 ── */
function renderHome() {
  renderPcGrid();
  renderContractSwipe();
  renderMoreScreen();
  initHomeTheme();
  initHeroLive();
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderHome);
  } else {
    renderHome();
  }
}

/* ── 홈 우상단 세줄(햄버거) 드롭다운 메뉴 (PC) ── */
function toggleSettingsMenu(e) { if (e) e.stopPropagation(); var m = document.getElementById('settingsMenu'); if (m) m.classList.toggle('open'); }
function closeSettingsMenu() { var m = document.getElementById('settingsMenu'); if (m) m.classList.remove('open'); }
// 국선 알림이 있으면 햄버거에 빨간 점 표시(닫힌 메뉴 안의 알림을 알림)
function hpSyncMenuDot() {
  var dot = document.getElementById('hp-ham-dot'); if (!dot) return;
  var g = document.getElementById('hp-badge-gukseon'), e = document.getElementById('hp-badge-gyeongbi');
  dot.hidden = !((g && !g.hidden) || (e && !e.hidden));
}
if (typeof window !== 'undefined') window.hpSyncMenuDot = hpSyncMenuDot;
if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var m = document.getElementById('settingsMenu');
    if (!m || !m.classList.contains('open')) return;
    if (e.target.closest && e.target.closest('.hp-menu-wrap')) return;
    m.classList.remove('open');
  });
}

/* node 검증용 (브라우저에선 무시됨) */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MENU: MENU, PC_ORDER: PC_ORDER, CONTRACT_CARDS: CONTRACT_CARDS, MORE_ORDER: MORE_ORDER, renderHome: renderHome, renderContractSwipe: renderContractSwipe };
}
