/**
 * Référencement : pages statiques par route + sitemap + robots.
 *
 * POURQUOI CE SCRIPT
 * ------------------
 * Le site est une application Vue : Netlify sert le MÊME index.html pour toutes
 * les adresses, et le texte est construit dans le navigateur. Les robots voient
 * donc une page identique partout — même titre, même description — et parfois
 * rien du tout quand ils n'exécutent pas le JavaScript.
 *
 * On génère ici, APRÈS le build Vite, un fichier HTML par page publique :
 *   dist/evenements.html, dist/gratuits.html, …
 * avec son titre, sa description, son URL canonique, ses balises de partage et
 * un résumé statique du contenu. Netlify sert le fichier statique quand il
 * existe (le fallback SPA ne s'applique qu'aux adresses inconnues), et Vue
 * remplace ensuite le contenu au montage. Aucun serveur, aucun coût.
 *
 * Le sitemap et le robots.txt sont écrits dans la foulée : ils pointent vers
 * ces mêmes pages publiques.
 *
 * Usage : node scripts/build-seo.mjs   (appelé par `npm run build`)
 */
import fs from 'node:fs';
import path from 'node:path';

const DIST = 'dist';
const SITE = 'https://lbdg.eu';

/** Les pages publiques : source unique, partagée avec le client (titres). */
const PAGE_META = JSON.parse(
  fs.readFileSync(path.join('src', 'lib', 'page-meta.json'), 'utf8'),
);

const NAV = [
  { href: '/evenements', label: 'Événements' },
  { href: '/commun', label: 'Jeux en commun' },
  { href: '/sorties', label: 'Sorties' },
  { href: '/gratuits', label: 'Jeux gratuits' },
  { href: '/membres', label: 'Membres' },
  { href: '/twitch', label: 'Twitch' },
];

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Bloc de contenu lisible par un robot (Vue le remplace au montage). */
function contentBlock(page) {
  const paragraphs = page.paragraphs
    .map((p) => `        <p>${escapeHtml(p)}</p>`)
    .join('\n');

  // La FAQ de la page d'accueil : les moteurs qui n'exécutent pas le
  // JavaScript la lisent ici, et le texte reste 100 % visible côté client.
  const faq = Array.isArray(page.faq) && page.faq.length
    ? `
        <h2 style="font-size: 1.25rem; margin: 2rem 0 0.75rem">Questions fréquentes</h2>
        <dl>
${page.faq
  .map(
    (item) => `          <dt style="margin-top: 0.75rem"><strong>${escapeHtml(item.q)}</strong></dt>
          <dd style="margin-left: 0">${escapeHtml(item.a)}</dd>`,
  )
  .join('\n')}
        </dl>`
    : '';

  const links = NAV.map(
    (l) => `<a href="${l.href}" style="color: var(--brand, #6d4aff)">${l.label}</a>`,
  ).join(' · ');

  // Couleurs prises dans les variables du thème : le bloc de secours ne doit
  // pas flasher en sombre pour un visiteur en thème clair.
  return `<!-- SEO-CONTENT-START -->
      <div
        style="
          max-width: 42rem;
          margin: 0 auto;
          padding: 3rem 1.25rem;
          font-family: system-ui, sans-serif;
          line-height: 1.6;
          color: var(--text, #1a1a1a);
        "
      >
        <h1 style="font-size: 1.75rem; margin-bottom: 1rem; color: var(--text-strong, #000)">${escapeHtml(page.h1)}</h1>
${paragraphs}${faq}
        <p style="margin-top: 1.5rem">${links}</p>
        <p style="margin-top: 2rem">
          <a href="/api/auth/discord" style="color: #ffffff; background: var(--brand, #6d4aff); padding: 0.6rem 1.1rem; border-radius: 0.5rem; text-decoration: none; display: inline-block">
            Rejoindre avec Discord
          </a>
        </p>
      </div>
      <!-- SEO-CONTENT-END -->`;
}

/** Remplace une balise par une autre, en échouant clairement si elle manque. */
function replaceOnce(html, pattern, replacement, label) {
  if (!pattern.test(html)) {
    throw new Error(`[build-seo] balise introuvable : ${label}`);
  }
  return html.replace(pattern, replacement);
}

/** Échappe une chaîne pour l'utiliser dans une RegExp. */
function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remplace une balise `<meta>` par son attribut identifiant.
 *
 * Les balises du gabarit sont écrites sur plusieurs lignes (lisible côté
 * source) : le motif tolère donc les retours à la ligne et l'ordre des
 * attributs, tant qu'il n'y a pas de `>` à l'intérieur.
 */
function setMeta(html, attr, key, tag, label) {
  const re = new RegExp(`<meta\\s+${attr}="${escapeRe(key)}"[^>]*>`, 'i');
  if (!re.test(html)) {
    throw new Error(`[build-seo] balise introuvable : ${label}`);
  }
  return html.replace(re, tag);
}

function renderPage(html, page) {
  const url = page.path === '/' ? `${SITE}/` : `${SITE}${page.path}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);

  let out = html;

  out = replaceOnce(out, /<title>[\s\S]*?<\/title>/, `<title>${title}</title>`, 'title');
  out = setMeta(
    out,
    'name',
    'description',
    `<meta name="description" content="${description}" />`,
    'meta description',
  );
  out = replaceOnce(
    out,
    /<link rel="canonical" href="[^"]*"\s*\/?>/,
    `<link rel="canonical" href="${url}" />`,
    'canonical',
  );
  out = setMeta(out, 'property', 'og:url', `<meta property="og:url" content="${url}" />`, 'og:url');
  out = setMeta(
    out,
    'property',
    'og:title',
    `<meta property="og:title" content="${title}" />`,
    'og:title',
  );
  out = setMeta(
    out,
    'property',
    'og:description',
    `<meta property="og:description" content="${description}" />`,
    'og:description',
  );
  out = setMeta(
    out,
    'name',
    'twitter:title',
    `<meta name="twitter:title" content="${title}" />`,
    'twitter:title',
  );
  out = setMeta(
    out,
    'name',
    'twitter:description',
    `<meta name="twitter:description" content="${description}" />`,
    'twitter:description',
  );

  out = replaceOnce(
    out,
    /<!-- SEO-CONTENT-START -->[\s\S]*?<!-- SEO-CONTENT-END -->/,
    contentBlock(page),
    'contenu SEO',
  );

  return out;
}

function writeSitemap() {
  const today = new Date().toISOString().slice(0, 10);
  const urls = PAGE_META.map(
    (p) => `  <url>
    <loc>${p.path === '/' ? SITE + '/' : SITE + p.path}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>${p.path === '/gratuits' ? 'daily' : 'weekly'}</changefreq>
    <priority>${p.path === '/' ? '1.0' : '0.8'}</priority>
  </url>`,
  ).join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
  fs.writeFileSync(path.join(DIST, 'sitemap.xml'), xml);

  /*
   * SECONDE ADRESSE, MÊME CONTENU.
   *
   * Search Console garde parfois une ligne de sitemap en échec pour toujours
   * (première lecture faite avant la mise en ligne du fichier). Une adresse
   * jamais tentée repart d'un état vierge : c'est le moyen le plus rapide de
   * sortir de cette impasse, sans rien changer au site.
   */
  fs.writeFileSync(path.join(DIST, 'sitemap-pages.xml'), xml);

  // L'index ne référence QUE l'adresse fraîche : inutile de faire relire par
  // Google l'URL dont la ligne Search Console est bloquée en échec.
  const index = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap>
    <loc>${SITE}/sitemap-pages.xml</loc>
    <lastmod>${today}</lastmod>
  </sitemap>
</sitemapindex>
`;
  fs.writeFileSync(path.join(DIST, 'sitemap-index.xml'), index);
}

/**
 * Clé IndexNow (Bing, Yandex, Seznam…).
 *
 * POURQUOI : Google n'est pas la seule porte d'entrée. IndexNow permet de
 * prévenir les autres moteurs qu'une URL existe, sans compte ni vérification
 * de propriété — il suffit d'héberger cette clé en clair à la racine du site.
 * Bing alimente aussi DuckDuckGo, ce qui double la visibilité.
 */
const INDEXNOW_KEY = 'bastion-lbdg-gamers-2026';

function writeIndexNowKey() {
  fs.writeFileSync(path.join(DIST, `${INDEXNOW_KEY}.txt`), INDEXNOW_KEY);
}

function writeRobots() {
  // Les pages derrière connexion n'ont rien à faire dans un index : elles
  // n'affichent qu'un formulaire de connexion aux robots.
  const robots = `User-agent: *
Allow: /
Disallow: /admin
Disallow: /profil
Disallow: /commun
Disallow: /api/

Sitemap: ${SITE}/sitemap.xml
Sitemap: ${SITE}/sitemap-pages.xml
Sitemap: ${SITE}/sitemap-index.xml
IndexNow: ${SITE}/${INDEXNOW_KEY}.txt
`;
  fs.writeFileSync(path.join(DIST, 'robots.txt'), robots);
}

function main() {
  const source = path.join(DIST, 'index.html');
  if (!fs.existsSync(source)) {
    throw new Error('[build-seo] dist/index.html introuvable : lance `vite build` avant.');
  }

  const template = fs.readFileSync(source, 'utf8');
  let created = 0;

  for (const page of PAGE_META) {
    const html = renderPage(template, page);

    if (page.path === '/') {
      fs.writeFileSync(source, html);
    } else {
      /*
       * Un FICHIER `gratuits.html`, et non `gratuits/index.html`.
       *
       * Netlify sert `/gratuits` directement depuis `gratuits.html` (URL
       * propres), alors qu'un dossier `gratuits/` provoque une redirection 301
       * vers `/gratuits/` — un aller-retour de plus à chaque visite, et une
       * adresse différente de celle des liens et du canonical.
       */
      fs.writeFileSync(path.join(DIST, `${page.path.replace(/^\//, '')}.html`), html);
    }
    created += 1;
  }

  writeSitemap();
  writeRobots();
  writeIndexNowKey();

  console.log(`[build-seo] ${created} pages + sitemap.xml + robots.txt`);
}

main();
