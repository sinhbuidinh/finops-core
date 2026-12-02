CREATE TABLE wallet_payment_holds (
  order_id UUID PRIMARY KEY REFERENCES fulfillment_orders(id),
  account_id UUID NOT NULL REFERENCES ledger_accounts(account_id),
  currency TEXT NOT NULL,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units > 0),
  state TEXT NOT NULL CHECK (state IN ('AUTHORIZED', 'POSTED', 'RELEASED')),
  journal_entry_id TEXT REFERENCES journal_entries(entry_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((state = 'POSTED') = (journal_entry_id IS NOT NULL))
);

CREATE INDEX wallet_payment_holds_authorized_idx
  ON wallet_payment_holds (account_id, currency) WHERE state = 'AUTHORIZED';

CREATE FUNCTION release_terminal_order_payment_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE wallet_payment_holds SET state = 'RELEASED'
  WHERE order_id = NEW.id AND state = 'AUTHORIZED';
  RETURN NEW;
END;
$$;

CREATE TRIGGER release_terminal_order_payment_hold
AFTER UPDATE OF state ON fulfillment_orders
FOR EACH ROW WHEN (NEW.state IN ('CANCELLED', 'FAILED') AND OLD.state IS DISTINCT FROM NEW.state)
EXECUTE FUNCTION release_terminal_order_payment_hold();
