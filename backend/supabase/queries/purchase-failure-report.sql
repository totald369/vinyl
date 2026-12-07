-- 구매 실패 원인 · 관리자용 읽기 전용 조회
-- 1) 수집 시작 이후 전체 누적: 사유별 제출 건수와 전체 사유 제출 대비 비중
-- 날짜 하한/종료일이 없습니다. 실패 사유가 없는 과거·구버전 기록은 제외합니다.
-- 사용자 수나 구매 전환율이 아닌 제출 건수입니다.
with reasons(sort_order, code, label, category) as (
  values
    (1, 'out_of_stock', '다 팔려서 없었어요', '일시 품절'),
    (2, 'not_sold', '원래 안 판대요', '데이터 오류'),
    (3, 'closed', '가게가 없어졌거나 문을 닫았어요', '데이터 오류'),
    (4, 'size_or_district_mismatch', '우리 구 봉투나 원하는 크기가 없었어요', '규격 불일치'),
    (5, 'other', '기타', '직접 입력')
), submissions as (
  select failure_reason
  from public.purchase_feedbacks
  where feedback_type = 'failure'
    and failure_reason is not null
), totals as (
  select count(*) as total_submissions from submissions
)
select r.code as failure_reason,
       r.label as reason_label,
       r.category,
       count(s.failure_reason) as submission_count,
       t.total_submissions,
       round(100.0 * count(s.failure_reason) / nullif(t.total_submissions, 0), 1) as share_percent
from reasons r
cross join totals t
left join submissions s on s.failure_reason = r.code
group by r.sort_order, r.code, r.label, r.category, t.total_submissions
order by r.sort_order;

-- 2) 오늘을 포함한 최근 30일 KST 일별 · 사유별 건수
-- 매번 실행하는 한국 날짜를 기준으로 자동 이동합니다. 오늘 수치는 현재까지의 건수입니다.
-- 날짜 범위는 조회에만 사용하며 원본 기록을 삭제하거나 수집을 중단하지 않습니다.
with params as (
  select (current_timestamp at time zone 'Asia/Seoul')::date as today_kst
), reasons(sort_order, code, label) as (
  values
    (1, 'out_of_stock', '다 팔려서 없었어요'),
    (2, 'not_sold', '원래 안 판대요'),
    (3, 'closed', '가게가 없어졌거나 문을 닫았어요'),
    (4, 'size_or_district_mismatch', '우리 구 봉투나 원하는 크기가 없었어요'),
    (5, 'other', '기타')
), days as (
  select day::date as day_kst
  from params p
  cross join lateral generate_series(
    (p.today_kst - 29)::timestamp,
    p.today_kst::timestamp,
    interval '1 day'
  ) as day
), counts as (
  select (f.created_at at time zone 'Asia/Seoul')::date as day_kst,
         f.failure_reason,
         count(*) as submission_count
  from public.purchase_feedbacks f
  cross join params p
  where f.feedback_type = 'failure'
    and f.failure_reason is not null
    and f.created_at >= (p.today_kst - 29)::timestamp at time zone 'Asia/Seoul'
    and f.created_at < (p.today_kst + 1)::timestamp at time zone 'Asia/Seoul'
  group by 1, 2
)
select d.day_kst,
       r.code as failure_reason,
       r.label as reason_label,
       coalesce(c.submission_count, 0) as submission_count
from days d
cross join reasons r
left join counts c on c.day_kst = d.day_kst and c.failure_reason = r.code
order by d.day_kst, r.sort_order;
