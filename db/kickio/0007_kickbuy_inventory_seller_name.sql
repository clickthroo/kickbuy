-- Who is selling each listing, by name: the shop or eBay / Vinted account it
-- was scraped or imported from, else the Kickio seller. Appended as
-- seller_name; everything else is the view exactly as Kickio last defined it.
create or replace view kickbuy.inventory as
 SELECT l.id AS listing_id,
    p.id AS product_id,
    l.seller_id,
    l.title,
    l.status::text AS status,
    l.prep_status,
    l.source,
    l.source_url,
    ss.name AS source_name,
    l.is_partner_listing,
    l.price_cents,
    l.raw_price_cents,
    l.currency,
    l.size,
    l.condition,
    COALESCE(p.team, l.team) AS team,
    p.team_id,
    COALESCE(p.season, l.season) AS season,
    COALESCE(p.shirt_type, l.shirt_type) AS shirt_type,
    COALESCE(l.manufacturer, p.manufacturer) AS manufacturer,
    COALESCE(p.gender, l.gender) AS gender,
    COALESCE(p.issue, l.issue) AS issue,
    COALESCE(p.special_edition, l.special_edition) AS special_edition,
    COALESCE(p.sleeves, l.sleeves) AS sleeves,
    COALESCE(p.signed, l.signed) AS signed,
    COALESCE(l.boxed_edition, p.boxed_edition) AS boxed_edition,
    COALESCE(p.player_name, p.player, l.player_name) AS player_name,
    COALESCE(p.number, l.number) AS shirt_number,
        CASE
            WHEN jsonb_typeof(l.images) = 'array'::text THEN l.images ->> 0
            ELSE NULL::text
        END AS image_url,
    l.created_at,
    l.updated_at,
    l.description,
    COALESCE(NULLIF(btrim(ss.name), ''), NULLIF(btrim(l.source_store), ''),
             NULLIF(btrim(seller.display_name), ''), NULLIF(btrim(seller.username), '')) AS seller_name
   FROM listings l
     LEFT JOIN products p ON p.id = l.product_id AND p.deleted_at IS NULL AND NOT (lower(l.sleeves) IS DISTINCT FROM lower(p.sleeves) AND l.sleeves IS NOT NULL AND p.sleeves IS NOT NULL OR lower(l.issue) IS DISTINCT FROM lower(p.issue) AND l.issue IS NOT NULL AND p.issue IS NOT NULL OR lower(l.gender) IS DISTINCT FROM lower(p.gender) AND l.gender IS NOT NULL AND p.gender IS NOT NULL OR lower(l.shirt_type) IS DISTINCT FROM lower(p.shirt_type) AND l.shirt_type IS NOT NULL AND p.shirt_type IS NOT NULL OR l.season IS DISTINCT FROM p.season AND l.season IS NOT NULL AND p.season IS NOT NULL)
     LEFT JOIN scrape_sources ss ON ss.id = l.scrape_source_id
     LEFT JOIN profiles seller ON seller.id = l.seller_id
  WHERE l.deleted_at IS NULL AND (l.status = ANY (ARRAY['active'::listing_status, 'reserved'::listing_status, 'pending'::listing_status])) AND l.category = 'Football Shirts'::text;
