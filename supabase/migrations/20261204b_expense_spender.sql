-- 실제 쓴 사람(올린 사람과 다를 때). 경비 방에서 "이건 이예나 변호사가 쓴 거야" → 도우미가 채움
-- 2026-12-04 운영 DB 에 적용함
alter table public.expense_claim add column if not exists spender text;
comment on column public.expense_claim.spender is '실제 쓴 사람 이름(올린 사람과 다를 때). 비어 있으면 올린 사람';
