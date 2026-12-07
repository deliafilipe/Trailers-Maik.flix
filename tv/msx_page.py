#!/usr/bin/env python3
"""Gera msx/app/index.html: o Maik.Flix da TV aberto como site (GitHub Pages) dentro do Media Station X.
   Usa os mesmos arquivos de tv/src/ (sempre a versão do GitHub). Rode de novo se mudar tv/src/index.html."""
import os
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
h = open(R + "/tv/src/index.html", encoding="utf-8").read()
h = h.replace("<head>\n", '<head>\n<base href="../../tv/src/">\n<script>window.MF_WEB = "msx";</script>\n', 1)
h = h.replace('<link rel="stylesheet" href="style.css">', '<link rel="stylesheet" href="style.css">\n<link rel="stylesheet" href="../tizen/tizen.css">', 1)
h = h.replace('<script src="config.js"></script>', '<script src="../tizen/tizen.js"></script>\n  <script src="config.js"></script>', 1)
assert "../tizen/tizen.js" in h and "<base " in h
open(R + "/msx/app/index.html", "w", encoding="utf-8").write(h)
print("ok: msx/app/index.html")
