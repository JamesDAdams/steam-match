import type { Config } from '@netlify/functions';
import { runFreeGamesIfDue } from '../../lib/free-games.ts';

/**
 * Page « Gratuits » : rafraîchissement des offres (Steam, Epic, GOG).
 *
 * POURQUOI TOUTES LES HEURES : Netlify ne permet pas de modifier un planning à
 * chaud, et la fréquence est un réglage admin (une fois par jour à 6 h par
 * défaut). La fonction se réveille à chaque heure, lit le réglage, et ne
 * travaille que si le délai est écoulé ET que l'heure choisie est passée.
 *
 * Sans cette tâche, le cache ne se rafraîchirait qu'à la première visite après
 * expiration : une page consultée le matin afficherait les offres de la veille.
 */
export default async () => {
  try {
    const result = await runFreeGamesIfDue();

    if (!result.ran) {
      return json({ ok: true, skipped: result.reason });
    }

    console.log('[cron jeux gratuits]', result.games, 'offres');
    return json({ ok: true, games: result.games });
  } catch (err: any) {
    console.error('[cron jeux gratuits] échec', err);
    return json({ ok: false, error: err?.message }, 500);
  }
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export const config: Config = {
  // Décalé de 15 minutes : évite de concurrencer les autres tâches de l'heure.
  // Réveil aligné sur :00 (et :30 pour les tâches longues) : chaque passage
  // réveille la base Neon, qui met ensuite 5 min à se rendormir. Avec des
  // crons toutes les minutes, le calcul restait allumé 24 h/24 et brûlait
  // le quota mensuel (402 « exceeded the quota »).
  schedule: '0 * * * *',
};
