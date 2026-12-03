-- Stop all writers before upgrading a version-1 database.
-- Apply as the schema owner (CREATE TRIGGER privilege required).
CREATE TABLE run_history_generation (
  policy_id bigint unsigned NOT NULL PRIMARY KEY,
  generation bigint unsigned NOT NULL,
  exception_generation bigint unsigned NOT NULL
) ENGINE=InnoDB;
-- Policy 0 represents an unscoped list; real policies have positive IDs.
INSERT INTO run_history_generation (policy_id, generation, exception_generation) VALUES (0, 0, 0);

CREATE TRIGGER policy_runs_history_insert AFTER INSERT ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_runs_history_update AFTER UPDATE ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id UNION SELECT NEW.policy_id) scopes
WHERE (OLD.state <> NEW.state OR OLD.policy_id <> NEW.policy_id OR OLD.revision <> NEW.revision) ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_runs_history_delete AFTER DELETE ON policy_runs
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_operations_history_insert AFTER INSERT ON policy_operations
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 0, 1 FROM (SELECT 0 AS scope UNION SELECT policy_id FROM policy_runs WHERE id = NEW.run_id) scopes
WHERE NEW.state IN ('failed','unknown','deferred') ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_operations_history_update AFTER UPDATE ON policy_operations
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 0, 1 FROM (SELECT 0 AS scope UNION SELECT policy_id FROM policy_runs WHERE id = OLD.run_id UNION SELECT policy_id FROM policy_runs WHERE id = NEW.run_id) scopes
WHERE ((OLD.state IN ('failed','unknown','deferred')) <> (NEW.state IN ('failed','unknown','deferred')) OR (OLD.run_id <> NEW.run_id AND (OLD.state IN ('failed','unknown','deferred') OR NEW.state IN ('failed','unknown','deferred')))) ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_operations_history_delete AFTER DELETE ON policy_operations
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 0, 1 FROM (SELECT 0 AS scope UNION SELECT policy_id FROM policy_runs WHERE id = OLD.run_id) scopes
WHERE OLD.state IN ('failed','unknown','deferred') ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_revisions_history_insert AFTER INSERT ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_revisions_history_update AFTER UPDATE ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id UNION SELECT NEW.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

CREATE TRIGGER policy_revisions_history_delete AFTER DELETE ON policy_revisions
FOR EACH ROW INSERT INTO run_history_generation (policy_id, generation, exception_generation)
SELECT scope, 1, 0 FROM (SELECT 0 AS scope UNION SELECT OLD.policy_id) scopes
WHERE TRUE ORDER BY scope
ON DUPLICATE KEY UPDATE generation = generation + VALUES(generation),
  exception_generation = exception_generation + VALUES(exception_generation);

UPDATE rbh_schema_baseline SET version = 2 WHERE id = 1 AND version = 1;
