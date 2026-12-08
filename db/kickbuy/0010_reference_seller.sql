-- Who sold the reference sale (shop, eBay / Vinted account or Kickio seller),
-- for filtering and display.
alter table kickbuy.opportunities add column if not exists ref_seller text;
create index if not exists opportunities_ref_seller on kickbuy.opportunities (ref_seller);
