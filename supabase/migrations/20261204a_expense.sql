-- ============================================================================
--  법무법인 정서 — 경비정산 (웍스 '경비' 방 → 회계 확인 → 이체 → 세무사 자료)
--
--  흐름:
--    변호사·직원이 웍스 '경비' 방에 영수증 사진·PDF와 한 줄 메모를 올림
--      → 봇 콜백(works-bot-callback/expense.ts)이 내려받아 비공개 저장소 expense-receipts 에 보관,
--        AI가 날짜·금액·상호를 읽어 expense_claim 에 기록, 결제수단을 버튼으로 물음
--      → 사이트 '경비정산'(gyeongbi.js)에서 회계 계정만 확인·승인·반려·이체완료
--      → 월·연 단위로 엑셀 + 증빙 ZIP 내려받기 → 세무대리인께 전달 → 그 달 마감(잠금)
--
--  권한:
--    · 봇·알림 함수는 서버 키(service role)로 씀 (RLS 우회)
--    · 사이트에서는 expense_admin 에 든 로그인 계정(회계 전용 계정)만 읽고 고침
--    · 직원 공용 계정은 확인 대기 '건수'만 볼 수 있음 (expense_pending_count)
--
--  적용: SQL Editor에 전체 붙여넣고 Run. 여러 번 실행해도 안전.
--  적용 뒤 할 일(맨 아래 참고): 회계 계정을 expense_admin 에 넣기
-- ============================================================================

-- 1) 비공개 저장소 (5년 보관 의무: 지우지 않음)
insert into storage.buckets (id, name, public, file_size_limit)
values ('expense-receipts', 'expense-receipts', false, 52428800)
on conflict (id) do update set public = false;

-- 2) 회계 전용 계정 (Supabase Auth 사용자)
create table if not exists public.expense_admin (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  note       text,
  created_at timestamptz not null default now()
);
alter table public.expense_admin enable row level security;   -- 정책 없음 = 서버만

create or replace function public.is_expense_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.expense_admin where user_id = auth.uid());
$$;
revoke all on function public.is_expense_admin() from public, anon;
grant execute on function public.is_expense_admin() to authenticated, service_role;

-- 3) 올린 사람 (웍스 사용자 ID → 이름). 처음 올리면 봇이 이름을 물어 채운다. 회계 화면에서 고칠 수 있음
create table if not exists public.expense_people (
  works_user_id text primary key,
  name          text not null,
  kind          text not null default '직원' check (kind in ('변호사','직원')),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);

-- 4) 영수증 1장 = 1건
create table if not exists public.expense_claim (
  id             bigserial primary key,
  works_user_id  text not null,
  bot_id         text,
  channel_id     text,
  spent_on       date,                       -- 결제일 (영수증 날짜)
  amount         integer check (amount is null or amount >= 0),
  vat            integer,                    -- 영수증에 적힌 부가세 (있으면)
  merchant       text,                       -- 상호
  biz_no         text,                       -- 가맹점 사업자번호 (신용카드매출전표등 수령명세서용)
  account        text check (account is null or account in
                   ('여비교통비','복리후생비','기업업무추진비','지급수수료','세금과공과','통신비',
                    '도서인쇄비','소모품비','차량유지비','교육훈련비','기타')),
  pay_method     text check (pay_method is null or pay_method in ('개인카드','개인현금','법인카드')),
  evidence_type  text check (evidence_type is null or evidence_type in
                   ('카드전표','현금영수증','세금계산서','계산서','간이영수증','청첩장·부고','공공기관 영수증','기타')),
  reimburse      boolean not null default true,   -- 개인 결제면 급여계좌로 돌려줌 (법인카드면 false)
  memo           text,                       -- 올린 사람의 한 줄 메모
  case_no        text,                       -- 메모 속 사건번호 (열람복사 등)
  ocr            jsonb,                      -- AI가 읽은 원래 값
  status         text not null default '접수' check (status in ('접수','정보부족','제출','반려','승인','이체완료','취소')),
  reject_reason  text,
  warnings       text[] not null default '{}',
  period         text not null default to_char(now() at time zone 'Asia/Seoul', 'YYYY-MM'),  -- 귀속 월
  reviewed_at    timestamptz,
  paid_at        timestamptz,
  hidden         boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists expense_claim_period on public.expense_claim (period, status);
create index if not exists expense_claim_user on public.expense_claim (works_user_id, created_at desc);

-- 5) 증빙 파일 (보통 1건에 1장, 이어서 올린 카드전표 등은 같은 건에 붙음)
create table if not exists public.expense_file (
  id            bigserial primary key,
  claim_id      bigint not null references public.expense_claim(id) on delete cascade,
  file_id       text unique,                 -- 웍스 파일 번호 (같은 신호 두 번 와도 한 번만)
  storage_path  text,
  file_name     text,
  content_type  text,
  size_bytes    bigint,
  sha256        text,                        -- 같은 사진 두 번 올림 찾기
  created_at    timestamptz not null default now()
);
create index if not exists expense_file_claim on public.expense_file (claim_id);
create index if not exists expense_file_sha on public.expense_file (sha256);

-- 6) 사진보다 먼저 온 메모 (5분 안에 같은 사람이 올린 사진과 짝지음)
create table if not exists public.expense_memo (
  id            bigserial primary key,
  works_user_id text not null,
  channel_id    text,
  text          text not null,
  claim_id      bigint references public.expense_claim(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index if not exists expense_memo_user on public.expense_memo (works_user_id, created_at desc);

-- 7) 누가 언제 무엇을 했는지 (승인·반려·이체·수정)
create table if not exists public.expense_log (
  id         bigserial primary key,
  claim_id   bigint references public.expense_claim(id) on delete cascade,
  action     text not null,
  detail     jsonb,
  by_user    uuid default auth.uid(),
  at         timestamptz not null default now()
);

-- 8) 월 마감 (세무사에게 보낸 달은 잠금)
create table if not exists public.expense_month (
  period      text primary key check (period ~ '^\d{4}-\d{2}$'),
  closed_at   timestamptz,
  exported_at timestamptz
);

-- 9) 마감된 달은 금액·날짜·계정과목 등을 못 고침 (이체완료 표시는 허용). 마감 뒤 들어온 건은 표시
create or replace function public.expense_claim_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' then
    if exists (select 1 from expense_month m where m.period = new.period and m.closed_at is not null)
       and not ('마감 후 접수' = any(new.warnings)) then
      new.warnings := array_append(new.warnings, '마감 후 접수');
    end if;
    return new;
  end if;
  if exists (select 1 from expense_month m where m.period = old.period and m.closed_at is not null)
     and (row(new.amount, new.vat, new.spent_on, new.account, new.pay_method, new.evidence_type, new.merchant, new.biz_no, new.period, new.hidden, new.reimburse)
          is distinct from
          row(old.amount, old.vat, old.spent_on, old.account, old.pay_method, old.evidence_type, old.merchant, old.biz_no, old.period, old.hidden, old.reimburse)
          or (new.status is distinct from old.status and not (old.status = '승인' and new.status = '이체완료'))) then
    raise exception '% 은 마감된 달입니다. 세무사 자료 탭에서 마감을 풀고 고치세요.', old.period;
  end if;
  return new;
end $$;
drop trigger if exists expense_claim_guard on public.expense_claim;
create trigger expense_claim_guard before insert or update on public.expense_claim
for each row execute function public.expense_claim_guard();

-- 10) 권한: 회계 계정만
do $$
declare t text;
begin
  foreach t in array array['expense_people','expense_claim','expense_file','expense_memo','expense_log','expense_month'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('drop policy if exists %I on public.%I', t || '_admin', t);
    execute format('create policy %I on public.%I for all to authenticated using (public.is_expense_admin()) with check (public.is_expense_admin())', t || '_admin', t);
    execute format('grant select, insert, update on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on sequence public.expense_log_id_seq to authenticated;   -- 회계 화면이 기록을 남김

-- 저장소: 회계 계정만 열람(5분짜리 주소), 올리기·지우기는 봇(서버)만
drop policy if exists expense_receipts_admin_read on storage.objects;
create policy expense_receipts_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'expense-receipts' and public.is_expense_admin());

-- 11) 홈 메뉴 빨간 숫자: 공용 계정도 '건수'만 볼 수 있음
create or replace function public.expense_pending_count()
returns integer language sql stable security definer set search_path = public as $$
  select count(*)::int from public.expense_claim where not hidden and status in ('제출','정보부족');
$$;
revoke all on function public.expense_pending_count() from public, anon;
grant execute on function public.expense_pending_count() to authenticated;

-- 12) 경비 방 번호: 봇을 '경비' 방에 초대하면 자동으로 채워짐 (방 제목이 '경비'로 시작해야 함)
--     직접 넣으려면: insert into lw_settings(key,value) values ('expense_channel_id','<방 번호>')
--                     on conflict (key) do update set value = excluded.value;

-- ── 적용 뒤 한 번만: 회계 계정 등록 ─────────────────────────────────────────
--  1) Supabase > Authentication > Users > Add user 로 회계 전용 이메일·비밀번호 계정을 만든다
--  2) 아래 이메일을 바꿔 실행
--  insert into public.expense_admin(user_id, note)
--  select id, '회계' from auth.users where email = '회계계정@example.com'
--  on conflict do nothing;
