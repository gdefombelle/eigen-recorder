# Eigen Pocket 1.2 (build 8): note pour la publication App Store

Note rédigée le 12/12/2026 par la session Claude Code qui a fait les changements.
Elle sert à l'agent local qui guide Gabriel pour envoyer cette version sur l'App Store.

## État au moment de la note

- **Version** : 1.2, build 8. Le numéro est déjà monté dans `ios/App/App.xcodeproj/project.pbxproj`
  (`CURRENT_PROJECT_VERSION = 8`, `MARKETING_VERSION = 1.2`, commit `40b3d73`).
  Il ne faut pas le remonter dans Xcode.
- **Version web** : déployée le 12/12 sur `pocket.eigenvertex.com`.
- **iOS** : `npm run cap:sync` est fait et réussi (7 plugins Capacitor, `Package.swift` restauré).
- **Reste à faire** : `npx cap open ios`, choisir Any iOS Device, faire l'archive, l'envoyer
  sur App Store Connect, remplir la fiche et soumettre.
- **Dépendance serveur** : la lecture des pièces jointes ne fonctionne qu'une fois le backend
  EigenVertex déployé (commits `359a4d9` et `1eda3ef`). Si un relecteur Apple teste avant,
  le réglage apparaît mais rien n'est lu. Ce n'est pas bloquant, l'app ne plante pas.
- **Build 7** : il a été préparé le 11/12. Je ne sais pas s'il a été envoyé à Apple.
  À vérifier dans App Store Connect : c'est le build 8 qu'il faut soumettre.

## Contenu de la version 1.2 (builds 7 et 8)

### 1. Plusieurs Threads par session (`aac3517`, build 7)

- Une capture (note, réunion) peut être rangée dans plusieurs Threads : un Thread principal
  et des Threads liés.
- Le choix se fait avant l'enregistrement et peut se modifier après.
- Dans Studio, la session apparaît dans chacun de ses Threads.

### 2. Lecture des pièces jointes (`179a2c2`, build 8)

- Un nouveau réglage « Lecture des pièces jointes » propose Auto (par défaut), Imprimé,
  Manuscrit et Non.
- Le choix est envoyé avec chaque photo, scan ou PDF joint à une session. Le serveur le lit
  alors tout seul :
  - **Auto** : le serveur détecte le type de page. Une page imprimée passe par l'OCR,
    une page manuscrite par la reconnaissance d'écriture (HWR) ;
  - **Imprimé** : OCR forcé ;
  - **Manuscrit** : HWR forcé ;
  - **Non** : aucune lecture.
- Le texte lu sert au résumé de la session et à l'Agora. Dans Studio, il s'affiche dans la
  fenêtre du document.
- **OMR (partitions)** : il n'est pas encore branché pour les pièces jointes. Une partition
  est reconnue comme telle mais n'est pas lue. Il ne faut donc pas annoncer l'OMR dans
  les notes de version.

### Hors app (pour mémoire)

- `b140a40` : `scripts/deploy.sh` construit désormais l'image web sur le serveur.
  Docker n'est plus nécessaire sur le Mac.

## Points d'attention pour Apple

- **Permissions** : rien de nouveau. Le réglage n'ajoute aucune permission ni aucun plugin.
  Les 7 plugins sont inchangés et `PrivacyInfo.xcprivacy` aussi.
- **Données** : les pièces jointes étaient déjà envoyées au serveur EigenVertex. Seul le texte
  lu en plus est nouveau. Il est traité par EigenVertex via ses moteurs (Mistral OCR et un
  modèle de vision), comme le reste du contenu des sessions. À vérifier : la fiche
  « App Privacy » couvre-t-elle déjà le contenu utilisateur envoyé pour traitement ?
  Si oui, rien à changer.
- **Export compliance** : pas de nouveau chiffrement. Garder la même réponse que pour 1.1/1.2.

## Proposition de « Nouveautés » (à ajuster)

FR :
> Rangez une même note dans plusieurs Threads, avant ou après l'enregistrement.
> Les documents que vous joignez (photos, scans, PDF) sont lus automatiquement, imprimés
> comme manuscrits, et leur texte enrichit le résumé. Choisissez le mode de lecture dans
> les Réglages.

EN :
> File the same note in several Threads, before or after recording.
> Documents you attach (photos, scans, PDFs) are read automatically, printed or
> handwritten, and their text feeds the summary. Choose how they are read in Settings.
