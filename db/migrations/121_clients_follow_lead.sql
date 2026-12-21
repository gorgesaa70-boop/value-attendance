-- 121 (2026-12-11, owner): the clients follow the sales board — a one-time catch-up of rows made before the code did it.
--  1) a lead renamed before 2026-12-10 (#77) left its open reservations under the old name: they take the lead's name now
--     (a cancelled reservation is history and stays as it was);
--  2) a lead whose one reservation was cancelled while another unit is still open was sent back to «متابعة»:
--     it goes back to «حجز» (or «تم البيع» if one of its units is contracted).
-- Every change is written to audit_log. Data only, no schema change; re-running it changes nothing.

WITH fixed AS (
  UPDATE ex_units u SET client_name = l.full_name
    FROM leads l, ex_units o
   WHERE l.id = u.lead_id AND o.id = u.id AND u.status <> 'cancelled' AND u.client_name IS DISTINCT FROM l.full_name
  RETURNING u.id, o.client_name AS old_name, u.client_name AS new_name, u.lead_id
)
INSERT INTO audit_log (actor_id, action, entity, entity_id, before, after)
SELECT NULL, 'exclusive.unit.client_from_lead', 'ex_unit', id::text, jsonb_build_object('clientName', old_name),
       jsonb_build_object('clientName', new_name, 'leadId', lead_id, 'by', '121_clients_follow_lead')
  FROM fixed;

WITH fixed AS (
  UPDATE leads l SET stage = CASE WHEN EXISTS (SELECT 1 FROM ex_units u WHERE u.lead_id = l.id AND u.status = 'contracted') THEN 'done_deal' ELSE 'reservation' END
   WHERE l.stage = 'following'
     AND EXISTS (SELECT 1 FROM ex_units u WHERE u.lead_id = l.id AND u.status <> 'cancelled')
     AND EXISTS (SELECT 1 FROM ex_units u WHERE u.lead_id = l.id AND u.status = 'cancelled')
  RETURNING l.id, l.stage
)
INSERT INTO audit_log (actor_id, action, entity, entity_id, before, after)
SELECT NULL, 'leads.stage_from_units', 'lead', id::text, jsonb_build_object('stage', 'following'),
       jsonb_build_object('stage', stage, 'by', '121_clients_follow_lead')
  FROM fixed;
