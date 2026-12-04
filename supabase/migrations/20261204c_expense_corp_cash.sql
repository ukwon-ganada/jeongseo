-- 결제수단에 '법인현금' 추가: 법인 계좌에서 뽑은 현금(법원 열람복사·인지·송달료 등). 직원 이체 없음, 세무 증빙만
-- 2026-12-04 운영 DB 에 적용함
alter table public.expense_claim drop constraint if exists expense_claim_pay_method_check;
alter table public.expense_claim add constraint expense_claim_pay_method_check
  check (pay_method is null or pay_method = any (array['개인카드','개인현금','법인카드','법인현금']));
