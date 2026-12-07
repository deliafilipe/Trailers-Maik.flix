#!/data/data/com.termux/files/usr/bin/bash
# Maik.Flix — instala e liga a ponte de casa no Termux.
# Uso: curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy/termux.sh | bash
set -e
BASE="https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy"
DIR="$HOME/maikflix-ponte"

echo "== Instalando Node.js e cloudflared (pode demorar na primeira vez) =="
pkg install -y nodejs-lts cloudflared >/dev/null 2>&1 || pkg install -y nodejs cloudflared

echo "== Baixando a ponte =="
mkdir -p "$DIR"
curl -fsSL "$BASE/worker.js" -o "$DIR/worker.js"
curl -fsSL "$BASE/casa.mjs" -o "$DIR/casa.mjs"

# atalho: digitar "ponte" liga de novo (já atualiza os arquivos)
cat > "$PREFIX/bin/ponte" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
curl -fsSL "$BASE/worker.js" -o "$DIR/worker.js" 2>/dev/null
curl -fsSL "$BASE/casa.mjs" -o "$DIR/casa.mjs" 2>/dev/null
command -v termux-wake-lock >/dev/null && termux-wake-lock
cd "$DIR" && exec node casa.mjs "\$@"
EOF
chmod +x "$PREFIX/bin/ponte"

echo
echo "Pronto. Da próxima vez, é só abrir o Termux e digitar: ponte"
echo
exec ponte < /dev/tty
