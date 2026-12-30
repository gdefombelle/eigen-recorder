# TACHE-CODEX-E3 · Avant la première vraie visite

`eigenvertex`, `eigen-recorder`, et une retouche dans `pytune-tuner` · 30 décembre 2026 · rédigée par Claude, pour Codex

E2 est accepté (`docs/REVUE-E2.md`). Une visite arrive entière et n'est transcrite qu'une fois. Cette tâche corrige ce qui peut encore gâcher une vraie visite. Elle est courte : ne rien ajouter d'autre.

## Règles

- Dépôts autorisés, chacun sur `main` : `~/Documents/eigenvertex` (étapes 1 et 2), `~/Documents/eigen-recorder` (étapes 3, 4 et 6), `~/Documents/pytune-tuner` (étape 5). Lire leur `AGENTS.md`.
- Un commit par étape. `git add <fichiers>`, jamais `git add -A`. Ne pas toucher aux captures non suivies de `app-store-assets/`, ni à `docs/dsp/*`, `docs/PLAN.md` et `docs/visite/REVUE-P7.md` de Pocket.
- **Aucun push, aucun déploiement**, même si l'`AGENTS.md` d'`eigenvertex` prévoit un push. Aucune migration, aucune écriture distante, aucun appel réel à Mistral ou à un LLM.
- Aucun changement de version, aucune dépendance nouvelle. Textes nouveaux en français et en anglais.
- Un écart ou un doute se note dans le rapport.

| Dépôt | Contrôles après chaque étape |
|---|---|
| `eigenvertex` | tests ciblés, Ruff, et un test sur base jetable avec `scripts/test-pg-temp.sh` |
| `eigen-recorder` | `npm run check` (0 erreur, 20 avertissements au plus), `npm test` (620 au départ, 5 ignorés), `npm run build` ; compilation iOS aux étapes 3 et 6 |
| `pytune-tuner` | `npm run check` (0 et 0), `npm test` (162 au départ), `npm run build` |

## Étape 1 · Serveur : ne plus se figer pendant la transcription

**Aujourd'hui (reproduit).** `_run_knowledge_session_finalization()` est asynchrone, mais appelle directement l'assemblage, la transcription, le résumé, le classement et le compte rendu, qui ne le sont pas. Le serveur n'a qu'un processus. Avec un transcripteur simulé de 3 secondes, rien d'autre ne répond pendant 3,4 secondes.

1. Sortir tout ce travail de la boucle principale, comme `_refresh_late_audio()` le fait déjà. `finalize_realtime_sessions_for_session()` reste dans la boucle.
2. Le fil de travail ouvre sa **propre** session de base de données. Ne pas lui passer celle de la requête.
3. Un petit groupe de fils réservé à ces travaux longs, deux au plus, partagé avec les blocs tardifs. Le direct utilise déjà les fils communs : une longue visite ne doit pas les occuper.
4. **Une seule finalisation à la fois par session.** Le blocage actuel empêchait par accident deux finalisations de se croiser. Ce ne sera plus vrai. L'arrêt d'un appareil, les routes qui appellent `_end_knowledge_session()`, les reprises de la surveillance (`FINALIZATION_STALLED_AFTER`, 10 minutes) et les blocs tardifs doivent tous passer par le même verrou. Un deuxième appel attend le premier et rend son résultat.
5. Même correction pour l'appel direct à `process_audio_chunk_transcription` dans `upload_audio_chunk_endpoint`, qui est asynchrone. Il sert encore au web et au Companion. L'ordre des blocs d'un même appareil est conservé.
6. Vérifier que rien, dans ce qui change de fil, ne compte sur la boucle asynchrone (`create_task`, `get_running_loop`). Le dire dans le rapport.

Réponses et statuts des routes inchangés.

Tests, sur base jetable : pendant une transcription simulée de 3 secondes, une autre requête répond en moins de 300 ms et un direct reçoit toujours ses confirmations ; arrêt et surveillance en même temps, une seule transcription ; deux sessions finalisées ensemble ; échec, puis reprise automatique ; bloc tardif pendant une finalisation.

Commit : `fix(sessions): finaliser sans bloquer le serveur`

## Étape 2 · Serveur : assembler les très longues prises

**Aujourd'hui (reproduit).** ffmpeg ouvre tous les blocs à la fois. Avec une limite de 1 024 fichiers, l'assemblage échoue vers 1 021 blocs, soit 1 h 25 avec l'app 1.3.

Dans `audio_segments.py`, au-delà de 200 fichiers, assembler par lots de 200, en intermédiaires sans perte, puis assembler les lots. En dessous, rien ne change. Les fichiers intermédiaires sont effacés, même en cas d'échec.

Tests : 1 100 petits blocs avec une limite de 256 fichiers ouverts, durée totale à 0,5 % près et ordre conservé (sons de hauteurs différentes au début, au milieu et à la fin) ; 200 et 201 blocs ; un bloc abîmé dans le deuxième lot reste une erreur visible.

Commit : `fix(sessions): assembler les longues prises par lots`

## Étape 3 · iPhone : ne jamais cesser d'enregistrer en silence

**Aujourd'hui (lu).** Dans `rotateChunk()`, si le bloc suivant ne démarre pas, rien n'est reprogrammé. Le compteur continue, l'écran dit « enregistrement », et la suite de la visite est perdue. Un appel qui tombe à ce moment est ignoré aussi, car `handleInterruption()` sort dès que `recorder` est vide.

1. **Traiter cet échec comme une interruption.** Arrêter le compteur au dernier instant enregistré, envoyer `recordingInterrupted`, puis réessayer chaque seconde. Au succès, reprendre le compteur sans trou et envoyer `recordingResumed`. L'écran sait déjà afficher ces deux états.
2. Même traitement si l'enregistreur s'est arrêté tout seul (`isRecording` faux alors que l'app n'est ni en pause ni interrompue). Le minuteur du niveau sonore tourne déjà : y faire ce contrôle.
3. `handleInterruption()`, `attemptAutoResume()` et `resumeRecording()` fonctionnent aussi sans enregistreur en cours : ils en créent un nouveau au lieu d'échouer.
4. Une pause demandée par l'utilisateur, ou un arrêt, annule les nouveaux essais. Jamais deux essais ni deux enregistreurs en parallèle.
5. Un `_recording.m4a` resté en place ne doit pas empêcher de repartir. Le mettre de côté sous un autre nom, sans l'effacer, et signaler `writeFailed`.
6. L'arrêt pendant un essai garde tous les blocs déjà finis. Si la prise s'est terminée interrompue, l'écran l'a dit : ne pas la marquer en plus comme abîmée.

La logique d'état doit pouvoir être testée sans micro. Tests : échec une fois, puis reprise ; échec pendant 30 secondes ; appel pendant un échec ; pause pendant un échec ; arrêt pendant un échec ; enregistreur arrêté tout seul ; temps des blocs qui se suivent, sans trou ni chevauchement ; fichier resté en place.

Commit : `fix(native): reprendre ou signaler une prise interrompue`

## Étape 4 · App : appuyer sur « Envoyer » vaut accord

**Aujourd'hui (reproduit).** En « Local seulement », après un envoi manuel raté, l'écran promet un départ au retour du réseau qui n'arrive jamais. Pire : si tout l'audio est parti mais que l'arrêt échoue, **le bouton disparaît** et la session reste bloquée.

1. Un geste d'envoi retire `send_on_gesture`, avant le premier appel au serveur. La suite reprend toute seule, comme pour les autres. Sans geste, rien ne part, comme aujourd'hui.
2. Une session en `stopped_local` avec `server_partial: true`, mais sans `replacement_required`, est réparée au lancement en `stream_incomplete`. C'est le cas d'une fiche en direct d'avant E2, jamais arrêtée côté serveur. Rien ne part tout seul.
3. Règle générale à tester : une session arrêtée, non envoyée, avec de l'audio sur le téléphone, a **toujours** soit un envoi automatique prévu, soit un bouton.

Tests, relus après redémarrage : « Local seulement » sans geste, rien ne part ; geste hors ligne, puis réseau ; geste, envoi coupé au milieu ; geste, arrêt en échec ; ancienne fiche, puis geste, copie complète envoyée ; la règle du point 3 sur toutes les combinaisons de métadonnées existantes.

Commit : `fix(recorder): reprendre l'envoi après un geste`

## Étape 5 · Pocket : adresses avec virgule

Dans `safeLabel()` de `src/lib/local/visits.ts`, accepter une virgule entre le numéro et le mot de voie, et ajouter « chem. », « faubourg », « sentier », « av. », « bd » et « imp. ».

- Écarter : « Zoé 12, place du Marché », « Dupont 8 chem. des Vignes », « Lou 14 faubourg Nord », « Lou 7 sentier Vert », « Ali 5, bd Sud ».
- Laisser passer tous les noms déjà testés.

Commit : `fix(pocket): écarter les adresses avec virgule`

## Étape 6 · Essais et rapport

Sur simulateur iPhone, avec un serveur factice local. Aucune vraie donnée.

1. Visite de 95 secondes, avec un démarrage de bloc refusé pendant 10 secondes : l'écran le dit, l'enregistrement reprend, tous les blocs partent, les temps se suivent.
2. « Local seulement », geste hors ligne, réseau : la visite part.
3. Les essais 1 et 3 d'E2, rejoués.

Rapport : `docs/RAPPORT-CODEX-E3.md`, une page. Commits, contrôles, essais, écarts, ce qui n'a pas pu être vérifié. Pour l'étape 1, donner le plus long blocage mesuré, avant et après.

Commit : `docs(recorder): rapport avant la vraie visite`

## Hors de cette tâche

- Prévenir l'utilisateur quand le téléphone est verrouillé. iOS peut endormir une app qui n'enregistre plus : le message s'affichera au retour dans l'app.
- Garder la finalisation en file si le serveur redémarre. La surveillance la reprend déjà.
- Refaire les anciennes transcriptions.
- Le résumé et le compte rendu eux-mêmes.

## Ensuite

1. Relecture par Claude, puis déploiement du serveur par Gabriel.
2. Eigen Pocket sur TestFlight.
3. Une vraie visite d'au moins 20 minutes, avec une coupure réseau, un appel et l'écran verrouillé. Comparer la durée et les derniers mots.
