# Revue E3 · Avant la vraie visite

30 décembre 2026 · relue par Claude · eigenvertex `58bcf464`, `c9b72a5b` · Eigen `c5bada2` à `09bad7e` · Pocket `ebc9796`

**E3 est accepté. Le serveur et Eigen Pocket peuvent être déployés pour l'essai réel.** L'App Store attend le résultat de cet essai et trois corrections, plus bas.

## Contrôles refaits

Sur des copies neuves : Eigen 627 tests réussis, 5 ignorés, 0 erreur, 20 avertissements, compilation iPhone réussie, tests Swift réussis. Pocket 163 tests, 0 erreur, 0 avertissement. Serveur : 98 tests ciblés, 6 tests sur base Postgres jetable, Ruff sans remarque.

| Défaut de la revue E2, rejoué | Résultat |
|---|---|
| Serveur figé pendant la transcription | corrigé, aucun blocage mesurable au lieu de 3,4 s |
| « Local seulement », geste hors ligne | part tout seul au retour du réseau |
| « Local seulement », arrêt en échec | se termine tout seul |
| Ancienne fiche en direct bloquée | un geste envoie la copie complète |
| Adresses avec virgule | écartées |

Tous mes scénarios d'E2 passent encore. Le blocage silencieux de l'iPhone est corrigé à la lecture et dans les tests d'état : l'écran le dit, et l'app réessaie chaque seconde.

## À corriger après l'essai, avant l'App Store

1. **Un redémarrage du serveur bloque une visite en cours de transcription (reproduit).** Elle reste marquée « en cours », et la surveillance ne la reprend jamais, même un jour après. La tâche disait le contraire : erreur de ma part, bien signalée par Codex. L'audio est conservé et une relance manuelle existe. Défaut ancien, mais une transcription longue rend le cas plus probable. Il faut reprendre au démarrage ce qui était en cours.
2. **Après un appel, un enregistreur « mort » n'est pas remplacé (lu).** `attemptAutoResume()` et `resumeRecording()` rappellent le même enregistreur tant qu'il existe. Si iOS l'a invalidé, il refusera toujours, et « Reprendre » ne donne aucun message. L'écran dit bien « interrompu ». Après quelques refus, il faut clore le bloc et repartir avec un nouvel enregistreur.
3. **Les longues prises demandent beaucoup de disque (reproduit).** Au-delà de 200 blocs, les fichiers intermédiaires prennent 1,5 Go pour une heure avec l'ancienne app, et 2,9 Go pour deux heures avec la nouvelle. Une visite de moins de 1 h 40 avec la nouvelle app n'est pas concernée. Passer les intermédiaires en mono 16 bits, ou en FLAC.

## À surveiller pendant l'essai

Le compteur suit maintenant l'horloge de l'enregistreur iOS, et non plus celle du téléphone. C'est plus juste, mais son comportement après une pause ou un appel n'a été vu qu'en simulation.

1. **Pause d'une minute, puis reprise :** le compteur repart de la même valeur et avance.
2. **Appel reçu, puis raccroché :** l'écran dit « interrompu », puis reprend, seul ou avec « Reprendre ». Si le compteur n'avance pas, arrêter et recommencer une prise.
3. **Écran verrouillé dix minutes**, puis coupure réseau avant l'arrêt.
4. À la fin : durée sur le serveur, derniers mots du texte, photos au bon moment.

## Non vérifié

Les essais simulateur de Codex n'ont pas été refaits. Aucun vrai iPhone, aucun vrai micro, aucun appel à Mistral.

## Ordre

1. Pousser et déployer le serveur. Ne pas le redémarrer pendant l'essai.
2. Eigen Pocket sur TestFlight, puis une vraie visite d'au moins 20 minutes.
3. Une petite tâche avec les trois points ci-dessus et ce que l'essai aura montré.
4. App Store, puis PyTune Pocket avec le bouton de visite.
