#!/data/data/com.termux/files/usr/bin/bash
# Maik.Flix — instala (ou atualiza) a ponte de casa no Termux.
# Uso: curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy/termux.sh | bash
#
# A ponte NÃO se atualiza sozinha: ela roda sempre os arquivos conferidos aqui.
# Os endereços apontam para uma versão fixa do código e cada arquivo é conferido
# pela impressão digital (SHA-256) antes de ser usado. Para gerar os três valores
# abaixo depois de mudar worker.js ou casa.mjs: python3 proxy/fixar_versao.py
set -euo pipefail
VERSAO="a2e6f9cea58108faf8f7170b4719f5a4d1f99a94"
SOMA_WORKER="154a8c858a903939531218d978748e648c9eb30867ab4660a7b8d7246c475562"
SOMA_CASA="c522f1133c40da71c02f8104661688513f27d006b7bab2e0973c638d4a85bc27"
BASE="https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/$VERSAO/proxy"
DIR="$HOME/maikflix-ponte"

echo "== Instalando Node.js e cloudflared (pode demorar na primeira vez) =="
pkg install -y nodejs-lts cloudflared >/dev/null 2>&1 || pkg install -y nodejs cloudflared

echo "== Baixando e conferindo a ponte =="
mkdir -p "$DIR"
NOVO="$(mktemp -d "$DIR/novo.XXXXXX")"
trap 'rm -rf "$NOVO"' EXIT
baixar() {   # arquivo, soma esperada
  curl -fsSL "$BASE/$1" -o "$NOVO/$1"
  if [ "$(sha256sum "$NOVO/$1" | cut -d' ' -f1)" != "$2" ]; then
    echo "O arquivo $1 veio diferente do esperado. Nada foi instalado." >&2
    exit 1
  fi
}
baixar worker.js "$SOMA_WORKER"
baixar casa.mjs "$SOMA_CASA"
echo '{"type":"module"}' > "$NOVO/package.json"
mv -f "$NOVO"/worker.js "$NOVO"/casa.mjs "$NOVO"/package.json "$DIR"/

# "ponte" liga; "ponte atualizar" baixa a versão nova (só quando você pede)
cat > "$PREFIX/bin/ponte" <<'FIM'
#!/data/data/com.termux/files/usr/bin/bash
if [ "${1:-}" = "atualizar" ]; then
  exec bash -c 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy/termux.sh | bash'
fi
command -v termux-wake-lock >/dev/null && termux-wake-lock
export MF_PONTE=2
cd "$HOME/maikflix-ponte" && exec node casa.mjs "$@"
FIM
chmod +x "$PREFIX/bin/ponte"
[ -f "$HOME/.maikflix-ponte.json" ] && chmod 600 "$HOME/.maikflix-ponte.json"

echo
echo "Pronto. Da próxima vez, é só abrir o Termux e digitar: ponte"
echo "Para instalar uma versão nova: ponte atualizar"
echo
rm -rf "$NOVO"; trap - EXIT
exec ponte < /dev/tty
