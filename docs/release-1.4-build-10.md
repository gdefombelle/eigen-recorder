# Eigen Pocket 1.4 (build 10) : envoi à Apple

- **Build** : archivé et envoyé à App Store Connect le 30/12/2026 à 15:35. Installé par TestFlight sur l'iPhone de Gabriel.
- **Essai** : enregistrement habituel avec pause, réussi (Gabriel, 30/12/2026).
- **Serveur** : version `a332b32f` déployée le 30/12/2026.
- **Review** : soumise par Gabriel le 30/12/2026 vers 16:00, statut « Waiting for Review » vu à l'écran. Publication automatique après accord.
- **À faire avant le 15/01/2027** : répondre aux nouvelles questions de classification d'âge (App Information).
- **Non essayé sur un vrai iPhone** : le mode visite, un appel pendant l'enregistrement, une coupure réseau. Le mode visite
  ne s'ouvre que par un lien de PyTune Pocket, dont la version publiée n'a pas encore le bouton.
- **Connu** : si iOS invalide l'enregistreur après un appel, « Reprendre » ne suffit pas (déjà le cas en 1.3). Voir `REVUE-E3.md`.

## Nouveautés, français

> Enregistrements plus fiables : la fin de l'audio est envoyée avant la clôture, et l'envoi reprend quand le réseau
> revient. Quand vous enregistrez sur l'iPhone, l'écran signale une interruption, par exemple un appel, et l'app essaie
> de reprendre.

## What's New, English

> More reliable recordings: the end of your audio is sent before a session closes, and sending resumes when the network
> comes back. When you record on your iPhone, the screen tells you about an interruption, such as a call, and the app
> tries to resume.

## Notes pour l'équipe de review (à ajouter au texte existant)

> This version improves recording reliability. It also accepts a link from our companion app PyTune Pocket
> (eigenvertex-recorder://visit/...), which opens a new recording with its title already filled in. Recording only starts
> when the user taps the record button. No new permission is requested.
