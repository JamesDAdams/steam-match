import type { Config } from '@netlify/functions';
import { fillDemoInfo } from '../../lib/demo-worker.ts';

/**
 * Démo jouable des jeux attendus (page « Sorties »).
 *
 * Pourquoi une tâche à part : la réponse vient de `appdetails`, limitée en
 * débit. On l'interroge donc par petits lots, uniquement pour les jeux des
 * wishlists, et jamais pendant qu'un membre attend une page.
 *
 * La première exécution remplit tout le calendrier ; ensuite, seuls les jeux
 * arrivés dans une wishlist entre-temps sont vérifiés (une fois par quinzaine).
 */
export default async () => {
  try {
    const report = await fillDemoInfo({ limit: 12, budgetMs: 6_000 });
    if (report.checked === 0) {
      return json({ ok: true, skipped: 'nothing-to-check' });
    }
    console.log('[cron démo]', report.checked, 'vérifiés,', report.demos, 'avec démo');
    return json({ ok: true, ...report });
  } catch (err: any) {
    console.error('[cron démo] échec', err);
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
  // Toutes les 20 minutes : quelques dizaines de jeux, sans marteler le Store.
  schedule: '*/20 * * * *',
};
