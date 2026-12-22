#!/usr/bin/env python3
"""Gera classicos/catalogo.json. Só entra filme com licença conferida na página do Wikimedia Commons.
Regra: filmes dos EUA até 1930 (domínio público nos EUA e no Brasil) e curtas da Blender (CC BY, com crédito).
Os filmes mudos tocam SEM SOM: o filme é livre, mas a trilha gravada depois pode ter dono."""
import hashlib, json, os, urllib.parse as U
A = os.path.dirname(os.path.abspath(__file__)); B = "https://upload.wikimedia.org/wikipedia/commons/"
K, C, F, N, L = "Buster Keaton", "Carlitos", "Aventura e suspense", "Animações clássicas", "Animações Blender"
# arquivo no Commons | altura do original | título | título original | ano | minutos | grupo | sinopse
T = [x.split("|") for x in """
The General (1926).webm|1080|A General|The General|1926|76|K|Na Guerra Civil, um maquinista atravessa as linhas inimigas para recuperar a locomotiva e a mulher que ama.
Steamboat Bill Jr. (1928).webm|720|Marinheiro de Encomenda|Steamboat Bill, Jr.|1928|70|K|O filho desajeitado de um capitão tenta mostrar seu valor, até que um ciclone atinge a cidade.
Sherlock Jr. (1924).webm|1080|Sherlock Jr.|Sherlock Jr.|1924|44|K|Um projecionista que sonha em ser detetive entra no filme que está exibindo.
Our Hospitality (1923).webm|720|Nossa Hospitalidade|Our Hospitality|1923|74|K|Um rapaz volta à terra natal e descobre que é hóspede da família que jurou acabar com a dele.
Seven Chances (1925).webm|1080|Sete Chances|Seven Chances|1925|57|K|Para receber uma herança, ele precisa se casar até as sete da noite do mesmo dia.
Three Ages (1923).webm|720|As Três Idades|Three Ages|1923|64|K|A mesma história de amor contada na Idade da Pedra, em Roma e nos anos 1920.
One Week (1920).webm|720|Uma Semana|One Week|1920|24|K|Recém-casados montam uma casa pré-fabricada com as peças trocadas. Nada fica no lugar.
Cops (1922).webm|720|Policiais|Cops|1922|18|K|Uma confusão sem querer faz a polícia inteira da cidade correr atrás dele.
The Boat (1921).webm|360|O Barco|The Boat|1921|23|K|Uma família sai para navegar no barco feito em casa. O barco tem outros planos.
Hard Luck (1921).webm|360|Má Sorte|Hard Luck|1921|22|K|Sem dinheiro e sem rumo, um azarado se mete em uma aventura atrás da outra.
The Haunted House (1921).webm|360|A Casa Mal-Assombrada|The Haunted House|1921|21|K|Um bancário se esconde em uma casa cheia de armadilhas e falsos fantasmas.
The Kid (1921) by Charlie Chaplin.webm|720|O Garoto|The Kid|1921|68|C|Um vagabundo encontra um bebê abandonado e decide criá-lo.
The Gold Rush (1925).webm|360|Em Busca do Ouro|The Gold Rush|1925|95|C|No gelo do Alasca, um garimpeiro solitário encara a fome, o frio e a paixão.
The Immigrant (1917) by Charlie Chaplin.webm|1072|O Imigrante|The Immigrant|1917|24|C|A bordo de um navio para a América, ele conhece uma moça que também busca uma vida nova.
Easy Street (1917).webm|360|Rua Tranquila|Easy Street|1917|23|C|Ele vira policial justamente na rua mais perigosa da cidade.
The Rink (1916).webm|360|O Rinque|The Rink|1916|23|C|Garçom atrapalhado de dia, craque dos patins na hora do almoço.
The Pawnshop (1916) by Charlie Chaplin.webm|1080|A Casa de Penhores|The Pawnshop|1916|26|C|Um funcionário transforma a loja de penhores em um caos.
One A.M. (1916).webm|720|Uma da Madrugada|One A.M.|1916|27|C|Voltar para casa e chegar até a cama nunca foi tão difícil.
The Vagabond (1916).webm|360|O Vagabundo|The Vagabond|1916|26|C|Um violinista de rua ajuda uma jovem a escapar de quem a maltrata.
The Cure (1917).webm|720|A Cura|The Cure|1917|25|C|Um hóspede chega ao spa para se tratar e leva uma mala cheia de bebida.
The Adventurer (1917).webm|720|O Aventureiro|The Adventurer|1917|26|C|Um fugitivo salva pessoas do mar e acaba convidado para uma festa elegante.
Safety Last (1923).webm|720|O Homem Mosca|Safety Last!|1923|73|F|Para impressionar a noiva, um vendedor acaba escalando um prédio pelo lado de fora.
The Mark of Zorro 1920.webm|1080|A Marca do Zorro|The Mark of Zorro|1920|102|F|De dia, um nobre sem graça. À noite, o mascarado que defende os oprimidos.
The Thief of Bagdad (1924).webm|1080|O Ladrão de Bagdá|The Thief of Bagdad|1924|146|F|Um ladrão se apaixona por uma princesa e parte em busca de um tesouro mágico.
The Phantom of the Opera (1925).webm|1080|O Fantasma da Ópera|The Phantom of the Opera|1925|91|F|Nos porões da Ópera de Paris, uma figura mascarada quer transformar uma cantora em estrela.
The Hunchback of Notre Dame (1923).webm|1080|O Corcunda de Notre-Dame|The Hunchback of Notre Dame|1923|109|F|O sineiro da catedral arrisca tudo para proteger uma jovem acusada injustamente.
Dr. Jekyll and Mr. Hyde (1920).webm|360|O Médico e o Monstro|Dr. Jekyll and Mr. Hyde|1920|79|F|Um médico cria uma fórmula que liberta o pior lado dele.
The Lost World (1925) (640x480).webm|480|O Mundo Perdido|The Lost World|1925|68|F|Exploradores encontram um planalto na América do Sul onde os dinossauros ainda vivem.
Sunrise - A Song of Two Humans (1927).webm|1080|Aurora|Sunrise|1927|94|F|Tentado por outra mulher, um homem do campo quase destrói o próprio casamento.
The Great Train Robbery (1903).webm|1080|O Grande Roubo do Trem|The Great Train Robbery|1903|13|F|Bandidos assaltam um trem e fogem a cavalo. Um dos primeiros faroestes do cinema.
Winsor McCay (1914)Gertie the Dinosaur.webm|480|Gertie, a Dinossaura|Gertie the Dinosaur|1914|18|N|Um desenhista aposta que consegue dar vida a um dinossauro.
Feline Follies (1919).webm|480|Travessuras Felinas|Feline Follies|1919|4|N|Um gato apaixonado deixa a casa por conta dos ratos.
Felix the Cat - Felix in Hollywood (1923).webm|240|Félix em Hollywood|Felix in Hollywood|1923|8|N|O gato Félix tenta a sorte como astro de cinema.
Felix Revolts (1923).webm|480|A Revolta de Félix|Felix Revolts|1923|9|N|Maltratados pela cidade, os gatos resolvem entrar em greve.
"Birthday" (1922) Koko The Clown Cartoon (Fleischer Studios).webm|1440|O Aniversário de Koko|Birthday|1922|8|N|O palhaço Koko sai do tinteiro para mais uma confusão.
Big Buck Bunny 4K.webm|2250|Big Buck Bunny|Big Buck Bunny|2008|11|L|Um coelho gigante e gentil perde a paciência com três roedores valentões.
Sintel movie - Blender Fondation.ogv|872|Sintel|Sintel|2010|15|L|Uma jovem guerreira procura o filhote de dragão que foi tirado dela.
Cosmos Laundromat - First Cycle - Official Blender Foundation release.webm|858|Cosmos Laundromat|Cosmos Laundromat|2015|12|L|Uma ovelha sem esperança recebe uma proposta: viver todas as vidas que quiser.
Spring - Blender Open Movie.webm|858|Primavera|Spring|2019|8|L|Uma pastora e seu cachorro enfrentam espíritos antigos para trazer a primavera de volta.
Sprite Fright - Blender Open Movie-full movie.webm|858|Sprite Fright|Sprite Fright|2021|11|L|Jovens entram em uma floresta e descobrem criaturas fofas, e nada amigáveis.
Charge - Blender Open Movie-full movie.webm|1608|Charge|Charge|2022|4|L|Em um futuro sem energia, um homem invade uma fábrica de baterias.
Coffee Run - Blender Open Movie-full movie.webm|804|Coffee Run|Coffee Run|2020|3|L|Movida a café, uma jovem corre pelas lembranças de um relacionamento.
Elephants Dream (2006) 1080p24.webm|1080|Elephants Dream|Elephants Dream|2006|11|L|Dois homens exploram o interior de uma máquina que parece não ter fim.
Caminandes, Gran Dillama - Blender Foundation.webm|1080|Caminandes: Gran Dillama|Caminandes: Gran Dillama|2013|2|L|A lhama Koro quer a comida do outro lado da cerca elétrica.
Caminandes- Llama Drama - Short Movie.ogv|1080|Caminandes: Llama Drama|Caminandes: Llama Drama|2013|2|L|A lhama Koro só queria atravessar a estrada.
""".strip().split("\n")]
# cartazes de época (domínio público) e cartazes oficiais da Blender (CC BY), por título original: arquivo no Commons | largura
CARTAZ = dict((a, (b, int(c))) for a, b, c in (x.split("|") for x in """
The General|The general movie poster.jpg|662
Steamboat Bill, Jr.|Steamboat bill poster.jpg|720
Sherlock Jr.|Sherlock jr poster.jpg|1000
Our Hospitality|Our Hospitality (1923) Poster.jpg|606
Seven Chances|Seven Chances (poster, 1925).jpg|1121
Three Ages|3 Ages (1923) Poster.jpg|666
Cops|Cops 1922 poster.jpg|803
The Kid|The Kid (1921) poster.jpg|1991
The Gold Rush|Gold rush poster.jpg|3112
The Immigrant|CC The Immigrant 1917.JPG|600
Easy Street|CC Easy Street 1917.JPG|800
The Rink|The Rink (poster).jpg|1000
The Pawnshop|'The Pawnshop'.jpg|535
One A.M.|One A.M. poster.jpg|800
The Vagabond|The Vagabond (1916).jpg|665
The Cure|Cure 1917 Poster.jpg|800
The Adventurer|The Adventurer (film).jpg|1047
Safety Last!|Safety last poster.jpg|620
The Mark of Zorro|FairbanksMarkofZorro.jpg|1208
The Thief of Bagdad|Fairbanks Thief of Bagdad 1924 Miner Co Poster.jpg|857
The Phantom of the Opera|Phantom of the opera 1925 poster.jpg|753
The Hunchback of Notre Dame|The Hunchback of Notre Dame (theatrical poster, 1923).jpg|564
Dr. Jekyll and Mr. Hyde|Dr Jekyll and Mr Hyde 1920 poster.jpg|515
The Lost World|The Lost World (1925) - film poster (cropped).jpg|1825
Sunrise|Sunrise (Fox, 1927) Window Card.jpg|1852
The Great Train Robbery|The Great Train Robbery, Edwin S. Porter, Edison Films, 1903 Poster.jpg|325
Gertie the Dinosaur|Gertie the Dinosaur poster.jpg|1072
Big Buck Bunny|Big buck bunny poster big.jpg|1500
Sintel|Sintel poster.jpg|905
Spring|Spring2019AlphaPosterBlender.jpg|2267
Sprite Fright|Sprite Fright-movie poster.jpg|4525
Charge|Charge-movie poster.jpg|4525
Elephants Dream|ElephantsDreamPoster.jpg|4242
""".strip().split("\n")))
DESTAQUE = ["The Phantom of the Opera", "Sintel", "The Mark of Zorro", "The Kid", "Sprite Fright", "The Thief of Bagdad", "The Gold Rush"]
def cam(arq):
    n = arq.replace(" ", "_"); h = hashlib.md5(n.encode()).hexdigest(); return h[0] + "/" + h[:2] + "/", U.quote(n, safe="()!*,._-'")
def cartaz(orig):
    if orig not in CARTAZ: return None
    arq, larg = CARTAZ[orig]; d, q = cam(arq)
    return f"{B}thumb/{d}{q}/500px-{q}" if larg > 500 else B + d + q
G = {"K": K, "C": C, "F": F, "N": N, "L": L}; itens = []
for arq, alt, pt, orig, ano, mn, g, sin in T:
    n = arq.replace(" ", "_"); h = hashlib.md5(n.encode()).hexdigest(); p = h[0] + "/" + h[:2] + "/"; q = U.quote(n, safe="()!*,._-'"); alt = int(alt)
    tr = lambda r: f"{B}transcoded/{p}{q}/{q}.{r}p.vp9.webm"
    fontes = ([tr(480)] if alt >= 480 else []) + ([tr(360)] if alt >= 360 else []) + [B + p + q]
    livre = g == "L"
    assert livre or int(ano) <= 1930, arq
    itens.append({"id": h[:10], "titulo": pt, "original": orig, "ano": int(ano), "min": int(mn), "grupo": G[g], "sinopse": sin, "mudo": not livre,
        "licenca": "CC BY · Blender Foundation | studio.blender.org" if livre else "Domínio público", "pagina": "https://commons.wikimedia.org/wiki/File:" + q,
        "cartaz": cartaz(orig), "destaque": orig in DESTAQUE, "img": f"{B}thumb/{p}{q}/{330 if alt < 480 else 500}px--{q}.jpg", "hd": tr(720) if alt >= 720 else None, "fontes": fontes})
assert len({i["id"] for i in itens}) == len(itens)
json.dump({"versao": 1, "grupos": [K, C, F, N, L], "itens": itens}, open(A + "/catalogo.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
assert set(CARTAZ) <= {i["original"] for i in itens} and set(DESTAQUE) <= set(CARTAZ)
print(len(itens), "títulos,", sum(1 for i in itens if i["cartaz"]), "cartazes")
# carimbo de versão: o navegador nunca mistura página nova com app.js/catálogo antigos guardados
import re, os
_d = os.path.dirname(os.path.abspath(__file__)); _r = lambda n: open(os.path.join(_d, n), encoding="utf-8").read()
_js = re.sub(r'"catalogo\.json[^"]*"', '"catalogo.json?v=%s"' % hashlib.md5(_r("catalogo.json").encode()).hexdigest()[:8], _r("app.js"))
open(os.path.join(_d, "app.js"), "w", encoding="utf-8").write(_js)
_h = re.sub(r'app\.js[^"]*"', 'app.js?v=%s"' % hashlib.md5(_js.encode()).hexdigest()[:8], _r("index.html"))
open(os.path.join(_d, "index.html"), "w", encoding="utf-8").write(_h)
