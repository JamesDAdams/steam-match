import { getFreeGames } from '../free-games.ts';

/**
 * GET /api/free-games — jeux gratuits du moment (Steam, Epic, GOG).
 *
 * Page PUBLIQUE : aucune connexion n'est demandée, l'information est publique
 * et c'est justement le genre de contenu qui donne envie de rejoindre le site.
 *
 * Le cache (10 min, en base) est géré dans lib/free-games.ts : ce handler ne
 * fait que traduire les erreurs en réponse lisible.
 */
export default async function handler(req: any, res: any) {
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    return res.status(405).json({ error: `Méthode ${req.method} non supportée.` });
  }

  try {
    const data = await getFreeGames();
    return res.status(200).json({ ok: true, ...data });
  } catch (err: any) {
    console.error('[free-games]', err);
    return res.status(502).json({
      error:
        'Impossible de récupérer les jeux gratuits pour le moment ' +
        '(les boutiques ou l’agrégateur ne répondent pas). Réessaie dans quelques minutes.',
    });
  }
}
