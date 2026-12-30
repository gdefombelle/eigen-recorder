# E1 · Fin d’enregistrement

30 décembre 2026 · Eigen Recorder et PyTune Pocket · `main`

Eigen attend les écritures locales avant de terminer la fiche. Il relit les blocs, envoie ceux qui manquent dans l’ordre et vérifie leur réception avant d’afficher « Envoyée ». Après 45 secondes, l’écran de fin s’ouvre et l’envoi continue en arrière-plan. Une écriture refusée ou un fichier introuvable suspend l’envoi et déclenche un avertissement.

## Commits et contrôles

| Étape | Dépôt et commit | Tests réussis |
|---|---|---:|
| 1 · Écritures natives et web | Eigen `9c1780f` | 526 |
| 2 · Envoi avant arrêt | Eigen `ec1b263` | 538 |
| 3 · Annulation et remplacement | Eigen `1561c73` | 554 |
| 4 · Réparation au lancement | Eigen `55a346e` | 563 |
| 5 · Noms et lieux dans le titre | Pocket `7e7e3bc` | 161 |
| 6 · Essais et rapport | Eigen, présent commit | 563 |

À chaque étape, `npm run check`, `npm test` et `npm run build` ont réussi. Eigen garde 20 avertissements et 5 tests ignorés, sans erreur. Pocket ne signale aucune erreur ni aucun avertissement. La synchronisation Capacitor et la compilation iOS ont réussi.

## Cinq essais réussis sur iPhone 16 Pro simulé, iOS 26.5

Le serveur HTTP local a comparé chaque bloc reçu aux octets attendus. Le banc a alimenté le pont Capacitor avec trois fichiers AAC synthétiques de 5, 5 et 2 secondes. Les coupures réseau et l’identité étaient simulées. L’app a effectué les écritures IndexedDB, les envois et la lecture.

1. Après arrêt, fermeture et réouverture, la note vocale et la visite affichent chacune 12 secondes, trois blocs et l’état local.
2. Après création en ligne et prise hors ligne, le serveur reçoit les blocs 0, 1, 2 puis l’arrêt.
3. Le GET confirme `cancelled` et `no_activity_timeout`. Une nouvelle session reçoit les trois blocs puis l’arrêt. La clé de remplacement et la référence de visite sont vérifiées.
4. Coupure sur le bloc 1 après réception du 0. La fiche reste locale. Après fermeture et relance, seuls 1 et 2 arrivent, puis l’arrêt.
5. Le code de `9e74b42` reproduit la durée nulle. L’installation par-dessus retrouve 12 secondes, l’heure de fin et les trois blocs intacts. Le compteur du lecteur avance de 1,14 à 1,77 seconde.

## Décisions et limites

Le GET ne fournit pas de compteur de blocs reçus. Eigen vérifie le motif du serveur et l’absence de tout accusé local ou bloc de secours avant un remplacement automatique. Les autres refus de session attendent un geste. Les fiches réparées avec identifiant serveur attendent aussi ce geste. La vérification des blocs manquants couvre également l’ancien état `mock_synced`.

Le micro physique, la capture Swift et le serveur réel restent à vérifier sur iPhone avec TestFlight. Le coût des longs envois et les résumés déjà produits restent hors périmètre. Aucun compte réel, aucune donnée de visite réelle, aucun push ni déploiement.
