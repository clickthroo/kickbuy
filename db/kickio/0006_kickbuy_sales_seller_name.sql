-- Who sold each item, by name: the shop a crawled sale came from (KickCrawl
-- records it), the shop or eBay / Vinted account a scraped listing came from,
-- or the Kickio seller. Appended as seller_name; everything else is the view
-- exactly as Kickio last defined it (including its own later changes:
-- kickbuy.mass_vanished_sales, review_state, item_kind).
create or replace view kickbuy.sales as
 SELECT s.id AS sale_id,
    p.id AS product_id,
    s.listing_id,
    s.sold_at,
    s.price_cents,
    s.currency,
    s.condition,
    s.size,
    s.source,
    s.source_url,
    COALESCE(s.external_url, s.source_url) AS sale_url,
    COALESCE(p.team, s.team) AS team,
    p.team_id,
    COALESCE(p.season, s.season) AS season,
    COALESCE(p.shirt_type, s.shirt_type) AS shirt_type,
    COALESCE(s.manufacturer, p.manufacturer) AS manufacturer,
    COALESCE(p.gender, s.gender) AS gender,
    COALESCE(p.issue, s.issue) AS issue,
    COALESCE(p.special_edition, s.special_edition) AS special_edition,
    COALESCE(p.sleeves, s.sleeves) AS sleeves,
    COALESCE(p.signed, s.signed) AS signed,
    COALESCE(s.boxed_edition, p.boxed_edition) AS boxed_edition,
    COALESCE(p.player_name, p.player, s.player_name) AS player_name,
    COALESCE(p.number, s.number) AS shirt_number,
    s.created_at,
    COALESCE(NULLIF(btrim(s.source_store), ''), NULLIF(btrim(ss.name), ''), NULLIF(btrim(own.source_store), ''),
             NULLIF(btrim(seller.display_name), ''), NULLIF(btrim(seller.username), '')) AS seller_name
   FROM sales_history s
     LEFT JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND NOT (lower(s.sleeves) IS DISTINCT FROM lower(p.sleeves) AND s.sleeves IS NOT NULL AND p.sleeves IS NOT NULL OR lower(s.issue) IS DISTINCT FROM lower(p.issue) AND s.issue IS NOT NULL AND p.issue IS NOT NULL OR lower(s.gender) IS DISTINCT FROM lower(p.gender) AND s.gender IS NOT NULL AND p.gender IS NOT NULL OR lower(s.shirt_type) IS DISTINCT FROM lower(p.shirt_type) AND s.shirt_type IS NOT NULL AND p.shirt_type IS NOT NULL OR s.season IS DISTINCT FROM p.season AND s.season IS NOT NULL AND p.season IS NOT NULL)
     LEFT JOIN listings own ON own.id = s.listing_id
     LEFT JOIN scrape_sources ss ON ss.id = own.scrape_source_id
     LEFT JOIN profiles seller ON seller.id = own.seller_id
  WHERE NOT (EXISTS ( SELECT 1
           FROM kickbuy.mass_vanished_sales m
          WHERE m.id = s.id)) AND NOT COALESCE(s.source <> 'kickio'::text AND own.deleted_at IS NULL AND (own.status = ANY (ARRAY['active'::listing_status, 'reserved'::listing_status, 'pending'::listing_status])), false) AND s.review_state = 'approved'::text AND s.excluded_at IS NULL AND s.dismissed_at IS NULL AND s.price_cents > 0 AND COALESCE(s.item_kind, 'shirt'::text) = 'shirt'::text AND NOT (s.source = 'kickio'::text AND s.listing_id IS NOT NULL AND COALESCE(( SELECT (o.status = ANY (ARRAY['cancelled'::order_status, 'refunded'::order_status, 'partially_refunded'::order_status, 'disputed'::order_status])) OR (o.dispute_status = ANY (ARRAY['open'::order_dispute_status, 'escalated'::order_dispute_status, 'resolved_refund'::order_dispute_status])) OR (EXISTS ( SELECT 1
                   FROM chargebacks c
                  WHERE c.order_id = o.id))
           FROM orders o
          WHERE o.listing_id = s.listing_id AND o.deleted_at IS NULL AND o.status <> 'pending_payment'::order_status
          ORDER BY o.created_at DESC
         LIMIT 1), false));
