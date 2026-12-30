# TACHE-CODEX-E2 · Une visite complète, du téléphone jusqu'au texte

`eigenvertex`, puis `eigen-recorder`, puis une retouche dans `pytune-tuner` · 30 décembre 2026 · rédigée par Claude, pour Codex

Un pro enregistre une visite d'une heure. Le réseau va et vient. À la fin, tout ce qui a été dit doit se retrouver sur le serveur, et être transcrit. E1 a réglé l'envoi. Il reste deux trous : le serveur ne lit que le premier bloc d'un enregistrement iPhone, et le direct perd la suite après une coupure.

**La règle d'E1 tient toujours : « Envoyée » veut dire que tout l'audio est arrivé. Elle s'applique maintenant aussi au direct.**

## Règles

- Lire `docs/REVUE-E1.md`, et le `AGENTS.md` d'`eigenvertex` et de Pocket.
- Dépôts autorisés, chacun sur `main` : `~/Documents/eigenvertex` (étape 1), `~/Documents/eigen-recorder` (étapes 2 à 6 et 8), `~/Documents/pytune-tuner` (étape 7).
- Un commit par étape. `git add <fichiers>`, jamais `git add -A`. Ne pas toucher aux captures non suivies de `app-store-assets/`, ni à `docs/dsp/*`, `docs/PLAN.md` et `docs/visite/REVUE-P7.md` de Pocket.
- **Aucun push, aucun déploiement**, même si l'`AGENTS.md` d'`eigenvertex` prévoit un push. Aucune migration, aucune écriture distante, aucun appel réel à Mistral ou à un LLM.
- Aucun changement de version, aucune dépendance nouvelle.
- Textes nouveaux en français et en anglais.
- Un écart ou un doute se note dans le rapport.

| Dépôt | Contrôles après chaque étape |
|---|---|
| `eigenvertex` | tests ciblés et Ruff |
| `eigen-recorder` | `npm run check` (0 erreur, 20 avertissements au plus), `npm test` (563 au départ, 5 ignorés), `npm run build` ; compilation iOS aux étapes 3 et 8 |
| `pytune-tuner` | `npm run check` (0 et 0), `npm test` (161 au départ), `npm run build` |

## Ce qui se passe aujourd'hui

**A. Le serveur ne lit que le premier bloc (reproduit).** L'iPhone envoie des blocs de 5 secondes. Chacun est un fichier M4A **complet**. `assemble_recording_device_audio()` les colle octet par octet : un lecteur s'arrête alors au premier. Trois blocs de 5 secondes passés dans cette fonction donnent 5 secondes d'audio au lieu de 15. La montre a déjà la solution : `merge_segments()` rend les 15 secondes, et 720 blocs passent en 19 secondes sur un Mac.

**B. Chaque bloc reçu relance une transcription de tout l'appareil (lu).** `upload_audio_chunk_endpoint` appelle `process_audio_chunk_transcription`. Tant que A existe, c'est limité au premier bloc. **Corriger A sans B ferait transcrire environ 360 heures d'audio pour une visite d'une heure.** Les deux vont ensemble.

**C. Le direct abandonne après une coupure (reproduit).** Trois essais en une dizaine de secondes, puis plus rien, même si le réseau revient. 30 secondes en ligne, 10 minutes de coupure, 1 minute en ligne : le serveur a 30 secondes, l'écran dit « Envoyé ». De son côté, le serveur attend 45 secondes (`REALTIME_WEBSOCKET_RESUME_GRACE_SECONDS`), puis clôt la session avec ce qu'il a, pendant que le téléphone enregistre encore.

**D. Une longue prise iPhone ne vit qu'en mémoire (lu).** `EigenAudioPlugin.swift` garde chaque bloc en base64 dans `savedChunks` et rend le tout à l'arrêt, en une seule réponse. Si l'app est tuée avant, rien n'est dans la base. Les fichiers restent pourtant dans `Documents/EigenChunks/<session>`, et n'en sont jamais effacés, même quand la session est supprimée.

## Étape 1 · Serveur : lire tous les blocs, une seule fois

Dans `eigenvertex`, `knowledge_session_transcription_service.py` et la route `/audio-chunks`.

1. **Assemblage.** Regrouper les blocs par fichier : un bloc qui commence par un en-tête de conteneur (`ftyp` aux octets 4 à 7 pour MP4, `1A 45 DF A3` pour WebM) ouvre un nouveau fichier, les suivants sans en-tête le prolongent.
   - Un seul groupe : coller les octets, comme aujourd'hui.
   - Plusieurs groupes : coller à l'intérieur de chaque groupe, puis fusionner les groupes avec la méthode de `merge_segments()`. La partager, ne pas la recopier.
   - Une fusion qui échoue est une erreur visible. Ne jamais revenir en silence au collage.
2. Tous les usages d'`assemble_recording_device_audio` en profitent : transcription, fichier à écouter, route de lecture. Le type et l'extension suivent le résultat réel.
3. **Transcription.** Tant que la session n'est pas terminée, stocker **sans** transcrire dans deux cas : le bloc commence par `ftyp` (iPhone), ou la session porte `sync_surface: "offline_flush"` dans ses métadonnées (l'app l'écrit déjà pour tout envoi différé). L'arrêt fait déjà la transcription finale. Les autres flux (web en cours de prise, Companion) gardent leur transcription au fil de l'eau.
4. **Blocs arrivés après la fin.** Une seule transcription, 60 secondes après le dernier bloc reçu, puis le résumé refait. Un compte rendu corrigé ou validé par une personne n'est jamais écrasé. Dire dans le rapport ce qui se passe si le serveur redémarre pendant ces 60 secondes.
5. La version 1.3 de l'app, déjà chez Apple, doit en profiter sans changement : les règles se lisent dans les octets et dans une métadonnée déjà envoyée, pas dans un nouveau champ.

Tests, avec de vrais petits fichiers fabriqués par ffmpeg : trois M4A complets donnent la durée totale ; un flux WebM coupé en morceaux reste identique à aujourd'hui ; deux flux séparés par une pause sont fusionnés ; un seul bloc ; 20 blocs reçus avant l'arrêt ne donnent **qu'un** appel de transcription, pour l'iPhone comme pour un envoi différé en morceaux ; blocs tardifs, un seul appel ; fusion en échec.

Commit : `fix(sessions): assembler tous les blocs audio et ne transcrire qu'une fois`

## Étape 2 · Une visite s'enregistre sur le téléphone, puis part toute seule

Concerne toute nouvelle session `external_visit` ou `field_visit`. **Pas** les sessions planifiées dans Studio, qui ont déjà un identifiant serveur, ni les autres types.

1. Même en ligne et connecté, ne pas créer la session serveur au départ, ne pas ouvrir le direct. C'est le chemin hors ligne, déjà éprouvé par E1. Il évite aussi l'annulation du serveur après 60 minutes sans audio.
2. Blocs de 30 secondes au lieu de 5, pour ces visites seulement.
3. À l'arrêt, si l'utilisateur est connecté et n'a pas choisi « Local seulement », envoyer tout de suite. Sinon, reprises d'E1 : réseau, retour dans l'app, lancement.
4. « Local seulement » choisi par quelqu'un de connecté : l'écrire dans les métadonnées (`send_on_gesture: true`). `autoSyncPending()` ne l'envoie jamais. Le bouton reste disponible.
5. **Rien ne se perd en route.** Aujourd'hui, `offlinePayload()` oublie la position, `interaction_subtype`, `business_context`, l'intention, le projet et le corpus. Garder ces choix à la création, les envoyer plus tard. Garder aussi `recorded_started_at`, `recorded_ended_at` et `duration_ms` dans les métadonnées envoyées : la date du serveur sera celle de l'envoi.
6. Première création d'une session différée, visite ou non : contenu figé et enregistré avant l'envoi, en-tête `Idempotency-Key` stable (`<local_session_id>:create`). Même mécanisme que le remplacement d'E1, pas une copie.
7. **Écran.** Pour une visite, le choix devient « Sur le téléphone, puis envoi » et « Local seulement ». Pas d'indicateur de direct, pas de « frames streamed ». Les photos attendent la session, comme hors ligne aujourd'hui.

Tests : visite en ligne, aucun appel serveur avant l'arrêt, puis création, blocs, arrêt ; même chose hors ligne puis réseau ; « Local seulement » ; contenu complet envoyé ; réponse de création perdue ; photo prise pendant la visite ; session planifiée et note vocale inchangées ; « Ce qui s'est dit » retrouve la visite avant et après l'envoi.

Commit : `feat(recorder): enregistrer une visite sur le téléphone puis l'envoyer`

## Étape 3 · iPhone : garder chaque bloc dès qu'il est fini

1. **Swift.** Ne plus garder l'audio en mémoire. À chaque bloc fini, l'écrire sur le disque avec une petite liste à côté (`index`, `startMs`, `endMs`, type, taille, stéréo), puis envoyer un événement **sans audio**. Ajouter une méthode qui rend cette liste pour une session, une qui lit un bloc, une qui efface le dossier d'une session.
2. **App.** À chaque événement, lire le bloc, l'écrire dans la base. À l'arrêt, reprendre la liste du disque et n'ajouter que ce qui manque, un bloc à la fois. Écran verrouillé, l'app peut dormir : l'arrêt doit rattraper tous les blocs.
3. **Au lancement**, avant la réparation d'E1 : pour chaque session interrompue, ajouter de la même façon les blocs présents sur le disque et absents de la base. Jamais une prise en cours. Un fichier illisible est ignoré et signalé, il n'arrête pas les autres.
4. Un bloc n'est ajouté qu'une fois, même si l'événement, l'arrêt et le lancement se croisent : unicité par session et `chunk_index`.
5. Effacer le dossier quand la session est supprimée. Ne rien effacer d'autre.
6. `mergeChunks` reprend tous les `.m4a` du dossier, donc aussi son propre `_merged.m4a` au deuxième partage. L'exclure.

Tests : événement, puis arrêt ; événements jamais reçus, arrêt seul ; app fermée au milieu, puis lancement ; événement et arrêt en même temps ; fichier illisible ; suppression ; deux partages de suite de même durée. Vérifier aussi pause, appel entrant et reprise.

Commit : `fix(native): garder chaque bloc audio dès qu'il est fini`

## Étape 4 · Le direct ne ment plus

Pour les autres sessions, qui gardent le direct.

1. Après une coupure, réessayer pendant 40 secondes au lieu de trois fois. Le serveur n'attend pas plus de 45 secondes.
2. `commitAndClose()` dit si **tout** est arrivé : connexion ouverte à la fin, rien en attente, rien de jeté, tout confirmé par `frame_ack`. Au moindre doute, c'est incomplet.
3. Direct incomplet : arrêter la session serveur comme aujourd'hui, mais **ne pas** la marquer `synced`. La garder en `stopped_local`, avec `replacement_required: true` et la nouvelle raison `stream_incomplete`. `_applySynced()` la refuse aussi.
4. **Copie du direct.** La garder au fil de l'eau : un bloc `backup_only` à chaque `ondataavailable`, avec un index et des temps qui se suivent, y compris après une pause. Aujourd'hui elle reste en mémoire jusqu'à l'arrêt, et deux enregistreurs successifs sont collés dans un seul fichier. Une app fermée en plein direct est réparée au lancement en `stream_incomplete`.
5. **Envoi sur un geste.** Quand le bouton crée une nouvelle session, les blocs `backup_only` deviennent à envoyer. Cela corrige aussi le défaut vu dans la revue : une session annulée ou fermée par quelqu'un pendant un direct donnait une nouvelle session vide, marquée « Envoyée ». Une nouvelle session sans aucun bloc envoyé ne peut jamais devenir `synced`.
6. Message : « Le direct a été coupé. Le serveur n'a reçu qu'une partie. Tout l'audio est sur ce téléphone. Envoyer créera une nouvelle session. »
7. Sessions déjà marquées `synced` avec `server_partial: true` : les remettre une fois au lancement en `stream_incomplete`. Rien ne part tout seul.
8. Retirer l'appel à `audioRecovery()` avant l'arrêt : le serveur le refuse toujours à ce moment-là.

Tests, avec le vrai `LiveStreamClient` et un faux WebSocket : coupure de 20 secondes, tout arrive ; coupures de 1 et 10 minutes, puis réseau revenu, jamais « Envoyée », puis geste et copie complète envoyée ; confirmation manquante ; pause au milieu ; app fermée ; session annulée par quelqu'un ; direct sans incident inchangé.

Commit : `fix(stream): dire quand le direct est incomplet et envoyer la copie`

## Étape 5 · Un bloc perdu ne bloque plus les autres

1. `audio_write_failed` ou `audio_missing` : toujours aucun envoi automatique. Sur iPhone, essayer d'abord de reprendre le bloc sur le disque (étape 3). S'il revient, retirer l'avertissement et reprendre normalement.
2. Sinon, bouton « Envoyer l'audio restant ». Il envoie ce qui existe, puis arrête la session.
3. À la fin, l'écran et la liste disent « Envoyée, audio incomplet », jamais « Envoyée » seule. Garder l'information dans les métadonnées, sur le téléphone et dans celles envoyées au serveur quand la session est créée à ce moment-là.
4. Téléphone plein : si la fiche elle-même ne peut pas être écrite, l'écran de fin s'affiche quand même, avec un message clair. Réessayer l'écriture au retour dans l'app. Aujourd'hui l'écran reste sur l'arrêt en cours.

Tests : un cas par ligne, relu depuis le stockage.

Commit : `fix(recorder): envoyer l'audio restant quand un bloc est perdu`

## Étape 6 · Rejouer les acquis

Ajouter un test de bout en bout du magasin pour chacun de ces parcours, sans imiter les fonctions du magasin : visite en ligne, visite hors ligne, note vocale en direct, note vocale coupée, session planifiée. Chaque test vérifie l'ordre des appels au serveur et l'état relu après redémarrage. Supprimer les tests d'E1 devenus doublons.

Commit : `test(recorder): couvrir les cinq parcours d'enregistrement`

## Étape 7 · Pocket : écarter les adresses

Dans `safeLabel()` de `src/lib/local/visits.ts`, une adresse au milieu du texte passe depuis E1.

- Écarter : « Zoé, 12 place du Marché », « Dupont 8 chemin des Vignes », « Ali 3 allée des Pins », « Zoé 5 bis quai Nord », « Ali porte 12B ».
- Laisser passer tous les noms de l'étape 5 d'E1, et « Studio 104 », « Salle Pleyel », « Théâtre de la Place ».
- La règle vise un numéro **suivi** d'un mot de voie : place, chemin, allée, quai, cours, route, square, passage, villa, avec « bis » ou « ter » possible, et « porte » suivi d'un numéro.

Commit : `fix(pocket): écarter les adresses du titre de la visite`

## Étape 8 · Essais et rapport

Sur simulateur iPhone, avec un serveur factice local. Aucune vraie donnée, aucun vrai compte.

1. Visite de plus de 90 secondes, en ligne : rien ne part avant l'arrêt, puis tout part. Les blocs reçus, passés dans la fonction d'assemblage de l'étape 1, rendent la durée enregistrée à une seconde près.
2. Visite, app fermée de force au bout de 70 secondes, réouverture : au moins les deux premiers blocs sont là et partent.
3. Note vocale en direct, coupure d'une minute : jamais « Envoyée », puis copie complète envoyée sur un geste.
4. Installation par-dessus `53326d5` : les anciennes sessions s'ouvrent et se lisent toujours.

Si le micro du simulateur ne peut pas servir, alimenter le pont natif comme pour E1 et le dire.

Rapport : `docs/RAPPORT-CODEX-E2.md`, une page. Commits, contrôles, essais, écarts, ce qui n'a pas pu être vérifié. Pour l'étape 1, donner le nombre d'appels de transcription pour une visite d'une heure, avant et après.

Commit : `docs(recorder): rapport de la visite complète`

## Hors de cette tâche

- **Refaire les anciennes transcriptions.** Les blocs déjà reçus sont toujours stockés : elles pourront être refaites après le déploiement, sur décision de Gabriel.
- Compléter un direct coupé **dans la même session**, au lieu d'en créer une nouvelle.
- Afficher la vraie date de la visite dans Studio à partir de `recorded_started_at`.
- L'essai réel : Gabriel, avec un compte, sur iPhone.

## Ordre de sortie

1. Serveur déployé par Gabriel. L'app 1.3 en profite déjà.
2. Eigen Pocket sur TestFlight, une vraie visite d'au moins 20 minutes avec coupure. Comparer la durée de l'audio et la fin du texte sur le serveur.
3. App Store, puis PyTune Pocket avec le bouton de visite.
