# Eigen Pocket 1.2 (build 9): note pour la publication App Store

Note rédigée le 12/12/2026 par la session Claude Code qui a fait les changements.
Elle sert à l'agent local qui guide Gabriel pour envoyer cette version sur l'App Store.

## État au moment de la note

- **Version** : 1.2, build 9. Le numéro est déjà monté dans `ios/App/App.xcodeproj/project.pbxproj`
  (`CURRENT_PROJECT_VERSION = 9`, `MARKETING_VERSION = 1.2`, commit `40b3d73`).
  Il ne faut pas le remonter dans Xcode.
- **Version web** : déployée le 12/12 sur `pocket.eigenvertex.com`.
- **iOS** : `npm run cap:sync` est fait et réussi (7 plugins Capacitor, `Package.swift` restauré).
- **Attention** : la phrase d'accord et la correction de l'écran allumé sont arrivées après
  la préparation du build 8. Si le build 8 est déjà envoyé à Apple, il faut un build 9 :
  monter `CURRENT_PROJECT_VERSION` à 9, refaire `npm run cap:sync`, archiver, envoyer.
- **Reste à faire** : `npx cap open ios`, choisir Any iOS Device, faire l'archive, l'envoyer
  sur App Store Connect, remplir la fiche et soumettre.
- **Dépendance serveur** : la transcription des pièces jointes ne fonctionne qu'une fois le
  backend EigenVertex déployé (commit `cc4d965`). Si un relecteur Apple teste avant,
  le réglage apparaît mais rien n'est lu. Ce n'est pas bloquant, l'app ne plante pas.
- **Build 7** : il a été préparé le 11/12. Je ne sais pas s'il a été envoyé à Apple.
  À vérifier dans App Store Connect : c'est le build 8 qu'il faut soumettre.

## Contenu de la version 1.2 (builds 7 et 8)

### 1. Plusieurs Threads par session (`aac3517`, build 7)

- Une capture (note, réunion) peut être rangée dans plusieurs Threads : un Thread principal
  et des Threads liés.
- Le choix se fait avant l'enregistrement et peut se modifier après.
- Dans Studio, la session apparaît dans chacun de ses Threads.

### 2. Transcription des pièces jointes (`179a2c2`, modifié le 12/12 au soir)

- Un nouveau réglage « Transcription des pièces jointes » propose Auto (par défaut), Imprimé,
  Manuscrit et Non.
- Le choix est envoyé avec chaque photo, scan ou PDF joint à une session. Le serveur le passe
  alors dans la chaîne Transcribe, la même que Studio Transcribe et Eigen Scanner :
  - **Auto** : même détection et même décision que Studio Transcribe. L'imprimé passe par
    l'OCR, le manuscrit par la reconnaissance d'écriture (HWR, texte ou sciences) ;
  - **Imprimé** : OCR ;
  - **Manuscrit** : HWR ;
  - **Non** : aucune transcription.
- **Accord** : choisir Auto ou Manuscrit vaut accord pour envoyer le manuscrit à un moteur
  externe, comme la case à cocher de Studio Transcribe. La phrase est sous le réglage.
- Le texte transcrit sert au résumé et à l'Agora. Dans Studio, la fenêtre du document montre
  la transcription, permet de la relancer, et propose les fichiers Word et PDF.
- **OMR (partitions)** : il n'est pas branché pour les pièces jointes. Une partition n'est pas
  transcrite, donc il ne faut pas annoncer l'OMR.

### 3. Écran allumé seulement pendant l'enregistrement (`wakeLock.ts`)

- Avant : dans l'app iOS, une fois le verrou natif d'écran allumé utilisé, il pouvait rester
  actif après l'enregistrement, et l'écran ne se mettait plus en veille sur aucun écran.
- Maintenant : l'écran reste allumé pendant l'enregistrement et la pause, et seulement là.

### Hors app (pour mémoire)

- `b140a40` : `scripts/deploy.sh` construit désormais l'image web sur le serveur.
  Docker n'est plus nécessaire sur le Mac.

## Points d'attention pour Apple

- **Permissions** : rien de nouveau. Le réglage n'ajoute aucune permission ni aucun plugin.
  Les 7 plugins sont inchangés et `PrivacyInfo.xcprivacy` aussi.
- **Données** : les pièces jointes étaient déjà envoyées au serveur EigenVertex. Ce qui est
  nouveau, c'est leur transcription par la chaîne Transcribe d'EigenVertex (OCR Mistral pour
  l'imprimé, HWR via OpenRouter pour le manuscrit, avec accord). À vérifier : la fiche
  « App Privacy » couvre-t-elle déjà le contenu utilisateur envoyé pour traitement ?
  Si oui, rien à changer.
- **Export compliance** : pas de nouveau chiffrement. Garder la même réponse que pour 1.1/1.2.

## Proposition de « Nouveautés » (à ajuster)

FR :
> Rangez une même note dans plusieurs Threads, avant ou après l'enregistrement.
> Les documents que vous joignez (photos, scans, PDF) sont transcrits automatiquement,
> imprimés comme manuscrits, et leur texte enrichit le résumé. Choisissez le mode dans
> les Réglages. L'écran ne reste plus allumé en dehors de l'enregistrement.

EN :
> File the same note in several Threads, before or after recording.
> Documents you attach (photos, scans, PDFs) are transcribed automatically, printed or
> handwritten, and their text feeds the summary. Choose the mode in Settings.
> The screen no longer stays on outside recording.
