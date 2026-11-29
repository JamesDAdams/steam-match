/**
 * Signale les pages publiques aux moteurs qui utilisent IndexNow (Bing, Yandex,
 * Seznam). Gratuit, sans compte : la seule preuve de propriété est le fichier
 * de clé hébergé à la racine du site.
 *
 * Usage : node scripts/ping-indexnow.mjs
 */
const HOST = 'lbdg.eu';
const KEY = 'bastion-lbdg-gamers-2026';
const PAGES = ['/', '/evenements', '/sorties', '/gratuits', '/membres', '/recap', '/twitch'];

const urlList = PAGES.map((p) => `https://${HOST}${p}`);

const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    host: HOST,
    key: KEY,
    keyLocation: `https://${HOST}/${KEY}.txt`,
    urlList,
  }),
});

const body = await res.text().catch(() => '');
console.log(`IndexNow → HTTP ${res.status} ${res.statusText}`);
if (body) console.log(body.slice(0, 300));
if (res.status === 200 || res.status === 202) {
  console.log(`${urlList.length} URL soumises :`, urlList.join(', '));
}
