# Ponte segura do Maik.Flix

Faz a **versão site** (navegador do PC e Media Station X) conseguir falar com o servidor IPTV.
O site está em `https` e o IPTV em `http` e sem CORS, então o navegador bloqueia ("Falha de rede").
As TVs com o app instalado (.ipk / .wgt) **não usam** a ponte.

## Segurança

- Só funciona para quem entrou com a conta Google do Maik.Flix **e** está em `ALLOWED_EMAILS`.
  Sem essa variável a ponte fica fechada para todos. Um `*` libera qualquer conta (não recomendado).
- O app recebe um tíquete assinado que vale 24 h e fica só na memória.
- Os links de vídeo das listas HLS são assinados: não dá para usar a ponte para outro destino.
- A ponte bloqueia a rede interna, inclusive quando o servidor redireciona para lá, só aceita leitura (GET/HEAD) e não repassa cookies.
- O login da ponte aceita no máximo 20 pedidos por minuto de cada endereço de internet.
- Não guarda nada: usuário, senha e endereços só passam por ela.

## Publicar (pelo painel, uns 5 minutos)

1. Entre em <https://dash.cloudflare.com> (conta grátis) → **Workers & Pages** → **Create** → **Start with Hello World**.
2. Dê o nome `maikflix-ponte` → **Deploy** → **Edit code**.
3. Apague tudo, cole o conteúdo de [`worker.js`](worker.js) e clique em **Deploy**.
4. **Settings → Variables and Secrets**:
   - `TICKET_SECRET` (tipo **Secret**): um texto aleatório com 40 ou mais caracteres.
   - `ALLOWED_EMAILS` (tipo Text, obrigatório): o seu e-mail do Google (e os de quem você liberar), separados por vírgula.
5. Copie o endereço do Worker (ex.: `https://maikflix-ponte.SEU-NOME.workers.dev`).
   Abrir esse endereço deve mostrar `"ok": true`.
6. Em `tv/src/config.js`, preencha `proxy:"https://maikflix-ponte.SEU-NOME.workers.dev"` e envie para o `main`.

## Limitações

- O Cloudflare **não acessa servidor por IP** (ex.: `http://123.45.67.89:8080`). Nesse caso, use o domínio do
  servidor ou publique este mesmo `worker.js` no [Deno Deploy](https://deno.com/deploy), que aceita IP.
- Alguns provedores de IPTV bloqueiam IPs de datacenter ou limitam conexões simultâneas.
- O plano grátis do Cloudflare tem 100 mil pedidos por dia. Isso dá para algumas pessoas assistindo, mas
  vídeo pesado o dia todo pode esbarrar nas regras de uso do plano grátis.

## Ponte de casa (quando o provedor IPTV bloqueia o Cloudflare)

Se o app mostrar "O servidor IPTV recusou a ponte (HTTP 403)", o provedor bloqueia datacenters.
Aí o celular de casa faz a busca no IPTV, e o Worker só repassa para ele.

**Uma vez no Cloudflare:**
1. **Storage & Databases → KV → Create** com o nome `maikflix`.
2. No Worker `maikflix-ponte`: **Settings → Bindings → Add binding → KV namespace**, com Variable name `PONTE_KV` e o namespace `maikflix`.
3. Cole de novo o `worker.js` atualizado e clique em **Deploy**.

**No celular (Termux):**
```
curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy/termux.sh | bash
```
Na primeira vez ele pede o `TICKET_SECRET`. Depois disso, para ligar a ponte basta abrir o Termux e digitar `ponte`.
A ponte não se atualiza sozinha. Para instalar uma versão nova, digite `ponte atualizar`: cada arquivo é conferido por SHA-256 antes de entrar.
Deixe o Termux aberto, desligue a economia de bateria para ele e mantenha o celular no Wi-Fi de casa.
O endereço `https://maikflix-ponte...workers.dev` deve mostrar `"casa": true`.

Segurança: o celular só escuta em `127.0.0.1`, nunca busca nada em aparelhos da rede de casa, confere de novo tíquete e assinatura de cada pedido, e o registro no Worker
é assinado com o `TICKET_SECRET` (endereço só do tipo `*.trycloudflare.com`, vence em 1 h e é renovado a cada 10 min).
