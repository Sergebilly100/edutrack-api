#!/usr/bin/env bash
# Exporte la VERSION MINIMALE de ce dépôt vers le clone du dépôt GitLab de l'équipe.
#
#   gitlab-equipe/export-gitlab.sh <clone-gitlab> [--dry-run] [--message "type(portée): texte"]
#
# - Source : l'état COMMITÉ (HEAD) de ce dépôt. Pensez à commiter d'abord ; les modifications non commitées
#   des fichiers exportés sont signalées mais ne partent pas.
# - Contenu : uniquement les chemins de gitlab-equipe/allowlist.txt, plus gitlab-equipe/gitignore.equipe
#   (copié en .gitignore dans le clone d'équipe).
# - Le script ne POUSSE JAMAIS. Il commit seulement si --message est donné (format exigé par la CI GitLab).
# - Refus de travailler sur ce dépôt lui-même ou sur un clone qui pointe vers le même remote que lui.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "$HERE/.." && pwd)"
TARGET=""
MESSAGE=""
DRY=0

die() { echo "✗ $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --message) shift; [ $# -gt 0 ] || die "--message demande un texte"; MESSAGE="$1" ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "option inconnue : $1" ;;
    *) [ -z "$TARGET" ] || die "un seul clone attendu"; TARGET="$1" ;;
  esac
  shift
done
[ -n "$TARGET" ] || die "indiquez le clone GitLab de l'équipe (voir --help)"
TARGET="$(cd "$TARGET" 2>/dev/null && pwd)" || die "dossier introuvable : $TARGET"

# ── Garde-fous : on ne doit jamais écraser son propre dépôt ──────────────
git -C "$SRC" rev-parse --git-dir >/dev/null 2>&1 || die "$SRC n'est pas un dépôt Git"
git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1 || die "$TARGET n'est pas un dépôt Git (clonez d'abord le dépôt GitLab)"
[ "$TARGET" != "$SRC" ] || die "le clone d'équipe ne peut pas être ce dépôt"
case "$TARGET/" in "$SRC"/*) die "le clone d'équipe ne doit pas être DANS ce dépôt" ;; esac
SRC_URL="$(git -C "$SRC" remote get-url origin 2>/dev/null || true)"
TARGET_URL="$(git -C "$TARGET" remote get-url origin 2>/dev/null || true)"
[ -n "$TARGET_URL" ] || die "le clone d'équipe n'a pas de remote « origin »"
[ "$SRC_URL" != "$TARGET_URL" ] || die "le clone d'équipe pointe vers le MÊME remote que ce dépôt ($SRC_URL)"
# Le clone d'équipe est un clone d'EXPORT : son contenu est remplacé à chaque export. On prévient seulement
# s'il contient du travail non commité (il serait écrasé).
if [ -n "$(git -C "$TARGET" status --porcelain)" ] && [ "$DRY" = 0 ]; then
  echo "⚠ le clone d'équipe contient des changements non commités (ex. d'un export précédent) : ils seront remplacés par cet export."
fi
if [ -n "$MESSAGE" ]; then
  printf '%s' "$MESSAGE" | grep -qE '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\(.+\))?!?: .+' \
    || die "message refusé par la CI GitLab : attendu « type(portée): texte » (feat, fix, docs, chore, ...)"
fi

# ── Chemins à exporter (on ignore ceux qui n'existent pas dans HEAD) ─────
SPECS=()
while IFS= read -r line; do
  line="${line%%#*}"; line="$(printf '%s' "$line" | sed 's/[[:space:]]*$//')"
  [ -n "$line" ] || continue
  case "$line" in
    :!*) SPECS+=("$line") ;;
    *) if [ -n "$(git -C "$SRC" ls-tree --name-only HEAD -- "$line")" ]; then SPECS+=("$line"); else echo "• absent de HEAD, ignoré : $line"; fi ;;
  esac
done < "$HERE/allowlist.txt"
[ "${#SPECS[@]}" -gt 0 ] || die "liste d'export vide"

DIRTY="$(git -C "$SRC" status --porcelain -- "${SPECS[@]}" | grep -vE '^\?\?' || true)"
if [ -n "$DIRTY" ]; then
  echo "⚠ modifications NON commitées dans des fichiers exportés (elles ne partent pas) :"
  echo "$DIRTY" | head -8 | sed 's/^/    /'
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
git -C "$SRC" archive HEAD -- "${SPECS[@]}" | tar -x -C "$STAGE"
cp "$HERE/gitignore.equipe" "$STAGE/.gitignore"

# ── Contrôle de sécurité avant toute copie ───────────────────────────────
BAD_NAMES="$(cd "$STAGE" && find . -type f \( -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '*.pfx' -o -name '*.dump' -o -name '*.sql.gz' -o -name '*.bak' \) \
  ! -name '.env.example' ! -name '.env.production' | head -5)"
[ -z "$BAD_NAMES" ] || { echo "$BAD_NAMES" >&2; die "fichier sensible dans l'export : arrêt"; }
BAD_CONTENT="$(cd "$STAGE" && grep -rIlE 'BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY|xkeysib-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}' . 2>/dev/null | head -5 || true)"
[ -z "$BAD_CONTENT" ] || { echo "$BAD_CONTENT" >&2; die "motif de secret dans l'export : arrêt"; }

FILES="$(cd "$STAGE" && find . -type f | wc -l | tr -d ' ')"
echo "Export : $FILES fichiers (dépôt complet : $(git -C "$SRC" ls-files | wc -l | tr -d ' ')) → $TARGET"

if [ "$DRY" = 1 ]; then
  echo "— à blanc : changements qui seraient appliqués au clone d'équipe —"
  rsync -a --delete --dry-run --itemize-changes --exclude='.git' "$STAGE/" "$TARGET/" | grep -vE '^\.d' | head -40 || true
  echo "(rien n'a été modifié)"
  exit 0
fi

rsync -a --delete --exclude='.git' "$STAGE/" "$TARGET/"
git -C "$TARGET" add -A
echo "— état du clone d'équipe —"
git -C "$TARGET" status --short | head -20
echo "Résumé : $(git -C "$TARGET" diff --cached --shortstat | sed 's/^ *//')"
if [ -n "$MESSAGE" ]; then
  git -C "$TARGET" diff --cached --quiet && { echo "Aucun changement à commiter."; exit 0; }
  git -C "$TARGET" commit -q -m "$MESSAGE"
  echo "✓ commit créé dans le clone d'équipe : $(git -C "$TARGET" log --oneline -1)"
  echo "  Poussez vous-même après relecture : git -C \"$TARGET\" push"
else
  echo "Rien n'est commité (ajoutez --message \"type(portée): texte\"). Rien n'est poussé."
fi
