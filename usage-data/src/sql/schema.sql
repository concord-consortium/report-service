-- events is the raw log less id, username and the client clock (time), with the learner key in
-- run_remote_endpoint replaced by its HMAC, here and, when the key is a UUID, wherever activity, event_value,
-- parameters or extras repeat it. Columns with few distinct values per segment use dict_fsst, the rest zstd.
CREATE TABLE IF NOT EXISTS events (
  session VARCHAR USING COMPRESSION dict_fsst,
  application VARCHAR USING COMPRESSION dict_fsst,
  activity VARCHAR USING COMPRESSION dict_fsst,
  event VARCHAR USING COMPRESSION zstd,
  event_value VARCHAR USING COMPRESSION zstd,
  parameters VARCHAR USING COMPRESSION zstd,
  extras VARCHAR USING COMPRESSION zstd,
  "timestamp" BIGINT,
  learner_host VARCHAR USING COMPRESSION dict_fsst,
  learner_key_hash VARCHAR USING COMPRESSION dict_fsst
);
CREATE TABLE IF NOT EXISTS load_log (
  source_month VARCHAR USING COMPRESSION zstd, rows BIGINT, files BIGINT, loaded_at TIMESTAMP
);
