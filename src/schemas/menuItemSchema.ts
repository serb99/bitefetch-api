import { z } from 'zod';

// the fields an owner can set, written once and reused by create and update

const BUILT_IN_IMAGE = /^\/menu-images\/[a-z0-9-]+\.svg$/;

const menuItemShape = {
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).optional(),
    priceMinor: z.number().int().min(0).max(100_000),
    category: z.string().trim().min(1).max(100).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    // an https URL, or one of the generic images the web serves itself (bitefetch-web/public/menu-images,
    // set by the OSM import: npm run osm:import)
    imageUrl: z
        .string()
        .max(1000)
        .refine(
            (u) => BUILT_IN_IMAGE.test(u) || (z.string().url().safeParse(u).success && u.startsWith('https://')),
            'must be an https URL or /menu-images/<name>.svg',
        )
        .optional(),
};

const createMenuItemSchema = z.object(menuItemShape).strict();

// PATCH: every field optional, plus isActive (the soft delete / restore switch)
const updateMenuItemSchema = z
    .object({ ...menuItemShape, isActive: z.boolean() })
    .partial()
    .strict()
    .refine((body) => Object.keys(body).length > 0, 'at least one field is required');

type CreateMenuItemInput = z.infer<typeof createMenuItemSchema>;
type UpdateMenuItemInput = z.infer<typeof updateMenuItemSchema>;

export { createMenuItemSchema, updateMenuItemSchema };
export type { CreateMenuItemInput, UpdateMenuItemInput };