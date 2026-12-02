import { existsSync } from 'node:fs';
import path from 'node:path';
import { toImportPlace } from '../../scripts/osm/lib/osmPlace';
import { demoOpeningHours, parseOsmOpeningHours } from '../../scripts/osm/lib/openingHours';
import { MENU_IMAGES, buildMenu, guessImage, pickTemplate } from '../../scripts/osm/lib/menuTemplates';
import { openingHoursSchema } from '../../src/schemas/restaurantSchema';

// The OSM import's pure parts: element → restaurant, OSM opening_hours → our JSON, generated menus, image guesses.

const ALL_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

describe('toImportPlace', () => {
    it('maps a node with every tag', () => {
        expect(toImportPlace({
            type: 'node', id: 123, lat: 46.77, lon: 23.59,
            tags: {
                amenity: 'restaurant', name: '  Casa  Veche ', cuisine: 'romanian; regional',
                'addr:street': 'Strada Napoca', 'addr:housenumber': '10', 'addr:city': 'Cluj-Napoca',
                phone: '+40 264 000 001; +40 744 000 000', brand: 'Casa Veche', opening_hours: 'Mo-Su 10:00-22:00',
            },
        })).toEqual({
            osmId: 'node/123', amenity: 'restaurant', name: 'Casa Veche',
            address: 'Strada Napoca 10, Cluj-Napoca', city: 'Cluj-Napoca', lat: 46.77, lng: 23.59,
            phone: '+40 264 000 001', brand: 'Casa Veche', cuisine: ['romanian', 'regional'],
            openingHours: 'Mo-Su 10:00-22:00',
        });
    });

    it('uses the centre of a way and leaves missing tags null', () => {
        const place = toImportPlace({ type: 'way', id: 9, center: { lat: 44.4, lon: 26.1 }, tags: { amenity: 'cafe', name: 'Bean' } });
        expect(place).toMatchObject({ osmId: 'way/9', lat: 44.4, lng: 26.1, address: null, phone: null, brand: null, cuisine: [], openingHours: null });
    });

    it.each([
        ['no name', { amenity: 'restaurant' }],
        ['another amenity', { amenity: 'bar', name: 'Pub' }],
    ])('skips an element with %s', (_label, tags) => {
        expect(toImportPlace({ type: 'node', id: 1, lat: 1, lon: 1, tags })).toBeNull();
    });

    it('skips an element without a position', () => {
        expect(toImportPlace({ type: 'way', id: 1, tags: { amenity: 'restaurant', name: 'X' } })).toBeNull();
    });

    it('drops a phone longer than the column and cuts long names', () => {
        const place = toImportPlace({ type: 'node', id: 1, lat: 1, lon: 1, tags: { amenity: 'fast_food', name: 'N'.repeat(250), phone: '+40 '.repeat(12) } });
        expect(place?.phone).toBeNull();
        expect(place?.name).toHaveLength(200);
    });
});

describe('parseOsmOpeningHours', () => {
    const every = (open: string, close: string) => Object.fromEntries(ALL_DAYS.map((d) => [d, [[open, close]]]));

    it.each([
        ['24/7', every('00:00', '23:59')],
        ['10:00-22:00', every('10:00', '22:00')],
        ['Mo-Su 9:00-21:30', every('09:00', '21:30')],
        ['Mo-Fr 08:00-22:00; Sa,Su 10:00-23:00', {
            mon: [['08:00', '22:00']], tue: [['08:00', '22:00']], wed: [['08:00', '22:00']], thu: [['08:00', '22:00']],
            fri: [['08:00', '22:00']], sat: [['10:00', '23:00']], sun: [['10:00', '23:00']],
        }],
        ['Mo-Fr 11:00-15:00,18:00-23:00', {
            mon: [['11:00', '15:00'], ['18:00', '23:00']], tue: [['11:00', '15:00'], ['18:00', '23:00']],
            wed: [['11:00', '15:00'], ['18:00', '23:00']], thu: [['11:00', '15:00'], ['18:00', '23:00']],
            fri: [['11:00', '15:00'], ['18:00', '23:00']],
        }],
        ['Mo-Su 10:00-22:00; Su off', {
            mon: [['10:00', '22:00']], tue: [['10:00', '22:00']], wed: [['10:00', '22:00']], thu: [['10:00', '22:00']],
            fri: [['10:00', '22:00']], sat: [['10:00', '22:00']],
        }],
        ['Mo-Su 10:00-22:00; PH off', every('10:00', '22:00')],
        ['Mo-Th 10:00-22:00, Fr-Su 10:00-24:00', {
            mon: [['10:00', '22:00']], tue: [['10:00', '22:00']], wed: [['10:00', '22:00']], thu: [['10:00', '22:00']],
            fri: [['10:00', '23:59']], sat: [['10:00', '23:59']], sun: [['10:00', '23:59']],
        }],
        ['Fr-Mo 18:00-02:00', { fri: [['18:00', '23:59']], sat: [['18:00', '23:59']], sun: [['18:00', '23:59']], mon: [['18:00', '23:59']] }],
    ])('reads %s', (raw, expected) => {
        const hours = parseOsmOpeningHours(raw);
        expect(hours).toEqual(expected);
        expect(openingHoursSchema.safeParse(hours).success).toBe(true);
    });

    it.each([
        [null],
        [''],
        ['Jan-Mar Mo-Fr 10:00-20:00'],      // months: not read
        ['sunrise-sunset'],
        ['Mo-Fr 10:00+'],
        ['Mo-Fr 10:00-14:00,12:00-18:00'],   // overlapping ranges: the API would refuse them
        ['Mo-Su off'],                      // never open: nothing to store
        ['Mo-Fr 25:00-26:00'],
    ])('gives up on %p', (raw) => {
        expect(parseOsmOpeningHours(raw)).toBeNull();
    });

    it('demo hours are open long every day and pass the API rules', () => {
        expect(Object.keys(demoOpeningHours())).toEqual(ALL_DAYS);
        expect(openingHoursSchema.safeParse(demoOpeningHours()).success).toBe(true);
    });
});

describe('menus', () => {
    it.each([
        [['pizza', 'italian'], 'restaurant', 'pizza'],
        [['unknown', 'kebab'], 'fast_food', 'kebab'],
        [['coffee_shop'], 'restaurant', 'cafe'],
        [[], 'cafe', 'cafe'],
        [[], 'fast_food', 'fastfood'],
        [[], 'restaurant', 'international'],
    ] as const)('cuisine %p at a %s → %s', (cuisine, amenity, template) => {
        expect(pickTemplate([...cuisine], amenity)).toBe(template);
    });

    it('is the same for the same brand and has sane prices, order and images', () => {
        const menu = buildMenu('pizza', 'node/42');
        expect(buildMenu('pizza', 'node/42')).toEqual(menu);
        expect(menu.map((i) => i.sortOrder)).toEqual(menu.map((_, i) => i));
        for (const item of menu) {
            expect(item.priceMinor % 10).toBe(0);
            expect(item.priceMinor).toBeGreaterThan(0);
            expect(item.priceMinor).toBeLessThanOrEqual(100_000);   // the owner menu limit
            expect(item.imageUrl).toMatch(/^\/menu-images\/[a-z]+\.svg$/);
        }
    });

    it('varies prices between brands within 90-115%', () => {
        const base = buildMenu('pizza', 'a')[0].priceMinor;
        const prices = new Set(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => buildMenu('pizza', k)[0].priceMinor));
        expect(prices.size).toBeGreaterThan(1);
        for (const p of prices) {
            expect(p).toBeGreaterThanOrEqual(Math.round((800 * 0.9) / 10) * 10);
            expect(p).toBeLessThanOrEqual(Math.round((800 * 1.15) / 10) * 10);
        }
        expect(base).toBeGreaterThan(0);
    });

    it('every image a template or a guess uses exists in the web', () => {
        const dir = path.resolve(__dirname, '../../../bitefetch-web/public/menu-images');
        if (!existsSync(dir)) return;   // the web repo is not next to this one (CI): nothing to compare
        for (const image of MENU_IMAGES) {
            expect(existsSync(path.join(dir, `${image}.svg`))).toBe(true);
        }
    });
});

describe('guessImage (existing items without an image)', () => {
    it.each([
        ['Pizza Diavola', 'Pizza', 'pizza'],
        ['Ciorbă de văcuță', 'Soups', 'soup'],
        ['Varză à la Cluj', 'Main dishes', 'grill'],
        ['Papanași cu smântână', 'Desserts', 'dessert'],
        ['Apă plată 0.5 L', 'Drinks', 'drink'],
        ['Limonadă de casă', 'Drinks', 'drink'],
        ['Lasagna', 'Pasta', 'pasta'],
        ['Chicken burger', null, 'burger'],
        ['Something new', 'Drinks', 'drink'],
    ])('%s (%s) → %s', (name, category, image) => {
        expect(guessImage(name, category)).toBe(`/menu-images/${image}.svg`);
    });

    it('leaves it empty without a good guess', () => {
        expect(guessImage('Chef special', 'Specials')).toBeNull();
    });
});
