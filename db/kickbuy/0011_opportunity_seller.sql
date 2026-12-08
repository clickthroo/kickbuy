-- Who is selling the shirt, by one tidy name per seller, for the Seller
-- filter and the lists.
alter table kickbuy.opportunities add column if not exists seller text;
create index if not exists opportunities_seller on kickbuy.opportunities (lower(seller));
