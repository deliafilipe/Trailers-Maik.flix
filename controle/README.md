# Controle LG

App Android que controla TVs LG webOS pela rede local (protocolo SSAP, o mesmo do LG ThinQ).

- `app/src/main/java/.../LgTv.java`: WebSocket 3001/3000, pareamento, teclas (pointer socket), Wake-on-LAN
- `app/src/main/java/.../Discovery.java`: acha a TV na rede (SSDP)
- `app/src/main/assets/www/index.html`: a interface
- `app/src/main/assets/reg.json`: manifesto de pareamento (do projeto PyWebOSTV, licença MIT, ver `LICENSE-PyWebOSTV.txt`)

O APK é gerado pelo GitHub Actions (`.github/workflows/controle-release.yml`) a cada mudança nesta pasta.
Para subir uma versão, aumente `versionCode` e `versionName` em `app/build.gradle`.

Assinatura: crie os Secrets `CONTROLE_KEYSTORE` (o .jks em base64), `CONTROLE_KS_PASS`, `CONTROLE_KEY_ALIAS` e `CONTROLE_KEY_PASS`
em Settings › Secrets and variables › Actions. Nunca coloque a chave no repositório.
