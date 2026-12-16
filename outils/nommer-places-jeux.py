#!/usr/bin/env python3
"""
Donne un nom à chaque place de jeux de la carte vaudoise, et l'écrit dans
data/noms-places-jeux.json, lu par la carte et par l'application.

Les communes ne numérotent pas leurs places de jeux : elles les désignent par un nom
(« place de jeux du parc des Rocailles », « place de jeux de l'école de Begnins »…).
Pour retrouver ce nom, on essaie dans l'ordre :
  1. le nom relevé sur le site de la commune (data/noms-places-jeux-communes.json,
     tenu à la main à partir des sites communaux : il a toujours la priorité) ;
  2. le nom porté par la place elle-même (OpenStreetMap ou géoportail communal) ;
  3. le lieu qui l'entoure : parc, école, place, centre communal, quartier (OpenStreetMap) ;
  4. la rue la plus proche, d'après le Répertoire officiel des rues (swisstopo).
Le numéro VD-JEUX-… reste l'identifiant interne de Reeper.

Les noms déjà trouvés sont gardés d'une fois sur l'autre : seules les nouvelles places
sont recherchées. Aucune clé n'est nécessaire.
"""
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

UA = {"User-Agent": "reeper-carte-vaud/1.0 (donnees publiques)"}
SORTIE = "data/noms-places-jeux.json"
MANUEL = "data/noms-places-jeux-communes.json"
OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
GENERIQUE = re.compile(r"^(place de jeux?|places? de jeux|aire de jeux|playground|spielplatz|\d+)?$", re.I)


def lire_json(url, data=None, delai=120):
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=delai) as r:
        return json.load(r)


def overpass(requete):
    corps = urllib.parse.urlencode({"data": requete}).encode()
    for essai in range(3):
        for url in OVERPASS:
            try:
                res = lire_json(url, corps, 300)
                if "error" in (res.get("remark") or "").lower():
                    raise RuntimeError(res["remark"])
                return res
            except Exception as e:
                print(f"  {url} : {e}", file=sys.stderr)
        time.sleep(20 * (essai + 1))
    raise RuntimeError("Overpass injoignable")


def distance_m(lat1, lon1, lat2, lon2):
    k = 111320.0
    return math.hypot((lat2 - lat1) * k, (lon2 - lon1) * k * math.cos(math.radians(lat1)))


def dans_poly(lat, lon, anneau):
    dedans, j = False, len(anneau) - 1
    for i in range(len(anneau)):
        yi, xi = anneau[i]; yj, xj = anneau[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-12) + xi:
            dedans = not dedans
        j = i
    return dedans


def dist_segment(lat, lon, a, b):
    """Distance (m) du point au segment a-b (coordonnées [lat, lon])."""
    k = 111320.0
    c = math.cos(math.radians(lat))
    ax, ay = (a[1] - lon) * k * c, (a[0] - lat) * k
    bx, by = (b[1] - lon) * k * c, (b[0] - lat) * k
    dx, dy = bx - ax, by - ay
    t = 0 if dx == dy == 0 else max(0, min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)))
    return math.hypot(ax + t * dx, ay + t * dy)


def dist_ligne(lat, lon, pts):
    if len(pts) == 1:
        return distance_m(lat, lon, pts[0][0], pts[0][1])
    return min(dist_segment(lat, lon, pts[i], pts[i + 1]) for i in range(len(pts) - 1))


# ---------------------------------------------------------------- lieux nommés (OSM)
GENRES = [
    # (filtre Overpass, préfixe ajouté si le nom ne le dit pas déjà, mot-clé qui le dit, test sur les attributs OSM)
    ('nwr[leisure~"^(park|garden|recreation_ground|common)$"][name]', "parc", r"parc|jardin|square|promenade|esplanade|prom\.|bois|rive|quai|plage",
     lambda t: t.get("leisure") in ("park", "garden", "recreation_ground", "common")),
    ('nwr[amenity~"^(school|kindergarten)$"][name]', "école", r"[ée]cole|coll[èe]ge|gymnase|[ée]tablissement|garderie|cr[èe]che|campus|ep[sh]? |apems?|uapes?",
     lambda t: t.get("amenity") in ("school", "kindergarten")),
    ('nwr[amenity~"^(community_centre|townhall|social_facility|place_of_worship)$"][name]', "", "",
     lambda t: t.get("amenity") in ("community_centre", "townhall", "social_facility", "place_of_worship")),
    ('nwr[place=square][name];nwr[highway=pedestrian][area=yes][name]', "place", r"place|square|esplanade",
     lambda t: t.get("place") == "square" or t.get("highway") == "pedestrian"),
    ('nwr[leisure~"^(sports_centre|beach_resort)$"][name];nwr[natural=beach][name]', "", "",
     lambda t: t.get("leisure") in ("sports_centre", "beach_resort") or t.get("natural") == "beach"),
    ('nwr[landuse=residential][name]', "quartier", r"", lambda t: t.get("landuse") == "residential"),
]


def lieux_nommes():
    """Parcs, écoles, places… nommés, lus par tuiles : une seule requête par tuile pour ménager Overpass."""
    lieux, vus = [], set()
    S, W, N, E, n = 46.18, 6.06, 46.99, 7.25, 6
    tuiles = [(S + (N - S) * i / n, W + (E - W) * j / n, S + (N - S) * (i + 1) / n, W + (E - W) * (j + 1) / n)
              for i in range(n) for j in range(n)]
    for t, bbox in enumerate(tuiles):
        b = ",".join(f"{x:.4f}" for x in bbox)
        corps = ";".join(f + f"({b})" for g in GENRES for f in g[0].split(";") if f)
        res = overpass(f"[out:json][timeout:180];({corps};);out geom tags qt;")
        for el in res.get("elements", []):
            tags = el.get("tags") or {}
            nom = tags.get("name")
            cle = (el["type"], el["id"])
            if not nom or cle in vus:
                continue
            rang = next((r for r, g in enumerate(GENRES) if g[3](tags)), None)
            if rang is None:
                continue
            vus.add(cle)
            anneaux = []
            if el["type"] == "way" and el.get("geometry"):
                anneaux.append([[p["lat"], p["lon"]] for p in el["geometry"]])
            elif el["type"] == "relation":
                for m in el.get("members", []):
                    if m.get("role") == "outer" and m.get("geometry"):
                        anneaux.append([[p["lat"], p["lon"]] for p in m["geometry"]])
            elif el["type"] == "node":
                anneaux.append([[el["lat"], el["lon"]]])
            if anneaux:
                _, prefixe, motcle, _ = GENRES[rang]
                lieux.append({"nom": nom, "prefixe": prefixe, "motcle": motcle, "rang": rang, "anneaux": anneaux})
        print(f"  tuile {t + 1}/{len(tuiles)} : {len(lieux)} lieux nommés", file=sys.stderr)
        time.sleep(5)
    return lieux


def index_grille(lieux, pas=0.01):
    grille = {}
    for i, l in enumerate(lieux):
        lats = [p[0] for a in l["anneaux"] for p in a]
        lons = [p[1] for a in l["anneaux"] for p in a]
        for gx in range(int(min(lats) / pas) - 1, int(max(lats) / pas) + 2):
            for gy in range(int(min(lons) / pas) - 1, int(max(lons) / pas) + 2):
                grille.setdefault((gx, gy), []).append(i)
    return grille


def libelle(lieu):
    nom = lieu["nom"].strip()
    if lieu["prefixe"] and not re.search(lieu["motcle"], nom, re.I):
        if lieu["prefixe"] == "école":
            nom = "école " + ("d'" if re.match(r"[aeiouyhéèêAEIOUYHÉ]", nom) else "de ") + nom
        elif lieu["prefixe"] == "quartier":
            nom = "quartier " + nom
        elif lieu["prefixe"] == "parc":
            nom = "parc " + nom
        else:
            nom = lieu["prefixe"] + " " + nom
    return nom[:1].upper() + nom[1:]


def lieu_englobant(lat, lon, lieux, grille, pas=0.01):
    meilleurs = []
    for i in grille.get((int(lat / pas), int(lon / pas)), []):
        l = lieux[i]
        for a in l["anneaux"]:
            if len(a) >= 4 and dans_poly(lat, lon, a):
                d = 0
            elif l["rang"] <= 3:
                d = dist_ligne(lat, lon, a)
            else:
                continue
            seuil = 35 if len(a) >= 4 else 60  # proche du bord d'un parc / d'un point nommé
            if d <= seuil:
                meilleurs.append((d > 0, l["rang"], d, l))
    if not meilleurs:
        return None
    meilleurs.sort(key=lambda m: m[:3])
    return libelle(meilleurs[0][3])


# ---------------------------------------------------------------- rue la plus proche (swisstopo)
def lignes_de(g):
    """Toutes les suites de points [lon, lat] d'une géométrie GeoJSON."""
    t, c = g.get("type"), g.get("coordinates") or []
    if t == "GeometryCollection":
        return [l for sous in g.get("geometries", []) for l in lignes_de(sous)]
    if t == "Point":
        return [[c]]
    if t in ("LineString", "MultiPoint"):
        return [c]
    if t in ("MultiLineString", "Polygon"):
        return c
    if t == "MultiPolygon":
        return [r for poly in c for r in poly]
    return []


def rue_proche(lat, lon):
    d = 0.003
    url = ("https://api3.geo.admin.ch/rest/services/api/MapServer/identify?geometryType=esriGeometryPoint"
           f"&geometry={lon},{lat}&sr=4326&layers=all:ch.swisstopo.amtliches-strassenverzeichnis&tolerance=180"
           f"&mapExtent={lon - d},{lat - d},{lon + d},{lat + d}&imageDisplay=1000,1000,96"
           "&returnGeometry=true&geometryFormat=geojson&lang=fr")
    for essai in range(3):
        try:
            res = lire_json(url, delai=60).get("results", [])
            break
        except Exception:
            time.sleep(3 * (essai + 1))
    else:
        return None, None
    meilleur = None
    for f in res:
        p = f.get("properties") or {}
        if p.get("str_status") not in (None, "bestehend") or not p.get("stn_label"):
            continue
        lignes = lignes_de(f.get("geometry") or {})
        if not lignes:
            continue
        dmin = min(dist_ligne(lat, lon, [[c[1], c[0]] for c in l]) for l in lignes if l)
        if meilleur is None or dmin < meilleur[0]:
            meilleur = (dmin, p["stn_label"], p.get("com_name"))
    if not meilleur or meilleur[0] > 150:
        return None, None
    return meilleur[1], meilleur[2]


# ---------------------------------------------------------------- programme
def places():
    """[(id, lat, lon, nom porté)] pour toutes les places de jeux de la carte."""
    sortie = []
    for fichier, prefixe in (("data/mobilier-vaud.json", ""), ("data/officiel-vaud.json", "")):
        if not os.path.exists(fichier):
            continue
        for it in json.load(open(fichier, encoding="utf-8"))["items"]:
            if it[0] == "JEUX":
                sortie.append((prefixe + it[3], it[1], it[2], it[4] or ""))
    return sortie


def nettoyer(nom):
    nom = re.sub(r"^place de jeux\s*[,:–-]\s*", "", (nom or "").strip(), flags=re.I).replace("`", "'")
    return "" if GENERIQUE.match(nom) else nom


def affichage(v):
    """Texte inscrit dans la fiche de la place (colonne « détail » des fichiers de la carte)."""
    nom, source, commune = v
    if source == "rue" and commune:
        return f"{nom}, {commune}"[:90]
    return nom[:90]


def inscrire(noms):
    """Inscrit les noms dans les fichiers lus par la carte et par l'application."""
    for fichier in ("data/mobilier-vaud.json", "data/officiel-vaud.json"):
        if not os.path.exists(fichier):
            continue
        d = json.load(open(fichier, encoding="utf-8"))
        for it in d["items"]:
            if it[0] == "JEUX" and it[3] in noms:
                it[4] = affichage(noms[it[3]])
        with open(fichier, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, separators=(",", ":"))


def principal():
    connus = json.load(open(SORTIE, encoding="utf-8")) if os.path.exists(SORTIE) else {}
    connus = connus.get("noms", connus)
    manuel = json.load(open(MANUEL, encoding="utf-8")).get("places", []) if os.path.exists(MANUEL) else []
    toutes = places()
    print(f"{len(toutes)} places de jeux", file=sys.stderr)

    noms = {}
    # 1. noms relevés sur les sites des communes : la place la plus proche (≤ 80 m) les reçoit
    for m in manuel:
        proches = sorted(((distance_m(m["lat"], m["lon"], p[1], p[2]), p) for p in toutes), key=lambda x: x[0])
        if proches and proches[0][0] <= 80:
            noms[proches[0][1][0]] = [m["nom"], "commune", m.get("commune", "")]
    # 2. nom porté par la place
    for pid, lat, lon, porte in toutes:
        if pid in noms:
            continue
        n = nettoyer(porte)
        if pid in connus and connus[pid][1] not in ("source", "commune") and porte == affichage(connus[pid]):
            noms[pid] = connus[pid]  # nom déjà inscrit lors d'un passage précédent
        elif n:
            noms[pid] = [n, "source", ""]
        elif pid in connus and connus[pid][1] not in ("source", "commune"):
            noms[pid] = connus[pid]  # déjà trouvé une fois : on le garde
    # Places sans nom, et places nommées seulement d'après la rue (on tente de trouver mieux)
    a_chercher = [p for p in toutes if p[0] not in noms or noms[p[0]][1] == "rue"]
    print(f"{len(a_chercher)} places à nommer ou à préciser", file=sys.stderr)

    # 3. lieu englobant (si OpenStreetMap répond ; sinon on passe à la rue)
    reste = a_chercher
    if a_chercher:
        try:
            if os.environ.get("NOMMER_SANS_OSM"):
                raise RuntimeError("désactivé (NOMMER_SANS_OSM)")
            lieux = lieux_nommes()
        except Exception as e:
            print(f"  lieux nommés indisponibles : {e}", file=sys.stderr)
            lieux = None
        if lieux:
            grille = index_grille(lieux)
            reste = []
            for pid, lat, lon, porte in a_chercher:
                l = lieu_englobant(lat, lon, lieux, grille)
                if l:
                    noms[pid] = [l, "lieu", ""]
                else:
                    reste.append((pid, lat, lon, porte))
            print(f"  {len(a_chercher) - len(reste)} nommées par le lieu", file=sys.stderr)
    # 4. rue la plus proche (seulement pour celles qui n'en ont pas encore)
    reste = [p for p in reste if p[0] not in noms]
    with ThreadPoolExecutor(6) as ex:
        for (pid, lat, lon, _), (rue, commune) in zip(reste, ex.map(lambda p: rue_proche(p[1], p[2]), reste)):
            if rue:
                noms[pid] = [rue, "rue", commune or ""]
    print(f"  {sum(1 for p in reste if p[0] in noms)} nommées par la rue", file=sys.stderr)

    comptes = {}
    for v in noms.values():
        comptes[v[1]] = comptes.get(v[1], 0) + 1
    with open(SORTIE, "w", encoding="utf-8") as f:
        json.dump({"maj": time.strftime("%Y-%m-%d"),
                   "explication": "Nom de chaque place de jeux. source = nom porté par la place ; commune = relevé sur le site de la commune ; "
                                  "lieu = parc, école ou place qui l'entoure (OpenStreetMap) ; rue = rue la plus proche (Répertoire officiel des rues, swisstopo).",
                   "comptes": comptes, "noms": noms}, f, ensure_ascii=False, separators=(",", ":"))
    inscrire(noms)
    print(f"Total : {len(noms)} / {len(toutes)} places nommées {comptes}", file=sys.stderr)


if __name__ == "__main__":
    principal()
