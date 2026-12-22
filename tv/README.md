# Maik Player para TVs (LG webOS e Samsung Tizen)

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
2. Envie para o `main`. O GitHub Actions (`.github/workflows/tv-release.yml`) gera os pacotes e, como a versão ainda não tem release, cria sozinho a tag e a release `tv-1.17.0` com os arquivos e os SHA-256.
3. Atualize `app/update.json` (`tv` e `samsung`) com os links e os SHA-256 da release. As TVs avisam sozinhas que há versão nova.

Envios que não mudam a versão só geram os pacotes (ficam em Actions, na execução, para baixar e testar).

## Gerar no próprio computador

```
python3 tv/build.py saida
```
