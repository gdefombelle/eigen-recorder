# Revue E2 · Une visite complète

30 décembre 2026 · relue par Claude · eigenvertex `1c1b49d3`, Eigen `346c7db` à `60763d0`, Pocket `f3f8773`

**E2 est accepté.** Une visite enregistrée sur le téléphone arrive entière et n'est transcrite qu'une fois. Deux points sont à corriger avant la première vraie visite : le serveur se fige pendant une longue transcription, et l'iPhone peut arrêter d'enregistrer sans le dire.

## Contrôles refaits

Sur des copies neuves : Eigen 620 tests réussis, 5 ignorés, 0 erreur, 20 avertissements, compilation iPhone réussie. Pocket 162 tests, 0 erreur, 0 avertissement. Serveur : 94 tests ciblés réussis, Ruff sans remarque.

| Essai refait avec mes propres scénarios | Résultat |
|---|---|
| Serveur, vraie base Postgres jetable, 6 blocs iPhone puis arrêt | 1 transcription, 30 s d'audio sur 30 |
| Deux blocs arrivés après la fin | repris, 40 s sur 40, texte remplacé |
| Création rejouée avec la même clé | même session |
| Une heure en 120 blocs de 30 s | assemblée en 15 s, durée exacte |
| Visite, app tuée, relance | les trois blocs partent, puis « Envoyée » |
| Réponse de création perdue, puis envoi coupé | une seule session, reprise au bon bloc |
| Bloc illisible | rien ne part seul, le geste envoie le reste, « audio incomplet » |
| Téléphone plein à l'arrêt | écran de fin affiché, envoi après relance |
| Direct arrêté sans réseau, ou app tuée en direct | jamais « Envoyée », le geste envoie la copie complète |

Le transcripteur est simulé. Mistral annonce trois heures au plus par demande pour ce modèle.

## À corriger avant la première vraie visite

**1. Le serveur se fige pendant la transcription (reproduit).** La finalisation assemble et transcrit dans la boucle principale, et le serveur n'a qu'un processus. Avec un transcripteur simulé de 3 secondes, plus rien ne répond pendant 3,4 secondes. Pour une heure de visite, ce sera l'assemblage (15 s sur un Mac) plus toute l'attente de Mistral, jusqu'à 5 minutes par essai. Pendant ce temps, personne ne peut utiliser Eigen, et les directs des autres peuvent être coupés. Le défaut est ancien, mais il restait discret quand l'iPhone n'envoyait que 5 secondes utiles. Les blocs tardifs, eux, passent déjà par un fil séparé : faire pareil.

**2. L'iPhone peut arrêter d'enregistrer en silence (lu, non essayé).** `EigenAudioPlugin.swift`, `rotateChunk()` : si le bloc suivant ne démarre pas, la fonction s'arrête et ne reprogramme rien. Le compteur continue, l'écran dit toujours « enregistrement », et l'utilisateur ne l'apprend qu'à l'arrêt. Avant E2, une nouvelle tentative avait lieu toutes les 5 secondes. Un appel qui tombe pile au changement de bloc peut suffire, car `handleInterruption()` ignore alors l'événement. Il faut réessayer chaque seconde, et prévenir l'écran après quelques échecs.

## Petits défauts

- **Session bloquée en « Local seulement » (reproduit).** Après un envoi manuel raté, l'écran dit « Il partira au retour du réseau ». Il ne partira pas. Et si seul l'arrêt a échoué, le bouton disparaît : la session ne peut plus être terminée. L'audio, lui, est bien arrivé.
- **Ancienne fiche bloquée (reproduit).** Une session en direct d'avant E2, partielle et jamais arrêtée côté serveur, ne peut plus partir, même par un geste. L'étape 4 ne réparait que celles déjà marquées « Envoyée ». Oubli de ma tâche.
- **Très longues prises de l'ancienne app (reproduit).** Avec une limite de 1 024 fichiers ouverts, l'assemblage échoue vers 1 021 blocs, soit 1 h 25 en blocs de 5 secondes. La limite du serveur réel n'est pas connue. Assembler par paquets.
- **Adresses avec virgule (reproduit).** « Zoé 12, place du Marché » passe encore dans le titre de Pocket, comme « chem. », « faubourg » et « sentier ».

## Non vérifié

Les quatre essais simulateur de Codex n'ont pas été refaits. Rien n'a été essayé sur un vrai iPhone, avec un vrai compte, ni avec Mistral. La capture réelle, l'écran verrouillé et les appels restent à voir à l'essai.

## Ordre proposé

1. Une petite tâche E3 (`TACHE-CODEX-E3-avant-la-vraie-visite.md`) avec les deux points à corriger et les petits défauts.
2. Déploiement du serveur, puis Eigen Pocket sur TestFlight.
3. Une vraie visite d'au moins 20 minutes, avec une coupure, un appel et l'écran verrouillé. Comparer la durée et les derniers mots.
4. App Store, puis PyTune Pocket avec le bouton de visite.
