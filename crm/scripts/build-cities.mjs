#!/usr/bin/env node
/*
 * Builds crm/src/lib/places/cities.json, the city list behind the City search
 * box of the booking form (hotel drawer, Bill To and the shared customer
 * fields). Batch 4 of the owner's issues list (BN3, items 01 and 11; contract
 * section 3.1 and appendix A).
 *
 * Inputs, in this order (no customer data and no live data):
 *   1. every city of an Indian row of src/lib/airports/airports.json;
 *   2. every city of a non-Indian airport row marked top (fifth value 1);
 *   3. the two hand lists below (appendix A of the batch 4 contract), all
 *      public place names. A trailing * ranks the name first in search;
 *      "Name=Alias" gives the other name staff may type.
 *
 * Cleaning: "Prayagraj (Allahabad)" becomes name "Prayagraj" and alias
 * "Allahabad". SAME_PLACE folds a second spelling of one town into the first
 * (the second spelling becomes the alias). Duplicates by folded name plus
 * country are dropped, the first row wins; a dropped row still passes on its
 * top mark, and its alias when the kept row has none. Output rows:
 * [name, ISO country code, alias ("" when none), top (1 or 0)], sorted by
 * top first, then by folded name, then country.
 *
 * Usage (from crm/): node scripts/build-cities.mjs
 * tests/unit/bn3-cities.test.ts checks that the committed file equals a fresh
 * run of buildCities().
 */

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const AIRPORTS = resolve(HERE, '../src/lib/airports/airports.json');
const OUT = resolve(HERE, '../src/lib/places/cities.json');

/** Indian places (country IN), by region as in appendix A. */
const INDIA = [
  // Rajasthan
  'Mount Abu*, Pushkar*, Ranthambore*, Sawai Madhopur, Bundi, Chittorgarh, Kumbhalgarh, Ranakpur, Mandawa, Nawalgarh, Jhunjhunu, Sikar, Alwar, Bharatpur, Sariska, Nathdwara, Pali, Barmer, Jalore, Sirohi, Nagaur, Osian, Khimsar, Rohet, Jawai, Bhilwara, Tonk, Dausa, Sri Ganganagar, Hanumangarh, Churu, Banswara, Dungarpur, Jhalawar, Sam, Khuri, Deogarh, Beawar, Kishangarh, Abu Road, Balotra, Phalodi, Sumerpur',
  // Gujarat
  'Dwarka, Somnath, Sasan Gir, Dhordo=Kutch, Gandhinagar, Kevadia=Statue of Unity, Saputara, Anand, Mehsana, Palanpur, Ambaji, Junagadh, Morbi, Gandhidham, Vapi, Valsad, Navsari, Bharuch, Nadiad, Patan, Palitana, Mandvi',
  // Hills and north
  'Manali*, Kasol, Dalhousie, Khajjiar, McLeod Ganj, Kasauli, Chail, Kaza=Spiti, Kufri, Narkanda, Bir, Mussoorie*, Nainital*, Rishikesh*, Haridwar*, Ramnagar=Jim Corbett, Auli, Joshimath, Kedarnath, Badrinath, Lansdowne, Ranikhet, Almora, Kausani, Mukteshwar, Bhimtal, Chopta, Gulmarg, Pahalgam, Sonamarg, Katra, Patnitop, Nubra Valley, Pangong, Kargil',
  // Plains and central
  'Gurugram*=Gurgaon, Noida*, Faridabad, Mathura, Vrindavan, Fatehpur Sikri, Meerut, Jhansi, Orchha, Ujjain, Omkareshwar, Pachmarhi, Kanha, Bandhavgarh, Pench, Mandu, Sanchi, Panipat, Karnal, Ambala, Kurukshetra, Rohtak, Patiala, Jalandhar, Mohali, Panchkula, Bodh Gaya, Rajgir, Nalanda',
  // West and south
  'Lonavala, Mahabaleshwar, Alibaug, Matheran, Thane, Lavasa, Panchgani, Ajanta, Ellora, Tarkarli, Ganpatipule, Munnar*, Thekkady, Alappuzha*=Alleppey, Kumarakom, Wayanad, Kovalam, Varkala, Thrissur, Kollam, Guruvayur, Ooty*, Kodaikanal, Coonoor, Yercaud, Rameswaram, Kanyakumari, Mahabalipuram, Kanchipuram, Vellore, Madikeri=Coorg, Chikmagalur, Hampi, Gokarna, Udupi, Badami, Kabini, Araku Valley, Srisailam, Guntur, Nellore, Lakshadweep',
  // East and north-east
  'Darjeeling*, Gangtok*, Pelling, Lachung, Kalimpong, Siliguri, Digha, Sundarbans, Shantiniketan, Puri, Konark, Kaziranga, Tawang, Cherrapunji, Kohima, Swaraj Dweep=Havelock, Shaheed Dweep=Neil Island',
];

/** Places outside India: "Name[*][=Alias]:CC". */
const ABROAD =
  'Pattaya*:TH, Hua Hin:TH, Phi Phi:TH, Sentosa:SG, Genting Highlands:MY, Ubud:ID, Nusa Penida:ID, Gili Islands:ID, Lombok:ID, Halong Bay:VN, Phu Quoc:VN, Hoi An:VN, Siem Reap:KH, Phnom Penh:KH, Kandy:LK, Bentota:LK, Galle:LK, Nuwara Eliya:LK, Pokhara:NP, Thimphu:BT, Punakha:BT, Maafushi:MV, Ras Al Khaimah:AE, Fujairah:AE, Mecca:SA, Medina:SA, Osaka:JP, Kyoto:JP, Macau:MO, Gold Coast:AU, Cairns:AU, Queenstown:NZ, Christchurch:NZ, Interlaken:CH, Lucerne:CH, Zermatt:CH, Nice:FR, Florence:IT, Santorini:GR, Mykonos:GR, Budapest:HU, Salzburg:AT, Innsbruck:AT, Antalya:TR, Cappadocia:TR, Moscow:RU, St Petersburg:RU, Tashkent:UZ, Samarkand:UZ, Bishkek:KG, Las Vegas:US, Orlando:US, Washington:US, Boston:US, Niagara Falls:CA, Zanzibar:TZ, Victoria Falls:ZW, Marrakech:MA';

/** Two spellings of one town in the airport list: the key becomes the value, the key its alias. */
const SAME_PLACE = { Bellary: 'Ballari' };

/** Lower case without accents ("Malé" → "male"); the same fold as src/lib/airports/search.ts. */
const fold = (t) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** "Prayagraj (Allahabad)" → { name: "Prayagraj", alias: "Allahabad" }. */
function cleanName(raw) {
  const text = raw.replace(/\s+/g, ' ').trim();
  const m = /^(.*?)\s*\(([^()]+)\)$/.exec(text);
  const out = m ? { name: m[1].trim(), alias: m[2].trim() } : { name: text, alias: '' };
  const same = SAME_PLACE[out.name];
  return same ? { name: same, alias: out.name } : out;
}

/** "Gurugram*=Gurgaon" → { name: "Gurugram", alias: "Gurgaon", top: true }. */
function handEntry(text) {
  const [head, alias = ''] = text.split('=').map((s) => s.trim());
  const top = head.endsWith('*');
  return { name: top ? head.slice(0, -1).trim() : head, alias, top };
}

function handRows() {
  const out = [];
  for (const line of INDIA) for (const e of line.split(',')) out.push({ ...handEntry(e), country: 'IN' });
  for (const e of ABROAD.split(',')) {
    const [entry, country] = e.split(':').map((s) => s.trim());
    out.push({ ...handEntry(entry), country });
  }
  return out;
}

/** The city rows from the airport rows ([code, city, name, country, top?]) and the hand lists. */
export function buildCities(airportRows) {
  const candidates = [];
  for (const r of airportRows) if (r[3] === 'IN') candidates.push({ ...cleanName(r[1]), country: 'IN', top: r[4] === 1 });
  for (const r of airportRows) if (r[3] !== 'IN' && r[4] === 1) candidates.push({ ...cleanName(r[1]), country: r[3], top: true });
  candidates.push(...handRows());

  const byKey = new Map();
  for (const c of candidates) {
    if (!c.name || !/^[A-Z]{2}$/.test(c.country)) throw new Error(`Bad city row: ${JSON.stringify(c)}`);
    const key = `${fold(c.name)}|${c.country}`;
    const have = byKey.get(key);
    if (!have) {
      byKey.set(key, { ...c });
      continue;
    }
    have.top ||= c.top;
    if (!have.alias && c.alias && fold(c.alias) !== fold(have.name)) have.alias = c.alias;
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...byKey.values()]
    .sort((a, b) => Number(b.top) - Number(a.top) || cmp(fold(a.name), fold(b.name)) || cmp(a.country, b.country))
    .map((c) => [c.name, c.country, c.alias, c.top ? 1 : 0]);
}

function main() {
  const rows = buildCities(JSON.parse(readFileSync(AIRPORTS, 'utf8')));
  writeFileSync(OUT, `${JSON.stringify(rows).replace(/\],\[/g, '],\n[')}\n`);
  console.log(`Wrote ${rows.length} cities (${rows.filter((r) => r[3] === 1).length} ranked first) to ${OUT}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
