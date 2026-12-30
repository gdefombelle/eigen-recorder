# E3 · Avant la première vraie visite

30 décembre 2026 · Trois dépôts sur `main` · Aucun push ni déploiement. Versions, dépendances et schéma inchangés.

| Étape | Dépôt et commit | Tests réussis |
|---|---|---:|
| 1 · Finalisation hors de la boucle | eigenvertex `58bcf464` | 53 ciblés |
| 2 · Assemblage par lots | eigenvertex `c9b72a5b` | 32 ciblés |
| 3 · Interruption et reprise | eigen-recorder `c5bada2` | 622 + 8 Swift |
| 4 · Accord d’envoi mémorisé | eigen-recorder `a6b5a9a` | 627 |
| 5 · Adresses écartées du titre | pytune-tuner `ebc9796` | 163 |
| 6 · Essais et rapport | eigen-recorder, présent commit | 627 + 8 Swift |

Ruff et les tests PostgreSQL sur base jetable (`scripts/test-pg-temp.sh`) passent aux étapes 1 et 2, avec trois avertissements de dépendances. Les contrôles npm (`check`, `test`, `build`) passent à chaque étape des apps. Aucune erreur. Eigen garde 20 avertissements et 5 tests ignorés, Pocket aucun. Capacitor et Xcode passent aux étapes 3 et 6.

**Serveur.** Pendant une transcription simulée de 3 s, le plus long intervalle entre réveils de la boucle (cible 10 ms) passe de **3 063,4 à 151,1 ms** sur tous les essais. Au dernier passage de l’étape 1, le maximum est de 17,3 ms. La requête sur une autre session passe de 3 038,5 à 3,5 ms et les deux confirmations du direct arrivent en 13,2 ms, requête comprise.

Un seul traitement pour l’arrêt et la surveillance simultanés. Deux visites en parallèle, reprise après échec, bloc tardif et ordre des blocs web vérifiés. Les deux fils réservés ouvrent leurs propres sessions de base de données. Le code déplacé ne requiert aucune boucle active (Graphiti utilise alors `asyncio.run`). Finalisation du direct, verrous et tâches asynchrones restent dans la boucle principale.

**Audio.** Avec 256 fichiers ouverts au maximum, ffmpeg assemble les 1 100 blocs dans l’ordre en un fichier de 140,800 s, durée exacte attendue. Seuils de 200 et 201, erreur visible au deuxième lot et nettoyage vérifiés. Swift couvre notamment 30 refus, appel, pause, arrêt, arrêt spontané et fichier résiduel. Les 131 072 combinaisons testées conservent l’envoi manuel. Après redémarrage, l’ancienne fiche de direct partiel attend un geste.

## Quatre essais réussis sur iPhone 16 Pro simulé, iOS 26.5

1. **Interruption.** Dix refus du deuxième bloc en 10,128 s. Alerte visible, compteur figé à 30 s, reprise automatique. Quatre blocs consécutifs après arrêt, 95,061 s assemblées pour 95,056 s au compteur.
2. **Local seulement.** Aucun appel serveur avant le geste ni hors ligne. Accord mémorisé et envoi automatique des 6 s au retour du réseau.
3. **Visite en ligne d’E2.** Aucun envoi ni direct avant l’arrêt. Quatre blocs reçus dans l’ordre, 95,061 s assemblées pour 95,115 s au compteur.
4. **Direct d’E2.** Coupure de 60,020 s, session expirée. Aucun faux « Envoyée ». Après le geste, copie complète de 72 s en huit blocs dans une nouvelle session.

Le serveur local a reçu les octets attendus. Micro remplacé par des M4A synthétiques, direct et réseau simulés. Pont Swift, IndexedDB, assemblage et ffprobe réels. Aucune donnée personnelle, écriture distante ou requête à un modèle.

**Limites.** La surveillance exclut les états `running` et `queued`, même après dix minutes. Leur reprise après redémarrage serveur reste incertaine et hors périmètre. Sur iPhone réel, vérifier le micro, un appel et le verrouillage pendant une visite TestFlight d’au moins 20 min avec coupure, puis comparer la durée et les derniers mots.
