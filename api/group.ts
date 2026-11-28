import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getDb } from '../db/index.ts';
import { users, gameCache, steamLinks, discordUsers } from '../db/schema.ts';
import { sql, eq } from 'drizzle-orm';
import { requireAccess } from '../lib/access.ts';
import { MAX_ATTEMPTS, MAX_ATTEMPTS_UNNAMED } from '../lib/enrich-worker.ts';

/**
 * GET /api/group
 * Membres du groupe (ceux qui ont relié un compte Steam) + état de synchro.
 *
 * On part de steam_links, pas de users : un compte Steam sans lien Discord
 * (lien rompu) ne fait plus partie du groupe.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;

  try {
    const db = getDb();

    const members = await db
      .select({
        discordId: steamLinks.discordId,
        discordName: discordUsers.globalName,
        discordUsername: discordUsers.username,
        discordAvatar: discordUsers.avatarUrl,
        steamid: users.steamid,
        personaName: users.personaName,
        steamAvatar: users.avatarUrl,
        profileVisible: users.profileVisible,
        gamesVisible: users.gamesVisible,
        lastSyncAt: users.lastSyncAt,
        lastSyncError: users.lastSyncError,
      })
      .from(steamLinks)
      .innerJoin(users, eq(users.steamid, steamLinks.steamid))
      .leftJoin(discordUsers, eq(discordUsers.discordId, steamLinks.discordId))
      .orderBy(steamLinks.linkedAt);

    /**
     * `unreachable` : jeux dont Steam ne veut plus rien dire (bêta retirée,
     * appid délisté…). Le travailleur arrête de les réessayer au bout de
     * MAX_ATTEMPTS, mais ils restaient comptés « à enrichir » pour toujours :
     * la barre de progression affichait 1169 / 1170 et ne finissait jamais.
     */
    const [counts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        enriched: sql<number>`count(*) filter (where ${gameCache.enrichedAt} is not null)::int`,
        unreachable: sql<number>`count(*) filter (
          where ${gameCache.enrichedAt} is null
            and not (
              ${gameCache.enrichAttempts} < ${MAX_ATTEMPTS}
              or (${gameCache.name} ~ '^App [0-9]+$' and ${gameCache.enrichAttempts} < ${MAX_ATTEMPTS_UNNAMED})
            )
        )::int`,
      })
      .from(gameCache);

    return res.status(200).json({
      ok: true,
      members: members.map((m) => ({
        ...m,
        // Nom affiché : pseudo Discord si dispo, sinon pseudo Steam.
        displayName: m.discordName || m.discordUsername || m.personaName,
      })),
      cache: {
        total: counts?.total ?? 0,
        enriched: counts?.enriched ?? 0,
        /** Jeux définitivement introuvables : hors du décompte de progression. */
        unreachable: counts?.unreachable ?? 0,
        pending: Math.max(
          0,
          (counts?.total ?? 0) - (counts?.enriched ?? 0) - (counts?.unreachable ?? 0),
        ),
      },
    });
  } catch (err: any) {
    console.error('[group]', err);
    return res.status(500).json({ error: err.message });
  }
}
