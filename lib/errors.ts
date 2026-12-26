/**
 * Messages d'erreur lisibles par un humain.
 *
 * POURQUOI CE MODULE : quand Neon (l'hébergeur Postgres) refuse une requête
 * parce que le quota du projet est atteint, l'erreur brute est un pavé JSON
 * de 600 caractères (« Server error (HTTP status 402): {"message":"Your
 * account or project has exceeded the quota…"} ») que chaque handler relayait
 * tel quel. L'utilisateur voyait ce mur technique sur la page Événements, sans
 * la moindre idée de ce qui se passait.
 *
 * On remplace donc le message au moment de la réponse HTTP, en un seul point
 * (adaptateur `res.json`), plutôt que dans les ~30 handlers qui pourraient
 * l'oublier.
 */

/** Reconnaît les erreurs de quota / d'indisponibilité de la base. */
function isDatabaseUnavailable(text: string): boolean {
  return (
    /exceeded the quota/i.test(text) ||
    /HTTP status 402/i.test(text) ||
    /project has exceeded/i.test(text) ||
    /compute (time|hours) (quota|limit)/i.test(text)
  );
}

const MESSAGE_BASE =
  'La base de données est momentanément indisponible (limite d’hébergement atteinte). ' +
  'Réessaie dans quelques minutes — si cela dure, il faut libérer du quota chez l’hébergeur.';

/** Remplace le message brut, en gardant la réponse utilisable telle quelle. */
export function friendlyMessage(text: string): string {
  return isDatabaseUnavailable(text) ? MESSAGE_BASE : text;
}

/**
 * Nettoie récursivement un corps de réponse : seuls les champs de texte qui
 * ressemblent à l'erreur de quota sont remplacés, le reste est intact.
 */
export function sanitizePayload<T>(value: T): T {
  if (typeof value === 'string') {
    return friendlyMessage(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayload(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    // Ne réécrire QUE les objets simples : un Date (lastSyncAt…), un Buffer ou
    // un autre objet à prototype doivent traverser JSON.stringify tels quels.
    // Sans ce garde-fou, une Date devenait `{}` → « Invalid Date » côté écran.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizePayload(item);
    }
    return out as T;
  }
  return value;
}
