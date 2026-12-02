# Maik.Flix para TVs (LG webOS e Samsung Tizen)

Um único código (`src/`) gera as duas versões.

| Pasta / arquivo | O que é |
| --- | --- |
| `src/` | O app das TVs (HTML, CSS e JavaScript ES5, sem dependências). É o que roda na LG. |
| `tizen/` | O que a Samsung tem a mais: `tizen.js` (teclas, player AVPlay, protetor de tela), `tizen.css`, `config.xml.in`, ícone e arquivos de projeto do Tizen Studio. |
| `lgmeta/control` | Cabeçalho do pacote `.ipk` da LG. |
| `build.py` | Gera `com.filipe.flixtv_<versão>_all.ipk`, o projeto Samsung, o `.zip` do projeto e o `.wgt` sem assinatura. |
| `NOTAS.md` | Texto da próxima release. |

## Publicar uma versão nova

1. Mude `"version"` em `src/appinfo.json` (ex.: `1.17.0`) e escreva as novidades em `NOTAS.md`.
2. Envie as mudanças e uma tag com a mesma versão:
   ```
   git tag tv-1.17.0
   git push origin main tv-1.17.0
   ```
3. O GitHub Actions (`.github/workflows/tv-release.yml`) gera os pacotes e cria a release `tv-1.17.0` com eles e os SHA-256.
4. Atualize `app/update.json` (`tv` e `samsung`) com os links e os SHA-256 da release. As TVs avisam sozinhas que há versão nova.

## Gerar no próprio computador

```
python3 tv/build.py saida
```
