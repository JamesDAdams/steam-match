// ==UserScript==
// @name         Le Bastion des Gamers — exporter une ludothèque Steam
// @namespace    https://lbdg.eu/
// @version      1.2.0
// @description  Ajoute un bouton sur les pages Steam pour copier la liste des jeux, à coller sur lbdg.eu. Utile quand le profil d'un ami est privé : lui seul peut l'exporter, et ce script ne demande aucun mot de passe.
// @author       Le Bastion des Gamers
// @match        https://steamcommunity.com/profiles/*
// @match        https://steamcommunity.com/id/*
// @grant        GM_setClipboard
// @run-at       document-idle
// ==/UserScript==

/**
 * POURQUOI CE SCRIPT
 * ------------------
 * Le site importe une ludothèque avec la clé Web API de Steam
 * (`IPlayerService/GetOwnedGames`). Cette API ne répond que si le profil est
 * public : un ami qui tient à sa confidentialité est donc impossible à
 * importer côté serveur.
 *
 * Ce script tourne dans SON navigateur (ou dans le tien s'il t'a montré sa
 * bibliothèque) : il lit la liste là où elle est visible — la page « Jeux » du
 * profil — et la copie dans le presse-papiers dans un format que lbdg.eu sait
 * relire. Aucun identifiant, aucun mot de passe, aucun envoi vers un tiers :
 * tout reste entre le navigateur et la page du site où la liste est collée.
 *
 * La page « Jeux » de Steam a changé plusieurs fois d'apparence : on essaie
 * donc plusieurs lectures, de la plus fiable à la plus tolérante, et on ne
 * dépend jamais d'un seul sélecteur.
 */
(function () {
  'use strict';

  const FORMAT = 'lbdg-steam-library';
  const PANEL_ID = 'lbdg-export';

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* ─────────────────────── Identification du profil ─────────────────────── */

  function isSteamId64(value) {
    return typeof value === 'string' && /^\d{17}$/.test(value);
  }

  /** SteamID64 présent dans la page (plusieurs générations d'interface). */
  function steamIdFromPage() {
    const fromGlobal = window.g_rgProfileData && window.g_rgProfileData.steamid;
    if (isSteamId64(String(fromGlobal || ''))) return String(fromGlobal);

    const nodes = document.querySelectorAll('[data-steamid], [data-miniprofile]');
    for (const node of nodes) {
      const value = node.getAttribute('data-steamid');
      if (isSteamId64(value)) return value;
    }

    // Dernier recours : n'importe quel SteamID64 du HTML (l'en-tête de profil
    // en contient toujours un, même en bibliothèque privée).
    const hit = /"steamid"\s*:\s*"(\d{17})"/.exec(document.documentElement.innerHTML);
    return hit ? hit[1] : null;
  }

  /**
   * Trouve le SteamID64, y compris sur une URL personnalisée (`/id/pseudo/`).
   *
   * POURQUOI CE DÉTOUR : `/id/pseudo/games/` ne contient le SteamID64 nulle
   * part dans l'URL, et `g_rgProfileData` n'existe plus sur la nouvelle
   * interface — c'est ce qui faisait qu'aucun bouton n'apparaissait. On lit
   * alors la page racine du profil, publique même quand la bibliothèque ne
   * l'est pas (une simple requête GET, comme le ferait le navigateur).
   */
  async function resolveSteamId() {
    const fromPage = steamIdFromPage();
    if (fromPage) return fromPage;

    const match = /^\/(profiles|id)\/([^/]+)/.exec(location.pathname);
    if (!match) return null;
    if (match[1] === 'profiles' && isSteamId64(match[2])) return match[2];

    try {
      const res = await fetch(`${location.origin}/${match[1]}/${match[2]}/`, {
        credentials: 'include',
      });
      const html = await res.text();
      const hit = /"steamid"\s*:\s*"(\d{17})"/.exec(html);
      if (hit) return hit[1];
    } catch {
      /* réseau indisponible */
    }
    return null;
  }

  function profileName() {
    const data = window.g_rgProfileData;
    return data && data.personaname ? String(data.personaname) : null;
  }

  /* ─────────────────────────── Lecture de la liste ──────────────────────── */

  function cleanText(value) {
    return String(value || '')
      .replace(/<!\[CDATA\[|\]\]>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&amp;/g, '&')
      .trim();
  }

  function plausibleAppid(value) {
    return Number.isInteger(value) && value > 0 && value < 3000000000;
  }

  function dedupe(games) {
    const seen = new Map();
    for (const game of games) {
      if (!plausibleAppid(game.appid)) continue;
      const current = seen.get(game.appid);
      if (!current) seen.set(game.appid, game);
      else if (!current.name && game.name) seen.set(game.appid, { ...current, name: game.name });
    }
    return [...seen.values()];
  }

  /** Ancien export XML de la communauté : <gamesList><games><game>… */
  function parseXml(text) {
    if (text.indexOf('<gamesList') === -1) return null;

    const games = [];
    const blocks = text.match(/<game>[\s\S]*?<\/game>/g) || [];
    for (const block of blocks) {
      const appid = /<appID>(\d+)<\/appID>/.exec(block);
      if (!appid) continue;
      const name = /<name>([\s\S]*?)<\/name>/.exec(block);
      const hours = /<hoursOnRecord>([\d.,]+)<\/hoursOnRecord>/.exec(block);
      games.push({
        appid: Number(appid[1]),
        name: name ? cleanText(name[1]) : null,
        hours: hours ? Number(hours[1].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')) : null,
      });
    }
    return games.length ? dedupe(games) : null;
  }

  /** Ancienne page HTML : `var rgGames = [...]`. */
  function parseRgGames(text) {
    const match = /var\s+rgGames\s*=\s*(\[[\s\S]*?\]);/.exec(text);
    if (!match) return null;

    let raw;
    try {
      raw = JSON.parse(match[1]);
    } catch {
      return null;
    }
    if (!Array.isArray(raw)) return null;

    const games = raw
      .filter((game) => game && Number(game.appid) > 0)
      .map((game) => ({
        appid: Number(game.appid),
        name: game.name ? String(game.name) : null,
        hours: typeof game.hours === 'number' ? game.hours : null,
      }));
    return games.length ? dedupe(games) : null;
  }

  /**
   * Repli universel : tous les liens `/app/<id>` de la page rendue.
   *
   * La nouvelle interface liste les jeux sous forme de liens vers leur page
   * magasin. Les AppID suffisent : le site complète les noms à l'import.
   */
  function parseRendered(documentRef) {
    const links = documentRef.querySelectorAll('a[href*="/app/"]');
    const games = [];
    for (const link of links) {
      const match = /\/app\/(\d+)/.exec(link.getAttribute('href') || '');
      if (!match) continue;
      const appid = Number(match[1]);
      if (!plausibleAppid(appid)) continue;

      const row = link.closest('[class*="game"], [class*="Game"], li') || link;
      const label =
        (link.getAttribute('aria-label') || '').trim() ||
        (link.getAttribute('title') || '').trim() ||
        (row.innerText || '').split('\n')[0].trim();
      games.push({ appid, name: label ? label.slice(0, 120) : null, hours: null });
    }
    return games.length ? dedupe(games) : null;
  }

  /** Nombre de jeux annoncé par l'onglet « Tous les jeux (663) ». */
  function expectedCount(documentRef) {
    const body = documentRef.body;
    if (!body) return null;

    const text = body.innerText || '';
    const match =
      /(?:Tous les jeux|All games|Tous les jeux installés)\s*\((\d[\d\s]*)\)/i.exec(text) ||
      /(?:Tous les jeux|All games)[^\d]{0,12}(\d{1,5})/i.exec(text);
    if (!match) return null;

    const value = Number(match[1].replace(/\s/g, ''));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  /** Défile la fenêtre ET les conteneurs internes (la liste peut être dans un cadre). */
  function scrollEverything(documentRef, win) {
    try {
      win.scrollTo(0, documentRef.body ? documentRef.body.scrollHeight : 0);
    } catch {
      /* iframe non accessible */
    }

    // Seuls les conteneurs plausibles : parcourir `*` à chaque tour coûterait
    // bien plus cher que le chargement lui-même sur une liste de 700 jeux.
    const candidates = documentRef.querySelectorAll(
      'main, section, ul, [class*="scroll"], [class*="Scroll"], [class*="game"], [class*="Game"]',
    );
    for (const node of candidates) {
      if (node.scrollHeight > node.clientHeight + 40) node.scrollTop = node.scrollHeight;
    }
  }

  /** Clique les boutons « Afficher plus / Tout afficher » s'il y en a. */
  function clickLoadMore(documentRef) {
    const pattern = /(charger|afficher|voir|montrer)\s+(plus|tous|tout)|load more|show more|show all/i;
    let clicked = 0;

    for (const node of documentRef.querySelectorAll('button, a, [role="button"]')) {
      const label = (node.innerText || node.textContent || '').trim();
      if (!label || label.length > 40) continue;
      if (!pattern.test(label)) continue;
      try {
        node.click();
        clicked += 1;
      } catch {
        /* élément inerte */
      }
    }
    return clicked;
  }

  /**
   * Charge la liste entière en faisant ce que ferait un humain : défiler
   * jusqu'en bas, cliquer « Afficher plus », attendre le rendu, recommencer.
   *
   * POURQUOI : la page ne rend qu'une vingtaine de jeux au départ ; les autres
   * arrivent au fil du défilement. Sans cette boucle, l'export s'arrêtait à 20
   * jeux sur 663.
   */
  async function collectAll(documentRef, win) {
    const expected = expectedCount(documentRef);
    let best = [];
    let stable = 0;

    for (let round = 0; round < 45; round += 1) {
      const games = parseRendered(documentRef) || [];
      if (games.length > best.length) {
        best = games;
        stable = 0;
      } else {
        stable += 1;
      }

      if (expected && best.length >= expected) break;
      // Trois tours sans un jeu de plus : la liste est complète (ou bloquée).
      if (stable >= 3 && round > 2) break;

      scrollEverything(documentRef, win);
      clickLoadMore(documentRef);
      await sleep(360);
    }

    return { games: best, expected };
  }

  async function fetchText(url) {
    const res = await fetch(url, { credentials: 'include' });
    return { text: await res.text(), redirected: res.redirected, url: res.url };
  }

  /** Charge la page « Jeux » dans une iframe cachée (même origine). */
  function loadHiddenFrame(url) {
    return new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.style.cssText =
        'position:fixed;left:-10000px;top:0;width:1000px;height:800px;opacity:0;pointer-events:none';
      frame.src = url;

      const timer = setTimeout(() => reject(new Error('La page « Jeux » met trop de temps à répondre.')), 25000);
      frame.addEventListener('load', () => {
        clearTimeout(timer);
        resolve(frame);
      });
      frame.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Impossible d’ouvrir la page « Jeux » dans une iframe.'));
      });

      document.body.appendChild(frame);
    });
  }

  /**
   * Récupère la ludothèque complète du profil.
   *
   * Quatre lectures, dans l'ordre : export XML, `rgGames` de l'ancienne page,
   * liens `/app/` du HTML, puis liens `/app/` de la page réellement rendue
   * (courante ou chargée dans une iframe cachée). On s'arrête à la première
   * qui donne des jeux.
   */
  async function fetchLibrary(steamid) {
    const base = `https://steamcommunity.com/profiles/${steamid}/games/`;
    let loginWall = false;

    // 1. Export XML : complet d'un coup quand Steam le sert encore.
    for (const url of [`${base}?tab=all&sort=name&xml=1`, `${base}?tab=all&sort=name`]) {
      let payload;
      try {
        payload = await fetchText(url);
      } catch {
        continue;
      }
      if (payload.url.indexOf('/login/') !== -1) {
        loginWall = true;
        continue;
      }

      const xml = parseXml(payload.text);
      if (xml) return { games: xml, expected: null };

      // `rgGames` (ancienne page) est complet lui aussi.
      const rg = parseRgGames(payload.text);
      if (rg) return { games: rg, expected: null };
    }

    // 2. La page courante, si c'est déjà la page « Jeux » : c'est la lecture la
    //    plus fiable, la liste est déjà en cours de rendu sous les yeux.
    if (isGamesPageOf(steamid)) {
      const result = await collectAll(document, window);
      if (result.games.length) return result;
    }

    // 3. Sinon, on rend la page hors écran et on la fait défiler.
    let frameResult = null;
    try {
      const frame = await loadHiddenFrame(`${base}?tab=all&sort=name`);
      try {
        await sleep(1500);
        frameResult = await collectAll(frame.contentDocument, frame.contentWindow);
      } finally {
        frame.remove();
      }
    } catch {
      /* on passera au dernier recours */
    }
    if (frameResult && frameResult.games.length) return frameResult;

    // 4. Dernier recours : les liens `/app/` du HTML brut (souvent partiel).
    for (const url of [`${base}?tab=all&sort=name`]) {
      try {
        const payload = await fetchText(url);
        if (payload.url.indexOf('/login/') !== -1) {
          loginWall = true;
          continue;
        }
        const games = parseRenderedHtml(payload.text);
        if (games) return { games, expected: null };
      } catch {
        /* ignoré */
      }
    }

    if (loginWall) {
      throw new Error(
        'Connecte-toi à Steam dans ce navigateur, puis réessaie (la page « Jeux » ' +
          'exige une session).',
      );
    }
    throw new Error(
      'La liste des jeux n’est pas visible : ce profil est privé. Seul son ' +
        'propriétaire peut l’exporter — envoie-lui le script, il le lance sur son ' +
        'propre profil, puis tu colles sa liste.',
    );
  }

  /** Lit les liens `/app/` d'un HTML brut (page non rendue). */
  function parseRenderedHtml(html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return parseRendered(doc);
    } catch {
      return null;
    }
  }

  function isGamesPageOf(steamid) {
    if (!/\/games\/?$/.test(location.pathname)) return false;
    return Boolean(steamid);
  }

  /* ───────────────────────────── Presse-papiers ─────────────────────────── */

  async function copyText(text) {
    if (typeof GM_setClipboard === 'function') {
      GM_setClipboard(text, 'text');
      return true;
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  /* ──────────────────────────────── Interface ───────────────────────────── */

  function panelStyles(el, styles) {
    Object.assign(el.style, styles);
  }

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const wrap = document.createElement('div');
    wrap.id = PANEL_ID;
    panelStyles(wrap, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: '2147483647',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-end',
      gap: '8px',
      font: '13px/1.45 "Motiva Sans", Arial, sans-serif',
    });

    const status = document.createElement('div');
    panelStyles(status, {
      display: 'none',
      maxWidth: '420px',
      padding: '10px 12px',
      borderRadius: '8px',
      background: 'rgba(27, 40, 56, .97)',
      border: '1px solid #2a475e',
      color: '#c7d5e0',
      whiteSpace: 'pre-wrap',
      boxShadow: '0 6px 20px rgba(0,0,0,.45)',
    });

    const output = document.createElement('textarea');
    panelStyles(output, {
      display: 'none',
      width: '360px',
      height: '90px',
      padding: '8px',
      borderRadius: '8px',
      border: '1px solid #2a475e',
      background: '#101822',
      color: '#8fbcda',
      font: '11px/1.4 monospace',
      resize: 'vertical',
    });

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Exporter les jeux (lbdg.eu)';
    panelStyles(button, {
      padding: '10px 14px',
      borderRadius: '8px',
      border: '1px solid #66c0f4',
      background: '#1a9fff',
      color: '#fff',
      fontWeight: '600',
      cursor: 'pointer',
      boxShadow: '0 2px 12px rgba(0,0,0,.35)',
    });

    function say(message) {
      status.style.display = 'block';
      status.textContent = message;
    }

    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true;
      const label = button.textContent;
      button.textContent = 'Lecture de la ludothèque…';
      say('Recherche du profil Steam…');

      try {
        const steamid = await resolveSteamId();
        if (!steamid) {
          throw new Error(
            'Impossible de trouver le SteamID64 de ce profil. Ouvre directement la ' +
              'page « Jeux » du profil, puis réessaie.',
          );
        }

        say(`Lecture de la ludothèque (${steamid})… la page défile pour charger tous les jeux.`);
        const { games, expected } = await fetchLibrary(steamid);

        const payload = {
          format: FORMAT,
          version: 1,
          steamid,
          personaName: profileName(),
          exportedAt: new Date().toISOString(),
          count: games.length,
          games,
        };
        const json = JSON.stringify(payload);
        const copied = await copyText(json);

        output.style.display = 'block';
        output.value = json;
        output.focus();
        output.select();

        const partial = expected && games.length < expected;
        say(
          partial
            ? `${games.length} jeu(x) lus sur ${expected} annoncés.\n` +
                'Fais défiler la page « Jeux » jusqu’en bas, puis relance l’export : ' +
                'Steam ne rend les jeux qu’au fil du défilement.'
            : `${games.length} jeu(x) ${copied ? 'copié(s) dans le presse-papiers' : 'prêts (copie manuelle : Ctrl+C)'}.\n` +
                'Sur lbdg.eu : Profil → Mes comptes → « Importer une liste », puis colle.',
        );
      } catch (err) {
        say(`Export impossible.\n${err && err.message ? err.message : String(err)}`);
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });

    wrap.appendChild(status);
    wrap.appendChild(output);
    wrap.appendChild(button);
    document.body.appendChild(wrap);
  }

  /* ──────────────────────────────── Démarrage ───────────────────────────── */

  function init() {
    buildPanel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
