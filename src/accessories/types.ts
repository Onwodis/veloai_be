/** Accessories: the app's wardrobe, garage and prop store. A built-in catalogue plus what each user creates. */

export const ACCESSORY_TABS = {
  CARS: { label: 'Exotic cars', one: 'car', slot: 'prop', hint: 'Supercars, limousines, big SUVs and classics for arrivals, drive-bys and hero shots.', example: 'Pearl white Rolls-Royce Cullinan with a black roof, polished chrome grille, 22-inch wheels' },
  RIDES: { label: 'Bikes, boats & jets', one: 'ride', slot: 'prop', hint: 'Superbikes, yachts, private jets and horses.', example: 'Matte black cruiser motorcycle, low seat, chrome exhaust, worn brown leather bags' },
  OUTFITS: { label: 'Wears', one: 'outfit', slot: 'outfit', hint: 'Full looks from head to ankle: suits, gowns, streetwear, stage wear.', example: 'Ivory double-breasted suit with peak lapels, no shirt, wide-leg trousers with a sharp crease' },
  TRADITIONAL: { label: 'Traditional & owambe', one: 'traditional look', slot: 'outfit', hint: 'Agbada, aso-oke, isiagu, kente, kaftans and more.', example: 'Emerald aso-oke agbada with gold hand embroidery at the neck, matching fila cap' },
  OUTERWEAR: { label: 'Jackets & coats', one: 'jacket', slot: 'layer', hint: 'The top layer that makes a silhouette.', example: 'Oversized cream-and-black leather varsity jacket with ribbed cuffs' },
  SHOES: { label: 'Shoes', one: 'pair of shoes', slot: 'footwear', hint: 'From clean sneakers to crystal heels.', example: 'Black patent loafers with a gold bar across the top' },
  JEWELLERY: { label: 'Jewellery', one: 'piece', slot: 'accessory', hint: 'Chains, pendants, rings, beads and grillz.', example: 'Thick yellow-gold Cuban link chain resting on the collarbone' },
  WATCHES: { label: 'Watches', one: 'watch', slot: 'accessory', hint: 'Dress, sport and iced-out pieces.', example: 'Yellow-gold day-date watch, champagne dial, fluted bezel' },
  EYEWEAR: { label: 'Eyewear', one: 'pair of glasses', slot: 'accessory', hint: 'Dark lenses hide the eyes, and the eyes carry a singing shot: clear or lightly tinted ones are safer there.', example: 'Slim gold-rimmed glasses with light amber lenses' },
  HEADWEAR: { label: 'Hats & headwear', one: 'headpiece', slot: 'accessory', hint: 'Hats, durags, geles and crowns.', example: 'Wide-brim cream fedora with a black ribbon' },
  BAGS: { label: 'Bags & luggage', one: 'bag', slot: 'accessory', hint: 'Handbags, duffels, trunks and cases.', example: 'Structured burgundy leather top-handle bag with gold hardware' },
  INSTRUMENTS: { label: 'Instruments & stage', one: 'stage piece', slot: 'prop', hint: 'Microphones, guitars, drums, pianos, decks.', example: 'Vintage chrome ribbon microphone on a straight black stand' },
  SET_PIECES: { label: 'Luxury set pieces', one: 'set piece', slot: 'prop', hint: 'What dresses the room: champagne towers, thrones, chandeliers, flowers.', example: 'Seven-tier champagne coupe tower on a mirrored table' },
} as const;

export type AccessoryTab = keyof typeof ACCESSORY_TABS;
export const ACCESSORY_TAB_IDS = Object.keys(ACCESSORY_TABS) as [AccessoryTab, ...AccessoryTab[]];
export type AccessorySlot = (typeof ACCESSORY_TABS)[AccessoryTab]['slot'];

export interface Accessory {
  /** Catalogue: a fixed slug ("cars-ferrari-sf90-stradale"); a user's own: its uuid. */
  id: string;
  tab: AccessoryTab;
  name: string;
  /** How it looks, the way the film engine reads it (the first ~170 characters carry it). */
  description: string;
  /** Colours / finishes to pick from (the description names the default one). */
  finishes: string[];
  /** Cut for women, for men, or anyone. */
  fit: 'women' | 'men' | 'any';
  /** Created by the signed-in user (only they see it). */
  mine: boolean;
}

/** The part of a description every shot carries. */
export const SHOT_DESCRIPTION = 180;
export const DESCRIPTION_MAX = 400;
export const NAME_MAX = 60;
/** A user's own items. */
export const MAX_MINE = 200;
