-- Stop all writers before upgrading a version-1 database.
-- Apply as the schema owner (CREATE TRIGGER privilege required).
CREATE TABLE run_history_generation (
  id tinyint unsigned NOT NULL PRIMARY KEY CHECK (id = 1),
  generation bigint unsigned NOT NULL
) ENGINE=InnoDB;
INSERT INTO run_history_generation (id, generation) VALUES (1, 0);

CREATE TRIGGER policy_runs_history_insert AFTER INSERT ON policy_runs
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_runs_history_update AFTER UPDATE ON policy_runs
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1 AND (OLD.state <> NEW.state OR OLD.policy_id <> NEW.policy_id OR OLD.revision <> NEW.revision);

CREATE TRIGGER policy_runs_history_delete AFTER DELETE ON policy_runs
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_operations_history_insert AFTER INSERT ON policy_operations
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_operations_history_update AFTER UPDATE ON policy_operations
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1 AND ((OLD.state IN ('failed','unknown','deferred')) <> (NEW.state IN ('failed','unknown','deferred')) OR OLD.run_id <> NEW.run_id);

CREATE TRIGGER policy_operations_history_delete AFTER DELETE ON policy_operations
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_revisions_history_insert AFTER INSERT ON policy_revisions
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_revisions_history_update AFTER UPDATE ON policy_revisions
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

CREATE TRIGGER policy_revisions_history_delete AFTER DELETE ON policy_revisions
FOR EACH ROW UPDATE run_history_generation SET generation = generation + 1 WHERE id = 1;

UPDATE rbh_schema_baseline SET version = 2 WHERE id = 1 AND version = 1;
