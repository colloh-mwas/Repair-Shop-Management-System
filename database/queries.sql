USE fixdesk_db;

-- 1. Dashboard KPI strip rollup
SELECT * FROM v_job_board_summary;

-- 2. Live Kanban board queue (Urgent & SLA-overdue first)
SELECT ticket_code, status, priority, device_type, item_model,
       customer_name, technician_name, parts_cost, labor_cost, total_cost,
       is_past_estimate, hours_in_shop
  FROM v_job_cards_board
 WHERE status IN ('received', 'diagnosing', 'repairing', 'ready')
 ORDER BY FIELD(status, 'received', 'diagnosing', 'repairing', 'ready'),
          is_past_estimate DESC,
          FIELD(priority, 'urgent', 'high', 'normal', 'low'),
          received_at ASC;

-- 3. Past-estimate SLA alert queue
SELECT ticket_code, item_model, customer_name, customer_phone,
       status, technician_name, estimated_completion, hours_in_shop
  FROM v_job_cards_board
 WHERE is_past_estimate = 1
 ORDER BY estimated_completion ASC;

-- 4. Revenue & volume breakdown by device type
SELECT
  device_type,
  COUNT(*)                               AS total_tickets,
  SUM(status = 'ready')                  AS ready_for_pickup,
  COALESCE(SUM(parts_cost), 0.00)        AS parts_total,
  COALESCE(SUM(labor_cost), 0.00)        AS labor_total,
  COALESCE(SUM(total_cost), 0.00)        AS grand_total
  FROM job_cards
 GROUP BY device_type
 ORDER BY grand_total DESC;

-- 5. Technician workload & average turnaround time
SELECT
  COALESCE(technician_name, 'Unassigned') AS technician,
  COUNT(*)                                AS total_assigned,
  SUM(status IN ('diagnosing', 'repairing')) AS in_progress,
  SUM(status = 'ready')                   AS ready_count,
  COALESCE(SUM(labor_cost), 0.00)         AS labor_generated,
  ROUND(AVG(CASE WHEN ready_at IS NOT NULL
                 THEN TIMESTAMPDIFF(HOUR, received_at, ready_at) END), 1)
                                          AS avg_hours_to_ready
  FROM job_cards
 GROUP BY technician_name
 ORDER BY in_progress DESC, total_assigned DESC;

-- 6. Public customer tracking query (zero internal/private fields exposed)
SELECT
  ticket_code,
  device_type,
  item_model,
  reported_issue,
  status,
  status_step,
  public_notes,
  parts_cost,
  labor_cost,
  total_cost,
  estimated_completion,
  received_at,
  ready_at
  FROM v_job_cards_board
 WHERE ticket_code = 'FXD-2026-0002'
 LIMIT 1;

-- 7. Itemized parts audit vs. job_cards.parts_cost
SELECT
  j.ticket_code,
  j.parts_cost                            AS stored_parts_cost,
  COALESCE(SUM(p.line_total), 0.00)       AS itemized_sum,
  j.parts_cost - COALESCE(SUM(p.line_total), 0.00) AS difference
  FROM job_cards j
  LEFT JOIN job_parts p ON p.job_card_id = j.id
 GROUP BY j.id, j.ticket_code, j.parts_cost;

-- 8. Full public-only timeline for one ticket
SELECT h.from_status, h.to_status, h.note, h.created_at
  FROM job_status_history h
  INNER JOIN job_cards j ON j.id = h.job_card_id
 WHERE j.ticket_code = 'FXD-2026-0001'
   AND h.is_public = 1
 ORDER BY h.created_at ASC, h.id ASC;