-- '못 샀어요' 중 미판매·영업 여부 확인이 필요한 매장만 표시합니다.
-- 전체 기간, 제보 1건당 1행. 같은 매장의 제보도 접수일별로 추적할 수 있습니다.
select f.created_at at time zone 'Asia/Seoul' as "제보 시각 (한국)",
       r.name as "매장명", r.road_address as "주소",
       case f.failure_reason
         when 'not_sold' then '원래 안 판대요'
         when 'closed' then '가게가 없어졌거나 문을 닫았어요'
       end as "구매 실패 사유",
       case r.status when 'pending' then '검토 대기'
         when 'approved' then '승인' when 'rejected' then '반려' end as "상태",
       r.store_id as "판매처 ID"
from public.reports r
join public.purchase_feedbacks f on r.purchase_feedback_id = f.id
where f.feedback_type = 'failure' and f.failure_reason in ('not_sold', 'closed')
order by f.created_at desc, r.id;
