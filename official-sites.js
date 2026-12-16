/**
 * Official racing sites per country and code (8 Dec 2026, per Dinesh's list).
 *
 * System Health > Official sites lists them. Each enabled site is opened 3
 * times a day, every 8 h (one request, a few seconds apart, see server.js
 * runOfficialSitesCheck) to see that it can be reached (nothing is read from
 * its page); a site that answers
 * "blocked" (403 / 429 / a bot challenge) is left alone for 6 hours, and an
 * admin can turn any site off. Reading race data from a site (fields,
 * scratchings, times) is added site by site -- `dataCheck` says what is
 * already read from that source by the other checks.
 *
 * `country` uses our race docs' rCountry codes (ARE = UAE, MUS = Mauritius,
 * SAF = South Africa, SPA = Spain, ITY = Italy ...), so the page can show how
 * many of today's meetings each site covers.
 *
 * `linkOnly` (16 Dec 2026, per Dinesh: "HRI link-aa mattum list-la podunga"):
 * shown in the list as a link only, never opened by the dashboard -- the site's
 * terms forbid automated reading (Horse Racing Ireland: no "systematic or
 * automated data collection" without written consent; ask before changing).
 */
const SITES = [
  // Thoroughbred
  ['T', 'AUS', 'Australia', 'Racing Australia', 'https://www.racingaustralia.horse/', { dataCheck: 'RAS API: runners and race times' }],
  ['T', 'NZ', 'New Zealand', 'LoveRacing NZ', 'https://loveracing.nz/Home.aspx'],
  ['T', 'GB', 'United Kingdom', 'Racing Post', 'https://www.racingpost.com/'],
  ['T', 'KOR', 'Korea', 'Korea Racing Authority', 'https://race.kra.co.kr/globalEn/raceCardsSeoul.do'],
  ['T', 'MAL', 'Malaysia', 'Selangor Turf Club', 'https://www.selangorturfclub.com/events-calendar/'],
  ['T', 'QAT', 'Qatar', 'Qatar Racing and Equestrian Club', 'https://qrec.gov.qa/racing/race-calendar/'],
  ['T', 'BAH', 'Bahrain', 'Bahrain Horse Racing Authority', 'https://bhra.gov.bh/category/season-calendar'],
  ['T', 'SAF', 'South Africa', 'Gold Circle', 'http://www.goldcircle.co.za/racing/south-african-horse-racing-calender/'],
  ['T', 'SAF', 'South Africa', 'Gallop', 'https://www.gallop.co.za/fixtures/fixtureIframeLink'],
  ['T', 'TUR', 'Turkey', 'Türkiye Jokey Kulübü', 'https://www.tjk.org/EN/YarisSever/Info/Page/GunlukYarisProgrami'],
  ['T', 'JPN', 'Japan (JRA)', 'JBIS', 'https://www.jbis.jp/'],
  ['T', 'JPN', 'Japan (JRA)', 'Umanity', 'https://umanity.jp/en/racedata/race_6.php'],
  ['T', 'JPN', 'Japan (NAR)', 'Umanity NAR', 'https://nar.umanity.jp/racedata_schedule.php?year=2017&mon=5', { note: 'The URL in the list has a 2017 calendar parameter' }],
  ['T', 'JPN', 'Japan (NAR)', 'NAR Keiba', 'https://www2.keiba.go.jp/KeibaWeb/TodayRaceInfo/TodayRaceInfoTop'],
  ['T', 'GER', 'Germany', 'German Racing', 'https://www.german-racing.com/'],
  ['T', 'ITY', 'Italy', 'SNAI Ippica', 'https://ippica.snai.it/partenti'],
  ['T', 'BEL', 'Belgium', 'Belgian Galopp', 'http://www.bgalopf.be/Meetings.htm'],
  ['T', 'ARG', 'Argentina', 'Stud Book Argentina', 'https://www.studbook.org.ar/reuniones'],
  ['T', 'CHI', 'Chile', 'AMR Channel', 'https://www.amrchannel.com/programs'],
  ['T', 'CHI', 'Chile', 'Hipódromo Chile', 'https://hipodromo.cl/'],
  ['T', 'CZE', 'Czechia', 'Dostihy JC', 'http://www.dostihyjc.cz/kun.php?ID=52279', { note: 'The URL in the list points at one horse (ID=52279)' }],
  ['T', 'SPA', 'Spain', 'Jockey Club Español', 'https://jockey-club.es/jornadas/'],
  ['T', 'URU', 'Uruguay', 'AMR Channel', 'https://www.amrchannel.com/programs'],
  ['T', 'BRZ', 'Brazil', 'AMR Channel', 'https://www.amrchannel.com/programs'],
  ['T', 'CAN', 'Canada', 'Equibase', 'https://www.equibase.com/static/entry/index.html?SAP=TN'],
  ['T', 'SWE', 'Sweden', 'Swedish Horse Racing', 'https://www.swedishhorseracing.com/'],
  ['T', 'SAU', 'Saudi Arabia', 'Jockey Club of Saudi Arabia', 'https://jcsa.sa/en/'],
  ['T', 'NOR', 'Norway', 'RaceBets', 'https://www.racebets.com/en/horse-racing/'],
  ['T', 'MUS', 'Mauritius', 'MTC Jockey Club', 'https://www.mtcjockeyclub.com/'],
  ['T', 'USA', 'USA', 'Equibase', 'https://www.equibase.com/static/entry/index.html?SAP=TN'],
  ['T', 'HUN', 'Hungary', 'Kincsem Park', 'https://mla.kincsempark.hu/results/trotting/2025-02-08', { note: 'The URL in the list is a trotting results page' }],
  ['T', 'MOR', 'Morocco', 'SOREC Galop', 'https://www.sorec-galop.ma/pages/course_a_venir/calendrier_course.jsf?fctID=2nQEdyraO2Bg%3D', { note: 'The URL in the list was split over two lines; joined as given' }],
  ['T', 'NED', 'Netherlands', 'NDR', 'https://ndr.nl/selectieproeven/'],
  ['T', 'IRE', 'Ireland', 'Horse Racing Ireland', 'https://www.hri.ie/', { linkOnly: true, note: 'Link only: its terms forbid automated reading without written consent, so the dashboard never opens it' }],
  ['T', 'ARE', 'United Arab Emirates', 'Emirates Racing', 'https://emiratesracing.com/'],
  ['T', 'HK', 'Hong Kong', 'Hong Kong Jockey Club', 'https://www.hkjc.com/english/racing/siresearch.asp'],
  ['T', 'FR', 'France', 'France Galop', 'https://www.france-galop.com/en'],
  ['T', 'IND', 'India', 'IndiaRace', 'https://www.indiarace.com/'],
  ['T', 'IND', 'India', 'Bangalore Races', 'https://www.bangaloreraces.com/'],
  ['T', 'IND', 'India', 'Hyderabad Races', 'https://www.hydraces.com/'],
  ['T', 'IND', 'India', 'Racing Pulse', 'https://www.racingpulse.in/code/rp_archives.aspx'],
  ['T', 'IND', 'India', 'DRC Races', 'https://www.drcraces.com/'],
  ['T', 'IND', 'India', 'RCTC', 'https://www.rctconline.com/index.php'],
  // Harness
  ['H', 'AUS', 'Australia', 'Harness Racing Australia', 'https://www.harness.org.au/'],
  ['H', 'NZ', 'New Zealand', 'Harness Racing New Zealand', 'https://www.hrnz.co.nz/'],
  ['H', 'FR', 'France', 'LeTROT', 'https://www.letrot.com/'],
  ['H', 'DEN', 'Denmark', 'Paris Turf', 'https://www.paris-turf.com/'],
  ['H', 'DEN', 'Denmark', 'Swedish Horse Racing', 'https://www.swedishhorseracing.com/races#/calendar/2022-06-29'],
  ['H', 'BEL', 'Belgium', 'Belgium Horse Racing', 'https://belgiumhorseracing.be/'],
  ['H', 'FIN', 'Finland', 'Heppa', 'https://heppa.hippos.fi/mobiili/races/results'],
  ['H', 'NED', 'Netherlands', 'NDR', 'https://ndr.nl/selectieproeven/'],
  ['H', 'NOR', 'Norway', 'RaceBets', 'https://www.racebets.com/en/horse-racing/'],
  ['H', 'NOR', 'Norway', 'Swedish Horse Racing', 'http://swedishhorseracing.com/'],
  ['H', 'SPA', 'Spain', 'Federació Balear de Trot', 'https://www.federaciobaleardetrot.com/'],
  ['H', 'HUN', 'Hungary', 'Kincsem Park', 'https://mla.kincsempark.hu/results/trotting/2025-02-08'],
  ['H', 'SWE', 'Sweden', 'Travsport', 'https://sportapp.travsport.se/start'],
  ['H', 'SWE', 'Sweden', 'Swedish Horse Racing', 'http://swedishhorseracing.com/'],
  ['H', 'USA', 'USA', 'USTA Racing', 'https://racing.ustrotting.com/'],
  ['H', 'CAN', 'Canada', 'Standardbred Canada', 'https://standardbredcanada.ca/'],
  ['H', 'GER', 'Germany', 'HVT', 'https://www.hvtonline.de/'],
  ['H', 'ITY', 'Italy', 'SNAI Ippica', 'https://ippica.snai.it/partenti'],
  // Greyhound
  ['G', 'AUS', 'Australia', 'The Dogs', 'https://www.thedogs.com.au/racing/'],
  ['G', 'AUS', 'Australia', 'Greyhound Racing Victoria', 'https://www.grv.org.au/'],
  ['G', 'NZ', 'New Zealand', 'Greyhound Racing New Zealand', 'https://www.grnz.co.nz/catch-the-action/fields.aspx'],
  ['G', 'GB', 'United Kingdom', 'Racing Post Greyhounds', 'https://greyhoundbet.racingpost.com/'],
  ['G', 'IRE', 'Ireland', 'Greyhound Racing Ireland', 'https://www.grireland.ie/racing/upcoming-race-cards/'],
  ['G', 'HUN', 'Hungary', 'Kincsem Park', 'https://mla.kincsempark.hu/results/trotting/2025-02-08'],
].map(([discipline, country, countryName, name, url, extra]) => ({ discipline, country, countryName, name, url, ...(extra || {}) }));

// Countries in the list with no site given for that code.
const NO_SITE = {
  T: ['Australia (NSW)', 'Australia (QLD)', 'Australia (WA)', 'Austria', 'Peru', 'Panama', 'Mexico'],
  H: ['Austria', 'Malta'],
};

// Addresses that start turned off (16 Dec 2026, per Dinesh: "Check panna mudiyada
// site ella off-la vainga"): the ones that were blocked or didn't answer on the
// 16 Dec run. The master admin can turn any of them on (System Health), and a
// site's own on / off choice is kept.
const DEFAULT_OFF = new Set([
  'https://www.racingaustralia.horse/',
  'https://loveracing.nz/Home.aspx',
  'https://www.selangorturfclub.com/events-calendar/',
  'https://qrec.gov.qa/racing/race-calendar/',
  'https://bhra.gov.bh/category/season-calendar',
  'http://www.goldcircle.co.za/racing/south-african-horse-racing-calender/',
  'https://www.tjk.org/EN/YarisSever/Info/Page/GunlukYarisProgrami',
  'https://www.jbis.jp/',
  'https://www2.keiba.go.jp/KeibaWeb/TodayRaceInfo/TodayRaceInfoTop',
  'https://www.german-racing.com/',
  'https://www.studbook.org.ar/reuniones',
  'https://www.equibase.com/static/entry/index.html?SAP=TN',
  'https://www.mtcjockeyclub.com/',
  'https://www.sorec-galop.ma/pages/course_a_venir/calendrier_course.jsf?fctID=2nQEdyraO2Bg%3D',
  'https://www.harness.org.au/',
  'https://www.paris-turf.com/',
  'https://sportapp.travsport.se/start',
  'https://www.hvtonline.de/',
  'https://www.thedogs.com.au/racing/',
  'https://www.grnz.co.nz/catch-the-action/fields.aspx',
  'https://www.grireland.ie/racing/upcoming-race-cards/',
]);

// One check per address: several rows can share one (AMR Channel, Equibase ...).
// Link-only rows are never checked.
const siteUrls = () => [...new Set(SITES.filter((s) => !s.linkOnly).map((s) => s.url))];

module.exports = { SITES, NO_SITE, siteUrls, DEFAULT_OFF };
