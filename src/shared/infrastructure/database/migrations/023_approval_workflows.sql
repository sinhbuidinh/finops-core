ALTER TABLE fulfillment_orders
  DROP CONSTRAINT fulfillment_orders_state_check,
  ALTER COLUMN saga_id DROP NOT NULL,
  ADD CONSTRAINT fulfillment_orders_state_check CHECK (
    state IN ('APPROVED', 'RESERVING_STOCK', 'SETTLING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'FAILED', 'PENDING_APPROVAL', 'REJECTED')
  ),
  ADD CONSTRAINT fulfillment_orders_saga_state_check CHECK (
    (saga_id IS NULL) = (state IN ('PENDING_APPROVAL', 'REJECTED'))
  ),
  ADD CONSTRAINT fulfillment_orders_tenant_order_unique UNIQUE (tenant_id, id);

CREATE TABLE approval_workflows (
  order_id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  steps JSONB NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) > 0),
  current_step INTEGER,
  FOREIGN KEY (tenant_id, order_id) REFERENCES fulfillment_orders (tenant_id, id),
  CHECK ((state = 'PENDING_APPROVAL') = (current_step IS NOT NULL)),
  CHECK (current_step BETWEEN 1 AND jsonb_array_length(steps))
);

CREATE TABLE approval_audit_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES approval_workflows (order_id),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('START', 'APPROVE', 'REJECT')),
  from_state TEXT NOT NULL CHECK (from_state IN ('DRAFT', 'PENDING_APPROVAL')),
  to_state TEXT NOT NULL CHECK (to_state IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  step INTEGER CHECK (step > 0),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action = 'START') = (step IS NULL))
);
CREATE INDEX approval_audit_order_idx ON approval_audit_entries (order_id, id);

CREATE FUNCTION prevent_approval_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Approval audit entries are append-only';
END;
$$;

CREATE TRIGGER approval_audit_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON approval_audit_entries
FOR EACH STATEMENT EXECUTE FUNCTION prevent_approval_audit_mutation();

DROP TRIGGER release_terminal_order_payment_hold ON fulfillment_orders;
CREATE TRIGGER release_terminal_order_payment_hold
AFTER UPDATE OF state ON fulfillment_orders
FOR EACH ROW WHEN (NEW.state IN ('CANCELLED', 'FAILED', 'REJECTED') AND OLD.state IS DISTINCT FROM NEW.state)
EXECUTE FUNCTION release_terminal_order_payment_hold();
