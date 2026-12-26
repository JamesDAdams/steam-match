# Le Bastion des Gamers

Site de l'association **Le Bastion des Gamers** : on rassemble les ludothèques
des membres (Steam, GOG, Epic) pour savoir **à quoi on peut jouer ensemble ce
soir**. Communauté PC, réservée aux 18 ans et plus.

Production : <https://lbdg.eu> · dépôt : <https://github.com/JamesDAdams/steam-match>

---

## Ce que fait le site

| Page | Contenu |
|---|---|
| **Événements** | Rendez-vous du serveur Discord, lus via l'API du bot (public) |
| **Jeux en commun** | Intersection des ludothèques, filtre par membres / genres / tags (membres) |
| **Sorties** | Calendrier des sorties attendues, à partir des wishlists ; bascule « mes sorties » / « tout le serveur » ; badge **Démo** quand une démo jouable existe |
| **Gratuits** | Jeux récupérables gratuitement en ce moment sur Steam, Epic et GOG (public) — actualisation automatique, réglable dans l'admin (une fois par jour à 6 h par défaut) |
| **Récap'** | Chiffres des N derniers jours (page texte, publique en option) + image générée et publiée dans Discord |
| **Membres** | Annuaire et fiches ; chaque personne choisit ce qui est public |
| **Profil** | Ludothèque fusionnée Steam + GOG + Epic, wishlist, comptes liés, Twitch, visibilité |
| **Twitch** | Chaînes de la communauté (public) |
| **Admin** | Synchronisation Steam, rappels de sortie, annonces d'événements, récap', pages visibles, autorisations, comptes |

Fonctionnement notable :

- **Fusion des plateformes** : Steam, GOG et Epic n'ont pas d'identifiant commun ;
  les jeux sont rapprochés par titre normalisé (suffixes d'édition retirés) —
  voir `src/lib/library.ts`.
- **Temps de jeu** : Steam fait foi ; Epic complète quand Steam n'a rien ; GOG
  n'expose pas d'heures. Les comptes « famille » sont exclus des totaux du récap'.
  Attention : `GetOwnedGames` ne liste **que** les jeux possédés — un jeu
  emprunté à une bibliothèque familiale n'y figure jamais. C'est
  `GetRecentlyPlayedGames` qui le révèle, avec le temps de jeu du joueur
  (table `recent_playtime`) ; sans lui, une soirée sur un jeu partagé restait
  invisible du récap'.
- **Un seul chiffre par ludothèque** : la page Membres et le profil comptent la
  même chose — la ludothèque fusionnée Steam + GOG + Epic (`lib/library-stats.ts`).
  Avant, la liste des membres ne comptait que `owned_games` : 1 133 jeux annoncés
  là où le profil en affichait 1 281. Le rapprochement se fait par titre
  normalisé, avec exactement la même règle que côté client (`src/lib/library.ts`).
- **Origine d'un jeu** : un même jeu peut venir de plusieurs comptes liés. La
  ligne garde l'origine la plus fiable, dans l'ordre `owned` > `secondary` >
  `family` (`lib/steam-library.ts`, `absorbLibrary`). Sans cette hiérarchie,
  l'import d'un compte famille écrasait le jeu du compte secondaire — et ses
  heures avec : un jeu acheté sur le second compte s'affichait « 0 h » et
  étiqueté « Famille ». Seules les heures d'un compte famille sont ignorées,
  parce qu'elles appartiennent à quelqu'un d'autre.
- **Bibliothèque familiale complète (jeton Steam)** : déclarer un compte famille
  ne marche que si son profil est public. Pour un proche qui tient à rester
  privé, le membre colle un jeton de **sa propre** session Steam
  (`webapi_token`, ~24 h) dans Profil → Mes comptes : le site appelle
  `IFamilyGroupsService/GetSharedLibraryApps`, qui renvoie **toute** la
  bibliothèque partagée du groupe avec le propriétaire de chaque jeu — la clé
  Web API, elle, renvoie 401 sur ce service. Les jeux entrent en `famille` (sans
  heures, comme toujours), la liste est reprojetée par le cron horaire, et le
  cookie `steamRefresh_steam` (champ optionnel) permet de renouveler l'accès
  sans rien recoller. Voir `lib/steam-family.ts` et la table
  `steam_family_tokens`.
- **Export manuel d'un profil privé** : quand un compte lié est privé, le profil
  ouvre une fenêtre « Importer la liste des jeux ». Un script fourni
  (`public/bastion-steam-export.user.js`, Tampermonkey/Violentmonkey) ajoute un
  bouton sur les profils Steam : il lit la page « Jeux » (`rgGames`, l'export
  XML, ou les liens `/app/` de la page rendue) **en faisant défiler et en
  cliquant « Afficher plus » jusqu'à avoir tous les jeux**, puis copie la liste. Le propriétaire du compte la colle, et
  `/api/steam-accounts` l'importe telle quelle (`parseGameExport` +
  `importGamesList`) — aucun appel Steam, donc aucune confidentialité à changer.
  L'import ajoute sans jamais supprimer : un export partiel ne fait pas perdre
  de jeux.
- **Visibilité** : la page Récap' et la page Sorties peuvent être publiques
  (réglages admin). Un visiteur non connecté voit des chiffres et un nombre de
  membres, **jamais** les pseudos Steam ni Discord.
- **Annonces d'événements** : à chaque événement créé depuis le site, le bot
  publie un message dans le salon choisi (description, jeu, lien, prix Steam,
  prix en clé, participants, « peut-être ») avec deux boutons — **Je participe**
  et **Peut-être**. Les clics arrivent par `/api/discord/interactions` (signature
  Ed25519 vérifiée), puis le message est mis à jour sur place.
- **Jeux gratuits** : aucun magasin n'expose d'API utilisable, donc la page
  agrège quatre sources — le flux officiel des promotions d'Epic (avec la
  semaine suivante), la recherche Steam filtrée sur les promos −100 %,
  GamerPower (clés et giveaways Steam/Epic/GOG) et CheapShark en filet de
  sécurité. Résultat mis en cache en base (`free_games_cache`) et relu par une
  tâche planifiée — une fois par jour à 6 h par défaut, fréquence et heure
  réglables dans l'admin. Pas de bouton « rafraîchir » : les offres changent à
  la journée, et marteler les boutiques n'apporterait rien.
- **Cron Netlify** : toutes les tâches tournent **une fois par heure, à :00**
  (synchronisation Steam, publications Discord, synchro GOG/Epic, relecture des
  événements, jeux gratuits, démos, enrichissement). Ce n'est pas de la
  coquetterie : chaque passage réveille Neon, qui met ensuite 5 min à se
  rendormir. Avec un cron toutes les minutes (enrichissement) et un toutes les
  5 minutes (événements), le calcul restait allumé 24 h/24 — soit ~180 CU-h/mois
  (0,25 CU × 720 h) pour un quota gratuit de 100 CU-h. Le projet a fini en
  HTTP 402 « exceeded the quota » et le site est tombé. Un réveil par heure
  ramène la consommation à ~15 CU-h/mois, avec de la marge pour les visites.
  Les encodages d'erreur de quota sont traduits en phrase lisible
  (`lib/errors.ts`). Rappel des limites Free : 100 CU-h, 1 Go de stockage et
  5 Go de trafic sortant par projet et par mois — c'est aussi ce dernier qui
  coupe le projet (même HTTP 402) ; à surveiller dans la console Neon.

## Stack

- **Vue 3** + Vite + Tailwind (SPA, thème clair/sombre)
- **API** : fonctions Netlify (`netlify/functions/`), un routeur unique
  `api.ts` qui mappe `/api/*` vers `lib/handlers/` et `api/`
- **Base** : PostgreSQL — **Supabase Free** (projet `lbdg`, région `eu-central-1`, pooler `aws-1-eu-central-1.pooler.supabase.com:6543`) depuis la migration de décembre 2026. Driver `pg` (`db/index.ts`) + Drizzle (`db/schema.ts`), donc n'importe quel Postgres convient : changer d'hébergeur = changer `DATABASE_URL`.
- **Migration d'hébergeur** : sur une base cible **vierge**, d'abord `npm run db:push` (drizzle-kit push : crée toutes les tables depuis `db/schema.ts`), puis `npm run db:transfer` (`scripts/migrate-db.mjs`) — applique les instructions idempotentes restantes, copie toutes les tables dans l'ordre des clés étrangères (tableaux jsonb sérialisés explicitement, `ON CONFLICT DO NOTHING`, relançable), remet les séquences et compare les comptes ligne à ligne. Source = `SOURCE_DATABASE_URL` (ou `DATABASE_URL`), cible = `TARGET_DATABASE_URL`. Migration Neon → Supabase faite le 26/12/2026.
- **Discord** : OAuth pour la connexion, bot REST pour les salons, messages et
  événements
- **Sécurité** : session signée en cookie, jetons GOG/Epic chiffrés en AES-256-GCM

## Démarrer en local

```bash
npm install
cp .env.example .env.local     # puis renseigne les variables (voir ci-dessous)
npm run db:schema              # applique le schéma (idempotent)
npm run dev                    # http://localhost:3000
```

`npm run dev` lance un serveur unique (Vite + routes API) : pas besoin de
`vercel dev`.

### Variables d'environnement

| Nom | Rôle |
|---|---|
| `DATABASE_URL` | chaîne de connexion Postgres (Supabase/Neon/local) ; `?sslmode=require` pour un hôte distant |
| `SESSION_SECRET` | signature des cookies — `openssl rand -hex 32` (32 caractères minimum) |
| `BASE_URL` | URL publique du site, sans slash final (ex. `https://lbdg.eu`) |
| `STEAM_API_KEY` | <https://steamcommunity.com/dev/apikey> |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | application Discord (OAuth2) |
| `DISCORD_ADMIN_ID` | ton identifiant Discord (un ou plusieurs, séparés par des virgules) |
| `DISCORD_BOT_TOKEN` | bot du serveur (salons, messages, événements) |
| `DISCORD_GUILD_ID` | identifiant du serveur |
| `DISCORD_INVITE_URL` | facultatif — lien d'invitation affiché aux comptes refusés |
| `GG_DEALS_API_KEY` | facultatif — prix des clés (gg.deals) |

⚠️ `BASE_URL + /api/auth/discord-callback` doit figurer **à l'identique** dans
Discord → OAuth2 → Redirects, sinon Discord répond `invalid redirect_uri`.

### Scripts

| Commande | Effet |
|---|---|
| `npm run dev` | serveur de développement (front + API) |
| `npm run build` | build de production du front |
| `npm run check` | types (vue-tsc) + rendu des vues + chargement des fonctions |
| `npm run db:schema` | applique le schéma SQL (idempotent) |
| `npm run db:inspect` | état de la base (compteurs) |
| `npm run test:netlify` | vérifie les routes de l'API en local |

## Bouton « Synchroniser les temps de jeu » (admin)

Dans **Admin → Récap' du groupe**, deux boutons :

- **Régénérer maintenant** : recalcule l'image à partir des relevés déjà en base.
- **Synchroniser les temps de jeu** : relit d'abord le cumul Steam de **tous**
  les comptes (principaux, secondaires), l'enregistre comme relevé du jour
  (`playtime_daily`), puis régénère l'image. Utile après une soirée jeu : sans
  lui, il faut attendre la synchronisation automatique (toutes les heures).

L'API ne traite qu'une poignée de comptes par appel (budget de temps des
fonctions serverless) : le front rappelle l'action tant qu'il reste des comptes
et affiche l'avancement.

## Déploiement

Hébergement **Netlify** (site `le-bastion-des-gamers`), domaine `lbdg.eu`
(DNS chez Cloudflare, proxy désactivé, certificat Let's Encrypt géré par
Netlify), base **Postgres** (Supabase Free par défaut).

```bash
git push origin main     # Netlify construit et déploie
```

- Les variables d'environnement Netlify sont figées **par déploiement** : après
  un changement, il faut redéployer.
- `DEPLOIEMENT.md` contient l'ancien guide Vercel, conservé pour historique ;
  le déploiement actuel est bien Netlify.

### Boutons des annonces d'événements (une seule fois)

Les boutons « Je participe » / « Peut-être » d'un message Discord ne peuvent pas
être reçus par un bot qui ne se connecte pas en temps réel : Discord les envoie
à une **URL d'interaction**. À déclarer une seule fois :

1. Page **Admin** → *Annonces d'événements* → copie l'URL affichée
   (`https://<domaine>/api/discord/interactions`).
2. Portail développeur Discord → ton application → **Interactions Endpoint URL**
   → colle l'URL → **Save**. Discord envoie aussitôt un « ping » signé : le site
   répond, la validation passe.
3. Choisis le salon des annonces dans la même section de l'admin.

Sans cette déclaration, les boutons répondent « échec de l'interaction » (le
site ne reçoit rien). La clé publique servant à vérifier les signatures est lue
par l'API (`verify_key`), donc aucune variable supplémentaire n'est nécessaire —
`DISCORD_PUBLIC_KEY` reste possible pour forcer une clé.

## Structure

```
api/              routes historiques Vercel (auth, me, common, group…)
lib/handlers/     handlers de l'API (recap, members, admin-settings…)
lib/              logique métier (steam, gog, epic, recap, releases, access…)
db/               schéma Drizzle
netlify/functions api.ts (routeur) + tâches planifiées *-cron.ts
src/              application Vue (views, composants, lib partagée)
scripts/          migrations, vérifications, tests manuels
server/           serveur de développement
public/           fichiers statiques, dont bastion-steam-export.user.js
```

## Performance et référencement

Quelques choix qui ont un effet mesurable sur le temps de chargement :

- **Pages chargées à la demande** : chaque vue est un fichier séparé, le
  premier écran ne télécharge donc que le nécessaire (~50 Ko gzip au lieu de
  100 Ko quand tout était importé en tête).
- **Polices non bloquantes** : la feuille Google Fonts est demandée en
  `preload` puis activée au chargement ; le texte s'affiche immédiatement.
- **Cache long sur les fichiers versionnés** : `/assets/*` est servi en
  `immutable` un an (leur nom contient une empreinte), les images une semaine.
- **Réglages et session mis en cache** : `getSettings()` garde 5 s en mémoire,
  et `/api/me` ne fait plus qu'une lecture des réglages (il en faisait quatre)
  avec des requêtes en parallèle.

Côté référencement, le site est une application Vue — donc, par défaut, un
robot ne voit qu'une coquille vide et le même titre partout. `npm run build`
exécute donc `scripts/build-seo.mjs`, qui écrit :

- une page HTML par route publique (`dist/gratuits/index.html`, …) avec titre,
  description, URL canonique, balises de partage et **un résumé statique du
  contenu** (Vue le remplace au démarrage) — Netlify sert le fichier quand il
  existe, sinon la coquille SPA ;
- `sitemap.xml` (pages publiques) et `robots.txt` (pages derrière connexion
  exclues) ;
- les balises Open Graph / Twitter et les données structurées `Organization`
  dans `index.html`, pour un aperçu correct quand un lien est collé ailleurs.

Les titres et descriptions vivent dans `src/lib/page-meta.json`, partagé entre
le build (pages statiques) et le routeur (mise à jour à chaque navigation).

## Qualité

- `npm run check` passe avant chaque commit (husky + scan de secrets).
- Les pages se rendent sans JS côté serveur : `check:vues` vérifie chaque vue.
- Toute écriture en base passe par Drizzle ; le schéma est appliqué par
  `scripts/apply-schema.mjs` (aucune donnée détruite).
