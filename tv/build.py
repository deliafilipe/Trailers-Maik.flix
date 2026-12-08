#!/usr/bin/env python3
"""Gera os pacotes do Maik.Flix a partir do mesmo código (src/):
   LG webOS  -> com.filipe.flixtv_<versão>_all.ipk
   Samsung   -> MaikFlix-Samsung_<versão>/ (projeto Tizen) + .zip + .wgt (sem assinatura)"""
import json, os, shutil, subprocess, sys, tarfile, io, zipfile, time
B = os.path.dirname(os.path.abspath(__file__))
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
STORE = "--store" in sys.argv          # versão para a LG Content Store (só o .ipk)
SRC, TZ, OUT = B + "/src", B + "/tizen", ARGS[0] if ARGS else B + "/out"
os.makedirs(OUT, exist_ok=True)
ver = json.load(open(SRC + "/appinfo.json"))["version"]
NOW = int(os.environ.get("SOURCE_DATE_EPOCH") or time.time())   # data fixa nos pacotes quando definida

def tar_gz(files):                      # files: [(arcname, bytes|None for dir)]
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode="w:gz") as t:
        for name, data in files:
            ti = tarfile.TarInfo(name); ti.uid = ti.gid = 0; ti.uname = ti.gname = "root"; ti.mtime = NOW
            if data is None: ti.type = tarfile.DIRTYPE; ti.mode = 0o755; t.addfile(ti)
            else: ti.size = len(data); ti.mode = 0o644; t.addfile(ti, io.BytesIO(data))
    return bio.getvalue()

def ar(path, members):
    with open(path, "wb") as f:
        f.write(b"!<arch>\n")
        for name, data in members:
            hdr = "%-16s%-12d%-6d%-6d%-8s%-10d`\n" % (name, NOW, 0, 0, "100644", len(data))
            f.write(hdr.encode()); f.write(data)
            if len(data) % 2: f.write(b"\n")

def store_cfg(data):                   # loja: liga o modo loja e codifica as chaves de serviço (pede o checklist da LG)
    import base64, re
    t = data.decode("utf-8")
    def enc(m):
        v = m.group(2)
        return m.group(1) + '"~' + base64.b64encode(v[::-1].encode()).decode() + '"'
    for k in ("tmdbApiKey", "apiKey", "anonKey"):
        t, n = re.subn(r'(\b' + k + r':)"([^"~][^"]*)"', enc, t)
    assert t.rstrip().endswith("};")
    t = t.rstrip()[:-2] + ",store:true};\n"
    return t.encode("utf-8")

def stamp_ver(data):                   # grava a versão no app.js (a TV nem sempre consegue ler o appinfo.json)
    assert b'/*@APPVER*/""' in data
    return data.replace(b'/*@APPVER*/""', ('"%s"' % ver).encode(), 1)

# ---------------- LG ----------------
APP = "usr/palm/applications/com.filipe.flixtv"
files = [("usr", None), ("usr/palm", None), ("usr/palm/applications", None), (APP, None),
         ("usr/palm/packages", None), ("usr/palm/packages/com.filipe.flixtv", None),
         ("usr/palm/packages/com.filipe.flixtv/packageinfo.json",
          json.dumps({"id": "com.filipe.flixtv", "version": ver, "app": "com.filipe.flixtv"}, indent=2).encode())]
for d, _, fs in sorted(os.walk(SRC)):
    rel = os.path.relpath(d, SRC)
    if rel != ".": files.append((APP + "/" + rel, None))
    for f in sorted(fs):
        data = open(os.path.join(d, f), "rb").read()
        if rel == "." and f == "app.js": data = stamp_ver(data)
        if STORE and rel == "." and f == "config.js": data = store_cfg(data)
        files.append((APP + "/" + (f if rel == "." else rel + "/" + f), data))
data_tgz = tar_gz(files)
size_kb = sum(len(x[1]) for x in files if x[1]) // 1024
ctl = open(B + "/lgmeta/control").read()
ctl = "\n".join(("Version: " + ver) if l.startswith("Version:") else ("Installed-Size: %d" % size_kb) if l.startswith("Installed-Size:") else l for l in ctl.splitlines()) + "\n"
ipk = OUT + "/com.filipe.flixtv_%s_all.ipk" % ver
ar(ipk, [("debian-binary", b"2.0\n"), ("control.tar.gz", tar_gz([("control", ctl.encode())])), ("data.tar.gz", data_tgz)])

if STORE:
    print("versão", ver, "(LG Content Store)"); print(" ", ipk); sys.exit(0)

# ---------------- Samsung ----------------
proj = OUT + "/MaikFlix-Samsung_" + ver
shutil.rmtree(proj, ignore_errors=True)
shutil.copytree(SRC, proj, ignore=shutil.ignore_patterns("appinfo.json", "largeIcon.png"))
for f in ["tizen.js", "tizen.css", "icon.png", ".project", ".tproject"]: shutil.copy(TZ + "/" + f, proj + "/" + f)
_js = stamp_ver(open(proj + "/app.js", "rb").read())
open(proj + "/app.js", "wb").write(_js)
open(proj + "/config.xml", "w").write(open(TZ + "/config.xml.in").read().replace("@VERSION@", ver))
h = open(proj + "/index.html", encoding="utf-8").read()
assert '<link rel="stylesheet" href="style.css">' in h and '<script src="config.js"></script>' in h
h = h.replace('<link rel="stylesheet" href="style.css">', '<link rel="stylesheet" href="style.css">\n<link rel="stylesheet" href="tizen.css">', 1)
h = h.replace('<script src="config.js"></script>',
              '<script src="$WEBAPIS/webapis/webapis.js"></script>\n  <script src="tizen.js"></script>\n  <script src="config.js"></script>', 1)
open(proj + "/index.html", "w", encoding="utf-8").write(h)
def zipdir(path, root, skip=()):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for d, _, fs in sorted(os.walk(root)):
            for f in sorted(fs):
                rel = os.path.relpath(os.path.join(d, f), root)
                if rel in skip: continue
                z.write(os.path.join(d, f), rel)
zipdir(OUT + "/MaikFlix-Samsung_%s_projeto.zip" % ver, proj)
zipdir(OUT + "/MaikFlix_%s_sem-assinatura.wgt" % ver, proj, skip=(".project", ".tproject"))
print("versão", ver); [print(" ", f) for f in sorted(os.listdir(OUT))]
