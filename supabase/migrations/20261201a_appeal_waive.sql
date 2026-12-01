-- 변호사가 사건방에 "우리는 항소 안 함"이라고 분명히 말한 기록 (2026-12-01 석원, 박태은 2026고합100248)
-- works-bot-callback(no_appeal.ts)이 쓰고, deadline-notify가 읽어 상소 기한 알림을 멈추고 검사 상소 여부만 알린다
create table if not exists public.appeal_waive (
  id bigserial primary key,
  channel_id text not null,
  works_user_id text,
  said_at timestamptz not null,
  text text,
  reason text,
  created_at timestamptz not null default now()
);
create index if not exists appeal_waive_channel on public.appeal_waive (channel_id, said_at);
alter table public.appeal_waive enable row level security;
