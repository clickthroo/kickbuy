// End-to-end scan against real Postgres: applies both migrations to a stub
// of Kickio's tables, connects as the real kickbuy_reader / kickbuy_app
// roles, and runs full and incremental scans.
//
//   KICKBUY_TEST_PG=postgres://postgres@localhost:5432 npm run test:integration
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runScan } from "../src/lib/scan/run";
import { deliverTelegramAlerts } from "../src/lib/telegram/deliver";

const base = process.env.KICKBUY_TEST_PG;
const root = path.resolve(__dirname, "..");
const file = (p: string) => readFileSync(path.join(root, p), "utf8");
const url = (db: string, user = "postgres") => {
  const u = new URL(base!);
  u.pathname = `/${db}`;
  u.username = user;
  return u.toString();
};

const P_UTD = "10000000-0000-0000-0000-000000000001";
const P_ARS = "10000000-0000-0000-0000-000000000002";
const L1 = "20000000-0000-0000-0000-000000000001"; // pending, £80 vs £120 → opportunity
const L2 = "20000000-0000-0000-0000-000000000002"; // active, £110 → not yet
const L3 = "20000000-0000-0000-0000-000000000003"; // Good, only sold in better condition
const L4 = "20000000-0000-0000-0000-000000000004"; // Arsenal; only valid sale is close in price
const L5 = "20000000-0000-0000-0000-000000000005"; // "Spurs" alias
const L6 = "20000000-0000-0000-0000-000000000006"; // draft: out of scope
const SOLD = "20000000-0000-0000-0000-000000000009"; // sold listing whose order was refunded
const L7 = "20000000-0000-0000-0000-000000000007"; // Kickio Direct stock: never an opportunity

describe.skipIf(!base)("scan (integration)", () => {
  let admin: postgres.Sql;
  let kickioOwner: postgres.Sql;
  let db: { kickio: postgres.Sql; app: postgres.Sql };

  beforeAll(async () => {
    admin = postgres(url("postgres"), { max: 1, onnotice: () => {} });
    for (const name of ["kickbuy_test_kickio", "kickbuy_test_app"]) {
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.unsafe(`create database ${name}`);
    }
    kickioOwner = postgres(url("kickbuy_test_kickio"), { max: 1, onnotice: () => {} });
    await kickioOwner.unsafe(file("test/kickio-stub.sql"));
    for (const f of readdirSync(path.join(root, "db/kickio")).sort()) {
      await kickioOwner.unsafe(file(`db/kickio/${f}`));
    }
    const appOwner = postgres(url("kickbuy_test_app"), { max: 1, onnotice: () => {} });
    await appOwner.unsafe(file("test/kickbuy-stub.sql"));
    for (const f of readdirSync(path.join(root, "db/kickbuy")).sort()) {
      await appOwner.unsafe(file(`db/kickbuy/${f}`));
    }
    await appOwner.end();

    await seed(kickioOwner);
    db = {
      kickio: postgres(url("kickbuy_test_kickio", "kickbuy_reader"), { max: 2 }),
      app: postgres(url("kickbuy_test_app", "kickbuy_app"), { max: 2 }),
    };
  });

  afterAll(async () => {
    await db?.kickio.end();
    await db?.app.end();
    await kickioOwner?.end();
    await admin?.end();
  });

  it("can't touch Kickio tables as kickbuy_reader", async () => {
    await expect(db.kickio`select 1 from public.listings limit 1`).rejects.toThrow(/permission denied/);
    await expect(db.kickio`delete from kickbuy.inventory`).rejects.toThrow(/read-only|cannot delete/);
  });

  it("exposes only valid sales", async () => {
    const rows = await db.kickio`select listing_id from kickbuy.sales where listing_id is not null`;
    // The refunded sale is out; the sale after an abandoned checkout is in.
    expect(rows.map((r) => r.listing_id)).toEqual([L6]);
    const [n] = await db.kickio`select count(*)::int as n from kickbuy.sales`;
    expect(n.n).toBe(5); // 8 recorded, less refunded, excluded and pending-review
  });

  it("finds opportunities on a full scan", async () => {
    const r = await runScan(db, { trigger: "manual" });
    expect(r).toMatchObject({ ran: true, kind: "full" });
    if (!r.ran) return;
    expect(r.stats.listingsScanned).toBe(5); // the draft isn't in scope

    const opps = await db.app`select * from kickbuy.opportunities order by listing_id`;
    expect(opps.map((o) => o.listing_id)).toEqual([L1, L5]);
    const [o1, o5] = opps;
    expect(o1).toMatchObject({
      status: "new",
      pre_live: true,
      ask_pence: 8000,
      ref_price_pence: 12000,
      discount_pct: "33.33",
      saving_pence: 4000,
      confidence: "high",
      needs_review: false,
      ref_source: "cfs",
      source_url: "https://kit.example/p/1",
    });
    expect(o5).toMatchObject({ pre_live: false, confidence: "medium", discount_pct: "50.00" });

    const alerts = await db.app`select listing_id, kind from kickbuy.alerts order by listing_id`;
    expect(alerts).toEqual([
      { listing_id: L1, kind: "new" },
      { listing_id: L5, kind: "new" },
    ]);
    const [run] = await db.app`select status, matched, insufficient_data, unmatchable from kickbuy.scan_runs`;
    // L4 is priced against the vfs sale; the refunded Kickio sale is ignored.
    expect(run).toMatchObject({ status: "succeeded", matched: 4, insufficient_data: 1, unmatchable: 0 });
  });

  it("respects the scan interval for cron runs", async () => {
    expect(await runScan(db, { trigger: "cron", respectInterval: true })).toEqual({ ran: false, reason: "Not due yet" });
  });

  it("picks up price drops, new sales and removals incrementally", async () => {
    await kickioOwner`update public.listings set price_cents = 7000, updated_at = now() where id = ${L1}`;
    await kickioOwner`update public.listings set status = 'removed', updated_at = now() where id = ${L5}`;
    // The £120 and £85 sales are excluded and a new £200 sale recorded, so
    // the lowest valid sale is now £200: L2 (unchanged itself) becomes an
    // opportunity, 45% below.
    await kickioOwner`
      update public.sales_history set excluded_at = now()
      where product_id = ${P_UTD} and price_cents in (12000, 8500) and source = 'cfs'
    `;
    await kickioOwner`
      insert into public.sales_history (product_id, sold_at, price_cents, condition, size, source, created_at)
      values (${P_UTD}, '2026-10-14', 20000, 'Very Good', 'L', 'kickio', now())
    `;

    const r = await runScan(db, { trigger: "manual" });
    expect(r).toMatchObject({ ran: true, kind: "incremental" });
    if (!r.ran) return;
    // L1 changed; L1-L3 share the new sale's product; L5 was open but has
    // left the inventory, so it's expired without being scanned.
    expect(r.stats.listingsScanned).toBe(3);

    const opps = Object.fromEntries(
      (await db.app`select listing_id, status, ask_pence, ref_price_pence, expired_reason from kickbuy.opportunities`).map(
        (o) => [o.listing_id, o],
      ),
    );
    // L1 now references the Kickio sale, the lowest left.
    expect(opps[L1]).toMatchObject({ status: "new", ask_pence: 7000, ref_price_pence: 20000 });
    expect(opps[L2]).toMatchObject({ status: "new", ask_pence: 11000 });
    expect(opps[L5]).toMatchObject({ status: "expired", expired_reason: "Removed from Kickio" });

    const alerts = await db.app`select listing_id, kind, ask_pence from kickbuy.alerts order by created_at, listing_id`;
    expect(alerts.slice(2)).toEqual([
      { listing_id: L1, kind: "price_drop", ask_pence: 7000 },
      { listing_id: L2, kind: "new", ask_pence: 11000 },
    ]);
    const snaps = await db.app`select ask_pence from kickbuy.price_snapshots where listing_id = ${L1} order by id`;
    expect(snaps.map((s) => s.ask_pence)).toEqual([8000, 7000]);
  });

  it("keeps a dismissal and doesn't re-alert at the same price", async () => {
    await db.app`
      update kickbuy.opportunities set status = 'dismissed', dismissed_ask_pence = ask_pence,
        status_changed_at = now() - interval '1 second'
      where listing_id = ${L1}
    `;
    await kickioOwner`update public.listings set updated_at = now() where id = ${L1}`;
    const before = await db.app`select count(*)::int as n from kickbuy.alerts`;
    await runScan(db, { trigger: "manual" });
    const [o] = await db.app`select status from kickbuy.opportunities where listing_id = ${L1}`;
    expect(o.status).toBe("dismissed");
    const after = await db.app`select count(*)::int as n from kickbuy.alerts`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("runs a full rescan after settings change", async () => {
    await db.app`update kickbuy.settings set min_discount_pct = 40, updated_at = now()`;
    const r = await runScan(db, { trigger: "manual" });
    expect(r).toMatchObject({ ran: true, kind: "full" });
    const [o2] = await db.app`select status from kickbuy.opportunities where listing_id = ${L2}`;
    expect(o2.status).toBe("new"); // 45% still qualifies
    const [o1] = await db.app`select status from kickbuy.opportunities where listing_id = ${L1}`;
    expect(o1.status).toBe("dismissed"); // 65%, but dismissed at this price
  });

  it("never brings a removed opportunity back, even when its price drops", async () => {
    await db.app`update kickbuy.opportunities set removed_at = now(), removed_reason = 'test' where listing_id = ${L2}`;
    const before = await db.app`select count(*)::int as n from kickbuy.alerts where listing_id = ${L2}`;
    await kickioOwner`update public.listings set price_cents = 5000, updated_at = now() where id = ${L2}`;
    await runScan(db, { trigger: "manual", forceFull: true });
    const [o] = await db.app`select removed_at, ask_pence from kickbuy.opportunities where listing_id = ${L2}`;
    expect(o.removed_at).not.toBeNull();
    expect(o.ask_pence).toBe(5000); // still tracked, just never shown
    const after = await db.app`select count(*)::int as n from kickbuy.alerts where listing_id = ${L2}`;
    expect(after[0].n).toBe(before[0].n);
  });

  it("explains why an opportunity left, and removes ones that are no longer shirts", async () => {
    const L8 = "20000000-0000-0000-0000-000000000008";
    await kickioOwner`
      insert into public.listings (id, title, product_id, size, condition, status, price_cents, updated_at)
      values (${L8}, 'Shirt', ${P_UTD}, 'L', 'Very Good', 'active', 4000, now())
    `;
    await runScan(db, { trigger: "manual" });
    const [fresh] = await db.app`select status from kickbuy.opportunities where listing_id = ${L8}`;
    expect(fresh.status).toBe("new");

    await kickioOwner`update public.listings set category = 'Shorts', updated_at = now() where id = ${L8}`;
    await kickioOwner`update public.listings set status = 'sold', updated_at = now() where id = ${L1}`;
    await runScan(db, { trigger: "manual" });

    const [moved] = await db.app`select removed_at, removed_reason from kickbuy.opportunities where listing_id = ${L8}`;
    expect(moved.removed_at).not.toBeNull();
    expect(moved.removed_reason).toBe('Not a football shirt: moved to "Shorts" on Kickio');
    const [sold] = await db.app`select status, expired_reason, removed_at from kickbuy.opportunities where listing_id = ${L1}`;
    expect(sold).toMatchObject({ status: "expired", expired_reason: "Sold on Kickio", removed_at: null });
  });

  it("removes items filed as shirts whose source listing is something else", async () => {
    const L9 = "20000000-0000-0000-0000-000000000011";
    const L10 = "20000000-0000-0000-0000-000000000012";
    await kickioOwner`
      insert into public.listings (id, title, product_id, size, condition, status, price_cents, source_url, updated_at)
      values (${L9}, 'Shirt', ${P_UTD}, 'L', 'Very Good', 'active', 4000, 'https://shop.example/1997-98-man-utd-home-shirt-l', now()),
             (${L10}, 'Shirt', ${P_UTD}, 'L', 'Very Good', 'active', 4000, 'https://shop.example/1997-98-man-utd-home-shorts-l', now())
    `;
    await runScan(db, { trigger: "manual" });
    const before = await db.app`select listing_id from kickbuy.opportunities where listing_id in (${L9}, ${L10})`;
    expect(before.map((r) => r.listing_id)).toEqual([L9]);

    await kickioOwner`
      update public.listings set source_url = 'https://shop.example/1997-98-man-utd-training-top-l', updated_at = now()
      where id = ${L9}
    `;
    await runScan(db, { trigger: "manual" });
    const [after] = await db.app`select removed_at, removed_reason from kickbuy.opportunities where listing_id = ${L9}`;
    expect(after.removed_at).not.toBeNull();
    expect(after.removed_reason).toBe('Not a football shirt: the source listing is "training-top"');
  });
  it("only values the sizes and conditions in settings, and expires ones that fall outside", async () => {
    const L13 = "20000000-0000-0000-0000-000000000013";
    const L14 = "20000000-0000-0000-0000-000000000014";
    await kickioOwner`
      insert into public.listings (id, title, product_id, size, condition, status, price_cents, updated_at)
      values (${L13}, 'Shirt', ${P_UTD}, 'XL', 'Fair', 'active', 1000, now()),
             (${L14}, 'Shirt', ${P_UTD}, 'L', 'Very Good', 'active', 4000, now())
    `;
    await runScan(db, { trigger: "manual" });
    const rows = await db.app`select listing_id from kickbuy.opportunities where listing_id in (${L13}, ${L14})`;
    expect(rows.map((r) => r.listing_id)).toEqual([L14]);

    await kickioOwner`update public.listings set size = 'S', updated_at = now() where id = ${L14}`;
    await runScan(db, { trigger: "manual" });
    const [o] = await db.app`select status, expired_reason, removed_at from kickbuy.opportunities where listing_id = ${L14}`;
    expect(o).toMatchObject({ status: "expired", expired_reason: "Outside your settings: size S", removed_at: null });

    // Widening the settings brings it back.
    await db.app`update kickbuy.settings set listing_sizes = null, updated_at = now()`;
    await runScan(db, { trigger: "manual" });
    const [back] = await db.app`select status from kickbuy.opportunities where listing_id = ${L14}`;
    expect(back.status).toBe("new");
    await db.app`update kickbuy.settings set listing_sizes = '{M,L,XL}', updated_at = now()`;
  });
  it("ignores sales inferred from a scraper's mass disappearance", async () => {
    // A shop "sells" 1 a day for three days, then 120 in one day (a failed sweep).
    const days = ["2026-09-01", "2026-09-02", "2026-09-03", ...Array(120).fill("2026-09-04")];
    const ids: string[] = [];
    for (const [n, day] of days.entries()) {
      const [l] = await kickioOwner`
        insert into public.listings (title, size, condition, status, price_cents, removed_at, removed_reason, source_url)
        values ('Shirt', 'L', 'Very Good', 'removed', 5000, ${day}, 'sweep_vanished', ${`https://vfs.example/p/${n}`})
        returning id
      `;
      const [s] = await kickioOwner`
        insert into public.sales_history (listing_id, sold_at, price_cents, condition, size, source, team, season, shirt_type)
        values (${l.id}, ${day}, 5000, 'Very Good', 'L', 'vfs', 'Testville', '2026-27', 'Home')
        returning id
      `;
      ids.push(s.id);
    }
    // Kickio records the failed sweep's "sales" in kickbuy.mass_vanished_sales.
    await kickioOwner`insert into kickbuy.mass_vanished_sales (id) select unnest(${ids.slice(3)}::uuid[])`;
    const valid = await db.kickio`select sale_id from kickbuy.sales where sale_id = any(${ids}::uuid[])`;
    expect(valid.map((r) => r.sale_id).sort()).toEqual(ids.slice(0, 3).sort());
    await kickioOwner`delete from public.sales_history where id = any(${ids}::uuid[])`;
  });
  it("names who sold each item: the crawled shop, the scraped shop or account, or the Kickio seller", async () => {
    const [src] = await kickioOwner`insert into public.scrape_sources (name) values ('TopBinz') returning id`;
    const SELLER = "00000000-0000-0000-0000-0000000000a1";
    await kickioOwner`insert into public.profiles (id, username, display_name) values (${SELLER}, 'themixer', 'TheMixer')`;
    const [scraped] = await kickioOwner`
      insert into public.listings (title, status, price_cents, scrape_source_id) values ('Shirt', 'sold', 5000, ${src.id}) returning id
    `;
    const [own] = await kickioOwner`
      insert into public.listings (title, status, price_cents, seller_id) values ('Shirt', 'sold', 5000, ${SELLER}) returning id
    `;
    const sales = await kickioOwner`
      insert into public.sales_history (listing_id, sold_at, price_cents, source, source_store) values
        (null, '2026-10-01', 5000, 'kickcrawl', 'Cult Kits'),
        (${scraped.id}, '2026-10-01', 5000, 'ebay', null),
        (${own.id}, '2026-10-01', 5000, 'kickio', null),
        (null, '2026-10-01', 5000, 'manual', null)
      returning id
    `;
    const ids = sales.map((r) => r.id);
    const rows = await db.kickio`select sale_id, seller_name from kickbuy.sales where sale_id = any(${ids}::uuid[])`;
    const name = Object.fromEntries(rows.map((r) => [r.sale_id, r.seller_name]));
    expect(ids.map((id) => name[id])).toEqual(["Cult Kits", "TopBinz", "TheMixer", null]);
    await kickioOwner`delete from public.sales_history where id = any(${ids}::uuid[])`;

    // The inventory view names who is selling the shirt the same way.
    const listed = await kickioOwner`
      insert into public.listings (title, status, price_cents, scrape_source_id, seller_id) values
        ('Shirt', 'active', 5000, ${src.id}, gen_random_uuid()),
        ('Shirt', 'active', 5000, null, ${SELLER})
      returning id
    `;
    const inv = await db.kickio`select listing_id, seller_name from kickbuy.inventory where listing_id = any(${listed.map((r) => r.id)}::uuid[])`;
    const invName = Object.fromEntries(inv.map((r) => [r.listing_id, r.seller_name]));
    expect(listed.map((r) => invName[r.id])).toEqual(["TopBinz", "TheMixer"]);
    await kickioOwner`delete from public.listings where id = any(${listed.map((r) => r.id)}::uuid[])`;
  });
  it("ignores a product link that contradicts the sale's own details", async () => {
    // Linked to the short-sleeved product, but the sale itself is long-sleeved.
    const [bad] = await kickioOwner`
      insert into public.sales_history (product_id, sold_at, price_cents, condition, size, source, sleeves)
      values (${P_UTD}, '2026-10-01', 32300, 'Very Good', 'XL', 'cfs', 'Long-Sleeved') returning id
    `;
    const [ok] = await kickioOwner`
      insert into public.sales_history (product_id, sold_at, price_cents, condition, size, source, sleeves)
      values (${P_UTD}, '2026-10-01', 9000, 'Very Good', 'XL', 'cfs', 'Short-Sleeved') returning id
    `;
    const rows = await db.kickio`
      select sale_id, product_id, sleeves from kickbuy.sales where sale_id in (${bad.id}, ${ok.id})
    `;
    const byId = Object.fromEntries(rows.map((r) => [r.sale_id, r]));
    expect(byId[bad.id]).toMatchObject({ product_id: null, sleeves: "Long-Sleeved" });
    expect(byId[ok.id]).toMatchObject({ product_id: P_UTD, sleeves: "Short-Sleeved" });
    await kickioOwner`delete from public.sales_history where id in (${bad.id}, ${ok.id})`;
  });
  it("sends each new alert to a linked Telegram chat once, and pauses a blocked chat", async () => {
    const owner = postgres(url("kickbuy_test_app"), { max: 1, onnotice: () => {} });
    const USER = "00000000-0000-0000-0000-0000000000e1";
    await owner`insert into auth.users (id) values (${USER})`;
    await owner`insert into kickbuy.app_users (user_id, email, role) values (${USER}, 'buyer@example.com', 'buyer')`;
    await owner`
      insert into kickbuy.telegram_links (user_id, chat_id, linked_at)
      values (${USER}, 4242, now() - interval '1 hour')
    `;
    // A fresh alert to send.
    await kickioOwner`
      insert into public.listings (id, title, product_id, size, condition, status, price_cents, updated_at)
      values ('20000000-0000-0000-0000-000000000099', 'Shirt', ${P_UTD}, 'L', 'Very Good', 'active', 3000, now())
    `;
    await runScan(db, { trigger: "manual" });

    const calls: { method: string; body: Record<string, unknown> }[] = [];
    let blocked = false;
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:test");
    vi.stubGlobal("fetch", async (input: string, init: { body: string }) => {
      const method = input.split("/").pop()!;
      calls.push({ method, body: JSON.parse(init.body) });
      if (blocked) return new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }));
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }));
    });
    try {
      const first = await deliverTelegramAlerts(db.app);
      expect(first.sent).toBeGreaterThan(0);
      const sends = calls.filter((c) => c.method === "sendMessage" || c.method === "sendPhoto");
      expect(sends.every((c) => c.body.chat_id === "4242")).toBe(true);
      expect(String(sends[0].body.text ?? sends[0].body.caption)).toMatch(/opportunity|Price drop/);

      // Nothing is sent twice.
      calls.length = 0;
      expect(await deliverTelegramAlerts(db.app)).toEqual({ sent: 0, failed: 0 });
      expect(calls).toHaveLength(0);

      // A new alert to a chat that blocked the bot: the link is paused.
      await kickioOwner`update public.listings set price_cents = 2000, updated_at = now() where id = '20000000-0000-0000-0000-000000000099'`;
      await runScan(db, { trigger: "manual" });
      blocked = true;
      const r = await deliverTelegramAlerts(db.app);
      expect(r.failed).toBe(1);
      const [link] = await owner`select paused from kickbuy.telegram_links where user_id = ${USER}`;
      expect(link.paused).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await owner.end();
    }
  });

});

async function insert(sql: postgres.Sql, table: string, rows: Record<string, unknown>[]) {
  for (const row of rows) await sql`insert into ${sql(table)} ${sql(row as never)}`;
}

async function seed(sql: postgres.Sql) {
  const [spurs] = await sql`insert into public.teams (name) values ('Tottenham Hotspur') returning id`;
  await sql`insert into public.team_aliases (team_id, alias, alias_norm) values (${spurs.id}, 'Spurs', 'spurs')`;
  await sql`insert into public.exchange_rates values ('GBP', 1, now()), ('EUR', 1.185, now())`;
  const utd = {
    team: "Manchester United", season: "1997-98", shirt_type: "Home", manufacturer: "Umbro", gender: "Mens",
    issue: "Standard Retail Version", special_edition: "Not A Special Edition", sleeves: "Short-Sleeved", signed: "Not Signed",
  };
  await insert(sql, "public.products", [
    { id: P_UTD, ...utd },
    { id: P_ARS, ...utd, team: "Arsenal", season: "2002-04", shirt_type: "Away", manufacturer: "Nike" },
  ]);
  const listing = (id: string, o: Record<string, unknown>) => ({
    id, title: "Shirt", size: "L", condition: "Very Good", status: "active", price_cents: 8000, ...o,
  });
  await insert(sql, "public.listings", [
    listing(L1, { product_id: P_UTD, status: "pending", source: "scrape", source_url: "https://kit.example/p/1" }),
    listing(L2, { product_id: P_UTD, price_cents: 11000 }),
    listing(L3, { product_id: P_UTD, condition: "Good" }),
    listing(L4, { product_id: P_ARS, price_cents: 6500 }),
    listing(L5, { ...utd, team: "Spurs", season: "2010-11", price_cents: 3000 }),
    listing(L6, { product_id: P_UTD, status: "draft", price_cents: 100 }),
    listing(SOLD, { product_id: P_ARS, status: "sold" }),
    listing(L7, { product_id: P_UTD, price_cents: 1000, seller_id: "ee2ce3bb-30d8-4f94-8cfd-a575866af57e" }),
  ]);
  const sale = (o: Record<string, unknown>) => ({
    condition: "Very Good", size: "L", source: "cfs", sold_at: new Date("2026-09-01"), price_cents: 12000, ...o,
  });
  await insert(sql, "public.sales_history", [
    sale({ product_id: P_UTD }),
    // L1's own earlier sale (same vendor URL) must be ignored for L1: if it
    // weren't, L1 would be valued at £85 and not qualify.
    sale({ product_id: P_UTD, source_url: "https://kit.example/p/1", price_cents: 8500, sold_at: new Date("2026-09-20") }),
    // Refunded Kickio sale of an Arsenal shirt: excluded.
    sale({ product_id: P_ARS, source: "kickio", listing_id: SOLD, price_cents: 9500, sold_at: new Date("2026-09-15") }),
    sale({ product_id: P_ARS, source: "vfs", price_cents: 7000, sold_at: new Date("2026-08-01") }),
    // Excluded and pending sales are never used.
    sale({ product_id: P_UTD, price_cents: 99900, excluded_at: new Date() }),
    sale({ product_id: P_UTD, price_cents: 99900, review_state: "pending" }),
    // Orphan sale (no product) for Tottenham, matched by alias and attributes.
    sale({ ...utd, team: "Tottenham Hotspur", season: "2010-11", price_cents: 6000 }),
  ]);
  await sql`
    insert into public.orders (listing_id, status, created_at)
    values (${SOLD}, 'cancelled', '2026-09-10'), (${SOLD}, 'refunded', '2026-09-14')
  `;
  // An abandoned checkout before a genuine sale doesn't invalidate it.
  await sql`
    insert into public.sales_history (product_id, listing_id, sold_at, price_cents, condition, size, source)
    values (${P_ARS}, ${L6}, '2026-07-01', 6600, 'Very Good', 'L', 'kickio')
  `;
  await sql`
    insert into public.orders (listing_id, status, created_at)
    values (${L6}, 'cancelled', '2026-06-30'), (${L6}, 'completed', '2026-07-01')
  `;
}
