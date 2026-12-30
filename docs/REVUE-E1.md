# Revue E1 · Fin d'enregistrement

30 décembre 2026 · relue par Claude · Eigen `9c1780f` à `53326d5`, Pocket `7e7e3bc`

**E1 est accepté. Eigen Pocket ne doit pas encore sortir pour les visites.** Le serveur ne lit que le premier bloc d'un enregistrement iPhone, et un enregistrement commencé en direct, puis coupé du réseau, s'affiche toujours « Envoyé » alors qu'il en manque. Ces défauts sont plus anciens qu'E1, et la tâche demandait de ne pas toucher au direct. C'était une erreur de cadrage de ma part.

## Ce qui est corrigé

Contrôles refaits sur une copie neuve : Eigen 563 tests, 0 erreur, 20 avertissements, compilation iPhone réussie. Pocket 161 tests, 0 erreur, 0 avertissement.

Les deux pannes d'origine, rejouées avec mes propres tests, ont disparu :

- la fiche terminée garde sa durée et son heure de fin ;
- créée en ligne puis enregistrée sans réseau, la prise envoie ses trois blocs, puis l'arrêt, puis passe à « Envoyée ».

Un envoi long continue derrière une nouvelle prise sans la toucher. Il n'y a plus qu'un seul chemin d'envoi, comme demandé.

## 1. Le direct perd l'audio en silence (bloquant, reproduit)

Connecté, Eigen choisit le mode direct par défaut. Si le réseau tombe :

- le client essaie trois fois de se reconnecter, puis abandonne pour toute la prise, même si le réseau revient ;
- il garde environ 96 secondes d'audio à renvoyer, qu'il jette à l'arrêt ;
- l'arrêt réussit, et la session devient `synced`.

| Coupure | Enregistré | Reçu par le serveur | Écran |
|---|---:|---:|---|
| 1 minute | 150 s | 30 s | « Envoyé à EigenVertex » |
| 10 minutes | 690 s | 30 s | « Envoyé à EigenVertex » |

Essai avec le vrai client de connexion et un faux serveur. La copie complète reste sur le téléphone et se partage, mais aucun bouton ne permet de l'envoyer.

Le serveur sait déjà recevoir cette copie (`/audio-recovery`, 50 Mo au plus). Mais il la refuse tant que la session n'est pas arrêtée, et l'app l'envoie **avant** l'arrêt, seulement pour un code d'erreur précis. Lu dans le code des deux côtés, non essayé.

## 1 bis. Le serveur ne lit que le premier bloc de l'iPhone (bloquant, reproduit)

Trouvé en préparant E2. L'iPhone envoie des blocs de 5 secondes, chacun un fichier M4A complet. Le serveur les colle octet par octet, et un lecteur s'arrête au premier. Trois blocs passés dans la vraie fonction du serveur donnent 5 secondes au lieu de 15. La transcription d'une prise hors ligne s'arrête donc très probablement après 5 secondes. L'appel au transcripteur lui-même n'a pas été essayé. Les blocs restent stockés, rien n'est perdu.

**En attendant E2 :** ni le mode local ni le direct avec coupure ne donnent une transcription complète. Garder l'enregistrement sur le téléphone, et le partager si besoin.

## 2. Défauts à corriger ensuite

- **Session vide marquée « Envoyée » (reproduit).** En direct, si quelqu'un annule ou ferme la session pendant la prise, l'app propose « Envoyer ». Elle crée alors une nouvelle session, n'y envoie rien (la copie du direct est exclue) et affiche « Envoyée ». Introduit par E1.
- **Un bloc perdu bloque tous les autres (reproduit).** Si un seul bloc n'a pas pu être écrit, le reste ne peut plus partir, même par un geste. Il faut un envoi volontaire qui dit clairement que l'audio est incomplet.
- **Téléphone plein (reproduit).** Si la fiche elle-même ne peut pas être écrite, l'écran reste sur l'arrêt en cours. Les blocs déjà écrits sont conservés. L'étape 1 demandait que l'arrêt se termine quand même.
- **Pocket laisse passer des adresses (reproduit).** « Zoé, 12 place du Marché » ou « Dupont 8 chemin des Vignes » arrivent maintenant dans le titre. Avant, ils étaient écartés. Ajouter place, chemin, allée, quai, cours, route, square et passage, et les tester.
- **Double création possible (lu).** La première création d'une session enregistrée hors ligne part sans l'en-tête `Idempotency-Key`. Si la réponse se perd, une deuxième session peut naître. Plus ancien qu'E1.

## Non vérifié

- Les cinq essais de Codex sur simulateur n'ont pas été refaits.
- Rien n'a été essayé sur un vrai iPhone, avec un compte, le micro et le vrai serveur.

## Ordre proposé

1. Tâche E2 (`TACHE-CODEX-E2-visite-complete.md`) : le serveur d'abord, puis l'app.
2. Serveur déployé, puis TestFlight et essai réel avec coupure. Comparer la durée et la fin du texte sur le serveur.
3. App Store pour Eigen Pocket, puis PyTune Pocket avec le bouton de visite.
