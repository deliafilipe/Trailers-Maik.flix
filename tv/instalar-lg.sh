#!/usr/bin/env bash
# Maik Player: instala (ou atualiza) o app numa TV LG a partir do Termux, no celular.
# Antes: na TV, app Developer Mode com "Dev Mode Status" e "Key Server" ligados.
# Uso: bash <(curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/tv/instalar-lg.sh)
set -u
BASE=https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main
NOME=tv; APP=com.filipe.flixtv
diz() { printf '\n\033[1;31m🐾 %s\033[0m\n' "$1"; }
para() { printf '\n\033[1;33m✗ %s\033[0m\n' "$1"; exit 1; }

main() {
  cd "$HOME" || exit 1
  command -v node >/dev/null || para "Falta o Node. Rode: pkg install -y nodejs"
  if ! command -v ares-install >/dev/null; then
    diz "Preparando o instalador da LG (demora alguns minutos, só na primeira vez)"
    # A LG não lista o Android entre os sistemas aceitos, mas a ferramenta roda no Termux: por isso o --force.
    npm install -g --force --no-fund --no-audit @webos-tools/cli || para "Não consegui preparar o instalador da LG. Mande um print desta tela para quem te enviou o comando."
  fi

  diz "Olhe na TV, no app Developer Mode, e digite o número do IP Address"
  local ip=""
  while :; do
    read -r -p "IP da TV: " ip || para "Cancelado."
    ip=$(printf '%s' "$ip" | tr ',' '.' | tr -d ' ')
    [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && break
    echo "O IP tem quatro números separados por ponto, por exemplo 192.168.0.10"
  done
  curl -s -o /dev/null --connect-timeout 8 "http://$ip:9991/webos_rsa" || para "A TV não respondeu nesse IP. Confira: celular no mesmo Wi-Fi da TV, IP certo e Key Server ligado."

  ares-setup-device --remove "$NOME" >/dev/null 2>&1
  ares-setup-device --add "$NOME" -i "host=$ip" -i "port=9922" -i "username=prisoner" >/dev/null || para "Não consegui cadastrar a TV."

  diz "Agora digite a Passphrase que está na TV (6 letras e números, igual às maiúsculas e minúsculas)"
  ares-novacom --device "$NOME" --getkey || para "A TV não entregou a chave. Desligue e ligue o Key Server e rode de novo."

  diz "Baixando o Maik Player"
  local dados url sha ver
  dados=$(curl -fsSL "$BASE/app/update.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).tv;console.log(t.url,t.sha256,t.version)})') || para "Não consegui ver a versão mais nova. Confira a internet."
  read -r url sha ver <<< "$dados"
  [[ $url == https://github.com/deliafilipe/Trailers-Maik.flix/releases/download/* && $sha =~ ^[0-9a-f]{64}$ ]] || para "Endereço da versão não reconhecido."
  curl -fL# -o maikplayer-tv.ipk "$url" || para "Não consegui baixar o app."
  echo "$sha  maikplayer-tv.ipk" | sha256sum -c - >/dev/null 2>&1 || para "O arquivo veio diferente do original. Rode de novo."

  diz "Instalando a versão $ver na TV"
  ares-install --device "$NOME" maikplayer-tv.ipk
  if ares-install --device "$NOME" --list 2>/dev/null | grep -q "$APP"; then
    rm -f maikplayer-tv.ipk
    ares-launch --device "$NOME" "$APP" >/dev/null 2>&1
    diz "Pronto! O Maik Player está na TV."
  else
    para "A TV não confirmou a instalação. Se a senha foi digitada errada, rode de novo."
  fi
}
main "$@"
