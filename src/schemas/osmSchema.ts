import { z } from 'zod';

const searchQuerySchema = z.object({
    q: z.string().trim().min(3).max(100),
});

// GET /osm/addresses/reverse?lat=&lng= (future idea #3)
const reverseQuerySchema = z.object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
});

export { searchQuerySchema, reverseQuerySchema };