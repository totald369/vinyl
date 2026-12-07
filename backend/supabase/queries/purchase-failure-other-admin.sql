-- 관리자용 별도 조회: '기타' 자유 입력 원문 최신 200건
-- 고정 기간 없이 조회하며 공개 API/공개 뷰/공개 보고서에 연결하지 않습니다.
-- 필요한 최소 필드만 조회하며 기기 키는 포함하지 않습니다.
select id as feedback_id,
       created_at at time zone 'Asia/Seoul' as submitted_at_kst,
       store_id,
       failure_reason_detail
from public.purchase_feedbacks
where feedback_type = 'failure'
  and failure_reason = 'other'
  and failure_reason_detail is not null
order by created_at desc nulls last, id desc
limit 200;
