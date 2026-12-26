import type { Config } from '@netlify/functions';
import { syncDiscordEvents } from '../../lib/events-sync.ts';

/**
 * Événements Discord : synchronisation périodique.
 *
 * POURQUOI CETTE TÂCHE : sans elle, la base ne se rafraîchissait que lorsqu'un
 * visiteur ouvrait la page Événements. Résultat : quelqu'un cochait
 * « Intéressé » sur Discord… et la description (qui recopie les intéressés)
 * restait figée pendant des heures, faute de synchronisation.
 *
 * La synchronisation relit les événements, rafraîchit la liste des intéressés
 * (au plus 3 événements par passage, une fois par heure) et réécrit la
 * description quand cette liste change — y compris pour les personnes qui ont
 * cliqué directement dans Discord.
 */
export default async () => {
  try {
    const { synced, syncedAt } = await syncDiscordEvents();
    console.log('[cron événements]', synced, 'événement(s) synchronisé(s)');
    return json({ ok: true, synced, syncedAt });
  } catch (err: any) {
    console.error('[cron événements] échec', err);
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
  // Une fois par heure, aligné sur :00 avec les autres tâches.
  //
  // POURQUOI PAS PLUS SOUVENT : chaque passage réveille la base Neon, qui met
  // ensuite 5 min à se rendormir. Avec un cron toutes les 5 minutes, le calcul
  // restait allumé 24 h/24 et brûlait le quota mensuel (402 « exceeded the
  // quota », site à l'arrêt). Une heure de décalage sur la synchro des
  // événements est un prix acceptable pour que la base tienne.
  schedule: '0 * * * *',
};
