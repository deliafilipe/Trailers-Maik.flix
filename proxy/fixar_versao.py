#!/usr/bin/env python3
"""Grava em termux.sh o commit e o SHA-256 de worker.js e casa.mjs.
Rode depois de commitar mudanças nesses arquivos; em seguida, commite o termux.sh."""
import hashlib, os, re, subprocess
D = os.path.dirname(os.path.abspath(__file__))
FILES = ["proxy/worker.js", "proxy/casa.mjs"]
R = os.path.dirname(D)
git = lambda *a: subprocess.check_output(["git", "-C", R, *a])
assert not git("status", "--porcelain", "--", *FILES).strip(), "commite worker.js e casa.mjs antes"
v = git("log", "-1", "--format=%H", "--", *FILES).decode().strip()
s = {f: hashlib.sha256(git("show", v + ":" + f)).hexdigest() for f in FILES}
p = os.path.join(D, "termux.sh")
t = open(p, encoding="utf-8").read()
for k, x in (("VERSAO", v), ("SOMA_WORKER", s[FILES[0]]), ("SOMA_CASA", s[FILES[1]])):
    t, n = re.subn(r'(?m)^%s="[^"]*"$' % k, '%s="%s"' % (k, x), t)
    assert n == 1, k
open(p, "w", encoding="utf-8").write(t)
print(v[:12], s)
