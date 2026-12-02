import { pool } from '../database/pool';
import { searchNominatim, reverseNominatim, COUNTRIES } from './osmClient';
import type { OsmPlace, SearchKind } from './osmClient';

const CACHE_TTL_DAYS = 30;

// searches that are running right now, by cache key
const inFlight = new Map<string, Promise<OsmPlace[]>>();

function normalize(text: string): string {
    return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function loadPlaces(kind: SearchKind, normalized: string, key: string): Promise<OsmPlace[]> {
    // return the answer if the cache didn't expire and the query key exists
    const hit = await pool.query<{ results: OsmPlace[] }>(
        `SELECT results
           FROM osm_search_cache
          WHERE query_key = $1 AND expires_at > now()`, 
        [key]
    );
    if (hit.rows[0]) {
        return hit.rows[0].results;
    }

    // if the result is expired or not found in cache then ask OSM for an answer
    const results = await searchNominatim(kind, normalized);

    // save the answer, replacing an expired one if there is one
    await pool.query(
        `INSERT INTO osm_search_cache (query_key, query, results, expires_at)
         VALUES ($1, $2::jsonb, $3::jsonb, now() + ($4::int * interval '1 day'))
         ON CONFLICT (query_key)
         DO UPDATE SET query = EXCLUDED.query,
                       results = EXCLUDED.results,
                       fetched_at = now(),
                       expires_at = EXCLUDED.expires_at`,
        [
            key,
            JSON.stringify({ kind, text: normalized, countries: COUNTRIES }),
            JSON.stringify(results),
            CACHE_TTL_DAYS
        ]
    );

    return results;
}

function searchPlaces(kind: SearchKind, text: string): Promise<OsmPlace[]> {
    const normalized = normalize(text);
    const key = `${kind}|${COUNTRIES}|${normalized}`;

    // the same search is already running: share its result
    const running = inFlight.get(key); 
    if (running){
        return running;
    }

    const promise = loadPlaces(kind, normalized, key).finally(() => {
        inFlight.delete(key);
    })
    inFlight.set(key, promise);

    return promise;
}

// Future idea #3: the address at a point, in the same cache table. The key rounds to 4 decimals (about 11 m):
// a phone standing still asks the same key again, and the position itself is never stored, only the rounded key
// and the public address OSM gave back.
async function reversePlace(lat: number, lng: number): Promise<OsmPlace | null> {
    const key = `reverse|${lat.toFixed(4)}|${lng.toFixed(4)}`;
    const running = inFlight.get(key);
    const promise = running ?? (async () => {
        const hit = await pool.query<{ results: OsmPlace[] }>(
            `SELECT results FROM osm_search_cache WHERE query_key = $1 AND expires_at > now()`,
            [key],
        );
        if (hit.rows[0]) return hit.rows[0].results;
        const place = await reverseNominatim(Number(lat.toFixed(4)), Number(lng.toFixed(4)));
        const results = place ? [place] : [];
        await pool.query(
            `INSERT INTO osm_search_cache (query_key, query, results, expires_at)
             VALUES ($1, $2::jsonb, $3::jsonb, now() + ($4::int * interval '1 day'))
             ON CONFLICT (query_key)
             DO UPDATE SET query = EXCLUDED.query, results = EXCLUDED.results, fetched_at = now(), expires_at = EXCLUDED.expires_at`,
            [key, JSON.stringify({ kind: 'reverse' }), JSON.stringify(results), CACHE_TTL_DAYS],
        );
        return results;
    })().finally(() => inFlight.delete(key));
    if (!running) inFlight.set(key, promise);
    return (await promise)[0] ?? null;
}

export { searchPlaces, reversePlace };