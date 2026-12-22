#!/usr/bin/env python3
"""Gera msx/app/index.html: o Maik Player da TV aberto como site (GitHub Pages) dentro do Media Station X.
   Usa os mesmos arquivos de tv/src/ (sempre a versão do GitHub). Rode de novo se mudar tv/src/index.html."""
import base64, hashlib, os
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOT = 'window.MF_WEB = "msx";'
# no site, só rodam os scripts do próprio Maik Player (o login e a lista ficam no navegador desta origem)
CSP = ('<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'sha256-'
       + base64.b64encode(hashlib.sha256(BOOT.encode()).digest()).decode() + '\'; style-src \'self\' \'unsafe-inline\'; '
       'img-src * data: blob:; media-src * data: blob:; font-src \'self\' data:; connect-src \'self\' https: wss: blob: data:; worker-src \'self\' blob:; '
       'frame-src \'self\' https://www.youtube.com https://www.youtube-nocookie.com; object-src \'none\'; form-action \'none\'">\n')
h = open(R + "/tv/src/index.html", encoding="utf-8").read()
h = h.replace("<head>\n", '<head>\n<base href="../../tv/src/">\n' + CSP + '<script>' + BOOT + '</script>\n', 1)
h = h.replace('<link rel="stylesheet" href="style.css">', '<link rel="stylesheet" href="style.css">\n<link rel="stylesheet" href="../tizen/tizen.css">', 1)
h = h.replace('<script src="config.js"></script>', '<script src="../tizen/tizen.js"></script>\n  <script src="config.js"></script>', 1)
assert "../tizen/tizen.js" in h and "<base " in h
open(R + "/msx/app/index.html", "w", encoding="utf-8").write(h)
print("ok: msx/app/index.html")
