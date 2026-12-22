-- Order Update: Referral Panel change and "Sync price".
--
-- Additive and nullable only: no existing row changes, no backfill. A NULL value
-- means "an order or line created before this feature" and is read as before.
--
--   orders.pt_category_id           the Patient Category the order was priced with
--                                   (so a later re-resolve of the pricing lists uses
--                                   the same category, not the form's default)
--   order_items.rate_list_id        pricing list the line's CURRENT unit_price came from
--   order_items.price_reviewed_list_id
--                                   the order's list when a sync last reviewed the line
--                                   (re-priced or kept at its previous price)
--   order_items.priced_at/priced_by when and by whom the line was last re-priced/reviewed
--
-- No new table, so no new Row-Level Security policy: both tables are already under
-- their existing tenant policies.

-- AlterTable
ALTER TABLE "orders" ADD COLUMN "pt_category_id" TEXT;

-- AlterTable
ALTER TABLE "order_items"
  ADD COLUMN "rate_list_id" TEXT,
  ADD COLUMN "price_reviewed_list_id" TEXT,
  ADD COLUMN "priced_at" TIMESTAMP(3),
  ADD COLUMN "priced_by" TEXT;
