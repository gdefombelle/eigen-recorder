# E2 · Une visite complète, du téléphone jusqu’au texte

30 décembre 2026 · Trois dépôts sur `main` · Aucun push ni déploiement

Les nouvelles visites restent sur le téléphone jusqu’à l’arrêt, par blocs de 30 secondes. « Local seulement » attend un geste. Un direct incomplet conserve sa copie pour une nouvelle session. Si un bloc manque encore après la relecture du disque, seul un geste permet d’envoyer le reste. L’écran et la liste indiquent alors « Envoyée, audio incomplet ».

## Commits et contrôles

| Étape | Dépôt et commit | Tests réussis |
|---|---|---:|
| 1 · Assemblage et transcription | eigenvertex `1c1b49d3` | 28 ciblés |
| 2 · Visites différées | eigen-recorder `346c7db` | 571 |
| 3 · Sauvegarde iPhone | eigen-recorder `21a14d7` | 584 |
| 4 · Direct et copie | eigen-recorder `0283f7e` | 605 |
| 5 · Audio restant et stockage plein | eigen-recorder `4cd4802` | 619 |
| 6 · Cinq parcours avec redémarrage | eigen-recorder `8e33aac` | 620 |
| 7 · Adresses écartées des titres | pytune-tuner `f3f8773` | 162 |
| 8 · Essais et rapport | eigen-recorder, présent commit | 620 |

Ruff passe sur les six fichiers du serveur. Pytest signale trois avertissements de dépendances. À chaque étape des applications, `npm run check`, `npm test` et `npm run build` passent. Eigen garde 0 erreur, 20 avertissements et 5 tests ignorés. Pocket a 0 erreur et 0 avertissement. Capacitor et Xcode passent aux étapes 3 et 8.

**Transcription d’une heure sur un iPhone.** Avec la version 1.3, les 720 blocs de 5 s et l’arrêt déclenchaient 721 appels logiques. Après correction, l’arrêt déclenche un seul appel, que l’app envoie 720 blocs de 5 s ou 120 blocs de 30 s. Ce décompte suppose une réception avant l’arrêt, sans reprise. Le prestataire est simulé. Trois M4A de 5 s donnent 15 s. Le WebM fragmenté reste identique et une fusion impossible remonte une erreur.

**Blocs tardifs.** Le serveur attend 60 s après le dernier bloc, refait la transcription et le résumé, et préserve le compte rendu corrigé ou validé. Un redémarrage pendant le délai annule le minuteur en mémoire. Les blocs restent stockés. Sans nouvel envoi tardif, il faut relancer la finalisation.

## Essais sur iPhone 16 Pro simulé, iOS 26.5

1. **Visite en ligne de 95 s.** Aucune écriture serveur ni ouverture du direct avant l’arrêt. Les quatre blocs arrivent dans l’ordre avant l’arrêt serveur. La fonction de l’étape 1 et ffprobe donnent **95,061 s** (écart de 61 ms).
2. **Fermeture forcée à 70 s.** Au redémarrage, Swift fournit le deuxième bloc dont la notification a été omise. Envoi des deux blocs terminés, soit 60,032 s après assemblage. Les 10 s du bloc en cours ne sont pas garanties.
3. **Note en direct, coupure de 60,12 s.** La note reste en attente à l’écran et en base jusqu’au geste d’envoi. La nouvelle session reçoit alors les huit blocs dans l’ordre. La copie est identique octet par octet au signal de 72 s, et l’assemblage dure 72 s.
4. **Mise à jour depuis `53326d5`.** Deux fiches intactes après installation par-dessus l’ancienne version. La note et la visite de 12 s se lisent deux fois chacune. Les quatre fusions natives donnent 11,931 s.

**Écarts et limites.** Le banc local injecte des M4A synthétiques au pont natif, simule le micro, les trames et la liaison réseau, et utilise les vraies lectures Swift et IndexedDB. Pause, appel entrant et reprise sont testés par événements simulés. Aucun vrai compte, aucune écriture distante ni aucun appel à un modèle. Restent à vérifier sur iPhone la capture réelle, le verrouillage, les appels et une visite TestFlight d’au moins 20 min avec coupure, en comparant la durée et les derniers mots transcrits.
