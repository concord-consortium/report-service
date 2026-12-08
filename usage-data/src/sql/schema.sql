-- events is the raw log less username and the client clock (time), with the learner key in
-- run_remote_endpoint replaced by its HMAC, here and, when the key is a UUID, wherever activity, event_value,
-- parameters or extras repeat it.
CREATE TABLE IF NOT EXISTS events (
  id VARCHAR, session VARCHAR, application VARCHAR, activity VARCHAR,
  event VARCHAR, event_value VARCHAR, parameters VARCHAR, extras VARCHAR,
  "timestamp" BIGINT,
  learner_host VARCHAR, learner_key_hash VARCHAR,
  source_month VARCHAR, source_file VARCHAR
);
CREATE TABLE IF NOT EXISTS load_log (
  source_month VARCHAR, rows BIGINT, files BIGINT, contributing_files BIGINT, parquet_rows BIGINT, loaded_at TIMESTAMP
);
