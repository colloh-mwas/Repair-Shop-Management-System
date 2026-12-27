-- ============================================================================
-- FixDesk — Repair Shop & Job Card Management System
-- Target: MySQL 8.0+ (Workbench & CLI safe, idempotent seed data)
-- ============================================================================

CREATE DATABASE IF NOT EXISTS fixdesk_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE fixdesk_db;

-- ----------------------------------------------------------------------------
-- 1. Job Cards Table (core repair ticket lifecycle & costing)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_cards (
  id                   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  ticket_code          VARCHAR(24)  NOT NULL,
  customer_name        VARCHAR(120) NOT NULL,
  customer_phone       VARCHAR(40)  NULL,
  customer_email       VARCHAR(160) NULL,
  device_type          ENUM('phone', 'laptop', 'tablet', 'vehicle', 'console', 'appliance', 'other')
                                    NOT NULL DEFAULT 'phone',
  item_model           VARCHAR(150) NOT NULL,
  serial_or_plate      VARCHAR(80)  NULL,
  reported_issue       TEXT         NOT NULL,
  diagnosis_notes      TEXT         NULL,
  public_notes         TEXT         NULL,
  internal_notes       TEXT         NULL,
  status               ENUM('received', 'diagnosing', 'repairing', 'ready', 'collected')
                                    NOT NULL DEFAULT 'received',
  priority             ENUM('low', 'normal', 'high', 'urgent')
                                    NOT NULL DEFAULT 'normal',
  technician_name      VARCHAR(100) NULL,
  parts_cost           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  labor_cost           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  total_cost           DECIMAL(11, 2)
    GENERATED ALWAYS AS (parts_cost + labor_cost) STORED,
  estimated_completion DATETIME     NULL,
  received_at          DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  diagnosing_at        DATETIME     NULL,
  repairing_at         DATETIME     NULL,
  ready_at             DATETIME     NULL,
  collected_at         DATETIME     NULL,
  created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                    ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ticket_code (ticket_code),
  KEY idx_jobs_status_priority (status, priority),
  KEY idx_jobs_device_type (device_type),
  KEY idx_jobs_technician (technician_name),
  KEY idx_jobs_customer (customer_name),
  KEY idx_jobs_received_at (received_at),
  KEY idx_jobs_est_completion (estimated_completion),
  CONSTRAINT chk_parts_cost_nonneg CHECK (parts_cost >= 0),
  CONSTRAINT chk_labor_cost_nonneg CHECK (labor_cost >= 0),
  CONSTRAINT chk_collected_after_received
    CHECK (collected_at IS NULL OR collected_at >= received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. Itemized Parts Table (syncs job_cards.parts_cost via API transactions)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_parts (
  id          INT UNSIGNED   NOT NULL AUTO_INCREMENT,
  job_card_id INT UNSIGNED   NOT NULL,
  part_name   VARCHAR(140)   NOT NULL,
  part_sku    VARCHAR(60)    NULL,
  quantity    INT UNSIGNED   NOT NULL DEFAULT 1,
  unit_cost   DECIMAL(10, 2) NOT NULL,
  line_total  DECIMAL(11, 2)
    GENERATED ALWAYS AS (quantity * unit_cost) STORED,
  created_at  DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_parts_job_card (job_card_id),
  CONSTRAINT fk_parts_job_card
    FOREIGN KEY (job_card_id) REFERENCES job_cards (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT chk_part_qty_pos CHECK (quantity > 0),
  CONSTRAINT chk_part_unit_cost_nonneg CHECK (unit_cost >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. Status & Update History (powers staff audit trail + public timeline)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_status_history (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_card_id INT UNSIGNED    NOT NULL,
  from_status ENUM('received', 'diagnosing', 'repairing', 'ready', 'collected') NULL,
  to_status   ENUM('received', 'diagnosing', 'repairing', 'ready', 'collected') NOT NULL,
  note        VARCHAR(500)    NULL,
  is_public   TINYINT(1)      NOT NULL DEFAULT 1,
  changed_by  VARCHAR(100)    NOT NULL DEFAULT 'system',
  created_at  DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_history_job_created (job_card_id, created_at),
  KEY idx_history_public (job_card_id, is_public),
  CONSTRAINT fk_history_job_card
    FOREIGN KEY (job_card_id) REFERENCES job_cards (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT chk_is_public_bool CHECK (is_public IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. Reporting Views
-- ----------------------------------------------------------------------------

-- Kanban board view with live progress step, shop age & SLA overdue flag
CREATE OR REPLACE VIEW v_job_cards_board AS
SELECT
  j.id,
  j.ticket_code,
  j.customer_name,
  j.customer_phone,
  j.customer_email,
  j.device_type,
  j.item_model,
  j.serial_or_plate,
  j.reported_issue,
  j.diagnosis_notes,
  j.public_notes,
  j.internal_notes,
  j.status,
  j.priority,
  j.technician_name,
  j.parts_cost,
  j.labor_cost,
  j.total_cost,
  j.estimated_completion,
  j.received_at,
  j.diagnosing_at,
  j.repairing_at,
  j.ready_at,
  j.collected_at,
  j.created_at,
  j.updated_at,
  CASE j.status
    WHEN 'received'   THEN 1
    WHEN 'diagnosing' THEN 2
    WHEN 'repairing'  THEN 3
    WHEN 'ready'      THEN 4
    WHEN 'collected'  THEN 5
  END                                                                 AS status_step,
  TIMESTAMPDIFF(HOUR, j.received_at, COALESCE(j.collected_at, j.ready_at, NOW()))
                                                                      AS hours_in_shop,
  CASE
    WHEN j.status IN ('received', 'diagnosing', 'repairing')
         AND j.estimated_completion IS NOT NULL
         AND j.estimated_completion < NOW()
      THEN 1
    ELSE 0
  END                                                                 AS is_past_estimate,
  (SELECT COUNT(*)
     FROM job_parts p
    WHERE p.job_card_id = j.id)                                       AS part_count
FROM job_cards j;

-- Dashboard KPI strip rollup
CREATE OR REPLACE VIEW v_job_board_summary AS
SELECT
  COUNT(*)                                                            AS total_jobs,
  COALESCE(SUM(status IN ('received', 'diagnosing', 'repairing', 'ready')), 0)
                                                                      AS active_jobs,
  COALESCE(SUM(status = 'received'), 0)                               AS received_count,
  COALESCE(SUM(status = 'diagnosing'), 0)                             AS diagnosing_count,
  COALESCE(SUM(status = 'repairing'), 0)                              AS repairing_count,
  COALESCE(SUM(status = 'ready'), 0)                                  AS ready_count,
  COALESCE(SUM(status = 'collected'), 0)                              AS collected_count,
  COALESCE(SUM(priority = 'urgent' AND status <> 'collected'), 0)     AS urgent_open_count,
  COALESCE(SUM(is_past_estimate = 1), 0)                              AS past_estimate_count,
  COALESCE(SUM(parts_cost), 0.00)                                     AS total_parts_revenue,
  COALESCE(SUM(labor_cost), 0.00)                                     AS total_labor_revenue,
  COALESCE(SUM(total_cost), 0.00)                                     AS total_revenue,
  COALESCE(SUM(CASE WHEN status = 'ready' THEN total_cost ELSE 0 END), 0.00)
                                                                      AS ready_to_collect_value,
  ROUND(AVG(CASE WHEN ready_at IS NOT NULL
                 THEN TIMESTAMPDIFF(HOUR, received_at, ready_at) END), 1)
                                                                      AS avg_turnaround_hours
FROM v_job_cards_board;

-- ----------------------------------------------------------------------------
-- 5. Idempotent Seed Data (phones, laptops, vehicles, console, tablet)
--    2 Received, 2 Diagnosing, 3 Repairing (1 past estimate), 2 Ready, 1 Collected
-- ----------------------------------------------------------------------------
INSERT IGNORE INTO job_cards
  (ticket_code, customer_name, customer_phone, customer_email, device_type, item_model,
   serial_or_plate, reported_issue, diagnosis_notes, public_notes, internal_notes,
   status, priority, technician_name, parts_cost, labor_cost, estimated_completion,
   received_at, diagnosing_at, repairing_at, ready_at, collected_at)
VALUES
  ('FXD-2026-0001', 'Brian Ochieng', '+254712000101', 'brian.ochieng@example.com',
   'phone', 'iPhone 15 Pro Max', 'IMEI-359012098441201',
   'Shattered OLED screen and intermittent touch response after drop.',
   'OLED digitizer cracked; Face ID flex intact and tested functional.',
   'Replacement display installed; running final touch and water-seal test.',
   'OEM-grade panel pulled from Locker B2; remind customer about 90-day screen warranty.',
   'repairing', 'urgent', 'Alex Kamau', 145.00, 60.00,
   DATE_SUB(NOW(), INTERVAL 4 HOUR),
   DATE_SUB(NOW(), INTERVAL 2 DAY), DATE_SUB(NOW(), INTERVAL 42 HOUR),
   DATE_SUB(NOW(), INTERVAL 18 HOUR), NULL, NULL),

  ('FXD-2026-0002', 'Faith Wanjiku', '+254712000102', 'faith.wanjiku@example.com',
   'vehicle', 'Toyota Fielder 2018', 'KCS 482M',
   'Squealing brakes and longer stopping distance on downhill roads.',
   'Front brake pads down to 2mm; rotors still within spec. Brake fluid moisture high.',
   'New ceramic front brake pads fitted and brake lines bled. Road-tested and ready for pickup.',
   'Parked in Bay 4 outside gate.',
   'ready', 'normal', 'Daniel Mwangi', 92.00, 75.00,
   DATE_ADD(NOW(), INTERVAL 2 HOUR),
   DATE_SUB(NOW(), INTERVAL 3 DAY), DATE_SUB(NOW(), INTERVAL 64 HOUR),
   DATE_SUB(NOW(), INTERVAL 38 HOUR), DATE_SUB(NOW(), INTERVAL 6 HOUR), NULL),

  ('FXD-2026-0003', 'David Kariuki', '+254712000103', 'david.kariuki@example.com',
   'laptop', 'MacBook Air M2 13"', 'SN-C02ZK9X1Q6L4',
   'Liquid spill near trackpad; device powers off randomly on battery.',
   'Board under microscope inspection for corrosion near battery management IC.',
   'Currently under bench diagnostics. We will share a full repair quote shortly.',
   'Await customer sign-off before ordering I/O board if ultrasonic clean fails.',
   'diagnosing', 'high', 'Mercy Njeri', 0.00, 35.00,
   DATE_ADD(NOW(), INTERVAL 1 DAY),
   DATE_SUB(NOW(), INTERVAL 14 HOUR), DATE_SUB(NOW(), INTERVAL 8 HOUR),
   NULL, NULL, NULL),

  ('FXD-2026-0004', 'Grace Mutua', '+254712000104', 'grace.mutua@example.com',
   'phone', 'Samsung Galaxy S24 Ultra', 'IMEI-358129044112890',
   'Rear main camera fails to focus past 2 meters.',
   NULL,
   'Device checked in safely at the counter and queued for technician inspection.',
   'Intake photos saved on shop tablet.',
   'received', 'normal', NULL, 0.00, 0.00,
   DATE_ADD(NOW(), INTERVAL 2 DAY),
   DATE_SUB(NOW(), INTERVAL 3 HOUR), NULL, NULL, NULL, NULL),

  ('FXD-2026-0005', 'Samuel Njoroge', '+254712000105', 'samuel.njoroge@example.com',
   'vehicle', 'Honda Fit Hybrid 2019', 'KDA 719T',
   'Dashboard IMA warning light and slow cold starts.',
   '12V auxiliary battery failing load test (9.8V); corroded terminal harness.',
   'Replacing auxiliary battery and terminal harness; diagnostics re-check in progress.',
   'Check hybrid cooling fan duct while trunk panel is open.',
   'repairing', 'high', 'Daniel Mwangi', 185.00, 80.00,
   DATE_ADD(NOW(), INTERVAL 6 HOUR),
   DATE_SUB(NOW(), INTERVAL 1 DAY), DATE_SUB(NOW(), INTERVAL 20 HOUR),
   DATE_SUB(NOW(), INTERVAL 9 HOUR), NULL, NULL),

  ('FXD-2026-0006', 'Esther Achieng', '+254712000106', 'esther.achieng@example.com',
   'console', 'PlayStation 5 Slim', 'SN-CFI2015-99412',
   'No HDMI video output; white light pulses normally.',
   'Two bent HDMI 2.1 pins and lifted pad #14 confirmed under hot-air inspection.',
   'HDMI 2.1 port replaced and 4K/120Hz output verified. Ready for collection!',
   'Shelf C-03 with original power cord.',
   'ready', 'normal', 'Alex Kamau', 45.00, 65.00,
   DATE_ADD(NOW(), INTERVAL 4 HOUR),
   DATE_SUB(NOW(), INTERVAL 4 DAY), DATE_SUB(NOW(), INTERVAL 84 HOUR),
   DATE_SUB(NOW(), INTERVAL 48 HOUR), DATE_SUB(NOW(), INTERVAL 4 HOUR), NULL),

  ('FXD-2026-0007', 'Kevin Otieno', '+254712000107', 'kevin.otieno@example.com',
   'laptop', 'Dell Latitude 5430', 'ST-9HG2K73',
   'USB-C charging stops intermittently and fan runs loud.',
   'Testing charger rails and inspecting heatsink thermal paste degradation.',
   'Technician is running power-rail and thermal stress diagnostics.',
   'Original 65W Dell adapter dropped off with unit.',
   'diagnosing', 'normal', 'Mercy Njeri', 0.00, 25.00,
   DATE_ADD(NOW(), INTERVAL 1 DAY),
   DATE_SUB(NOW(), INTERVAL 10 HOUR), DATE_SUB(NOW(), INTERVAL 5 HOUR),
   NULL, NULL, NULL),

  ('FXD-2026-0008', 'Peter Waweru', '+254712000108', 'peter.waweru@example.com',
   'vehicle', 'Subaru Forester 2020', 'KDB 204L',
   'Check engine light flashing with rough idling at traffic stops.',
   NULL,
   'Vehicle received at intake bay and queued for OBD-II diagnostic scan.',
   'Customer requested call before replacing ignition coils.',
   'received', 'urgent', NULL, 0.00, 0.00,
   DATE_ADD(NOW(), INTERVAL 1 DAY),
   DATE_SUB(NOW(), INTERVAL 1 HOUR), NULL, NULL, NULL, NULL),

  ('FXD-2026-0009', 'Lydia Chebet', '+254712000109', 'lydia.chebet@example.com',
   'tablet', 'iPad Air 5th Gen', 'SN-DLX9P201M1',
   'Will not charge unless cable is held at an angle.',
   'Worn USB-C charging port flex assembly; battery health at 91%.',
   'Installing replacement USB-C charging flex and sealing frame.',
   'Clamped on bench 2 until adhesive cures.',
   'repairing', 'normal', 'Alex Kamau', 70.00, 45.00,
   DATE_ADD(NOW(), INTERVAL 18 HOUR),
   DATE_SUB(NOW(), INTERVAL 2 DAY), DATE_SUB(NOW(), INTERVAL 36 HOUR),
   DATE_SUB(NOW(), INTERVAL 11 HOUR), NULL, NULL),

  ('FXD-2026-0010', 'Joseph Maina', '+254712000110', 'joseph.maina@example.com',
   'phone', 'Samsung Galaxy A55', 'IMEI-354001928374651',
   'Battery drains from 100% to 15% within 3 hours.',
   'Swollen battery cell detected; replaced with genuine Li-Ion pack.',
   'Repair completed and device collected. Thank you for choosing FixDesk!',
   'Paid in full via M-Pesa ref #SH72KLM9.',
   'collected', 'low', 'Mercy Njeri', 38.00, 30.00,
   DATE_SUB(NOW(), INTERVAL 2 DAY),
   DATE_SUB(NOW(), INTERVAL 5 DAY), DATE_SUB(NOW(), INTERVAL 110 HOUR),
   DATE_SUB(NOW(), INTERVAL 96 HOUR), DATE_SUB(NOW(), INTERVAL 72 HOUR),
   DATE_SUB(NOW(), INTERVAL 50 HOUR));

-- Itemized Parts (sums match job_cards.parts_cost exactly)
INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'OLED Display Assembly (iPhone 15 Pro Max)', 'PRT-IP15PM-OLED', 1, 125.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'PRT-IP15PM-OLED');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Waterproof Perimeter Seal Gasket', 'PRT-IP15PM-SEAL', 1, 20.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'PRT-IP15PM-SEAL');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Front Ceramic Brake Pads Set', 'AUTO-BRK-TY08', 1, 68.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'AUTO-BRK-TY08');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'DOT4 Brake Fluid (1L)', 'AUTO-FLD-DOT4', 2, 12.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'AUTO-FLD-DOT4');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Auxiliary 12V AGM Battery', 'AUTO-BAT-HFAUX', 1, 155.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0005'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'AUTO-BAT-HFAUX');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Terminal Clamp & Harness Kit', 'AUTO-HRN-12V', 1, 30.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0005'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'AUTO-HRN-12V');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'HDMI 2.1 Port Module (PS5 Slim)', 'CNS-PS5-HDMI21', 1, 25.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0006'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'CNS-PS5-HDMI21');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Liquid Metal Thermal Compound', 'CNS-THRM-LM', 1, 20.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0006'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'CNS-THRM-LM');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'USB-C Charging Flex Cable (iPad Air 5)', 'TBL-IPA5-USBC', 1, 48.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0009'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'TBL-IPA5-USBC');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Screen Re-sealing Adhesive Kit', 'TBL-IPA5-ADH', 1, 22.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0009'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'TBL-IPA5-ADH');

INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost)
SELECT j.id, 'Li-Ion Battery Pack (Galaxy A55)', 'PHN-A55-BAT', 1, 38.00
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0010'
   AND NOT EXISTS (SELECT 1 FROM job_parts p WHERE p.job_card_id = j.id AND p.part_sku = 'PHN-A55-BAT');

-- Status Timeline Seed (powers the public SaaS lookup timeline)
INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, NULL, 'received', 'Device logged at front desk.', 1, 'front.desk', DATE_SUB(NOW(), INTERVAL 2 DAY)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'received');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'received', 'diagnosing', 'Opened frame; Face ID module confirmed intact.', 1, 'Alex Kamau', DATE_SUB(NOW(), INTERVAL 42 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'diagnosing');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'diagnosing', 'repairing', 'Replacement OLED installed; running final touch & seal tests.', 1, 'Alex Kamau', DATE_SUB(NOW(), INTERVAL 18 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'repairing');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, NULL, 'received', 'Vehicle checked into intake bay.', 1, 'front.desk', DATE_SUB(NOW(), INTERVAL 3 DAY)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'received');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'received', 'diagnosing', 'Front pads worn to 2mm; rotors within safety spec.', 1, 'Daniel Mwangi', DATE_SUB(NOW(), INTERVAL 64 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'diagnosing');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'diagnosing', 'repairing', 'Installing ceramic pads and flushing DOT4 fluid.', 1, 'Daniel Mwangi', DATE_SUB(NOW(), INTERVAL 38 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'repairing');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'repairing', 'ready', 'Road test passed! Vehicle is ready for collection.', 1, 'Daniel Mwangi', DATE_SUB(NOW(), INTERVAL 6 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0002'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'ready');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'diagnosing', 'repairing', 'Pulled OEM OLED from Locker B2 (internal note).', 0, 'Alex Kamau', DATE_SUB(NOW(), INTERVAL 17 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0001'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.is_public = 0);

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, NULL, 'received', 'Console logged at intake desk.', 1, 'front.desk', DATE_SUB(NOW(), INTERVAL 4 DAY)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0006'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'received');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'repairing', 'ready', 'HDMI 2.1 port replaced; 4K/120Hz display verified.', 1, 'Alex Kamau', DATE_SUB(NOW(), INTERVAL 4 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0006'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'ready');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, NULL, 'received', 'Checked in for battery drain assessment.', 1, 'front.desk', DATE_SUB(NOW(), INTERVAL 5 DAY)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0010'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'received');

INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by, created_at)
SELECT j.id, 'ready', 'collected', 'Picked up by customer after payment confirmation.', 1, 'front.desk', DATE_SUB(NOW(), INTERVAL 50 HOUR)
  FROM job_cards j WHERE j.ticket_code = 'FXD-2026-0010'
   AND NOT EXISTS (SELECT 1 FROM job_status_history h WHERE h.job_card_id = j.id AND h.to_status = 'collected');