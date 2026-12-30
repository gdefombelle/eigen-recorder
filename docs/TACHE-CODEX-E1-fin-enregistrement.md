# TACHE-CODEX-E1 · Ne plus perdre la fin d'un enregistrement

`eigen-recorder`, puis une retouche dans `pytune-tuner` · 30 décembre 2026 · rédigée par Claude, pour Codex

Un pro enregistre une visite dans une cave, sans réseau. Quand le réseau revient, l'enregistrement doit partir, complet, avec sa bonne durée. Aujourd'hui, ce n'est pas garanti. Ces défauts sont plus anciens que P7, mais ils bloquent sa diffusion.

**La règle à tenir partout : Eigen n'affiche « Envoyée » que si tout l'audio est arrivé au serveur. Tant qu'il en manque, l'audio reste sur le téléphone et l'écran le dit.**

## Règles

- Dépôts autorisés : `~/Documents/eigen-recorder` (étapes 1 à 4 et 6) et `~/Documents/pytune-tuner` (étape 5 seulement), chacun sur `main`. Lire `AGENTS.md` de Pocket. `~/Documents/eigenvertex` se lit, ne se modifie pas.
- Un commit par étape. `git add <fichiers>`, jamais `git add -A`. Ne pas toucher aux captures non suivies de `app-store-assets/`, ni à `docs/dsp/*`, `docs/PLAN.md` et `docs/visite/REVUE-P7.md` de Pocket.
- Aucun push, aucun déploiement, aucun changement de version, aucune dépendance nouvelle.
- Ne rien changer à l'enregistrement en direct (WebSocket, blocs `backup_only`), sauf si une étape le demande.
- Textes nouveaux en français et en anglais.
- Un écart ou un doute se note dans le rapport.

| Dépôt | `npm run check` | `npm test` | `npm run build` |
|---|---|---|---|
| `eigen-recorder` | 0 erreur, pas plus de 20 avertissements | tout passe (522 au départ, 5 ignorés) | passe |
| `pytune-tuner` | 0 erreur, 0 avertissement | tout passe (160 au départ) | passe |

## Ce qui se passe aujourd'hui

Tout est dans `src/lib/recorder/recorderStore.ts`.

**A. La fiche terminée est écrasée (reproduit).** `NativeAudioRecorder.stop()` remet tous les blocs à `handleChunk` sans attendre leur écriture. `_finalizeStop()` enregistre la session terminée. Puis chaque bloc réenregistre la session d'avant l'arrêt. Écritures observées : `stopped_local:12800`, puis trois fois `recording_offline:0`. La durée, l'heure de fin et `backend_stop_pending` sont perdus.

**B. L'audio ne part jamais (reproduit).** Session créée en ligne, réseau perdu avant de démarrer. Au retour du réseau, rien n'est envoyé, et `isSessionSyncable()` refuse aussi l'envoi manuel.

**C. Corriger A sans B serait pire (reproduit).** `_retryPendingStops()` arrête alors la session sur le serveur et la marque `synced`, sans avoir envoyé un seul bloc.

**D. Même mensonge possible en ligne (lu dans le code).** `_flushUploads()` ignore les échecs. Si un bloc ne part pas, `_finalizeStop()` arrête quand même la session et la marque `synced`. `_reconcileSessions()` fait de même sans regarder les blocs. `mockUpload()` marque `uploaded` un bloc dont l'audio est introuvable.

**E. Le serveur n'attend pas (lu dans le code d'`eigenvertex`).** Une session en cours restée **60 minutes** sans audio est annulée (`knowledge_session_watchdog_service.py`, `cancel_reason = no_activity_timeout`), et certaines sont ensuite supprimées après 24 heures. L'appareil est créé `connected`, ce qui ne compte pas comme une capture en cours. Ensuite, `/audio-chunks` répond 409 `session_cancelled`, ou 404. Une visite d'une heure sans réseau tombe exactement dans ce cas.

À savoir aussi : le serveur accepte encore des blocs pour une session `completed`, et renvoyer un bloc déjà reçu ne le duplique pas (même `local_session_id` et même `chunk_index`).

## Étape 1 · Une fiche terminée reste terminée

1. À l'arrêt, attendre que tous les blocs soient écrits avant `_finalizeStop()`, en natif et en web (le dernier bloc web a la même faiblesse). Partir ensuite de la session à jour, pas de la copie prise au début de `stopRecording()`.
2. Un bloc qui arrive en retard ne peut plus remettre en arrière l'état, la durée, l'heure de fin ou les métadonnées de sa session. Il ne peut pas non plus toucher à une autre session ouverte entre-temps.
3. Si un bloc ne peut pas être écrit (stockage plein), l'arrêt se termine quand même, les autres blocs sont gardés, et l'écran dit qu'une partie de l'audio n'a pas pu être enregistrée. Ne pas l'ignorer en silence.

Tests, avec un `saveChunk` volontairement lent : note vocale native de trois blocs ; dernier bloc web ; bloc en retard ; écriture refusée. Vérifier ce qui est **relu depuis le stockage**, pas seulement l'état affiché.

Commit : `fix(recorder): ne plus écraser une session terminée`

## Étape 2 · Envoyer l'audio avant d'arrêter

Un seul chemin pour « envoyer ce qui manque, puis arrêter », utilisé par `_finalizeStop()`, la reprise automatique et l'envoi manuel. Pas de deuxième copie de la règle.

1. **Bloc manquant** : tout bloc de la session qui n'est ni `uploaded` ni `backup_only`. Relire les blocs dans le stockage, pas dans l'écran.
2. Envoyer les blocs manquants **un par un, dans l'ordre**. Aujourd'hui `_flushUploads()` les lance tous ensemble : une longue prise ferait des centaines d'envois à la fois.
3. S'il en reste un seul, ne pas arrêter la session sur le serveur. Garder `stopped_local` et `backend_stop_pending: true`, noter la raison, réessayer avec les délais existants, puis au retour du réseau, au retour dans l'app et au lancement.
4. S'il n'en reste aucun, arrêter la session, puis la marquer `synced`.
5. **Garde-fou** : `_applySynced()`, seul passage vers `synced` pour ces reprises, refuse tant qu'il manque un bloc. Si `_reconcileSessions()` trouve une session déjà terminée côté serveur mais incomplète ici, envoyer d'abord les blocs, puis la marquer.
6. Un bloc dont l'audio est introuvable n'est jamais marqué `uploaded`. La session reste sur le téléphone, avec la raison, sans reprise automatique sans fin.
7. **Choix « local ».** L'utilisateur peut choisir le mode local sur l'écran d'enregistrement. Ne jamais envoyer automatiquement une session qui a un `knowledge_session_id` sans `backend_stop_pending: true` : ce serait passer outre ce choix. L'envoi manuel reste possible.
8. Deux reprises en même temps n'envoient pas deux fois. Une prise en cours n'est jamais touchée.
9. L'arrêt ne doit pas bloquer l'écran pendant un long envoi : après le délai existant de 45 secondes, montrer l'écran de fin et continuer derrière.

**Écran.** `isSessionSyncable()` accepte aussi une session arrêtée qui a un identifiant serveur et des blocs manquants. Le bouton d'envoi apparaît alors dans la liste et sur l'écran de fin (`RecorderMiniK7.svelte` le cache aujourd'hui dès qu'il y a un identifiant). Ne pas afficher « frames streamed » dans ce cas. Message : « L'audio est sur ce téléphone. Il partira au retour du réseau. »

Tests : cas B de bout en bout ; deuxième bloc refusé puis accepté ; coupure au milieu, puis reprise des seuls blocs manquants ; serveur déjà `completed` ; mode local non envoyé ; audio introuvable ; enregistrement en direct inchangé.

Commit : `fix(sync): envoyer tout l'audio avant d'arrêter`

## Étape 3 · Quand le serveur a annulé la session

1. **Annulée pour inactivité, aucun bloc jamais reçu** : créer automatiquement une nouvelle session et y envoyer tout l'audio. Vérifier `status = cancelled` et `cancel_reason = no_activity_timeout` par `GET /knowledge-sessions/{id}` ; ne pas se contenter du code 409.
2. **Tous les autres refus** (annulée par quelqu'un, `session_closed`, 403, 404, bloc déjà reçu avant l'annulation) : ne rien créer automatiquement. Garder l'audio, afficher la raison, arrêter les reprises. Le bouton d'envoi crée une nouvelle session, sur ce geste seulement. Un 404 peut vouloir dire que l'app parle à un autre serveur : l'audio d'un client ne doit pas y partir tout seul.
3. La nouvelle session garde titre, type, participants, lieu, Threads et `external_visit`. Pour cela, réutiliser la création de `mockUpload()`.
4. Envoyer l'en-tête `Idempotency-Key`, stable pour ce remplacement, par exemple `<local_session_id>:replace:<ancien id>`. Le serveur lit cet en-tête, pas le champ `request_id`. Le contenu doit être identique à chaque nouvel essai.
5. Enregistrer le nouvel identifiant **avant** d'envoyer le premier bloc, et remettre tous les blocs à envoyer. Garder l'ancien identifiant dans les métadonnées.
6. **Photos et documents.** La file des pièces jointes abandonne tout quand la session est annulée (`abandonSession`). Après un remplacement, remettre en attente ceux qui n'ont jamais été envoyés.
7. Un refus `active_room_conflict` à la création (une autre session est en cours) n'est pas définitif : réessayer plus tard.

Tests : annulation par inactivité ; annulation par une personne ; 404 ; réponse de création perdue puis nouvel essai ; `active_room_conflict` ; pièces jointes ; référence de visite conservée, et « Ce qui s'est dit » retrouve toujours la session.

Commit : `fix(sync): reprendre une session annulée faute d'audio`

## Étape 4 · Réparer les enregistrements déjà touchés

Une fois au lancement, avant les reprises, sans jamais toucher à une prise en cours :

1. Session `recording_offline` ou `paused` avec des blocs : durée = plus grand `end_ms` des blocs, heure de fin = dernier `saved_at` si elle manque, état `stopped_local`.
2. Session `synced` ou `mock_synced` à durée zéro, avec tous ses blocs envoyés : corriger seulement la durée.
3. Session `synced` avec un bloc manquant : la remettre en `stopped_local`.
4. Ces sessions réparées n'ont pas `backend_stop_pending` : elles partent **sur un geste**, pas toutes seules. Celles sans identifiant serveur gardent leur comportement actuel.
5. Relancer la réparation ne change plus rien. Aucun bloc n'est modifié ni supprimé.

Tests : un cas par ligne, plus une session sans bloc et un enregistrement en direct (`backup_only`), tous deux inchangés.

Commit : `fix(recorder): retrouver la durée des anciens enregistrements`

## Étape 5 · Pocket : un filtre moins strict

Dans `src/lib/local/visits.ts` de `pytune-tuner`, `safeLabel()` écarte des lieux normaux. Le titre de la visite perd alors le nom du client.

- Doivent passer : « M. Pin », « Mme Code », « Hôtel des 4 Saisons », « École 3 Fontaines », « Conservatoire du 15e ».
- Doivent rester écartés : « 42 rue du Lac », « Zoé 01 02 03 04 05 », « Ali · digicode A32 », « code 1234 », « a@example.invalid », une adresse web.

Ajouter ces exemples aux tests.

Commit : `fix(pocket): garder le nom du client dans le titre`

## Étape 6 · Essai et rapport

Sur simulateur iPhone, avec un serveur factice local. Aucune vraie donnée, aucun vrai compte.

1. Note vocale et visite de plus de 10 secondes : arrêter, fermer l'app, rouvrir. Durée et état justes.
2. Créer en ligne, couper, enregistrer, arrêter, rétablir le réseau : tous les blocs arrivent, **puis** l'arrêt.
3. Même chose avec une session annulée pour inactivité.
4. Couper pendant l'envoi, fermer l'app, rouvrir : seuls les blocs manquants partent.
5. Installer par-dessus la version `9e74b42`, qui contient un enregistrement à durée zéro : il est réparé et l'audio se lit toujours.

Rapport : `docs/RAPPORT-CODEX-E1.md`, une page. Commits, contrôles, les cinq essais, les écarts, ce qui n'a pas pu être vérifié.

Commit : `docs(recorder): rapport de la fin d'enregistrement`

## Hors de cette tâche

- **Coût d'un long envoi côté serveur.** À chaque bloc reçu, le serveur semble transcrire de nouveau tout l'audio déjà reçu (`process_audio_chunk_transcription`). Avec des blocs de 5 secondes, une heure hors ligne fait environ 720 envois. À mesurer dans `eigenvertex`. Si l'essai montre un problème, le noter, ne pas le contourner dans l'app.
- Une session terminée sur le serveur avant l'arrivée de ses derniers blocs peut garder un résumé incomplet. La règle de l'étape 2 évite d'en créer de nouvelles.
- Position et type de visite absents des envois différés.
- L'essai sur un vrai iPhone, avec un compte : Gabriel, par TestFlight, avant l'App Store.
