ALTER TABLE fulfillment_saga_jobs ADD COLUMN correlation_id varchar(128);
ALTER TABLE outbox_events ADD COLUMN correlation_id varchar(128);

CREATE INDEX fulfillment_saga_jobs_correlation_id_idx
  ON fulfillment_saga_jobs (correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX outbox_events_correlation_id_idx
  ON outbox_events (correlation_id) WHERE correlation_id IS NOT NULL;
