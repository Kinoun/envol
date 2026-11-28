# Envol

Envol est une démo de vie scolaire « nouvelle génération » pour les collégiens : emploi du temps avec alertes (contrôles, DM, révisions), notes et graphique de la moyenne sur l'année, devoirs, messagerie, page Vie scolaire, jeux de révision par devoir et par matière, et un coach IA.

Toutes les données sont des exemples (élève, profs, notes, établissements). La connexion à Pronote ou à un ENT est simulée : aucun identifiant n'est demandé.

## Fichiers

- `index.html` : le site, prêt à être hébergé (Vercel, GitHub Pages, Netlify…).
- `envol.html` : la même page au format artifact Claude.

## Fonctions IA

Le coach IA, le quiz IA et la relecture des messages utilisent Claude quand la page est ouverte comme artifact sur claude.ai. Sur un hébergement classique, ces fonctions s'affichent comme indisponibles ; le reste du site fonctionne.
