import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toImportPlace, type ImportPlace, type OverpassElement } from './lib/osmPlace';

/**
 * Step 1 of the OSM import: download every named restaurant, fast-food place and café in Romania from OpenStreetMap
 * (Overpass API) and save them as a JSON file. Step 2 (npm run osm:import) reads that file; it never calls OSM.
 *
 *   npm run osm:fetch                                         all of Romania → data/osm/restaurants-ro.json
 *   npm run osm:fetch -- --bbox 46.74,23.54,46.80,23.65       a small box (south,west,north,east), e.g. Cluj centre
 *   npm run osm:fetch -- --out data/osm/cluj.json             another file
 *
 * One request (Overpass is a shared free service: run it rarely; Romania takes 1-3 minutes and is ~10-20 MB).
 * The data is © OpenStreetMap contributors, ODbL 1.0: keep the attribution in the file and wherever it is shown.
 */

const DEFAULT_ENDPOINT = 'https://overpass-api.de/api/interpreter';
const TIMEOUT_S = 900;
const USER_AGENT = process.env.OSM_USER_AGENT || 'BiteFetch/0.1';

function option(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

function buildQuery(bbox: string | undefined): string {
    const filter = '["amenity"~"^(restaurant|fast_food|cafe)$"]["name"]';
    const header = `[out:json][timeout:${TIMEOUT_S}];`;
    if (bbox) {
        return `${header}\nnwr${filter}(${bbox});\nout center tags qt;`;
    }
    // Romania by its ISO code (admin_level 2 = the country boundary)
    return `${header}\narea["ISO3166-1"="RO"][admin_level=2]->.ro;\nnwr${filter}(area.ro);\nout center tags qt;`;
}

function parseBbox(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const parts = text.split(',').map(Number);
    const [s, w, n, e] = parts;
    if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p)) || s >= n || w >= e) {
        throw new Error('--bbox must be south,west,north,east (e.g. 46.74,23.54,46.80,23.65)');
    }
    return parts.join(',');
}

async function main(): Promise<void> {
    const bbox = parseBbox(option('bbox'));
    const out = option('out') ?? (bbox ? 'data/osm/restaurants-bbox.json' : 'data/osm/restaurants-ro.json');
    const endpoint = option('endpoint') ?? DEFAULT_ENDPOINT;

    console.log(`Asking Overpass for ${bbox ? `the box ${bbox}` : 'all of Romania'} (this can take a few minutes)...`);
    const started = Date.now();
    const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
        body: new URLSearchParams({ data: buildQuery(bbox) }),
        signal: AbortSignal.timeout((TIMEOUT_S + 60) * 1000),
    });
    if (!res.ok) {
        // 429 / 504: Overpass is busy. Wait a few minutes (or pass --endpoint https://overpass.kumi.systems/api/interpreter)
        throw new Error(`Overpass answered ${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);
    }
    const body = (await res.json()) as { elements?: OverpassElement[]; remark?: string };
    if (body.remark) {
        // Overpass reports a timeout or out-of-memory as a remark next to a PARTIAL result: do not save half a country
        throw new Error(`Overpass did not finish: ${body.remark}`);
    }

    const byId = new Map<string, ImportPlace>();
    let skipped = 0;
    for (const element of body.elements ?? []) {
        const place = toImportPlace(element);
        if (place) byId.set(place.osmId, place);
        else skipped++;
    }
    const places = [...byId.values()];

    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(
        out,
        JSON.stringify({
            source: 'OpenStreetMap, via the Overpass API',
            license: 'ODbL 1.0. © OpenStreetMap contributors (https://www.openstreetmap.org/copyright)',
            fetchedAt: new Date().toISOString(),
            area: bbox ?? 'RO',
            count: places.length,
            places,
        }),
    );

    const perAmenity = places.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.amenity]: (acc[p.amenity] ?? 0) + 1 }), {});
    console.log(`Saved ${places.length} places to ${out} in ${Math.round((Date.now() - started) / 1000)} s`);
    console.log(`  per type: ${JSON.stringify(perAmenity)}; skipped ${skipped} (no name, no position)`);
    console.log(`  with opening hours: ${places.filter((p) => p.openingHours).length}, with a brand tag: ${places.filter((p) => p.brand).length}`);
    console.log('Next: npm run osm:import');
}

main().catch((err: unknown) => {
    console.error('OSM fetch failed:', err instanceof Error ? err.message : err);
    process.exit(1);
});
