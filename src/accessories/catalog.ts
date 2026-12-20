/**
 * The built-in accessories. One line each: Name | how it looks | finishes | w or m (blank: anyone).
 * Descriptions are written for an image and video model: shape, material, colour, the detail that makes it
 * that object and no other. Names are unique across every tab (scripts write them as @Name).
 */
import { ACCESSORY_TAB_IDS, type Accessory, type AccessoryTab } from './types.js';
import { RIDES_AND_SETS } from './catalogProps.js';
import { WEARS } from './catalogWears.js';

const CARS = `
Rolls-Royce Cullinan|tall upright luxury SUV, pantheon chrome grille, rear-hinged back doors, arctic white over black paint, polished 22-inch wheels|arctic white over black, full black, midnight blue, burgundy, champagne gold
Rolls-Royce Phantom|long stately limousine, huge upright chrome grille, rear coach doors, starlight roof lining glowing inside, deep black mirror paint|black, two-tone silver and black, pearl white, deep green
Rolls-Royce Spectre|long fastback two-door coupe, wide lit grille, split headlights, flowing roofline, chartreuse over black|chartreuse over black, arctic white, imperial jade, black
Rolls-Royce Dawn|open-top four-seat luxury convertible, roof down, cream leather, wood rear deck, glossy midnight blue paint|midnight blue, white, black, rose gold
Bentley Continental GT|muscular grand-touring coupe, round crystal-cut headlights, mesh grille, quilted cognac leather, racing green paint|racing green, black, white, dark sapphire
Bentley Bentayga|big rounded luxury SUV, mesh grille, four round lamps, quilted leather, black paint with chrome trim|black, glacier white, burgundy
Lamborghini Urus|low angular super-SUV, Y-shaped lights, sharp creases, wide black arches, yellow paint|yellow, matte black, white, acid green, grey
Lamborghini Revuelto|wedge-shaped V12 supercar, scissor doors open upward, Y-shaped lights, exposed engine, orange paint|orange, acid green, matte black, white
Lamborghini Huracan Spyder|very low open-top supercar, hexagonal air intakes, roof down, black wheels, bright green paint|acid green, yellow, white, black
Lamborghini Aventador|flat wide V12 supercar with scissor doors raised, sharp origami bodywork, matte black paint, red brake calipers|matte black, white, orange, pearl yellow
Ferrari SF90 Stradale|low mid-engine supercar, slim L-shaped headlights, flying rear buttresses, racing red paint, black roof|racing red, yellow, black, silver
Ferrari 296 GTB|compact curvy mid-engine Ferrari, sculpted hips, glass engine cover, racing red paint|racing red, blue, white, yellow
Ferrari Purosangue|tall four-door Ferrari, rear-hinged back doors, floating wheel arches, dark red paint, tan leather|dark red, black, silver, blue
Ferrari Testarossa|1980s wide red supercar, long black side strakes, pop-up headlights, square tail, tan leather|red, white, black
McLaren 720S|teardrop-shaped supercar, eye-socket headlights, dihedral doors swung up, papaya orange paint|papaya orange, black, white, blue
Bugatti Chiron|wide rounded hypercar, horseshoe grille, C-shaped side line, two-tone blue paint, eight small square lamps|two-tone blue, black and orange, white, silver
Aston Martin DB12|long-bonnet British grand tourer, wide open grille, muscular haunches, satin green paint|satin green, black, silver, white
Aston Martin DB5|1964 silver British coupe, wire wheels, chrome bumpers, round headlamps, black leather|silver, black, dark green
Porsche 911 Turbo S|rounded rear-engine sports car, oval headlights, wide hips, large rear wing, guards red paint|guards red, black, white, shark blue, chalk grey
Porsche 911 Carrera 1973|classic ducktail 911 coupe, round lamps, narrow body, plain white paint, black interior|white, yellow, dark green, orange
Porsche 918 Spyder|open-roof hypercar, twin top-exit exhausts behind the seats, silver paint, carbon lower body|silver, black, red
Mercedes-Benz G63 AMG|boxy square off-roader, round headlights, flat windscreen, side exhausts, spare wheel on the rear door, matte black paint|matte black, white, army green, obsidian, red
Mercedes-Maybach S680|long two-tone limousine, upright pinstripe chrome grille, reclining rear seats, nautical blue over silver|blue over silver, black over gold, white, black
Mercedes-Benz 300SL Gullwing|1955 silver coupe with both doors lifted like wings, round headlamps, red leather|silver, red, black
Mercedes-Benz SL 1972|cream two-seat roadster, flat concave hardtop, red leather, chrome bumpers, upright headlamps|cream, red, black, light blue
Mercedes-AMG GT|long-bonnet two-door sports coupe, vertical-slat grille, short rounded tail, yellow paint|yellow, black, matte grey, white
Range Rover Autobiography|smooth tall luxury SUV, flush door handles, floating black roof, slim lamps, glossy black paint|black, white, satin bronze, dark green
Cadillac Escalade|huge American SUV, tall vertical tail lamps, giant chrome grille, black paint, 24-inch chrome wheels|black, white, gold-flake burgundy
Lincoln Navigator|large chrome-trimmed American SUV, wide light bar, black paint, cream leather|black, white, dark blue
Chevrolet Impala 1964|lowrider convertible raised on hydraulics, wire wheels, whitewall tyres, chrome bumpers, candy red paint|candy red, candy purple, turquoise, gold flake
Cadillac Eldorado 1959|long pink convertible with tall tail fins, bullet lamps, acres of chrome, white leather|pink, white, black, sky blue
Ford Mustang 1967|fastback muscle car, long bonnet, louvred rear quarter windows, dark green paint, steel wheels|dark green, black with white stripes, red
Dodge Challenger Hellcat|wide square-shouldered American muscle coupe, twin bonnet intakes, black paint, smoking tyres|black, plum purple, orange, white
Chevrolet Corvette C8|mid-engine American sports car, sharp side scoops, targa roof off, torch red paint|torch red, yellow, black, white
Maserati MC20|smooth low Italian supercar, butterfly doors raised, oval grille, white paint|white, yellow, blue, black
Koenigsegg Jesko|Swedish hypercar, wraparound windscreen, huge top-mounted rear wing, white paint with carbon fibre|white with carbon, orange, black
Pagani Huayra|sculpted hypercar, leaf-shaped mirrors on stalks, four round central exhausts, blue-tinted carbon fibre|blue carbon, silver, black
Tesla Cybertruck|flat-panelled stainless-steel pickup, one straight light bar, sharp triangular roof peak|bare steel, matte black
Toyota Land Cruiser Prado|rugged tall SUV, upright grille, roof rails, black paint, tinted windows, a convoy favourite|black, white, dark grey
Toyota Supra MK4|rounded 1990s Japanese sports coupe, tall hoop rear wing, orange paint, deep chrome wheels|orange, white, black
Peugeot 504|1970s square-shouldered saloon, angled headlamps, chrome bumpers, sun-faded white paint, an old Lagos classic|white, cream, sky blue
Volkswagen Beetle|rounded vintage two-door, round lamps, chrome bumpers, sky blue paint with gentle patina|sky blue, cream, mint, red`;

const LINES: Record<AccessoryTab, string> = { CARS, ...WEARS, ...RIDES_AND_SETS };

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const CATALOG: readonly Accessory[] = ACCESSORY_TAB_IDS.flatMap((tab) =>
  LINES[tab]
    .trim()
    .split('\n')
    .map((row) => {
      const [name = '', description = '', finishes = '', fit = ''] = row.split('|').map((part) => part.trim());
      return {
        id: `${slug(tab)}-${slug(name)}`,
        tab,
        name,
        description,
        finishes: finishes.split(',').map((item) => item.trim()).filter(Boolean),
        fit: fit === 'w' ? ('women' as const) : fit === 'm' ? ('men' as const) : ('any' as const),
        mine: false,
      };
    }),
);
