import type { Amenity } from './osmPlace';

// Generated starter menus. OSM has no menus, so every imported brand gets a fictional menu picked by its cuisine
// (an owner who claims the restaurant edits or replaces it). Prices are EUR cents, varied per brand by a stable hash,
// so a re-run gives the same menu. Images are the generic SVGs in bitefetch-web/public/menu-images/.

const MENU_IMAGES = [
    'pizza', 'burger', 'fries', 'soup', 'salad', 'pasta', 'kebab', 'sandwich',
    'sushi', 'noodles', 'chicken', 'fish', 'grill', 'dessert', 'coffee', 'drink',
] as const;
type MenuImage = (typeof MENU_IMAGES)[number];

function menuImageUrl(image: MenuImage): string {
    return `/menu-images/${image}.svg`;
}

// [name, description, price (cents, before the per-brand variation), category, image]
type TemplateItem = [string, string | null, number, string, MenuImage];
type TemplateName =
    | 'romanian' | 'pizza' | 'burger' | 'kebab' | 'asian' | 'sushi' | 'chicken'
    | 'fish' | 'mexican' | 'cafe' | 'fastfood' | 'international';

const DRINKS: TemplateItem[] = [
    ['Cola 0.33 L', null, 200, 'Drinks', 'drink'],
    ['Limonadă de casă', 'Homemade lemonade 400 ml', 300, 'Drinks', 'drink'],
    ['Apă plată 0.5 L', null, 150, 'Drinks', 'drink'],
];

const TEMPLATES: Record<TemplateName, TemplateItem[]> = {
    romanian: [
        ['Ciorbă de burtă', 'Tripe soup with sour cream and garlic', 650, 'Soups', 'soup'],
        ['Ciorbă de perișoare', 'Meatball soup with vegetables', 600, 'Soups', 'soup'],
        ['Sarmale cu mămăligă', 'Cabbage rolls with polenta and sour cream', 950, 'Main dishes', 'grill'],
        ['Mici (5 buc.)', 'Grilled minced-meat rolls with mustard', 750, 'Main dishes', 'grill'],
        ['Tochitură moldovenească', 'Pork stew with polenta, cheese and a fried egg', 1000, 'Main dishes', 'grill'],
        ['Piept de pui la grătar', 'Grilled chicken breast with vegetables', 850, 'Main dishes', 'chicken'],
        ['Salată de roșii', 'Tomatoes, cucumber, onion', 400, 'Salads', 'salad'],
        ['Papanași cu smântână', 'Fried cheese donuts with sour cream and jam', 550, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    pizza: [
        ['Pizza Margherita', 'Tomato sauce, mozzarella, basil', 800, 'Pizza', 'pizza'],
        ['Pizza Capricciosa', 'Ham, mushrooms, artichokes, olives', 1000, 'Pizza', 'pizza'],
        ['Pizza Quattro Formaggi', 'Four cheeses', 1050, 'Pizza', 'pizza'],
        ['Pizza Diavola', 'Spicy salami, mozzarella, chili', 1000, 'Pizza', 'pizza'],
        ['Pizza Vegetariana', 'Grilled vegetables, mozzarella', 950, 'Pizza', 'pizza'],
        ['Spaghetti Carbonara', 'Guanciale, egg, pecorino', 900, 'Pasta', 'pasta'],
        ['Penne all\'Arrabbiata', 'Spicy tomato sauce', 800, 'Pasta', 'pasta'],
        ['Insalata Caprese', 'Tomatoes, mozzarella, basil', 650, 'Salads', 'salad'],
        ['Tiramisu', null, 450, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    burger: [
        ['Classic Burger', 'Beef, cheddar, pickles, onion, house sauce', 900, 'Burgers', 'burger'],
        ['Bacon Burger', 'Beef, bacon, cheddar, BBQ sauce', 1050, 'Burgers', 'burger'],
        ['Chicken Burger', 'Crispy chicken, lettuce, mayo', 900, 'Burgers', 'burger'],
        ['Veggie Burger', 'Bean patty, avocado, tomato', 900, 'Burgers', 'burger'],
        ['Cartofi prăjiți', 'Fries with salt', 350, 'Sides', 'fries'],
        ['Onion rings', null, 400, 'Sides', 'fries'],
        ['Coleslaw', null, 300, 'Sides', 'salad'],
        ['Brownie', null, 400, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    kebab: [
        ['Shaorma de pui', 'Chicken, garlic sauce, fries, vegetables in a wrap', 750, 'Wraps', 'kebab'],
        ['Shaorma mixtă', 'Chicken and beef, sauce, vegetables', 850, 'Wraps', 'kebab'],
        ['Kebab la farfurie', 'Meat, fries, salad, sauces on a plate', 950, 'Plates', 'kebab'],
        ['Falafel wrap', 'Falafel, hummus, vegetables', 700, 'Wraps', 'sandwich'],
        ['Hummus cu pită', null, 500, 'Starters', 'salad'],
        ['Cartofi prăjiți', 'Fries with salt', 350, 'Sides', 'fries'],
        ['Baklava', null, 400, 'Desserts', 'dessert'],
        ['Ayran', null, 250, 'Drinks', 'drink'],
        ...DRINKS,
    ],
    asian: [
        ['Pui Kung Pao', 'Chicken, peanuts, chili, vegetables', 950, 'Main dishes', 'chicken'],
        ['Tăiței prăjiți cu vită', 'Fried noodles with beef and vegetables', 1000, 'Noodles', 'noodles'],
        ['Pad Thai', 'Rice noodles, shrimp, peanuts, lime', 1050, 'Noodles', 'noodles'],
        ['Orez prăjit cu ou', 'Egg fried rice', 600, 'Rice', 'noodles'],
        ['Supă wonton', 'Pork dumplings in broth', 600, 'Soups', 'soup'],
        ['Rulouri de primăvară (4 buc.)', 'Vegetable spring rolls', 500, 'Starters', 'sandwich'],
        ['Pui dulce-acrișor', 'Sweet and sour chicken with rice', 950, 'Main dishes', 'chicken'],
        ['Banane caramelizate', null, 450, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    sushi: [
        ['California roll (8 buc.)', 'Crab, avocado, cucumber', 900, 'Rolls', 'sushi'],
        ['Salmon maki (6 buc.)', null, 750, 'Rolls', 'sushi'],
        ['Philadelphia roll (8 buc.)', 'Salmon, cream cheese, cucumber', 1100, 'Rolls', 'sushi'],
        ['Nigiri somon (2 buc.)', null, 600, 'Nigiri', 'sushi'],
        ['Sushi box (24 buc.)', 'Chef\'s selection', 2800, 'Sets', 'sushi'],
        ['Supă miso', null, 450, 'Soups', 'soup'],
        ['Ramen cu pui', 'Chicken broth, noodles, egg', 1100, 'Noodles', 'noodles'],
        ['Mochi (2 buc.)', null, 500, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    chicken: [
        ['Crispy strips (5 buc.)', 'Crispy chicken strips with a dip', 800, 'Chicken', 'chicken'],
        ['Aripioare picante (8 buc.)', 'Hot wings', 850, 'Chicken', 'chicken'],
        ['Bucket (12 buc.)', 'Mixed crispy chicken for sharing', 2200, 'Chicken', 'chicken'],
        ['Chicken wrap', 'Crispy chicken, lettuce, sauce', 750, 'Wraps', 'sandwich'],
        ['Chicken burger', 'Crispy chicken, lettuce, mayo', 800, 'Burgers', 'burger'],
        ['Cartofi prăjiți', 'Fries with salt', 350, 'Sides', 'fries'],
        ['Salată coleslaw', null, 300, 'Sides', 'salad'],
        ['Înghețată', 'Soft-serve ice cream', 300, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    fish: [
        ['Ciorbă de pește', 'Fish soup with vegetables', 750, 'Soups', 'soup'],
        ['Somon la grătar', 'Grilled salmon with vegetables', 1600, 'Main dishes', 'fish'],
        ['Păstrăv cu mujdei', 'Fried trout with garlic sauce and polenta', 1300, 'Main dishes', 'fish'],
        ['Calamari pane', 'Fried squid rings with lemon', 1100, 'Main dishes', 'fish'],
        ['Fish and chips', 'Battered cod with fries', 1200, 'Main dishes', 'fries'],
        ['Salată grecească', 'Tomatoes, feta, olives, cucumber', 700, 'Salads', 'salad'],
        ['Panna cotta', null, 500, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    mexican: [
        ['Burrito cu vită', 'Beef, rice, beans, cheese, salsa', 950, 'Burritos', 'sandwich'],
        ['Burrito cu pui', 'Chicken, rice, beans, cheese, salsa', 900, 'Burritos', 'sandwich'],
        ['Tacos (3 buc.)', 'Pulled pork, onion, coriander', 850, 'Tacos', 'sandwich'],
        ['Quesadilla', 'Cheese, chicken, peppers', 800, 'Tacos', 'sandwich'],
        ['Nachos cu guacamole', null, 650, 'Starters', 'fries'],
        ['Chili con carne', 'With rice', 900, 'Main dishes', 'soup'],
        ['Churros', 'With chocolate sauce', 450, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    cafe: [
        ['Espresso', null, 250, 'Coffee', 'coffee'],
        ['Cappuccino', null, 350, 'Coffee', 'coffee'],
        ['Latte', null, 380, 'Coffee', 'coffee'],
        ['Flat white', null, 400, 'Coffee', 'coffee'],
        ['Ceai', 'A choice of teas', 300, 'Drinks', 'coffee'],
        ['Croissant', 'Butter croissant', 300, 'Bakery', 'dessert'],
        ['Cheesecake', null, 550, 'Desserts', 'dessert'],
        ['Sandviș cu șuncă și cașcaval', null, 550, 'Sandwiches', 'sandwich'],
        ['Fresh de portocale', null, 450, 'Drinks', 'drink'],
        ['Limonadă de casă', 'Homemade lemonade 400 ml', 300, 'Drinks', 'drink'],
    ],
    fastfood: [
        ['Hot dog', 'Sausage, mustard, ketchup, onion', 450, 'Fast food', 'sandwich'],
        ['Cheeseburger', 'Beef, cheddar, pickles', 650, 'Fast food', 'burger'],
        ['Sandviș cu pui', 'Crispy chicken sandwich', 650, 'Fast food', 'sandwich'],
        ['Shaorma de pui', 'Chicken wrap with garlic sauce', 750, 'Fast food', 'kebab'],
        ['Cartofi prăjiți', 'Fries with salt', 350, 'Sides', 'fries'],
        ['Nuggets (6 buc.)', null, 550, 'Sides', 'chicken'],
        ['Gogoașă', 'Sugar donut', 250, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
    international: [
        ['Supa zilei', 'Soup of the day', 550, 'Soups', 'soup'],
        ['Salată Caesar', 'Chicken, romaine, parmesan, croutons', 850, 'Salads', 'salad'],
        ['Paste cu ciuperci', 'Pasta with mushroom cream sauce', 900, 'Main dishes', 'pasta'],
        ['Piept de pui la grătar', 'Grilled chicken breast with vegetables', 950, 'Main dishes', 'chicken'],
        ['Ceafă de porc la grătar', 'Grilled pork neck with potatoes', 1100, 'Main dishes', 'grill'],
        ['Burger al casei', 'Beef, cheddar, house sauce, fries', 1050, 'Main dishes', 'burger'],
        ['Somon cu legume', 'Salmon with steamed vegetables', 1500, 'Main dishes', 'fish'],
        ['Clătite cu ciocolată', 'Pancakes with chocolate', 450, 'Desserts', 'dessert'],
        ...DRINKS,
    ],
};

// OSM cuisine values → template; the first cuisine that matches wins ("pizza;italian" → pizza)
const CUISINE_TEMPLATE: Record<string, TemplateName> = {
    romanian: 'romanian', regional: 'romanian', moldavian: 'romanian', hungarian: 'romanian', balkan: 'romanian',
    pizza: 'pizza', italian: 'pizza', pasta: 'pizza',
    burger: 'burger', american: 'burger', diner: 'burger', steak_house: 'burger',
    kebab: 'kebab', turkish: 'kebab', shawarma: 'kebab', lebanese: 'kebab', arab: 'kebab', middle_eastern: 'kebab',
    greek: 'kebab', falafel: 'kebab', syrian: 'kebab',
    chinese: 'asian', asian: 'asian', thai: 'asian', vietnamese: 'asian', indian: 'asian', korean: 'asian', noodle: 'asian',
    sushi: 'sushi', japanese: 'sushi', ramen: 'sushi', poke: 'sushi',
    chicken: 'chicken', fried_chicken: 'chicken', wings: 'chicken',
    fish: 'fish', seafood: 'fish', fish_and_chips: 'fish',
    mexican: 'mexican', tex_mex: 'mexican', tacos: 'mexican', burrito: 'mexican',
    coffee_shop: 'cafe', cafe: 'cafe', cake: 'cafe', ice_cream: 'cafe', dessert: 'cafe', pastry: 'cafe', crepe: 'cafe',
    bakery: 'cafe', donut: 'cafe', tea: 'cafe', breakfast: 'cafe',
    sandwich: 'fastfood', hot_dog: 'fastfood', fast_food: 'fastfood',
};

function pickTemplate(cuisine: string[], amenity: Amenity): TemplateName {
    for (const c of cuisine) {
        const t = CUISINE_TEMPLATE[c];
        if (t) return t;
    }
    if (amenity === 'cafe') return 'cafe';
    if (amenity === 'fast_food') return 'fastfood';
    return 'international';
}

// FNV-1a: a small stable hash, so a brand always gets the same prices
function hash(text: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

type MenuItemRow = {
    name: string;
    description: string | null;
    priceMinor: number;
    category: string;
    sortOrder: number;
    imageUrl: string;
};

// The menu for one brand. `key` (the osm id of a private brand, the brand tag of a chain) seeds the prices:
// every brand is 90% to 115% of the template price, rounded to 10 cents.
function buildMenu(template: TemplateName, key: string): MenuItemRow[] {
    const factor = 0.9 + (hash(key) % 26) / 100;
    return TEMPLATES[template].map(([name, description, price, category, image], i) => ({
        name,
        description,
        priceMinor: Math.max(10, Math.round((price * factor) / 10) * 10),
        category,
        sortOrder: i,
        imageUrl: menuImageUrl(image),
    }));
}

// For menu items that already exist without an image (the seed menus, owner-made items): guess from the name,
// then from the category. null = no good guess, leave it empty.
const KEYWORDS: [RegExp, MenuImage][] = [
    [/pizza/i, 'pizza'],
    [/burger/i, 'burger'],
    [/sushi|maki|nigiri|roll\b/i, 'sushi'],
    [/shaorma|shawarma|kebab|gyros|d[öo]ner/i, 'kebab'],
    [/ciorb|sup[aă]|soup|ramen|bors/i, 'soup'],
    [/salat|salad/i, 'salad'],
    [/paste|pasta|spaghetti|penne|lasagna|tagliatelle|gnocchi/i, 'pasta'],
    [/t[aă]i[tț]ei|noodle|wok|pad thai|orez|rice/i, 'noodles'],
    [/cartofi|fries|chips|nachos/i, 'fries'],
    [/pe[sș]te|fish|somon|salmon|p[aă]str[aă]v|ton\b|calamar/i, 'fish'],
    [/pui|chicken|wings|aripioare|nuggets/i, 'chicken'],
    [/sandvi[sș]|sandwich|wrap|panini|burrito|taco|hot dog|quesadilla/i, 'sandwich'],
    [/cafea|coffee|espresso|cappuccino|latte|ceai|tea\b/i, 'coffee'],
    [/papana|tiramisu|desert|dessert|tort|cake|cl[aă]tit|[iî]nghe[tț]at|ice cream|brownie|baklava|gogo/i, 'dessert'],
    // \b does not work after "ă" (not a \w character in JS), so "apă" ends with a lookahead instead
    [/\bap[aă](?![a-zăâîșț])|water|cola|limonad|lemonade|suc|juice|bere|beer|fresh|ayran/i, 'drink'],
    [/mici|grill|gr[aă]tar|steak|ceaf[aă]|tochitur|varz[aă]|sarmale|frigarui|cotlet/i, 'grill'],
];
const CATEGORY_IMAGE: [RegExp, MenuImage][] = [
    [/drink|b[aă]uturi/i, 'drink'],
    [/dessert|desert/i, 'dessert'],
    [/soup|ciorb|sup/i, 'soup'],
    [/salad|salat/i, 'salad'],
    [/main|fel principal/i, 'grill'],
];

function guessImage(name: string, category: string | null): string | null {
    for (const [re, image] of KEYWORDS) {
        if (re.test(name)) return menuImageUrl(image);
    }
    for (const [re, image] of CATEGORY_IMAGE) {
        if (category && re.test(category)) return menuImageUrl(image);
    }
    return null;
}

export { MENU_IMAGES, menuImageUrl, pickTemplate, buildMenu, guessImage, hash };
export type { MenuImage, MenuItemRow, TemplateName };
