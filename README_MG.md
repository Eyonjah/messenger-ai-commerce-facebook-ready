# Messenger AI Commerce Bot — Version 1.1

Ity version ity dia manampy menu Messenger, postback buttons, catalogue cards, safidy variantes (couleur/taille/pointure/forme), stock isaky ny combinaison, livraison araka ny tarif ao amin'ny base, ary handover admin misy timer 15 minitra.

## Filaharan'ny IA
- **Groq no principale** (`GROQ_API_KEY`, `GROQ_MODEL`).
- **Gemini no secours** (`GEMINI_API_KEY`, `GEMINI_MODEL`) raha tsy mamaly na misy olana amin'i Groq. Ho an'ny sary, `GROQ_VISION_MODEL` dia azo apetraka raha manana modely Groq mahay mamaky sary; raha tsy mahavita i Groq dia andramana Gemini vision.
- Tsy mamoaka ny `price_minimum` amin'ny client ny bot.
- Tsy manamarina paiement ho azy. Admin ihany no manamarina ny tena fidiran'ny vola.

## Zava-dehibe alohan'ny deployment
1. Aza mametraka `.env`, token, API key, mot de passe na `PAGE_ACCESS_TOKEN` ao amin'ny GitHub na ZIP.
2. Manaova **backup** an'ny base de données TiDB alohan'ny migration.
3. Ny migration etsy ambany dia natao ho an'ny schema efa misy. **Aza averina alefa fanindroany** rehefa vita.
4. Tsy ilaina ny mamafa na mamorona indray ny base. Ny commandes sy ny stock legacy dia tazonina.

## A. Dingana Base de Données (TiDB Cloud)

### 1. Backup
Ao amin'ny TiDB Cloud, manaova export/backup an'ny database `commerce_bot` alohan'ny hanovana azy.

### 2. Mampandeha migration vaovao
- Sokafy ny SQL Editor an'ny cluster TiDB.
- Safidio ny database `commerce_bot`.
- Sokafy ny fichier `migration_variants_menu_handover.sql`.
- Alefaso indray mandeha manontolo.

Ity migration ity dia:
- Mamorona `product_variants` hitahirizana stock isaky ny combinaison (oh: Noir + M).
- Manampy `variant_id` amin'ny panier sy order_items.
- Mitahiry ny attributes voafidy tao amin'ny commande.
- Manampy context sy timestamp ho an'ny conversation handover.
- Tsy mamafa ny stock taloha: ny produit tsy manana variantes dia mbola mampiasa `products.stock`.

### 3. Fanamarinana
Alefaso ireto SQL ireto ao amin'ny SQL Editor:

```sql
USE commerce_bot;
SHOW TABLES LIKE 'product_variants';
SHOW COLUMNS FROM carts LIKE 'variant_id';
SHOW COLUMNS FROM order_items LIKE 'variant_id';
SHOW COLUMNS FROM conversations LIKE 'admin_last_activity_at';
```

Tokony hiverina ny table/columns rehetra. Raha nijanona teo afovoany ny migration ka misy erreur, aza alefa indray manontolo avy hatrany: zahao aloha izay columns/tables efa noforonina.

## B. Render Environment Variables

Tazomy ireo variables efa ampiasain'ny bot. Ampio na havaozy ireto:

| Variable | Sanda / fanazavana |
|---|---|
| `GROQ_API_KEY` | API key Groq-nao |
| `GROQ_MODEL` | `openai/gpt-oss-20b` na modely Groq efa voasedrao |
| `GEMINI_API_KEY` | API key Gemini ho secours |
| `GEMINI_MODEL` | Modely Gemini ampiasainao |
| `META_GRAPH_VERSION` | `v27.0` (na version mbola ampiasain'ny app-nao) |

Aza soloina ny `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`, `ADMIN_TOKEN`, `PAGE_ACCESS_TOKEN`, `META_APP_SECRET`, `META_PAGE_ID`, `VERIFY_TOKEN`, `CLOUDINARY_URL` ary `SMS_WEBHOOK_SECRET` raha mbola mandeha tsara izy ireo. Aza mandefa ireo sanda miafina eto amin'ny chat.

## C. GitHub sy Render

1. Esory ao amin'ny ZIP ny dossier `messenger-ai-commerce`.
2. Ampidiro ao amin'ny repository GitHub **ireo fichiers ao anatiny**, fa tsy ilay dossier ZIP.
3. Ataovy commit/push ao amin'ny branch `main`.
4. Ao amin'ny Render, ataovy Deploy latest commit.
5. Jereo ny `/health`. Tokony hiseho `database: connected`, `groqConfigured: true`, `geminiFallbackConfigured: true` ary `messengerConfigured: true`.

## D. Mametraka ny Messenger menu

1. Midira amin'ny dashboard an'ny bot.
2. Ampidiro ny `ADMIN_TOKEN`.
3. Tsindrio **Apetraho ny menu Messenger**.
4. Raha mahomby dia napetraka ny Get Started, greeting ary Persistent Menu.
5. Hamarino ao amin'ny Meta Webhooks fa voasoratra ny `messages` sy `messaging_postbacks`.

Ny Persistent Menu dia mila Page Access Token manan-jo `pages_messaging`. Raha Development Mode ny Meta App dia mety ho an'ny olona manana role amin'ilay App ihany no miseho ny welcome/get started. Jereo koa fa published ny Facebook Page.

## E. Mametraka variantes sy stock

Ao amin'ny dashboard, eo amin'ny lisitry ny produits, tsindrio **Variantes** amin'ilay produit. Ampidiro JSON toy izao:

```json
[
  { "attributes": { "Couleur": "Noir", "Taille": "M" }, "stock": 5 },
  { "attributes": { "Couleur": "Noir", "Taille": "L" }, "stock": 2 },
  { "attributes": { "Couleur": "Blanc", "Taille": "M" }, "stock": 3 }
]
```

Ohatra kiraro:

```json
[
  { "attributes": { "Couleur": "Blanc", "Pointure": "39" }, "stock": 2 },
  { "attributes": { "Couleur": "Noir", "Pointure": "40" }, "stock": 4 }
]
```

Alohan’ny hametrahana variantes amin’ny produit efa amidy, ataovy aloha ny anciennes commandes `pending_payment` sy ny paniers taloha (na foano/cancel). Tsy azo afangaro amin’ny variantes vaovao ny commande taloha tsy nitahiry safidy.

Fitsipika:
- Ny `attributes` dia izay safidy tena ananan'ilay produit ihany. Tsy voatery hanana Couleur, Taille, Pointure ary Forme miaraka ny produit. Ataovy mitovy ny anaran'ny clés ampiasaina amin'ny variantes rehetra an'ilay produit (oh: `Couleur` sy `Taille`).
- Ny stock dia isaina isaky ny combinaison marina.
- Raha misy stock 0 na combinaison nesorina dia tsy atolotra ny client.
- Raha mbola tsy nametraka variantes mihitsy ilay produit dia ny stock tsotra `products.stock` no ampiasaina. Raha efa nisy variantes dia aza mampiasa `[]` raha mbola tianao hamidy ilay produit: `[]` dia manala ny safidy rehetra ka tsy hisy stock azo vidiana.
- Raha manova stock, ampiasao indray ny bokotra Variantes ary alefaso ny liste manontolo vaovao.

## F. Frais livraison

Ao amin'ny dashboard, ampidiro ny faritra sy ny frais livraison (Ar). Ireo tarifs actifs ireo ihany no aseho amin'ny client. Ny client misafidy faritra, manoratra adiresy, dia mamorona commande. Tsy mamorona frais amin'ny vinavina ny IA. Ny client dia afaka mandefa sary; Groq vision no andramana voalohany, ary Gemini vision no secours raha tsy mahavita ilay modely Groq. Ny lien produit dia tadiavina ao amin'ny `product_url` sy ny catalogue.

## G. Handover admin 15 minitra

- Rehefa misafidy **Hiresaka amin'ny admin** ny client dia miato ny bot.
- Ao amin'ny dashboard, ao amin'ny **Resaka mila admin humain**, afaka mamaly amin'ny bokotra Mamaly ny admin.
- Isaky ny mandefa valiny ny admin dia averina manomboka ny timer 15 minitra.
- Raha tsy misy activité admin mandritra ny 15 minitra dia miverina ho azy amin'ny bot ny resaka, na dia mbola mandefa hafatra aza ny client.
- Afaka averin'ny admin amin'ny bot amin'ny bokotra koa ny conversation.

## H. Fitsapana amin'ny Messenger (quantity sy confirmation)

1. Sokafy ny Facebook Page amin'ny kaonty afaka miresaka amin'ny Page, dia tsindrio **Get Started** na **Catalogue**.
2. Misafidiana produit iray. Raha misy variantes dia fidio ny couleur/taille/pointure aseho. Safidy tena misy stock ihany no hiseho.
3. Rehefa tonga amin'ny quantité dia tokony hiseho ny bokotra **+ 1**, **− 1** (raha azo ampiasaina), **Hamarino**, ary **Hanafoana**. Tsy ampidirina ao anaty panier ny entana raha tsy tsindriana ny **Hamarino**.
4. Tsindrio **+ 1** imbetsaka: miakatra tsikelikely ny quantité, fa tsy mihoatra ny stock mbola azo ampiana. Tsindrio **− 1** raha te hampihena.
5. Raha stock 1 sisa no misy, tokony hiseho ny quantité 1 sy ny bokotra **Hamarino** / **Hanafoana**. Tsy tokony hangataka isa mihoatra ny 1 izy.
6. Raha manoratra isa amin'ny clavier ny client (oh: `2`), havaozina araka io isa io ny safidy raha mbola ao anatin'ny stock azo ampiana.
7. Tsindrio **Hamarino**: vao amin'izay ampidirina ao anaty panier ilay produit/variante sy quantité. Tokony hiseho ny bokotra **Hijery panier**, **Hanohy hividy**, ary **Commander**.
8. Tsindrio **Hanafoana**: tsy tokony hampiditra entana ao anaty panier; miverina amin'ny Catalogue/Panier/Menu.
9. Andramo indray ilay variante efa ao anaty panier. Tokony ho kajiana ny stock efa voatahiry ao anaty panier, ka ny ambiny ihany no azo ampiana.
10. Produit legacy tsy misy variante: tokony hiasa amin'ny `products.stock` tsotra ihany.
11. Mamoròna commande: tokony ho voatahiry ao amin'ny order item ny couleur/taille/pointure. Alohan'ny admin confirmation dia tsy mihena ny stock; rehefa voamarina ho paid dia mihena ny stock an'ilay variante marina ihany.
12. Andramo ny Persistent Menu sy ny postback rehetra, ary ny handover admin.

**Raha tsy miseho ny bokotra ao amin'ny Messenger:** jereo ao amin'ny Render Logs raha misy `Meta send failed`; jereo koa fa `messages` sy `messaging_postbacks` no subscribed ao amin'ny Meta Webhooks, ary ilay Page Access Token no an'ny Page ampiasaina. Ny quick replies dia miseho eo ambanin'ny hafatra farany nalefan'ny bot; rehefa mandefa hafatra vaovao ny client dia mety ho levona ireo chips taloha, ka tokony handefa safidy vaovao ny bot rehefa mamaly.

## I. Fiarovana sy fetra
- Tsy tafiditra ao amin'ny ZIP ny `.env`, API keys, tokens, database password na `node_modules`.
- Tsy misy automatique payment confirmation. Ny SMS dia porofo hojerena fotsiny; zahao amin'ny kaonty officiel an'ny opérateur ny transaction.
- Ny affiche Cloudinary dia mbola voafafa ho azy rehefa afaka 30 andro; ny sary produit raikitra tsy voafafa amin'izany cleanup izany.
- Ny Render Free dia mety hatory rehefa tsy ampiasaina; mety hisy fotoana fiandrasana amin'ny hafatra voalohany.


## Fanampiny: AI Image, import Page ary publicité automatique

- `GEMINI_IMAGE_MODEL=gemini-nano-banana-2.1` no model génération image default. Mila `GEMINI_API_KEY` manana fidirana amin'ny image generation; mety hisy sarany. Groq no manoratra ny description/copy aloha, Gemini no fallback. Groq vision no mamaky sary publication aloha, Gemini vision no fallback.
- Ao amin'ny dashboard: **Maka ireo publication Page** dia maka ny 50 post farany amin'ny Page. Mila Meta permissions `pages_read_engagement` sy `pages_read_user_content`. Ny AI dia manangona anarana/description/prix raha hita mazava. Ny post dia miditra ao amin'ny queue; afaka mamorona produit draft amin'ny stock 0 ny admin, avy eo manamarina prix, stock, couleur, taille ary pointure. Tsy amidy raha stock 0.
- **IA Description** manatsara description; aseho amin'ny admin aloha ary tsy voatahiry raha tsy ekeny.
- **Publication automatique Page**: amboary ora isan'andro isaky ny produit. Mamorona texte sy affiche Gemini vaovao isan'andro ary mamoaka ao amin'ny Facebook Page. Rehefa stock 0 dia désactive ny planning. `APP_TIMEZONE=Indian/Antananarivo`. Raha Render Free matory ny service, tsy azo antoka ny fandefasana amin'ny ora voatondro; mila service mandeha foana na cron externe.
- **Facebook Groups**: tsy misy intsony ny Groups API ofisialin'i Meta (nesorina tamin'ny 22 Aprily 2024). Noho izany tsy manao auto-post amin'ny groupe ilay app; mitahiry texte/sary sy rohy groupe hozaraina manuel izy. Aza mampiasa browser automation na cookies/session scraping satria mety handika ny fitsipiky ny Meta sy hampidi-doza ny kaonty.
- Fiteny: amin’ny fidirana voalohany dia misafidy Malagasy / Français / English ny client. Tehirizina ao amin’ny customers.preferred_language; ny AI dia mamaly amin’ny fiteny ampiasain’ny client amin’ny hafatra farany.
- Client: omena code automatique `CL-0000001` ny mpanjifa voalohany sy ny manaraka. Tehirizina ny anarana feno, téléphone ary adresse de livraison. Amin’ny checkout dia angonina ny anarana sy téléphone raha mbola tsy misy; ny adresse exacte angonina amin’ny livraison.
- Variantes: ao amin’ny Messenger dia aseho ny options sy stock isaky ny combinaison (Couleur/Taille/Pointure) mbola misy. Quantity: manoratra isa ny client; avy eo misy Ajouter au panier / Hanova quantité / Annuler. Rehefa manampy dia aseho avy hatrany ny panier.

### Migration vaovao

Ataovy backup aloha, ary ampiharo indray mandeha ihany ny `migration_ai_auto_ads_import.sql`. Tsy mila averina ny migration efa nampiharina taloha.


## Fanamboarana sy fanavaozana 03-12-2026

- Rehefa manomboka ny serveur dia manao fanamarinana/additive migration ho an'ny colonnes client, variantes, panier, commandes, conversations, import Facebook, programmation publicité ary historique affiche. Tsy mamafa produits na commandes izany.
- Ny Gemini Image request dia mandefa sary source JPEG ary mangataka valiny `image/jpeg` satria io no format eken'ilay endpoint amin'ity configuration ity.
- Ny import Page dia mamaky ny `published_posts` ary mamerina ny antsipirian'ny Meta error (code/subcode) raha tsy ampy token na permissions. Mila Page Access Token sy permissions Meta mifanaraka amin'ny Page-nao izany; tsy afaka mandresy permission denial ny code.
- Ao amin'ny menu Messenger dia misy foana ny safidy Fiteny/Langue sy rohy WhatsApp: https://wa.me/261344675687 (034 46 756 87). Tsindrio indray mandeha ny bokotra “Apetraho ny menu Messenger” ao amin'ny dashboard aorian'ny deploy.
- Ny dashboard dia mampiseho hafatra mazava raha mamerina HTML fa tsy JSON ny serveur. Ny endpoint `/api/orders` dia mitantana ny tsy fisian'ny `client_code` fa tsy tokony hampijanona ny processus.
- Ny fanamboarana variantes dia mampiseho ihany koa ireo variantes stock 0 ao amin'ny admin mba hahafahana manitsy azy; ny bot kosa mbola tsy manolotra safidy tsy misy stock amin'ny client.

### Zava-dehibe
Ny import Facebook dia mbola miankina amin'ny Page Access Token, `META_PAGE_ID`, App Review/permissions ary ny fidirana amin'ny Page. Ny generation affiche dia miankina amin'ny Gemini Image API/model access sy Cloudinary. Tsy azo hamarinina tanteraka ireo antontan'isa ivelany raha tsy alefa amin'ny Render miaraka amin'ny credentials-nao. Aza mampiditra `.env`, token na password ao amin'ny ZIP/GitHub.


## Réponse automatique aux commentaires Facebook (nouveau)

Ny code dia mahazaka commentaires amin'ny Facebook Page amin'ny alalan'ny webhook `feed`:
- AI no mamorona valiny fohy mifanaraka amin'ny commentaire sy ny catalogue.
- Raha mangataka `MP`, `inbox`, `message privé` na `parler en privé` ilay olona, dia manandrana mandefa private reply amin'ilay commentaire.
- Raha fanontaniana tsotra dia mamaly public comment.
- Raha spam na tsy azo valiana amin'ny angona marina dia manao `skip`.
- Voatahiry ao amin'ny `page_comment_auto_replies` ny comment ID mba tsy hamaly indroa.

**Tsy mandeha avy hatrany**: avelao `AUTO_COMMENT_REPLY_ENABLED=false` aloha mandra-pahavitan'ny configuration Meta. Rehefa vonona dia apetraho ao amin'ny Render Environment:
`AUTO_COMMENT_REPLY_ENABLED=true`

Azo ovaina ao amin'ny `AUTO_COMMENT_INSTRUCTIONS` ny fomba famaliana. Ohatra: "Valio amin'ny teny Malagasy, fohy, sariaka; raha mangataka prix dia lazao ny prix affiché ao amin'ny catalogue; raha mangataka MP dia private reply."

Ao amin'ny Meta Developers:
1. Ao amin'ny Webhooks, fidio ny object **Page** ary ampio ny field **feed** (ary tazomy ny `messages` sy `messaging_postbacks`).
2. Ataovy azo antoka fa manana ireo permissions ilaina ny app/Page access token: `pages_read_engagement`, `pages_manage_engagement`, `pages_messaging`; ary `pages_manage_metadata` raha ilaina amin'ny subscription Page.
3. Ataovy azo antoka fa subscribed amin'ilay Page ny app amin'ny field `feed` sy Messenger fields.
4. Andramo commentaire vaovao amin'ny Page rehefa voamarina ny webhook sy ny permissions.

Fanamarihana: Meta no mamaritra ny fahafahan'ny Page mandefa private reply amin'ny commentaire sy ny fepetra/fe-potoana. Raha tsy eken'ny Meta ny private reply dia ho hita ao amin'ny Render Logs ny `PAGE COMMENT AUTO REPLY ERROR`. Tsy manao auto reply amin'ny commentaire taloha ny bot, ary tsy mamaly ny commentaire nosoratan'ny Page tenany.

## Fanovana hafatra paiement

Rehefa voaforona ny commande dia asehon'ny bot amin'ny hafatra fohy ny laharana MVola sy ny anaran'ny tompony avy amin'ny `services/payment/payment-account.js`, miaraka amin'ny totaly tokony haloa. Asaina mandefa capture na référence eto amin'ny Messenger ny client. Mbola miandry fanamarinana ny commande mandra-pahamarina ny transaction; tsy porofo ampy hanamarina paiement ho azy ny capture fotsiny.


## Paiement MVola: OCR sy confirmation automatique

Ity fanavaozana ity dia mamaky OCR ny capture paiement, fa **tsy manamarina paiement amin'ny capture irery**. Ny fanamafisana automatique dia avy amin'ny SMS MVola tena voaray amin'ny Android SMS Forwarder.

### Dingana alohan'ny deployment

1. Manaova backup ny database.
2. Alefaso indray mandeha ao amin'ny TiDB/MySQL ny `migration_mvola_ocr_auto.sql`.
3. Ataovy mitovy ny `SMS_WEBHOOK_SECRET` ao amin'ny Render sy Android SMS Forwarder. Alefaso ny HMAC-SHA256 signature amin'ny header `X-Signature`.
4. Raha tianao handray notification Messenger ny admin dia apetraho ao amin'ny Render ny `ADMIN_MESSENGER_PSID`.
5. Ataovy azo antoka fa misy `GROQ_API_KEY` miaraka amin'ny vision model na `GEMINI_API_KEY` ho OCR fallback.

### Fomba fiasany

- Rehefa vita ny recap, ny bot dia mamorona commande ary mangataka paiement aloha; mbola tsy angatahina ny livraison/retrait.
- Ny capture dia vakian'ny **Gemini Vision aloha** (Groq Vision no secours) ary tehirizina ho porofo fanampiny. Raha tsy mahavita OCR ny Gemini dia mbola tehirizina ilay capture mba hojerena manuel. Tsy porofo ampy hanamarihana commande ho paid izy.
- Raha misy référence nalefan'ny client na novakian'ny OCR, dia ampifandraisina voalohany amin'ny référence mitovy tanteraka ao amin'ny SMS MVola tena voaray sy ny montant exact an'ilay commande. Tsy voatery hitovy amin'ny numéro client ny numéro mpandoa raha référence tokana sy montant no mifanaraka; raha tsy misy référence azo vakiana kosa dia mila montant + numéro mpandefa mifanaraka ary commande tokana ihany.
- Raha tsy ampy na mifangaro ny angona dia mijanona ho miandry izy. Afaka misafidy **Admin: vérifier** ny client mba handefa ny resaka amin'ny admin. Ao amin'ny Dashboard, ao amin'ny lisitry ny SMS, misy bokotra **Confirmer manuellement**; ampiasao ihany rehefa voamarinao ao amin'ny compte MVola fa tena tafiditra ilay vola. Tsy maintsy mitovy amin'ny totalin'ny commande ny montant SMS.
- Rehefa voamarina ny paiement dia manontany Livraison na Retrait ny bot. Rehefa voaray ny safidy sy adresse (raha livraison), dia mandefa ny antsipirihan'ny commande sy sarin'ny produit amin'ny admin raha voapetraka ny `ADMIN_MESSENGER_PSID`.

Fanamarihana: ny numéro ao amin'ny commande dia ampiasaina amin'ny fampitahana amin'ny numéro mpandefa MVola. Raha numéro hafa no ampiasain'ny mpividy handoavana dia tsy hisy auto-confirm; mila fanamarinana admin izany.


## Fanavaozana: porofo paiement tokana sy Dashboard automatique

- Isaky ny commande dia **porofo iray ihany** no raisina: capture MVola na référence transaction.
- Ny référence dia tehirizina ho unique; tsy azo ampiasaina amin'ny commande hafa intsony.
- Ny capture dia tehirizina miaraka amin'ny empreinte SHA-256 an'ilay image; sary mitovy dia tsy azo averina ampiasaina amin'ny commande hafa.
- Ny capture/OCR na référence nalefan'ny client dia porofo fanampiny ihany. Ny SMS MVola voaray amin'ny Android SMS Forwarder, miaraka amin'ny montant sy numéro mpandefa mifanaraka amin'ny commande ary référence tsy mbola nampiasaina, no manamarina ho azy ny paiement.
- Rehefa voamarina ny SMS dia lasa `paid` ny commande; ny Admin Dashboard dia manavao ho azy isaky ny 20 segondra ary mampiseho ny porofo, référence SMS ary statut.
- Avy hatrany dia mandefa quick replies **Livraison** / **Récupération (Pickup)** ny bot. Rehefa voaray ny safidy sy ny adresse (raha livraison), vao mandefa notification feno any amin'ny admin.
- Apetraho ao amin'ny Render ny `ADMIN_MESSENGER_PSID` raha tianao halefa amin'ny Messenger an'ny admin ny notification. Mila `PAGE_ACCESS_TOKEN` manan-kery koa izany.

### Migration

Raha mbola tsy nampandeha ny migration teo aloha ianao dia alefaso indray mandeha aloha ny `migration_mvola_ocr_auto.sql`. Avy eo alefaso indray mandeha ny `migration_payment_proof_single_use.sql`. Raha efa nampandeha `migration_mvola_ocr_auto.sql` taloha ianao dia ilay `migration_payment_proof_single_use.sql` ihany no alefaso. Aza averina ny migration efa nampiharina. Raha efa misy porofo taloha miverimberina ao amin'ny `payment_evidence`, diovy/ampifandraiso amin'ny admin aloha ireo doublons satria ny index UNIQUE vaovao dia mitaky porofo tokana isaky ny commande, référence ary image.

Alohan'ny migration faharoa dia azonao jerena ny doublons amin'ireto requêtes ireto:

```sql
SELECT order_code, COUNT(*) AS n FROM payment_evidence WHERE order_code IS NOT NULL GROUP BY order_code HAVING COUNT(*) > 1;
SELECT extracted_reference, COUNT(*) AS n FROM payment_evidence WHERE extracted_reference IS NOT NULL GROUP BY extracted_reference HAVING COUNT(*) > 1;
```

Raha misy valiny ireo dia aza mamafa azy ho azy: jereo aloha hoe iza no porofo marina sy efa nampiasaina.


### Fanamboarana MVola matching (fanampiny)

- Ny référence client/OCR dia ampitahaina mivantana amin'ny référence avy amin'ny SMS MVola. Raha mitovy tanteraka sy mitovy ny montant dia io no lalana automatique voalohany; tsy voasakana intsony noho ny numéro mpandoa tsy mitovy amin'ny numéro client.
- Raha tsy misy référence voavaky amin'ny capture dia ampiasaina ny montant + numéro mpandefa, ary tsy maintsy commande iray ihany no mety.
- Ny SMS iray dia ampiasaina indray mandeha ihany. Ny statut `auto_paid` dia ho an'ny matching automatique; `linked` kosa ho an'ny fanamarinana manuel nataon'ny admin.
- Ny bokotra `Admin: vérifier` ao Messenger dia mametraka handover ary mampandre ny `ADMIN_MESSENGER_PSID` raha voapetraka. Hita ao amin'ny dashboard koa ilay conversation.
- Ao amin'ny SMS de paiement, ny bokotra `Confirmer manuellement` dia mangataka code commande. Tsy maintsy manamarina mivantana ao amin'ny MVola ny admin alohan'ny hanindriana azy; ny API dia manamarina fa mitovy ny montant ary mbola pending ilay commande.
- Environment variable vaovao azo ampiasaina: `GEMINI_OCR_MODEL` (raha tsy apetraka dia mampiasa `GEMINI_MODEL`, na default model).
