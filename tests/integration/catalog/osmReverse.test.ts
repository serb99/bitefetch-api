import { pool } from '../../helpers/db';
import { api } from '../../helpers/http';
import { createCustomer, osrmResponse } from '../../helpers/customer';
import { createCourier } from '../../helpers/dispatch';

// Future idea #3 "Use my location": GET /osm/addresses/reverse?lat&lng, the address at the browser's position.
// Nominatim is never called for real: global fetch is mocked.

function nominatimAnswer(body: unknown, status = 200) {
    return jest.spyOn(global, 'fetch').mockImplementation(async () => osrmResponse(body, status));
}

const PLACE = {
    osm_type: 'way', osm_id: 123, lat: '46.7712', lon: '23.6236', category: 'building', type: 'yes',
    display_name: 'Strada Memorandumului 28, Cluj-Napoca', address: { road: 'Strada Memorandumului', house_number: '28', city: 'Cluj-Napoca' },
};

function reverse(headers: object | undefined, query: string) {
    const req = api().get(`/osm/addresses/reverse${query}`);
    return headers ? req.set(headers as Record<string, string>) : req;
}

describe('GET /osm/addresses/reverse', () => {
    it('the address at the point, in the shape of an address search result', async () => {
        const fetchMock = nominatimAnswer(PLACE);
        const { headers } = await createCustomer();
        const res = await reverse(headers, '?lat=46.77123&lng=23.62361');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ place: {
            osmId: 'way/123', name: null, displayName: 'Strada Memorandumului 28, Cluj-Napoca',
            address: 'Strada Memorandumului 28, Cluj-Napoca', lat: 46.7712, lng: 23.6236, phone: null, brand: null,
        } });
        const url = String(fetchMock.mock.calls[0][0]);
        expect(url).toContain('/reverse?');
        expect(url).toContain('lat=46.7712');   // rounded to 4 decimals before asking: the exact position never leaves
    });

    it('cached: the same spot (within the 4-decimal rounding) asks Nominatim once', async () => {
        await pool.query(`DELETE FROM osm_search_cache WHERE query_key LIKE 'reverse|%'`);
        const fetchMock = nominatimAnswer(PLACE);
        const { headers } = await createCustomer();
        await reverse(headers, '?lat=46.77121&lng=23.62359');
        await reverse(headers, '?lat=46.77119&lng=23.62362');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('{ place: null } where OSM has no address (Nominatim "Unable to geocode")', async () => {
        nominatimAnswer({ error: 'Unable to geocode' });
        const { headers } = await createCustomer();
        expect((await reverse(headers, '?lat=44.1&lng=30.9')).body).toEqual({ place: null });
    });

    it('502 OSM_UNAVAILABLE when Nominatim fails', async () => {
        nominatimAnswer({}, 500);
        const { headers } = await createCustomer();
        const res = await reverse(headers, '?lat=45.1&lng=25.1');
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('OSM_UNAVAILABLE');
    });

    it('400 for bad coordinates; 401 without a token; 403 for a courier', async () => {
        const { headers } = await createCustomer();
        expect((await reverse(headers, '?lat=91&lng=0')).status).toBe(400);
        expect((await reverse(headers, '?lat=abc&lng=0')).status).toBe(400);
        expect((await reverse(undefined, '?lat=45&lng=25')).status).toBe(401);
        expect((await reverse((await createCourier()).headers, '?lat=45&lng=25')).status).toBe(403);
    });
});
