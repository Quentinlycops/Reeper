#!/usr/bin/env python3
"""
Récupère sur les géoportails publics des communes et régions vaudoises (GeoMapFish,
services WFS ouverts) tout objet public identifiable : corbeilles, bancs, avaloirs,
regards, hydrants, fontaines, WC, places de jeux, arbres, défibrillateurs, bornes de
recharge, horodateurs, panneaux d'affichage…

Écrit data/officiel-vaud.json (même format compact que data/mobilier-vaud.json) et
data/officiel-sources.json (journal : portail, couche, nombre d'objets).

Aucune clé : uniquement des services publics. Les portails qui ne répondent pas sont ignorés.
"""
import html
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import date

# Géoportails à sonder. Les noms de serveurs internes (ogcserver) sont découverts automatiquement.
# (nom, adresse, préfixe des identifiants, plusieurs communes derrière une même adresse ?)
# Le préfixe reste fixe : il entre dans l'identifiant VD-<TYPE>-<préfixe><n°> affiché sur la carte.
# Liste vérifiée commune par commune via viageo.ch (« Liste des guichets cartographiques romands »).
PORTAILS = [
    ("Cartolacôte (district de Nyon)", "https://map.cartolacote.ch", "CAR", False),
    ("Ville de Lausanne", "https://map.lausanne.ch", "VIL", False),
    ("Nord vaudois", "https://www.mapnv.ch", "NOR", False),
    ("Carto Ouest (Ouest lausannois)", "https://map.carto-ouest.ch", "COU", False),
    ("CartoJuraLéman (région de Morges)", "https://map.cjl.ch", "CJL", False),
    ("Cartoriviera (Riviera)", "https://map.cartoriviera.ch", "RIV", False),
    ("Cartoriviera (Riviera)", "https://www.cartoriviera.ch", "RIV", False),
    ("Cartobroye (Broye)", "https://geo.cartobroye.ch", "BRO", False),
    ("geocommunes (via cartovalleedejoux.ch)", "https://www.cartovalleedejoux.ch", "VDJ", False),
    ("geocommunes (Chablais, Pays-d'Enhaut)", "https://aigle.geocommunes.ch", "GC", True),
    ("geocommunes (Nord vaudois)", "https://orges.geocommunes.ch", "GN", True),
    ("Lutry", "https://sit.lutry.ch", "LUT", False),
    ("Payerne", "https://geoweb.payerne.swiss", "PAY", False),
    ("SITSE", "https://plans.sitse.ch", "SSE", False),
    ("SIGIP", "https://www.sigip.ch", "SIG", False),
]
# Serveurs cantonaux ou fédéraux relayés par certains géoportails : hors sujet ici.
SERVEURS_IGNORES = r"ogc_vd_ch|geo_admin_ch|wmts|asitvd|^source for http|wms_fr|vaud_geoservice|eca-vaud|sitse-plans"

# Famille Reeper ← motif dans le nom de la couche
FAMILLES = [
    # Points d'intérêt Cartolacôte (thème « plan de ville ») : bâtiments et services publics
    ("BATP",  r"^poi_poi_bat"),
    ("CULT",  r"^poi_poi_culture"),
    ("ECOLE", r"^poi_poi_ecole"),
    ("ENF",   r"^poi_poi_enfance"),
    ("SANTE", r"^poi_poi_sante"),
    ("SPORT", r"^poi_poi_sport"),
    ("TRANSP", r"^poi_poi_transport"),
    ("AVAL",  r"chambre_grille|avaloir|grille_route|sac_route|sacs_route|^eu_grille$"),
    ("REG",   r"regards?_visite|regard_|^eu_chambre_comm$"),
    ("FEU",   r"signal_lumineux|feux?_(tricolore|circulation|signalisation)|carrefour_feux"),
    ("ECL",   r"eclairage|candelab|luminaire|lampadaire|point_lumineux|ecl_lum|^el_(point|mat|cand|lamp|ecl|lum)"),
    ("POUB",  r"corbeil|poubel|abfall"),
    ("CHIEN", r"mobilier_sacs|robidog|sac.*chien|canin"),
    ("BANC",  r"banc"),
    ("WC",    r"wc_|toilet"),
    ("FONT",  r"fontain"),
    ("JEUX",  r"aires?_jeux|poi_jeu$|places?_de_jeux|place_jeux|jeux_enfant"),
    ("HYD",   r"hydrant"),
    ("ARBRE", r"arbres_communaux|arbres_public_(remarquables|fruitiers|autres|remplacement)|spadom_arbres|arbre_isole"),
    ("DEFI",  r"defibril"),
    ("RECH",  r"recharges?_electrique|borne.*recharge|ladestation"),
    ("HORO",  r"horodateur"),
    ("TRI",   r"^poi_poi_dechets|eco_points|enterres_publics|points_collecte|dechetterie|ecopoint"),
    ("PANN",  r"mobilier_panneaux|panneaux_affichage"),
    ("VELO",  r"support_2roues|velo_parking|velo_pompe|borne_outils"),
    ("BOITE", r"boites_echange"),
]
EXCLURE = r"_label|abattage|projet|ancien|_futur|cluster|_l$|lignes?_"

LIBELLES = {
    "AVAL": "Avaloir / grille", "REG": "Regard (couvercle)", "ECL": "Éclairage public",
    "POUB": "Poubelle", "CHIEN": "Distributeur sacs à crottes", "BANC": "Banc public",
    "WC": "Toilettes publiques", "FONT": "Fontaine", "JEUX": "Place de jeux",
    "HYD": "Borne hydrante", "ARBRE": "Arbre public", "DEFI": "Défibrillateur",
    "RECH": "Borne de recharge", "HORO": "Horodateur", "TRI": "Point de collecte / tri",
    "PANN": "Panneau d'affichage", "SPORT": "Installation sportive", "FEU": "Feux de signalisation", "ARRET": "Arrêt de transports publics", "VELO": "Équipement vélo", "BOITE": "Boîte d'échange",
    "BATP": "Bâtiment public", "CULT": "Lieu culturel", "ECOLE": "École", "ENF": "Accueil de l'enfance",
    "SANTE": "Santé et secours", "TRANSP": "Gare, parking, transport",
}

UA = {"User-Agent": "reeper-carte-vaud/1.0 (donnees publiques)"}


def lire(url, delai=120):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=delai) as r:
        return r.read().decode("utf-8", "replace")


def serveurs_ogc(base):
    """GeoMapFish renvoie la liste de ses serveurs quand on en demande un qui n'existe pas."""
    try:
        lire(base + "/mapserv_proxy?SERVICE=WFS&REQUEST=GetCapabilities&ogcserver=__liste__", 30)
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf-8", "replace")
        m = re.search(r"existing: ([^)]+)\)", txt)
        if m:
            return [s.strip() for s in m.group(1).split(",")]
    except Exception:
        return []
    return [None]


def ch_vers_wgs(E, N):
    y = (E - 2600000) / 1e6
    x = (N - 1200000) / 1e6
    lon = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3
    lat = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.0140 * x ** 3
    return round(lat * 100 / 36, 6), round(lon * 100 / 36, 6)


def famille(nom):
    n = nom.lower()
    if re.search(EXCLURE, n):
        return None
    for code, motif in FAMILLES:
        if re.search(motif, n):
            return code
    return None


CHAMPS_INFO = r"^(designation|libelle|categorie|num|no_?$|numero|no_objet|no_ident|ident|id_|nom|name|ref|type|genre|essence|nom_rue|rue|adresse|commune|nom_commune)"


def objets(base, ogc, couche):
    q = {"SERVICE": "WFS", "VERSION": "1.1.0", "REQUEST": "GetFeature", "TYPENAME": couche, "SRSNAME": "EPSG:2056"}
    if ogc:
        q["ogcserver"] = ogc
    gml = lire(base + "/mapserv_proxy?" + urllib.parse.urlencode(q), 300)
    for m in re.finditer(r"<gml:featureMember>(.*?)</gml:featureMember>", gml, re.S):
        bloc = m.group(1)
        fid = re.search(r'gml:id="[^"]*?\.?([^".]+)"', bloc)
        pos = re.findall(r"<gml:pos(?:List)?[^>]*>([^<]+)<", bloc)
        if not pos:
            continue
        nombres = [float(v) for v in " ".join(pos).split()]
        xs, ys = nombres[0::2], nombres[1::2]
        if not xs:
            continue
        E, N = sum(xs) / len(xs), sum(ys) / len(ys)
        if E < 2400000 or N < 1000000:  # pas en MN95
            continue
        attrs = {}
        for k, v in re.findall(r"<ms:([a-z0-9_]+)>([^<]{1,80})</ms:", bloc, re.I):
            attrs[k.lower()] = html.unescape(v).strip()
        yield (fid.group(1) if fid else ""), E, N, attrs


def dans_canton(lat, lon, polys):
    """Test point-dans-polygone (contour du canton, data/canton-vaud.geojson)."""
    for poly in polys:
        anneau, dedans = poly[0], False
        j = len(anneau) - 1
        for i in range(len(anneau)):
            xi, yi = anneau[i]; xj, yj = anneau[j]
            if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-12) + xi:
                dedans = not dedans
            j = i
        if dedans:
            return True
    return False


def arrets_transports(journal):
    """Arrêts de transports publics (Office fédéral des transports, via api3.geo.admin.ch)."""
    polys = json.load(open("data/canton-vaud.geojson", encoding="utf-8"))["geometry"]["coordinates"]
    vus, sortie = set(), []
    for E0 in range(2490000, 2600000, 10000):
        for N0 in range(1110000, 1210000, 10000):
            offset = 0
            while True:
                url = ("https://api3.geo.admin.ch/rest/services/api/MapServer/identify?geometryType=esriGeometryEnvelope"
                       f"&geometry={E0},{N0},{E0 + 10000},{N0 + 10000}&sr=2056&tolerance=0&layers=all:ch.bav.haltestellen-oev"
                       f"&returnGeometry=true&geometryFormat=geojson&limit=200&offset={offset}&imageDisplay=1,1,1&mapExtent=0,0,1,1")
                try:
                    res = json.loads(lire(url, 60)).get("results", [])
                except Exception as e:
                    print(f"  arrêts {E0},{N0} : {e}", file=sys.stderr)
                    break
                for f in res:
                    pr = f.get("properties", {})
                    if f["id"] in vus or not pr.get("name") or "hors service" in (pr.get("betriebspunkttyp_fr") or ""):
                        continue
                    vus.add(f["id"])
                    c = f["geometry"]["coordinates"]
                    E, N = (c[0] if isinstance(c[0], list) else c)[:2]
                    lat, lon = ch_vers_wgs(E, N)
                    if not dans_canton(lat, lon, polys):
                        continue
                    info = " · ".join(x for x in [pr.get("name"), pr.get("verkehrsmittel_fr"), pr.get("tuabkuerzung")] if x)
                    sortie.append(["ARRET", lat, lon, f"OFT{f['id']}", info[:90]])
                if len(res) < 200:
                    break
                offset += 200
    journal.append({"portail": "Office fédéral des transports", "url": "https://api3.geo.admin.ch", "serveur": None,
                    "couche": "ch.bav.haltestellen-oev", "famille": "ARRET", "objets": len(sortie)})
    print(f"Arrêts de transports publics : {len(sortie)}", file=sys.stderr)
    return sortie


SPORTIF = re.compile(r"terrain|stade|patinoire|salle (de gym|multi)|centre sportif|complexe sportif|site sportif|piscine|skate|multisport", re.I)


def reclasser(it):
    """Points d'intérêt Cartolacôte : les WC vont avec les WC, les défibrillateurs (déjà fournis par la couche
    dédiée, plus complète) sont écartés.
    Certaines couches « places de jeux » mêlent stades, salles et patinoires : on les range à part.
    Les codes numériques sans signification (ex. 5008 sur mapnv) sont retirés du détail."""
    if it[0] == "BATP" and re.search(r"WC publi", it[4] or ""):
        it[0] = "WC"
    if it[0] == "SANTE" and re.search(r"D[ée]fibrillateur", it[4] or ""):
        return None
    if it[0] == "TRANSP" and re.search(r"Voiture en libre", it[4] or "", re.I):
        return None  # voitures en libre-service : inutiles pour Reeper (demande de Quentin, 17/12)
    if it[0] == "JEUX":
        if re.fullmatch(r"\d+", it[4] or ""):
            it[4] = ""
        if SPORTIF.search(it[4] or "") and not re.match(r"place de jeux", it[4], re.I):
            it[0] = "SPORT"
    return it


def principal():
    items, journal = [], []
    vus = set()
    for nom_portail, base, prefixe_portail, multi in PORTAILS:
        srv = [o for o in serveurs_ogc(base) if not (o and re.search(SERVEURS_IGNORES, o))]
        if not srv:
            print(f"{nom_portail} : injoignable", file=sys.stderr)
            continue
        for ogc in srv:
            q = {"SERVICE": "WFS", "VERSION": "1.1.0", "REQUEST": "GetCapabilities"}
            if ogc:
                q["ogcserver"] = ogc
            try:
                cap = lire(base + "/mapserv_proxy?" + urllib.parse.urlencode(q), 60)
            except Exception as e:
                print(f"{nom_portail}/{ogc} : {e}", file=sys.stderr)
                continue
            couches = re.findall(r"<FeatureType[^>]*>\s*<Name>([^<]+)</Name>", cap)
            for couche in couches:
                code = famille(couche)
                if not code:
                    continue
                cle = (base, ogc if multi else None, couche)
                if cle in vus:
                    continue
                vus.add(cle)
                n = 0
                try:
                    for fid, E, N, attrs in objets(base, ogc, couche):
                        lat, lon = ch_vers_wgs(E, N)
                        info = [v for k, v in attrs.items() if re.match(CHAMPS_INFO, k) and v and v.lower() not in ("null", "none")]
                        # Plusieurs communes derrière une adresse : le code du serveur (ai = Aigle…) évite les doublons d'identifiants.
                        prefixe = prefixe_portail + (re.sub(r"[^A-Z]", "", (ogc or "").split("-mapserver")[0].upper())[:6] if multi else "")
                        ident = f"{prefixe}{fid}"
                        if couche.startswith("poi_poi_"):
                            # Points d'intérêt Cartolacôte : la même couche existe en 5 versions (une par échelle)
                            # et ses numéros internes se répètent. Identifiant stable tiré de la position (au mètre).
                            ident = f"{prefixe}P{int(E) % 100000:05d}{int(N) % 100000:05d}"
                        items.append([code, lat, lon, ident, " · ".join(info[:3])[:90]])
                        n += 1
                except Exception as e:
                    print(f"  {couche} : {e}", file=sys.stderr)
                journal.append({"portail": nom_portail, "url": base, "serveur": ogc, "couche": couche, "famille": code, "objets": n})
                print(f"{nom_portail} · {couche} → {code} : {n}", file=sys.stderr)
                time.sleep(1)

    items += arrets_transports(journal)
    items = [it for it in (reclasser(it) for it in items) if it]

    # Doublons exacts (même objet publié dans deux couches)
    uniques, deja = [], set()
    for it in items:
        k = (it[0], round(it[1], 5), round(it[2], 5))
        if k in deja or (it[0], it[3]) in deja:
            continue
        deja.add(k); deja.add((it[0], it[3]))
        uniques.append(it)

    comptes = {}
    for it in uniques:
        comptes[it[0]] = comptes.get(it[0], 0) + 1
    # Les couches très denses (regards, hydrants, arbres) vont dans un second fichier,
    # chargé par la carte seulement quand on les affiche.
    LOURDS = {"REG", "HYD", "ARBRE"}
    legers = [it for it in uniques if it[0] not in LOURDS]
    lourds = [it for it in uniques if it[0] in LOURDS]
    entete = {"maj": date.today().isoformat(), "libelle": "Géoportails des communes vaudoises",
              "source": "Géoportails publics des communes vaudoises", "types": LIBELLES}
    with open("data/officiel-vaud.json", "w", encoding="utf-8") as f:
        json.dump(dict(entete, comptes=comptes, differes={c: comptes[c] for c in LOURDS if c in comptes},
                       fichier_differe="./data/officiel-vaud-reseaux.json", items=legers),
                  f, ensure_ascii=False, separators=(",", ":"))
    with open("data/officiel-vaud-reseaux.json", "w", encoding="utf-8") as f:
        json.dump(dict(entete, items=lourds), f, ensure_ascii=False, separators=(",", ":"))
    with open("data/officiel-sources.json", "w", encoding="utf-8") as f:
        json.dump(journal, f, ensure_ascii=False, indent=1)
    print(f"Total : {len(uniques)} objets officiels", file=sys.stderr)


if __name__ == "__main__":
    principal()
