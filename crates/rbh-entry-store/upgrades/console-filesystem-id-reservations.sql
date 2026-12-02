-- Apply to an existing baseline version 1 database before starting the new daemon.
CREATE TABLE IF NOT EXISTS retired_console_filesystem_ids (
  filesystem_id varchar(64) NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
