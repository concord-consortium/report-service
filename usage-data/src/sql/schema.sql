-- events holds only allowlisted fields; the raw Parquet files are the only place anything else exists.
CREATE TABLE IF NOT EXISTS events (
  application VARCHAR, session VARCHAR, ts BIGINT, client_time BIGINT,
  event_key VARCHAR,
  learner_host VARCHAR, learner_key_hash VARCHAR,
  plugin_url VARCHAR, plugin_name VARCHAR, truncated_event_value BOOLEAN,
  doc_url VARCHAR, tile_type VARCHAR, ga_status VARCHAR,
  activity VARCHAR, activity_page INTEGER, sequence_activity_index INTEGER, new_page INTEGER,
  new_activity_index INTEGER, app_mode VARCHAR, role VARCHAR,
  page_param VARCHAR, sequence_activity_param VARCHAR,
  interactive_host_path VARCHAR, interactive_id VARCHAR, forwarded BOOLEAN,
  source_month VARCHAR, source_file VARCHAR
);
CREATE TABLE IF NOT EXISTS load_log (
  source_month VARCHAR, rows BIGINT, files BIGINT, contributing_files BIGINT, parquet_rows BIGINT, loaded_at TIMESTAMP
);
