/* 법무법인 정서 - 서비스 워커
   목적: ① PWA 설치 요건(fetch 핸들러) 충족  ② 오프라인에서도 앱 열기
   전략: 같은 출처 파일만 캐시(저장본 먼저, 뒤에서 최신으로 갱신). 외부 API/CDN은 건드리지 않음. */
const CACHE = 'jeongseo-v252';
// 실제 존재하는 파일만. (없는 파일이 하나라도 섞이면 예전 방식(addAll)은 통째로 실패했음)
const ASSETS = ['./', './index.html', './styles.css', './dojang.html', './manifest.json', './favicon.png', './logo-sidebar.png', './icon-192.png', './icon-512.png', './watermark.png', './firm-stamp.png', './util.js', './fsdoc.js', './lawyers.js', './contractreg.js', './gyeongyu.js', './autofill.js', './hwpxfill.js', './yeollam.js', './hangso.js', './gukseon.js', './gsmgr.js', './pankyul.js', './yeongi.js', './chamgo.js', './agreement.js', './sasiljo.js', './gyeongbi.js',
  './home.js', './auth.js', './seals.js', './criminal.jpg', './civil.jpg', './family.jpg', './jamun.jpg', './fonts/NotoSansKR-400.woff2', './fonts/NotoSansKR-500.woff2', './templates/hangso.hwpx', './templates/sanggo.hwpx', './templates/yeollam_court.hwpx', './templates/yeollam_prosecution.hwpx', './templates/pankyul.hwpx', './templates/minga_hangso.hwpx', './templates/minga_sanggo.hwpx', './templates/chamgo.hwpx', './templates/agreement.hwpx', './templates/sasiljo.hwpx', './templates/yeongi_criminal.hwpx', './templates/yeongi_civil_consent.hwpx', './templates/yeongi_civil_dissent.hwpx', './templates/yeongi_bojeong.hwpx'];

self.addEventListener('install', function(e){
  // 파일 하나가 실패해도 나머지는 캐시되도록 개별 처리(allSettled) + 항상 즉시 교체
  e.waitUntil(
    caches.open(CACHE).then(function(c){
      return Promise.allSettled(ASSETS.map(function(a){ return c.add(new Request(a, { cache: 'reload' })); }));  // 브라우저 임시저장 말고 서버에서 새로
    }).then(function(){ return self.skipWaiting(); })
     .catch(function(){ return self.skipWaiting(); })
  );
});

// index.html이 보내는 교체 신호를 받아 대기 중 새 워커를 즉시 활성화
self.addEventListener('message', function(e){
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k !== CACHE; })
                             .map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;                 // 저장/전송 같은 POST는 그대로 통과
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;  // 카카오·Supabase·CDN 등 외부는 손대지 않음
  // 저장본 먼저(stale-while-revalidate): 휴대폰에 저장해 둔 파일로 화면을 바로 띄우고,
  // 뒤에서 서버의 최신 파일을 받아 저장본을 바꿔 둠 → 다음에 열 때 반영.
  // (배포 때 위 CACHE 번호를 올리면 새 워커가 전부 새로 받아 교체하고, index.html이 알아서 새로고침함)
  // 저장본이 없으면 예전처럼 서버에서 받고, 서버도 안 되면 '페이지 이동' 요청만 index.html(오프라인 앱 셸).
  // 스크립트/이미지 등 하위 자원 요청에는 index.html(HTML)을 돌려주면 안 됨(JS 자리에 HTML → SyntaxError).
  var network = fetch(req, { cache: 'no-cache' }).then(function(res){
    if (res && res.ok) {
      var copy = res.clone();
      caches.open(CACHE).then(function(c){ c.put(req, copy); }).catch(function(){});
    }
    return res;
  });
  e.waitUntil(network.then(function(){}, function(){}));  // 화면은 저장본으로 먼저 떠도 갱신은 끝까지
  e.respondWith(
    caches.match(req).then(function(cached){
      if (cached) return cached;
      return network.catch(function(){
        return req.mode === 'navigate' ? caches.match('./index.html').then(function(r){ return r || Response.error(); })
                                       : Response.error();
      });
    })
  );
});
