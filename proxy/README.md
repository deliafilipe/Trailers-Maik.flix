# Ponte segura do Maik.Flix

Faz a **versão site** (navegador do PC e Media Station X) conseguir falar com o servidor IPTV.
O site está em `https` e o IPTV em `http` e sem CORS, então o navegador bloqueia ("Falha de rede").
As TVs com o app instalado (.ipk / .wgt) **não usam** a ponte.

## Segurança

- Só funciona para quem entrou com a conta Google do Maik.Flix **e** está em `ALLOWED_EMAILS`.
- O app recebe um tíquete assinado que vale 24 h e fica só na memória.
- Os links de vídeo das listas HLS são assinados: não dá para usar a ponte para outro destino.
- A ponte bloqueia a rede interna, só aceita leitura (GET/HEAD) e não repassa cookies.
- Não guarda nada: usuário, senha e endereços só passam por ela.

## Publicar (pelo painel, uns 5 minutos)

1. Entre em <https://dash.cloudflare.com> (conta grátis) → **Workers & Pages** → **Create** → **Start with Hello World**.
2. Dê o nome `maikflix-ponte` → **Deploy** → **Edit code**.
3. Apague tudo, cole o conteúdo de [`worker.js`](worker.js) e clique em **Deploy**.
4. **Settings → Variables and Secrets**:
   - `TICKET_SECRET` (tipo **Secret**): um texto aleatório com 40 ou mais caracteres.
   - `ALLOWED_EMAILS` (tipo Text): o seu e-mail do Google (e os de quem você liberar), separados por vírgula.
5. Copie o endereço do Worker (ex.: `https://maikflix-ponte.SEU-NOME.workers.dev`).
   Abrir esse endereço deve mostrar `"ok": true`.
6. Em `tv/src/config.js`, preencha `proxy:"https://maikflix-ponte.SEU-NOME.workers.dev"` e envie para o `main`.

## Limitações

- O Cloudflare **não acessa servidor por IP** (ex.: `http://123.45.67.89:8080`). Nesse caso, use o domínio do
  servidor ou publique este mesmo `worker.js` no [Deno Deploy](https://deno.com/deploy), que aceita IP.
- Alguns provedores de IPTV bloqueiam IPs de datacenter ou limitam conexões simultâneas.
- O plano grátis do Cloudflare tem 100 mil pedidos por dia. Isso dá para algumas pessoas assistindo, mas
  vídeo pesado o dia todo pode esbarrar nas regras de uso do plano grátis.
