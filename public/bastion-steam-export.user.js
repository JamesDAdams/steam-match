// ==UserScript==
// @name         Le Bastion des Gamers — exporter une ludothèque Steam
// @namespace    https://lbdg.eu/
// @version      1.0.0
// @description  Ajoute un bouton sur les profils Steam pour copier la liste des jeux, à coller sur lbdg.eu. Utile quand le profil d'un ami est privé : lui seul peut l'exporter, et ce script ne demande aucun mot de passe.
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
 */
(function () {
  'use strict';

  const FORMAT = 'lbdg-steam-library';
  const SITE = 'https://lbdg.eu/profil';

  /* ─────────────────────── Identification du profil ─────────────────────── */

  function currentSteamId() {
    const data = window.g_rgProfileData;
    if (data && data.steamid) return String(data.steamid);

    const m = /^\/profiles\/(\d{17})\b/.exec(location.pathname);
    return m ? m[1] : null;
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

  /** Ancien format XML de la communauté : <gamesList><games><game>… */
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
    return games.length ? games : null;
  }

  /** Page HTML du profil : `var rgGames = [...]`. */
  function parseRgGames(text) {
    const m = /var\s+rgGames\s*=\s*(\[[\s\S]*?\]);/.exec(text);
    if (!m) return null;

    let raw;
    try {
      raw = JSON.parse(m[1]);
    } catch {
      return null;
    }
    if (!Array.isArray(raw)) return null;

    const games = raw
      .filter((g) => g && Number(g.appid) > 0)
      .map((g) => ({
        appid: Number(g.appid),
        name: g.name ? String(g.name) : null,
        hours: typeof g.hours === 'number' ? g.hours : null,
      }));
    return games.length ? games : null;
  }

  /**
   * Récupère la ludothèque complète du profil.
   *
   * On essaie l'export XML (le plus fiable) puis la page HTML. Les deux
   * exigent une session Steam ouverte : une redirection vers /login/ signifie
   * « pas connecté », et une page de jeu vide « profil privé ».
   */
  async function fetchLibrary(steamid) {
    const base = `https://steamcommunity.com/profiles/${steamid}/games/`;
    const attempts = [`${base}?tab=all&sort=name&xml=1`, `${base}?tab=all&sort=name`];
    let sawLoginWall = false;

    for (const url of attempts) {
      const res = await fetch(url, { credentials: 'include' });
      const text = await res.text();

      if (res.url.indexOf('/login/') !== -1) {
        sawLoginWall = true;
        continue;
      }

      const games = parseXml(text) || parseRgGames(text);
      if (games) return games;
    }

    if (sawLoginWall) {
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

  function buildPanel(steamid) {
    const old = document.getElementById('lbdg-export');
    if (old) old.remove();

    const wrap = document.createElement('div');
    wrap.id = 'lbdg-export';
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
      say('Ouverture de la page « Jeux » du profil…');

      try {
        const games = await fetchLibrary(steamid);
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

        say(
          `${games.length} jeu(x) ${copied ? 'copié(s) dans le presse-papiers' : 'prêts (copie manuelle : Ctrl+C)'}.\n` +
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
    const steamid = currentSteamId();
    // Sans SteamID on ne sait pas quelle ludothèque lire : inutile d'afficher
    // un bouton qui échouerait.
    if (!steamid) return;
    if (document.getElementById('lbdg-export')) return;

    buildPanel(steamid);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
