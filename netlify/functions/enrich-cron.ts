import type { Config } from '@netlify/functions';
import { runEnrich } from '../../lib/enrich-worker.ts';

/**
 * Enrichissement automatique et périodique.
 *
 * POURQUOI CE FICHIER :
 * l'enrichissement (nom, genres, prix) ne doit pas dépendre d'un clic. Cette
 * fonction planifiée Netlify traite la file en arrière-plan, sans intervention.
 *
 * POURQUOI UNE FOIS PAR HEURE (et pas chaque minute) :
 * le worker est parallèle et limité par les API (Steam ~350 ms, CheapShark
 * 800 ms entre deux appels), pas par sa propre latence : un passage traite
 * donc beaucoup de jeux. En revanche, chaque passage RÉVEILLE la base Neon,
 * qui met ensuite 5 minutes à se rendormir. Un cron chaque minute gardait le
 * calcul allumé 24 h/24 — soit ~180 CU-h/mois pour un quota gratuit de 100.
 * C'est ce qui a conduit au 402 « exceeded the quota » et à l'arrêt du site.
 * Un passage par heure suffit largement pour la file — même si
 * l'enrichissement est plus lent qu'avant.
 *
 * POURQUOI 8 SECONDES :
 * les fonctions planifiées sont tuées à 10 s sur les plans sans marge
 * d'exécution. Un budget plus long n'apportait rien et laissait des
 * réclamations orphelines à chaque passage.
 */
export default async () => {
  const started = Date.now();

  try {
    const result = await runEnrich({ budgetMs: 8_000, withPrices: true });

    console.log('[cron enrich]', {
      ...result,
      durationMs: Date.now() - started,
    });

    return new Response(
      JSON.stringify({ ok: true, ...result, durationMs: Date.now() - started }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  } catch (err: any) {
    console.error('[cron enrich] échec', err);
    return new Response(JSON.stringify({ ok: false, error: err?.message }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }
};

export const config: Config = {
  // Une fois par heure, à :00 comme toutes les autres tâches : un seul réveil
  // de la base par heure au lieu de deux. C'est ce qui ramène la consommation
  // de calcul sous le quota gratuit (100 CU-h/mois).
  schedule: '0 * * * *',
};
