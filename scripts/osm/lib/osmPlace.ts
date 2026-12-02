// One restaurant as the import needs it, built from an Overpass element. Pure: unit-tested in tests/unit/osmImport.test.ts.

type Amenity = 'restaurant' | 'fast_food' | 'cafe';

type ImportPlace = {
    osmId: string;              // 'node/123', 'way/456': the same format as Nominatim gives (restaurants.osm_id)
    amenity: Amenity;
    name: string;               // max 200 (restaurants.name)
    address: string | null;     // max 300
    city: string | null;
    lat: number;
    lng: number;
    phone: string | null;       // max 32, the first number when OSM lists several
    brand: string | null;       // the OSM brand tag: places sharing it become one chain brand
    cuisine: string[];          // 'pizza;italian' → ['pizza', 'italian']
    openingHours: string | null; // the raw OSM opening_hours value (parsed at import)
};

type OverpassElement = {
    type: 'node' | 'way' | 'relation';
    id: number;
    lat?: number;
    lon?: number;
    center?: { lat: number; lon: number };   // ways and relations with `out center`
    tags?: Record<string, string>;
};

const AMENITIES = new Set<Amenity>(['restaurant', 'fast_food', 'cafe']);

function clean(value: string | undefined): string | null {
    const text = value?.replace(/\s+/g, ' ').trim();
    return text ? text : null;
}

// null when the element cannot be a restaurant here: no name, no position, another amenity
function toImportPlace(e: OverpassElement): ImportPlace | null {
    const tags = e.tags ?? {};
    const amenity = tags.amenity as Amenity;
    const name = clean(tags.name);
    const lat = e.lat ?? e.center?.lat;
    const lng = e.lon ?? e.center?.lon;
    if (!AMENITIES.has(amenity) || !name || lat === undefined || lng === undefined) {
        return null;
    }

    const street = [clean(tags['addr:street']) ?? clean(tags['addr:place']), clean(tags['addr:housenumber'])]
        .filter(Boolean)
        .join(' ');
    const city = clean(tags['addr:city']) ?? clean(tags['addr:town']) ?? clean(tags['addr:village']);
    const address = [street, city].filter(Boolean).join(', ').slice(0, 300) || null;

    // "+40 264 123 456; +40 744 000 000" → the first one, only if it fits the column
    const phone = clean((tags.phone ?? tags['contact:phone'])?.split(';')[0]);

    return {
        osmId: `${e.type}/${e.id}`,
        amenity,
        name: name.slice(0, 200),
        address,
        city,
        lat,
        lng,
        phone: phone && phone.length <= 32 ? phone : null,
        brand: clean(tags.brand)?.slice(0, 200) ?? null,
        cuisine: (tags.cuisine ?? '')
            .split(/[;,]/)
            .map((c) => c.trim().toLowerCase())
            .filter(Boolean),
        openingHours: clean(tags.opening_hours),
    };
}

export { toImportPlace };
export type { Amenity, ImportPlace, OverpassElement };
