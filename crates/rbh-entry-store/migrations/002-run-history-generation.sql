-- Stop all writers before upgrading a version-1 database.
-- Apply as the schema owner (CREATE TRIGGER privilege required).
CREATE TABLE run_history_generation (
  policy_id bigint unsigned NOT NULL PRIMARY KEY,
  generation bigint unsigned NOT NULL,
  exception_generation bigint unsigned NOT NULL
) ENGINE=InnoDB;
-- Policy 0 represents an unscoped list; real policies have positive IDs.
INSERT INTO run_history_generation (policy_id, generation, exception_generation) VALUES (0, 0, 0);

-- Signed deltas are used by UPSERT; committed counts stay nonnegative.
-- Per-run row locks serialize concurrent operation changes.
CREATE TABLE run_exception_counts (
  run_id bigint unsigned NOT NULL PRIMARY KEY,
  exception_count bigint NOT NULL,
  CONSTRAINT fk_run_exception_counts_run FOREIGN KEY (run_id)
    REFERENCES policy_runs (id) ON DELETE CASCADE
) ENGINE=InnoDB;
-- Writers must be stopped during upgrade. Backfill before installing triggers.
INSERT INTO run_exception_counts (run_id, exception_count)
SELECT run_id, COUNT(*) FROM policy_operations
WHERE state IN ('failed','unknown','deferred') GROUP BY run_id;

CREATE TRIGGER run_exception_counts_history_insert AFTER INSERT ON run_exception_counts
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 0, 1 FROM (SELECT 0 AS scope UNION SELECT policy_id FROM policy_runs WHERE id = NEW.run_id) scopes
WHERE NEW.exception_count > 0 ORDER BY scope
ON DUPLICATE KEY UPDATE exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER run_exception_counts_history_update AFTER UPDATE ON run_exception_counts
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 0, 1 FROM (SELECT 0 AS scope UNION SELECT policy_id FROM policy_runs WHERE id = NEW.run_id) scopes
WHERE (OLD.exception_count > 0) <> (NEW.exception_count > 0) ORDER BY scope
ON DUPLICATE KEY UPDATE exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_runs_history_insert AFTER INSERT ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_runs_history_update AFTER UPDATE ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id UNION SELECT NEW.policy_id) scopes
WHERE (OLD.state <> NEW.state OR OLD.policy_id <> NEW.policy_id OR OLD.revision <> NEW.revision) ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_runs_history_delete AFTER DELETE ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_revisions_history_insert AFTER INSERT ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_revisions_history_update AFTER UPDATE ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_revisions_history_delete AFTER DELETE ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation);

CREATE TRIGGER policy_operations_history_insert AFTER INSERT ON policy_operations
FOR EACH ROW INSERT INTO run_exception_counts (run_id, exception_count)
SELECT NEW.run_id, 1 WHERE NEW.state IN ('failed','unknown','deferred')
ON DUPLICATE KEY UPDATE exception_count = exception_count + VALUES(exception_count);

CREATE TRIGGER policy_operations_history_delete AFTER DELETE ON policy_operations
FOR EACH ROW UPDATE run_exception_counts SET exception_count = exception_count - 1
WHERE run_id = OLD.run_id AND OLD.state IN ('failed','unknown','deferred');

-- Aggregate before UPSERT: exceptional-to-exceptional updates of the same run
-- have delta zero and must not create transient zero/positive transitions.
CREATE TRIGGER policy_operations_history_update AFTER UPDATE ON policy_operations
FOR EACH ROW INSERT INTO run_exception_counts (run_id, exception_count)
SELECT changed_run, SUM(delta) FROM (
  SELECT OLD.run_id AS changed_run, -1 AS delta WHERE OLD.state IN ('failed','unknown','deferred')
  UNION ALL
  SELECT NEW.run_id, 1 WHERE NEW.state IN ('failed','unknown','deferred')
) changes GROUP BY changed_run HAVING SUM(delta) <> 0 ORDER BY changed_run
ON DUPLICATE KEY UPDATE exception_count = exception_count + VALUES(exception_count);

UPDATE rbh_schema_baseline SET version = 2 WHERE id = 1 AND version = 1;
