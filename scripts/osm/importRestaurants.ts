import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import bcrypt from 'bcrypt';
import { Client } from 'pg';
import { distanceMeters } from '../../src/utils/geo';
import type { ImportPlace } from './lib/osmPlace';
import { demoOpeningHours, parseOsmOpeningHours } from './lib/openingHours';
import { buildMenu, guessImage, pickTemplate, type TemplateName } from './lib/menuTemplates';

/**
 * Step 2 of the OSM import: load the file from `npm run osm:fetch` into the database. Never calls OSM.
 *
 *   npm run osm:import                                    data/osm/restaurants-ro.json → DB_NAME, 30 demo restaurants in Cluj
 *   npm run osm:import -- --file data/osm/cluj.json
 *   npm run osm:import -- --demo-count 0                  no demo owners (what NODE_ENV=production does on its own)
 *   npm run osm:import -- --demo-count 50 --demo-center 44.4268,26.1025 --demo-radius-km 4    50 in Bucharest
 *   npm run osm:import -- --no-menus                      no generated menus
 *   npm run osm:import -- --database bitefetch_db_check   another database on the same server
 *
 * What it does (safe to run again: it only adds what is missing and refreshes unclaimed places):
 * 1. Restaurants, matched by osm_id. New → inserted WITHOUT an owner (claimable at owner signup, invisible to customers
 *    until claimed: browse needs owner_id). Already there and unclaimed → name, address, position, phone and hours
 *    refreshed from OSM. Claimed → never touched (the owner's data wins).
 * 2. Brands: places sharing an OSM brand tag (2 or more, or a chain we already have) share one chain brand; every other
 *    place gets its own private brand (the same rule as the signup import, restaurantImportService.pickBrandId).
 * 3. Menus: every PRIVATE brand of this import that has no menu items gets a generated starter menu by cuisine
 *    (fictional dishes and prices, generic images); its owner edits or replaces it after claiming. Chains get NO menu:
 *    a chain's menu is managed by an admin (owners get 403 BRAND_NOT_EDITABLE), so a made-up "KFC menu" would be
 *    shown to customers once a location is claimed and nobody could change it. A chain's menu comes from the admin
 *    (future idea: admin chain menu editor); until then a claimed chain location shows an empty menu.
 * 4. Images: existing menu items without an image (the seed menus, owner-made items) get one guessed from the name.
 * 5. Demo (never with NODE_ENV=production): N unclaimed independent restaurants (never a chain) near a point get a demo owner account
 *    (demo-owner-node-123@bitefetch.local, password Password123!) and long opening hours, so customers can order there.
 *    Their orders still need that owner to accept them on /owner/orders.
 */

const DEMO_PASSWORD = 'Password123!';
const DEMO_DOMAIN = 'bitefetch.local';
const CLUJ_CENTER = { lat: 46.7712, lng: 23.5899 };
const BATCH = 500;

type Options = {
    file: string;
    database: string;
    demoCount: number;
    demoCenter: { lat: number; lng: number };
    demoRadiusM: number;
    menus: boolean;
};

function option(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

function readOptions(): Options {
    const production = process.env.NODE_ENV === 'production';
    const demoText = option('demo-count');
    const demoCount = demoText === undefined ? (production ? 0 : 30) : Number(demoText);
    if (!Number.isInteger(demoCount) || demoCount < 0) throw new Error('--demo-count must be a whole number >= 0');
    if (production && demoCount > 0) throw new Error('Demo owners are never created with NODE_ENV=production');

    const [lat, lng] = (option('demo-center') ?? `${CLUJ_CENTER.lat},${CLUJ_CENTER.lng}`).split(',').map(Number);
    const radiusKm = Number(option('demo-radius-km') ?? 5);
    if (![lat, lng, radiusKm].every(Number.isFinite) || radiusKm <= 0) throw new Error('--demo-center lat,lng and --demo-radius-km > 0');

    const database = option('database') ?? process.env.DB_NAME;
    if (!database) throw new Error('DB_NAME is not set (or pass --database)');

    return {
        file: option('file') ?? 'data/osm/restaurants-ro.json',
        database,
        demoCount,
        demoCenter: { lat, lng },
        demoRadiusM: radiusKm * 1000,
        menus: !process.argv.includes('--no-menus'),
    };
}

async function readPlaces(file: string): Promise<ImportPlace[]> {
    const data = JSON.parse(await readFile(file, 'utf8')) as { places?: ImportPlace[] };
    if (!Array.isArray(data.places)) throw new Error(`${file} has no "places" array: create it with npm run osm:fetch`);
    return data.places;
}

// Every BEGIN ... COMMIT of the import, with the actor the history triggers read
async function inTransaction<T>(client: Client, fn: () => Promise<T>): Promise<T> {
    await client.query('BEGIN');
    try {
        await client.query(`SET LOCAL app.actor = 'osm-import'`);
        await client.query(`SET LOCAL app.reason = 'OSM import'`);
        const result = await fn();
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    }
}

async function upsertChains(client: Client, places: ImportPlace[]): Promise<Map<string, string>> {
    const count = new Map<string, number>();
    for (const p of places) {
        if (p.brand) count.set(p.brand, (count.get(p.brand) ?? 0) + 1);
    }
    const tags = [...count.keys()];
    const existing = await client.query<{ id: string; tag: string }>(
        `SELECT id::text AS id, osm_brand_tag AS tag FROM brands WHERE kind = 'chain' AND osm_brand_tag = ANY($1::text[])`,
        [tags],
    );
    const chainTags = new Set([...tags.filter((t) => count.get(t)! >= 2), ...existing.rows.map((r) => r.tag)]);

    await inTransaction(client, async () => {
        await client.query(
            `INSERT INTO brands (name, kind, osm_brand_tag)
             SELECT t, 'chain', t FROM unnest($1::text[]) AS t
             ON CONFLICT (osm_brand_tag) DO NOTHING`,
            [[...chainTags]],
        );
    });
    const { rows } = await client.query<{ id: string; tag: string }>(
        `SELECT id::text AS id, osm_brand_tag AS tag FROM brands WHERE osm_brand_tag = ANY($1::text[])`,
        [[...chainTags]],
    );
    return new Map(rows.map((r) => [r.tag, r.id]));
}

type Counts = { inserted: number; refreshed: number; claimedKept: number; privateBrands: number; menus: number; menuItems: number; images: number; demo: number };

async function importRestaurants(
    client: Client,
    places: ImportPlace[],
    chainIds: Map<string, string>,
    counts: Counts,
): Promise<Map<string, { key: string; template: TemplateName }>> {
    const existing = new Map<string, { id: string; ownerId: string | null; brandId: string }>();
    const { rows } = await client.query<{ osm_id: string; id: string; owner_id: string | null; brand_id: string }>(
        `SELECT osm_id, id::text AS id, owner_id::text AS owner_id, brand_id::text AS brand_id FROM restaurants WHERE osm_id IS NOT NULL`,
    );
    for (const r of rows) existing.set(r.osm_id, { id: r.id, ownerId: r.owner_id, brandId: r.brand_id });

    // brand id → what its menu is built from (private brands: the place itself)
    const touchedBrands = new Map<string, { key: string; template: TemplateName }>();

    for (let start = 0; start < places.length; start += BATCH) {
        const batch = places.slice(start, start + BATCH);
        await inTransaction(client, async () => {
            for (const p of batch) {
                const hours = parseOsmOpeningHours(p.openingHours);
                const found = existing.get(p.osmId);
                if (found?.ownerId) {
                    counts.claimedKept++;
                    continue;
                }
                if (found) {
                    await client.query(
                        `UPDATE restaurants
                            SET name = $2, address = $3, lat = $4, lng = $5, phone = $6,
                                opening_hours = COALESCE($7::jsonb, opening_hours),
                                osm_synced_at = now(), version = version + 1
                          WHERE id = $1 AND owner_id IS NULL`,
                        [found.id, p.name, p.address, p.lat, p.lng, p.phone, hours && JSON.stringify(hours)],
                    );
                    counts.refreshed++;
                    if (!(p.brand && chainIds.has(p.brand))) {
                        touchedBrands.set(found.brandId, { key: p.osmId, template: pickTemplate(p.cuisine, p.amenity) });
                    }
                    continue;
                }

                let brandId = p.brand ? chainIds.get(p.brand) : undefined;
                if (!brandId) {
                    const brand = await client.query<{ id: string }>(
                        `INSERT INTO brands (name, kind) VALUES ($1, 'private') RETURNING id::text AS id`,
                        [p.name],
                    );
                    brandId = brand.rows[0].id;
                    counts.privateBrands++;
                    touchedBrands.set(brandId, { key: p.osmId, template: pickTemplate(p.cuisine, p.amenity) });
                }
                const inserted = await client.query<{ id: string }>(
                    `INSERT INTO restaurants (brand_id, osm_id, name, address, lat, lng, phone, opening_hours, osm_synced_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now())
                     RETURNING id::text AS id`,
                    [brandId, p.osmId, p.name, p.address, p.lat, p.lng, p.phone, hours && JSON.stringify(hours)],
                );
                existing.set(p.osmId, { id: inserted.rows[0].id, ownerId: null, brandId });
                counts.inserted++;
            }
        });
        process.stdout.write(`\r  restaurants: ${Math.min(start + BATCH, places.length)} / ${places.length}`);
    }
    process.stdout.write('\n');
    return touchedBrands;
}

// A generated menu for every brand in `brands` that has no menu items yet (one statement per brand)
async function createMenus(client: Client, brands: Map<string, { key: string; template: TemplateName }>, counts: Counts): Promise<void> {
    const ids = [...brands.keys()];
    const { rows } = await client.query<{ id: string }>(
        `SELECT b.id::text AS id FROM brands b
          WHERE b.id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM menu_items m WHERE m.brand_id = b.id)`,
        [ids],
    );
    const empty = rows.map((r) => r.id);
    for (let start = 0; start < empty.length; start += BATCH) {
        const batch = empty.slice(start, start + BATCH);
        await inTransaction(client, async () => {
            for (const brandId of batch) {
                const { key, template } = brands.get(brandId)!;
                const items = buildMenu(template, key);
                await client.query(
                    `INSERT INTO menu_items (brand_id, name, description, price_minor, category, sort_order, image_url)
                     SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::int[], $7::text[])`,
                    [
                        brandId,
                        items.map((i) => i.name),
                        items.map((i) => i.description),
                        items.map((i) => i.priceMinor),
                        items.map((i) => i.category),
                        items.map((i) => i.sortOrder),
                        items.map((i) => i.imageUrl),
                    ],
                );
                counts.menus++;
                counts.menuItems += items.length;
            }
        });
        process.stdout.write(`\r  menus: ${Math.min(start + BATCH, empty.length)} / ${empty.length}`);
    }
    if (empty.length > 0) process.stdout.write('\n');
}

async function backfillImages(client: Client, counts: Counts): Promise<void> {
    const { rows } = await client.query<{ id: string; name: string; category: string | null }>(
        `SELECT id::text AS id, name, category FROM menu_items WHERE image_url IS NULL`,
    );
    await inTransaction(client, async () => {
        for (const item of rows) {
            const url = guessImage(item.name, item.category);
            if (!url) continue;
            await client.query(`UPDATE menu_items SET image_url = $2 WHERE id = $1 AND image_url IS NULL`, [item.id, url]);
            counts.images++;
        }
    });
}

function demoEmail(osmId: string): string {
    return `demo-owner-${osmId.replace('/', '-')}@${DEMO_DOMAIN}`;   // node/123 → demo-owner-node-123@...
}

// Picks unclaimed restaurants near the centre, taking the templates in turn (a mix of pizza, romanian, cafe, ...),
// nearest first within each, places with an address first.
async function createDemoOwners(client: Client, places: ImportPlace[], options: Options, counts: Counts): Promise<string[]> {
    const { rows: [{ n }] } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM users WHERE email LIKE 'demo-owner-%@' || $1`,
        [DEMO_DOMAIN],
    );
    const need = options.demoCount - n;
    if (need <= 0) return [];

    const byOsmId = new Map(places.map((p) => [p.osmId, p]));
    const { rows } = await client.query<{ id: string; osm_id: string; name: string; address: string | null; lat: number; lng: number }>(
        `SELECT r.id::text AS id, r.osm_id, r.name, r.address, r.lat, r.lng
           FROM restaurants r
          WHERE r.owner_id IS NULL AND r.osm_id IS NOT NULL
            -- independent places only: a chain (a real brand like KFC) never gets a demo owner and a made-up menu in front of
            -- customers. Places with any OSM brand tag are skipped below too.
            AND EXISTS (SELECT 1 FROM brands b WHERE b.id = r.brand_id AND b.kind = 'private')
            AND EXISTS (SELECT 1 FROM menu_items m WHERE m.brand_id = r.brand_id AND m.is_active)
            AND r.lat BETWEEN $1 - 0.2 AND $1 + 0.2 AND r.lng BETWEEN $2 - 0.3 AND $2 + 0.3`,
        [options.demoCenter.lat, options.demoCenter.lng],
    );
    const groups = new Map<TemplateName, typeof rows>();
    for (const r of rows) {
        if (distanceMeters(options.demoCenter, { lat: r.lat, lng: r.lng }) > options.demoRadiusM) continue;
        const place = byOsmId.get(r.osm_id);
        if (place?.brand) continue;   // a brand with one location here is still a real brand (Popeyes, ...)
        const template = place ? pickTemplate(place.cuisine, place.amenity) : 'international';
        groups.set(template, [...(groups.get(template) ?? []), r]);
    }
    for (const list of groups.values()) {
        list.sort((a, b) =>
            Number(b.address !== null) - Number(a.address !== null)
            || distanceMeters(options.demoCenter, a) - distanceMeters(options.demoCenter, b));
    }
    const chosen: typeof rows = [];
    const lists = [...groups.values()];
    while (chosen.length < need && lists.some((l) => l.length > 0)) {
        for (const list of lists) {
            const next = list.shift();
            if (next && chosen.length < need) chosen.push(next);
        }
    }

    const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
    const created: string[] = [];
    await inTransaction(client, async () => {
        for (const r of chosen) {
            const email = demoEmail(r.osm_id);
            const user = await client.query<{ id: string }>(
                `INSERT INTO users (email, email_verified_at, password_hash, role, status, full_name)
                 VALUES ($1, now(), $2, 'restaurant_owner', 'active', $3)
                 ON CONFLICT DO NOTHING
                 RETURNING id::text AS id`,
                [email, passwordHash, `Owner of ${r.name}`.slice(0, 200)],
            );
            if (!user.rows[0]) continue;   // that account exists already
            await client.query(
                `UPDATE restaurants SET owner_id = $2, opening_hours = $3::jsonb, is_open = true, version = version + 1
                  WHERE id = $1 AND owner_id IS NULL`,
                [r.id, user.rows[0].id, JSON.stringify(demoOpeningHours())],
            );
            counts.demo++;
            created.push(`  ${email.padEnd(48)} ${r.name}`);
        }
    });
    return created;
}

async function main(): Promise<void> {
    const options = readOptions();
    const places = await readPlaces(options.file);
    console.log(`Importing ${places.length} places from ${options.file} into "${options.database}"`);

    const client = new Client({
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: options.database,
    });
    await client.connect();
    const counts: Counts = { inserted: 0, refreshed: 0, claimedKept: 0, privateBrands: 0, menus: 0, menuItems: 0, images: 0, demo: 0 };
    const started = Date.now();
    try {
        const chainIds = await upsertChains(client, places);
        // only PRIVATE brands come back here: a chain never gets a generated menu (see step 3 in the header)
        const touched = await importRestaurants(client, places, chainIds, counts);
        if (options.menus) {
            await createMenus(client, touched, counts);
        }
        await backfillImages(client, counts);
        const demo = options.demoCount > 0 ? await createDemoOwners(client, places, options, counts) : [];

        console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
        console.log(`  restaurants: ${counts.inserted} new, ${counts.refreshed} refreshed, ${counts.claimedKept} claimed (left alone)`);
        console.log(`  brands: ${chainIds.size} chains (no generated menu), ${counts.privateBrands} new private`);
        console.log(`  menus: ${counts.menus} generated (${counts.menuItems} items); images added to ${counts.images} existing items`);
        if (demo.length > 0) {
            console.log(`  demo owners: ${counts.demo} new (password ${DEMO_PASSWORD}):`);
            for (const line of demo) console.log(line);
        } else if (options.demoCount > 0) {
            console.log(`  demo owners: already ${options.demoCount} or more, none added`);
        }
        console.log(`  every demo owner: SELECT u.email, r.name FROM users u JOIN restaurants r ON r.owner_id = u.id WHERE u.email LIKE 'demo-owner-%';`);
    } finally {
        await client.end();
    }
}

main().catch((err: unknown) => {
    console.error('\nOSM import failed:', err instanceof Error ? err.message : err);
    process.exit(1);
});
