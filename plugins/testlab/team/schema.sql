CREATE TABLE IF NOT EXISTS testlab_suite_heads (
  team_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NOT NULL,
  current_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS testlab_suite_versions (
  team_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NOT NULL,
  version_no BIGINT UNSIGNED NOT NULL,
  base_version BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) NOT NULL,
  digest CHAR(64) NOT NULL,
  actor VARCHAR(64) NOT NULL,
  suite_json MEDIUMTEXT NOT NULL,
  note VARCHAR(200) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (team_id, project_id, version_no),
  UNIQUE KEY testlab_publish_request (team_id, project_id, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS testlab_reports (
  seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  team_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NOT NULL,
  run_id CHAR(36) NOT NULL,
  revision_no BIGINT UNSIGNED NOT NULL,
  digest CHAR(64) NOT NULL,
  actor VARCHAR(64) NOT NULL,
  suite_version BIGINT UNSIGNED NULL,
  run_state VARCHAR(32) NOT NULL,
  started_at VARCHAR(48) NOT NULL,
  ended_at VARCHAR(48) NULL,
  summary_json MEDIUMTEXT NOT NULL,
  report_json MEDIUMTEXT NOT NULL,
  PRIMARY KEY (seq),
  UNIQUE KEY testlab_project_run (team_id, project_id, run_id),
  KEY testlab_project_seq (team_id, project_id, seq),
  KEY testlab_project_state (team_id, project_id, run_state, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
