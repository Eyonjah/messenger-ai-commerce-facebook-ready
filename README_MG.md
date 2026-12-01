# Messenger AI Commerce Bot

Projet de départ fonctionnel pour tester un commerce Messenger avec Gemini + MySQL.
**Tsy misy API paiement tafiditra.** Ny commande dia `pending_payment`; admin ihany no afaka manamarina fa efa voaloa, ary amin'izay vao mihena ny stock.

## Zava-dehibe momba ny API key
Naseho tao amin'ny hafatra ny Gemini API key. Hevero ho efa nivoaka ampahibemaso izy io:
1. Midira ao amin'ny Google AI Studio > API keys.
2. **Revoke/Delete** ilay key naseho.
3. Mamoròna key vaovao.
4. Apetraho ao amin'ny `.env` na Environment Variables an'ny hébergement. Aza apetraka ao amin'ny code, GitHub, na ZIP.

## Fepetra
- Node.js 20+
- Docker Desktop (na MySQL 8+ efa mandeha)
- Gemini API key vaovao (tsy voatery amin'ny fitsapana webhook/database)
- Meta Page Access Token rehefa hampifandray Facebook

## Test local

### 1. Mametraka
```bash
npm install
```

### 2. Manangana MySQL
```bash
docker compose up -d
```
Miandrasa segondra vitsivitsy mandra-pahavonon'ny MySQL.

### 3. Mamorona `.env`
Adikao `.env.example` ho `.env`, ary fenoy farafahakeliny:
- `ADMIN_TOKEN`: teny miafina lava nofidinao
- `GEMINI_API_KEY`: key vaovao avy amin'ny Google AI Studio
- `VERIFY_TOKEN`: teny miafina nofidinao ho an'ny Meta webhook
Ny DB values ao amin'ny `.env.example` dia mifanaraka amin'ny Docker Compose local.

### 4. Mamorona tables
```bash
docker exec -i messenger-commerce-mysql mysql -ucommerce -pcommerce_local_password commerce_bot < schema.sql
```

### 5. Alefaso
```bash
npm start
```
Sokafy `http://localhost:3000`. Tokony hiseho ny dashboard. Ampidiro ny ADMIN_TOKEN.

### 6. Ampidiro produit
Ao amin'ny dashboard, fenoy anarana, vidiny, stock ary tsindrio Enregistrer produit.
Ampidiro ohatra:
- Anarana: T-shirt test
- Prix affiché: 25000
- Prix minimum: 18000
- Stock: 5

### 7. Test ny bot tsy mila Facebook
Ampiasao curl (na Postman):
```bash
curl -X POST http://localhost:3000/api/test-message \
  -H "Content-Type: application/json" \
  -H "x-admin-token: YOUR_ADMIN_TOKEN" \
  -d "{\"psid\":\"TEST-CLIENT-001\",\"message\":\"catalogue\"}"
```
Manandrama ireto hafatra ireto:
- `catalogue`
- `ajouter 1 2` (soloina ID an'ilay produit)
- `panier`
- `commande pickup`
- `commande livraison Analamahitsy 5000`

Ny `api/test-message` dia simulation local; tsy mandefa Messenger tena izy.

### 8. Test commande sy stock
1. Mamoròna commande amin'ny `commande pickup`.
2. Jereo ao amin'ny dashboard ny commande `pending_payment`.
3. Rehefa vonona hanao test ny fanamarinana ianao, tsindrio **Confirmer payé**.
4. Amin'izay vao mihena ny stock. Aza tsindriana raha tsy tena tianao ny hanova stock.

## Fampifandraisana Facebook Messenger (rehefa vonona)
1. Mamoròna Meta App ao amin'ny Meta for Developers ary ampio Messenger.
2. Ampifandraiso amin'ny Page-nao ary alao ny Page Access Token.
3. Apetraho ao amin'ny environment:
   - `PAGE_ACCESS_TOKEN` (Page token iray ihany no ampiasaina amin'ny Messenger sy publication Page)
   - `META_APP_SECRET` (App Secret, ampiasaina hanamarinana ny sonian'ny webhook)
   - `META_PAGE_ID` (tsy voatery raha mampiasa `me`)
   - `VERIFY_TOKEN`
   - `META_GRAPH_VERSION` (default `v27.0`)
4. Apetraho ho webhook callback URL: `https://YOUR-DOMAIN/webhook`
5. Ampiasao ilay `VERIFY_TOKEN` mitovy, ary subscribe amin'ny `messages` sy `messaging_postbacks`.
6. Mila HTTPS public URL ny webhook. Ny local `localhost` dia tsy azon'i Meta idirana raha tsy mampiasa tunnel.
7. Ho an'ny Messenger, ampidiro ny webhook event `messages` (ary `messaging_postbacks` raha ilaina), ary araho ny App Review/permissions takian'i Meta. Raha mbola Standard Access ihany ny app, ny admin/developer/tester voatendry ao amin'ny app ihany no afaka manao test.
8. Ho an'ny publication automatique amin'ny Facebook Page, angataho ny `pages_manage_posts`, `pages_read_engagement` ary `pages_show_list`; mila Page access token avy amin'ny olona manana `CREATE_CONTENT` task amin'ilay Page. Apetraho ao amin'ny Render ny `PAGE_ACCESS_TOKEN`, `META_APP_SECRET`, ary raha ilaina `META_PAGE_ID`.
9. Ao amin'ny dashboard, mamoròna campagne dia tsindrio `Publier sur ma Page`. Raha misy URL HTTPS an'ilay sary produit dia sary + caption no avoaka; raha tsy misy sary dia texte post no avoaka. Misy fiarovana manakana ny famoahana indroa ny campagne iray.

## Deploy Vercel (fanamarihana)
- Ampidiro amin'ny GitHub ny projet (aza ampidirina ny `.env`).
- Import repository ao Vercel.
- Apetraho ao amin'ny Environment Variables ny variables rehetra.
- Ny MySQL dia mila service externe azo idirana amin'ny internet sy TLS. Aza mihevitra fa mbola misy free plan amin'ny provider iray; hamarino ny fepetra sy quota ankehitriny.
- Ny Vercel Functions dia serverless: tsy natao hitahiry state ao anaty mémoire. Ity projet ity mitahiry data ao MySQL.
- Ampifandraiso amin'ny `/webhook` ny Meta webhook.

## API admin
Ny endpoint rehetra eto ambany dia mitaky header `x-admin-token: ADMIN_TOKEN`.
- `GET /health`
- `GET /api/products`
- `POST /api/products`
- `PUT /api/products/:id`
- `DELETE /api/products/:id` (désactivation)
- `GET /api/orders`
- `POST /api/orders/:code/mark-paid`
- `POST /api/handover/:psid`
- `POST /api/resume/:psid`
- `POST /api/test-message`

## Zava-mbola tsy tafiditra / tokony hohamarinina alohan'ny production
- Tsy misy payment API na SMS parsing.
- Tsy mbola misy fitantanana frais livraison automatique amin'ny zone; amin'izao test version izao dia omena ao amin'ny baiko `commande livraison [quartier] [frais]` ny frais.
- Tsy mbola misy notification Telegram/email ho an'ny handover.
- Ny dashboard dia version admin tsotra; arovy amin'ny HTTPS sy authentication matanjaka alohan'ny publication.
- Ny fanesorana Facebook post dia miankina amin'ny permission Meta sy ny post ID. Raha tsy mahazo permission na tsy azo fafana ilay post dia hitohy ny commande/stock, fa haverin'ny API ny deletion error.
- Ny webhook POST dia manamarina `X-Hub-Signature-256` amin'ny `META_APP_SECRET`; tsy maintsy marina io secret io ao amin'ny Render.
- Tsy mbola misy gestion complète de négociation/prix minimum automatique. Gemini dia mahazo catalogue sy vidiny aseho fotsiny; tsy omena azy ny prix minimum.
- Tsy mbola misy image understanding na carousel product amin'ny Messenger; amin'ity version ity dia catalogue texte no ampiasaina.
- Ataovy test amin'ny Page test sy produit test aloha. Tsy tokony hianteherana amin'ny fanamarinana paiement manual raha tsy misy porofo azo antoka.

## Configuration complète: MVola + Orange Money + Airtel Money

Application Android recommandée: **Incoming SMS to URL Forwarder** (open-source).
Téléchargement APK officiel: https://github.com/bogkonstantin/android_income_sms_gateway_webhook/releases
Documentation et placeholders: https://github.com/bogkonstantin/android_income_sms_gateway_webhook

### A. Préparer le serveur

1. Dans `.env`, définis un secret long et aléatoire dans `SMS_WEBHOOK_SECRET` (au moins 32 caractères). Exemple de génération sous PowerShell:
   ```powershell
   [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
   ```
2. Copie la valeur générée dans `.env`. Ne l'envoie à personne et ne la publie pas sur GitHub.
3. Redémarre le serveur après toute modification du `.env`:
   ```bash
   npm start
   ```
4. Le téléphone Android doit joindre une URL HTTPS publique, par exemple `https://TON-DOMAINE/api/sms/incoming`. `localhost` ne fonctionne pas depuis le téléphone. Pour un test local, expose temporairement le port 3000 avec un tunnel HTTPS fiable, puis utilise l'URL HTTPS fournie par ce tunnel.

### B. Créer trois règles dans l'application Android

Crée **trois forwarding configurations**, une par opérateur. Elles peuvent toutes utiliser la même URL et le même secret:

| Règle | Sender | URL |
|---|---|---|
| MVola | Le nom/numéro exact affiché comme expéditeur du SMS MVola | `https://TON-DOMAINE/api/sms/incoming` |
| Orange Money | Le nom/numéro exact affiché comme expéditeur du SMS Orange Money | même URL |
| Airtel Money | Le nom/numéro exact affiché comme expéditeur du SMS Airtel Money | même URL |

Important: le champ Sender doit correspondre exactement à ce qui apparaît dans l'application SMS du téléphone. N'invente pas les noms d'expéditeurs et évite `*` (tous les SMS), car cela pourrait transférer des SMS privés/OTP. Si l'expéditeur varie, utilise l'option regex uniquement après avoir observé les véritables sender IDs.

Pour chaque règle:
- Method: POST
- URL: `https://TON-DOMAINE/api/sms/incoming`
- JSON template:
  ```json
  {
    "from": "%from%",
    "text": "%text%",
    "sentStamp": %sentStamp%,
    "receivedStamp": %receivedStamp%,
    "sim": "%sim%"
  }
  ```
- Active l'option **Sign with HMAC-SHA256**.
- Colle exactement la valeur de `SMS_WEBHOOK_SECRET` comme secret HMAC.
- L'application envoie la signature dans l'en-tête `X-Signature`; le serveur la vérifie.
- Active Store failed messages / retry si l'option est disponible.
- Accorde RECEIVE_SMS et les autorisations demandées; autorise l'autostart et enlève l'optimisation batterie pour cette application si Android le permet.

La documentation du projet indique que l'application POSTe un JSON, prend en charge les règles sender exactes ou regex, les retries, le test de requête et la signature HMAC-SHA256 via `X-Signature`.

### C. Tester sans effectuer de vrai paiement

1. Démarre le serveur et vérifie `GET /health`.
2. Dans chacune des trois règles, appuie sur Test.
3. Vérifie le statut de la requête dans l'application (et son Syslog si erreur).
4. Ouvre le Dashboard, entre `ADMIN_TOKEN`, puis vérifie la section **SMS de paiement reçus**.
5. Vérifie que les SMS de test ne modifient jamais une commande ni le stock.

### D. Reconnaissance des trois opérateurs et confirmation de paiement

À ce stade, le serveur stocke le sender et le texte SMS, protège la réception par HMAC et bloque les doublons exacts. Il **n'interprète pas encore automatiquement** les formats MVola, Orange Money et Airtel Money: ces formats doivent être établis à partir d'exemples authentiques reçus sur le téléphone.

Pour préparer le parseur, collecte au moins un SMS de réception de paiement réussi pour chaque opérateur. Masque le nom, le numéro de téléphone, le solde, les identifiants personnels et toute donnée sensible, mais conserve les libellés, le format du montant, la référence/transaction et les mots qui indiquent le succès. N'envoie jamais un OTP ou code secret.

Ne passe pas une commande en `paid` sur la seule base d'un SMS entrant. Vérifie le crédit dans l'historique officiel du compte marchand/opérateur. Le bouton d'association dans le Dashboard reste une confirmation manuelle et déclenche la déduction du stock.


## Gestion des produits et publicités Facebook

Le Dashboard inclut maintenant:
- Ajout de groupes Facebook (nom, lien, catégorie) et sélection de tous les groupes ou de groupes précis.
- Génération de texte publicitaire avec Gemini à partir d'un produit enregistré (titre, texte, hashtags).
- Création d'un visuel carré PNG dans le navigateur avec photo produit, nom et prix; bouton de téléchargement.
- Historique des campagnes préparées et liens pour ouvrir les groupes.

### Utilisation
1. Exécuter le schéma SQL (nouvelle installation: `schema.sql`; base existante: exécuter les nouvelles créations de tables `facebook_groups`, `ad_campaigns`, `ad_campaign_groups` depuis la fin du fichier).
2. Dans Dashboard, connecter avec `ADMIN_TOKEN`.
3. Ajouter les produits avec une URL d'image publique accessible par le navigateur, le prix affiché et le stock.
4. Ajouter les groupes Facebook avec leurs liens.
5. Dans IA Publicité, choisir un produit, un ton et une langue; cliquer sur « Mamorona texte amin'ny IA ».
6. Générer puis télécharger le visuel PNG. Choisir tous les groupes ou certains groupes et enregistrer la campagne.
7. Copier le texte, ouvrir chaque groupe et publier manuellement.

**Limitation Meta:** tsy manao publication automatique ao amin'ny Facebook Groups ity version ity; ny dashboard no manomana ny texte/sary, mitahiry ny liens ary mamela anao hanokatra ny groupes sy hanao publication manual. Ny publication automatique amin'ny Facebook Page kosa dia ampidirina: mila Page access token sy permissions Meta (`pages_manage_posts`, `pages_read_engagement`, `pages_show_list`) ary App Review raha takian'i Meta.

**Images:** le visuel publicitaire est composé côté serveur à partir de la photo permanente du produit, avec son nom et son prix exacts. Aucune API de génération d’image Gemini n’est appelée.

## Installation complète A à Z (Windows local puis VPS Ubuntu)

### A. Windows local avec Docker Desktop
1. Installer Docker Desktop, activer WSL 2, installer Node.js 20+ et VS Code.
2. Décompresser le ZIP, ouvrir le dossier `workproj` dans VS Code.
3. Copier `.env.example` vers `.env` puis définir des secrets longs et uniques (`ADMIN_TOKEN`, `VERIFY_TOKEN`, `SMS_WEBHOOK_SECRET`, `DB_PASSWORD`, `MYSQL_ROOT_PASSWORD`) et la nouvelle `GEMINI_API_KEY`.
4. Pour Docker Compose, `DB_HOST` sera remplacé par `mysql` automatiquement dans le conteneur app.
5. Lancer `docker compose up -d --build`.
6. Appliquer le schéma: `docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' < schema.sql`.
7. Vérifier `http://localhost:3000/health`, puis ouvrir `http://localhost:3000`.
8. Arrêter: `docker compose down`. Les données restent dans le volume nommé. Pour tout supprimer (ATTENTION, perte de données): `docker compose down -v`.

### B. Hébergement conseillé: VPS Ubuntu 24.04 + Docker + nom de domaine
Cette application utilise Express avec MySQL persistant et reçoit des webhooks. Pour un déploiement simple et durable, utiliser un VPS (pas un hébergement statique). Choisir un VPS Ubuntu 24.04 avec au moins 2 vCPU, 2–4 Go RAM et stockage SSD; vérifier les prix/conditions du fournisseur avant achat.

1. Acheter un nom de domaine et un VPS Ubuntu 24.04 chez un fournisseur de votre choix.
2. Dans le DNS du domaine, créer un enregistrement A (`@` ou `app`) vers l'IPv4 publique du VPS. Attendre la propagation.
3. Se connecter en SSH: `ssh root@IP_DU_VPS`.
4. Mettre Ubuntu à jour: `apt update && apt upgrade -y`.
5. Installer Docker Engine et le plugin Compose selon la documentation officielle Docker pour Ubuntu: https://docs.docker.com/engine/install/ubuntu/ . Vérifier `docker --version` et `docker compose version`.
6. Installer Caddy selon sa documentation officielle: https://caddyserver.com/docs/install .
7. Transférer le dossier du projet sur le VPS (Git privé ou SCP). Ne jamais transférer `.env` dans un dépôt public.
8. Dans le dossier du projet, copier `.env.example` en `.env`; remplacer chaque secret d'exemple par une valeur unique et forte. Définir `APP_BASE_URL=https://votredomaine.tld`, `DB_HOST=mysql`, `DB_PORT=3306`, `GEMINI_API_KEY` (nouvelle clé), et les tokens Meta si utilisés.
9. Ouvrir seulement SSH (22), HTTP (80) et HTTPS (443) dans le firewall du VPS. Ne pas exposer le port MySQL 3306.
10. Configurer Caddy: créer `/etc/caddy/Caddyfile` avec `votredomaine.tld { reverse_proxy 127.0.0.1:3000 }`, remplacer le domaine, puis `systemctl reload caddy`. Caddy demande et renouvelle automatiquement le certificat TLS si DNS et ports sont corrects.
11. Dans le dossier du projet: `docker compose up -d --build`.
12. Importer le schéma une seule fois: `docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' < schema.sql`.
13. Vérifier `https://votredomaine.tld/health` et le dashboard. Utiliser un mot de passe/token administrateur fort.
14. Pour mise à jour: sauvegarder la base, transférer les nouveaux fichiers, puis `docker compose up -d --build`.

### C. Sauvegarde MySQL
Créer une sauvegarde avant chaque mise à jour:
`docker compose exec -T mysql sh -c 'mysqldump -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' > backup-$(date +%F).sql`
Conserver les sauvegardes hors du VPS et tester périodiquement leur restauration.

### D. Connexion SMS Android et Meta après hébergement
- SMS Forwarder URL: `https://votredomaine.tld/api/sms/incoming`; utiliser le même secret HMAC que `SMS_WEBHOOK_SECRET` et filtrer uniquement les expéditeurs transactionnels connus.
- Meta webhook URL: `https://votredomaine.tld/webhook`; renseigner le même `VERIFY_TOKEN` dans Meta et `.env`, puis configurer Page Access Token et permissions nécessaires.
- N'activez pas la confirmation de paiement automatique: les SMS ne sont pas une preuve fiable du crédit marchand. Vérifier les paiements dans l'historique officiel opérateur avant confirmation admin.

### E. Limites à connaître avant exploitation réelle
Cette livraison est une base MVP à tester, pas une certification production. Les groupes Facebook sont préparés pour publication manuelle; aucune API officielle de publication vers groupes n'est fournie. Les visuels publicitaires sont assemblés côté navigateur à partir d'une URL d'image publique, et non générés comme image IA. Le formulaire produit utilise actuellement une URL d'image, pas un upload direct. Les SMS sont stockés en inbox avec HMAC et anti-doublon, mais aucun parseur spécifique MVola/Orange n'est validé sans exemples SMS réels. Le webhook Meta POST vérifie désormais la signature `X-Hub-Signature-256`; il faut configurer correctement `META_APP_SECRET` dans l'hébergement. Protéger le dashboard derrière HTTPS, restreindre l'accès et effectuer des tests de sécurité avant d'accepter des commandes réelles.


## Facebook Page publishing — variables et migration

Pour une base déjà créée avant cette mise à jour, exécuter une seule fois `migration_facebook_page_publish.sql` dans la base `commerce_bot` afin d'ajouter `page_post_id` et `page_published_at` et le nouveau statut. Pour une nouvelle base, `schema.sql` contient déjà ces champs.

Variables Render à définir pour Meta : `PAGE_ACCESS_TOKEN`, `META_APP_SECRET`, `VERIFY_TOKEN`, `META_GRAPH_VERSION=v27.0` et éventuellement `META_PAGE_ID`. Ne jamais placer ces secrets dans GitHub. La publication Page utilise l'URL HTTPS de l'image produit si elle existe; Facebook doit pouvoir accéder publiquement à cette image.


## Sary produit raikitra sy affiche automatique 30 andro

### Fonctionnement
- Chaque produit doit avoir sa propre photo dans `products.image_url`.
- Ajoutez la photo depuis le formulaire produit ou depuis le bouton de remplacement dans la liste des produits.
- La photo est envoyée vers Cloudinary et son URL est conservée dans la ligne du produit. Elle reste disponible jusqu’à remplacement ou suppression du produit/du fichier Cloudinary.
- À chaque création d’affiche, le serveur reprend automatiquement la photo enregistrée pour ce produit et ajoute le nom exact ainsi que le prix exact dans un format 1080 × 1350.
- Gemini est utilisé uniquement pour rédiger le texte publicitaire (`GEMINI_MODEL`), pas pour générer des images.
- Les affiches finales sont stockées dans Cloudinary et enregistrées dans `poster_assets` pour 30 jours. La photo source du produit n’est pas supprimée après 30 jours.

### Variables Render
- Garder `CLOUDINARY_URL=cloudinary://API_KEY:API_SECRET@CLOUD_NAME`.
- Garder `GEMINI_API_KEY` et `GEMINI_MODEL` pour la rédaction des textes.
- `GEMINI_IMAGE_MODEL` n’est plus nécessaire et peut être supprimée de Render.

### Migration database
La migration `migration_ai_posters.sql` reste nécessaire pour créer `poster_assets`, qui conserve les affiches composées pendant 30 jours. Si elle a déjà été exécutée, ne la relancez pas.

### Utilisation
1. Ouvrez le dashboard et connectez-vous avec `ADMIN_TOKEN`.
2. Chaque nouveau produit doit avoir une photo (fichier JPEG/PNG/WEBP ou URL HTTPS publique).
3. Pour un produit existant sans photo, utilisez le bouton de remplacement dans la liste des produits ou sélectionnez-le dans la section Publicité et envoyez sa photo.
4. Sélectionnez le produit : sa photo enregistrée apparaît automatiquement.
5. Cliquez sur `Créer l'affiche avec la photo du produit`. Le serveur compose l’affiche avec cette même photo, le nom et le prix exacts.
6. Rédigez le texte avec Gemini, puis enregistrez la campagne. La publication Facebook Page utilise la dernière affiche encore valide, sinon la photo du produit.

Les affiches composées expirent après 30 jours et sont nettoyées au démarrage, périodiquement et lors des appels de gestion. Si Render dort ou est arrêté, le nettoyage peut attendre le prochain réveil ou appel. Les photos sources des produits restent conservées.

**Coûts et quotas:** aucune requête Gemini Image n’est effectuée. Gemini texte conserve ses propres quotas/coûts. Cloudinary conserve les limites de son offre gratuite ou payante.
