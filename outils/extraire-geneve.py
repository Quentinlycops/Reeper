#!/usr/bin/env python3
"""
Canton de Genève : récupère les données publiques du SITG (Système d'information du territoire
à Genève, services ArcGIS ouverts de vector.sitg.ge.ch, sans clé) et les met au format de la carte
Reeper.

Écrit :
  data/officiel-geneve.json            objets publics « légers » (poubelles, bancs, WC, parcs, écoles…)
  data/geneve-avaloirs.json            grilles d'avaloirs (chargées à la demande)
  data/geneve-regards.json             regards et chambres d'assainissement (à la demande)
  data/geneve-signalisation.json       supports de signalisation routière et leurs panneaux (à la demande)
  data/geneve-arbres.json              arbres isolés du domaine public (inventaire cantonal, à la demande)
  data/communes-geneve.json            45 communes : nom affiché, position de l'étiquette, NPA, n° OFS
  data/canton-geneve.geojson           contour du canton (swisstopo)
  data/adresses-geneve.json            toutes les adresses officielles (mensuration officielle, SITG)
  reeper-streets-geneve.js             rues officielles par commune (Répertoire officiel des rues, swisstopo)
  data/geneve-sources.json             journal : couche, nombre d'objets, niveau d'accès SITG

Usage :  python outils/extraire-geneve.py            (tout)
         python outils/extraire-geneve.py objets     (seulement les objets publics)
         python outils/extraire-geneve.py base       (communes, contour, rues, adresses)
"""
import csv
import io
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from datetime import date

SITG = "https://vector.sitg.ge.ch/arcgis/rest/services/%s/FeatureServer/0/query"
UA = {"User-Agent": "reeper-carte/1.0 (donnees publiques)"}


def lire(url, delai=180, essais=4):
    for i in range(essais):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=delai) as r:
                return r.read()
        except Exception as e:
            if i == essais - 1:
                raise
            print(f"  nouvel essai ({e})", file=sys.stderr)
            time.sleep(5 * (i + 1))


def ch_vers_wgs(E, N):
    """MN95 (EPSG:2056) → WGS84, formules approchées de swisstopo (précision ~1 m)."""
    y = (E - 2600000) / 1e6
    x = (N - 1200000) / 1e6
    lon = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3
    lat = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.0140 * x ** 3
    return round(lat * 100 / 36, 6), round(lon * 100 / 36, 6)


def interroger(service, where="1=1", champs="*", centroide=False):
    """Toutes les entités d'une couche SITG, page par page. Renvoie (attributs, E, N)."""
    offset, page = 0, 2000
    while True:
        q = {"where": where, "outFields": champs, "outSR": "2056", "f": "json",
             "resultOffset": offset, "resultRecordCount": page, "orderByFields": "OBJECTID"}
        if centroide:
            q["returnCentroid"] = "true"
            q["returnGeometry"] = "false"
        d = json.loads(lire(SITG % service + "?" + urllib.parse.urlencode(q)))
        if "error" in d:
            # certaines couches n'ont pas de champ OBJECTID : on retente sans tri
            if "orderByFields" in q and offset == 0:
                q.pop("orderByFields")
                d = json.loads(lire(SITG % service + "?" + urllib.parse.urlencode(q)))
            if "error" in d:
                raise RuntimeError(f"{service} : {d['error']}")
        feats = d.get("features", [])
        for f in feats:
            g = f.get("centroid") or f.get("geometry") or {}
            if "x" in g:
                E, N = g["x"], g["y"]
            elif g.get("points"):
                E, N = g["points"][0][:2]
            elif g.get("paths"):
                pts = [p for chemin in g["paths"] for p in chemin]
                E, N = pts[len(pts) // 2][:2]
            elif g.get("rings"):
                pts = g["rings"][0]
                E, N = sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
            else:
                continue
            yield f.get("attributes", {}), E, N
        if len(feats) < page and not d.get("exceededTransferLimit"):
            break
        offset += len(feats)
        if not feats:
            break


def txt(v):
    if v is None:
        return ""
    v = re.sub(r"\s+", " ", str(v)).strip()
    return "" if v in ("-", "None", "null", "NULL") else v


def joindre(*morceaux, n=90):
    return " · ".join(m for m in (txt(x) for x in morceaux) if m)[:n]


def pos_id(prefixe, E, N):
    """Identifiant stable tiré de la position (au mètre), quand la couche n'a pas de numéro propre."""
    return f"{prefixe}{int(E) % 100000:05d}{int(N) % 100000:05d}"


LIBELLES = {
    "AVAL": "Avaloir / grille", "REG": "Regard (couvercle)", "ECL": "Éclairage public",
    "POUB": "Poubelle", "CHIEN": "Distributeur sacs à crottes / zone chiens", "BANC": "Banc public",
    "WC": "Toilettes publiques", "FONT": "Fontaine", "JEUX": "Place de jeux", "HYD": "Borne hydrante",
    "ARBRE": "Arbre public", "DEFI": "Défibrillateur", "TRI": "Point de collecte / tri",
    "SPORT": "Installation sportive", "FEU": "Feux de signalisation", "ARRET": "Arrêt de transports publics",
    "VELO": "Équipement vélo", "BATP": "Bâtiment public", "CULT": "Lieu culturel", "ECOLE": "École",
    "ENF": "Accueil de l'enfance", "SANTE": "Santé et social", "TRANSP": "Gare, parking, transport",
    "PLAGE": "Plage / zone de baignade", "PARC": "Parc / espace vert", "PLACE": "Place / espace piéton",
    "CIMET": "Cimetière", "MONU": "Monument / œuvre d'art", "PONT": "Pont / passerelle",
    "SIGN": "Signalisation routière", "INFO": "Panneau d'information (nature, forêt)",
}

# ---------------------------------------------------------------- Équipements et espaces publics (OBS)
OBS_SOUS = {
    "Place(s) de jeu": "JEUX", "Pataugeoire": "JEUX", "Terrain(s) de sport": "SPORT", "Couvert à vélos": "VELO",
    "Place de tri": "TRI", "Passerelle": "PONT", "Bassin(s)": "SPORT", "Bassin(s) intérieur(s)": "SPORT",
}
OBS_SOUS_IGNORES = {"Chemin", "Trottoir", "Passage", "Bâtiment(s) de fonction", "Plantage(s)", "Quai de gare"}
OBS_CAT = [
    ("PARC", r"^(Parc|Espace vert|Jardin|Mail ou promenade|Jardins familiaux|Espace extérieur)$"),
    ("PLACE", r"^(Place|Espace piétonnier|Rue piétonne|Parvis|Cour|Cour intérieure|Quai|Pied d'immeuble)$"),
    ("PLAGE", r"^(Plage|Accès à l'eau / ponton)$"),
    ("PONT", r"^Pont$"),
    ("ECOLE", r"^(Préau|Ecole|Secondaire|Université|Haute école|Centre de formation|Parascolaire)"),
    ("ENF", r"^(Espace de vie enfantine|Ludothèque)"),
    ("SPORT", r"^(Salle de sport|Centre sportif|Piscine|Patinoire|Camping|Centre de loisirs|Cirque)"),
    ("CIMET", r"^Cimetière$"),
    ("BATP", r"^(Eglise|Temple|Chapelle|Synagogue|Mosquée|Centre cultuel|Salle communale|Mairie|Administration|Poste|Douane|Maison de quartier)"),
    ("SANTE", r"^(Etablissement médico-social|Immeuble avec encadrement|Hôpital|Clinique|Foyer|Centre d'action sociale|Centre d'accueil pour animaux)"),
    ("CULT", r"^(Salle de spectacle|Bibliothèque|Musée|Théâtre)"),
    ("TRANSP", r"^(Port|Gare ferroviaire)$"),
]


def couche_obs():
    for a, E, N in interroger("OBS_EQUIPEMENTS_ESPACES_PUB", champs="NOM_USUEL,COMMUNE,IDENTIFIANT,TYPE,CATEGORIE,SOUS_CATEGORIE", centroide=True):
        cat, sous = txt(a.get("CATEGORIE")), txt(a.get("SOUS_CATEGORIE"))
        if sous in OBS_SOUS_IGNORES or (txt(a.get("STATUT")) and "projet" in txt(a.get("STATUT")).lower()):
            continue
        code = OBS_SOUS.get(sous)
        if not code:
            if sous:
                continue
            code = next((c for c, m in OBS_CAT if re.search(m, cat)), None)
        if not code:
            continue
        nom = txt(a.get("NOM_USUEL"))
        quoi = sous or cat
        if code == "BATP" and re.search(r"Eglise|Temple|Chapelle|Synagogue|Mosquée|cultuel", cat):
            quoi = "Lieu de culte · " + cat
        info = joindre(nom, quoi if quoi.lower() not in nom.lower() else "")
        guid = re.sub(r"[^0-9a-f]", "", (a.get("IDENTIFIANT") or "").lower())[:10]
        yield code, E, N, ("OBS" + guid) if guid else pos_id("OBS", E, N), info


# ---------------------------------------------------------------- Couches simples
def simple(service, code, prefixe, info, ident=None, where="1=1", centroide=False, filtre=None):
    def gen():
        for a, E, N in interroger(service, where=where, centroide=centroide):
            if filtre and not filtre(a):
                continue
            i = txt(ident(a)) if ident else ""
            c = code(a) if callable(code) else code
            if not c:
                continue
            yield c, E, N, (prefixe + re.sub(r"[^0-9A-Za-z]", "", i)) if i else pos_id(prefixe, E, N), info(a)
    gen.__name__ = service
    return gen


OBJETS_DIVERS = {"fontaine": "FONT", "monument": "MONU", "pont, passerelle": "PONT", "terrain de sport": "SPORT"}


def ecopoints(a):
    flux = [lib for champ, lib in [("PAPIER", "papier"), ("VERRE", "verre"), ("PET", "PET"), ("ALU", "alu"), ("CAPSULE_CAFE", "capsules"),
                                    ("TEXTILE", "textiles"), ("ORDURE_MENAGERE", "ordures"), ("DECHETS_C", "déchets de cuisine")]
            if txt(a.get(champ)).lower() in ("oui", "1", "true", "x")]
    return joindre("Écopoint", a.get("ADRESSE"), ", ".join(flux))


COUCHES_LEGERES = [
    couche_obs,
    simple("VDG_CORBEILLES_DECHETS", "POUB", "VDC", lambda a: joindre("Corbeille", a.get("MODELE"), "Ville de Genève")),
    simple("VDG_CANINETTES", "CHIEN", "VCA", lambda a: joindre("Caninette", ("n° " + txt(a.get("NUMERO"))) if txt(a.get("NUMERO")) else "", a.get("ADRESSE")),
           ident=lambda a: a.get("NUMERO")),
    simple("FFP_CHIENS", "CHIEN", "FCH", lambda a: joindre("Zone pour chiens", a.get("GESTION")), centroide=True),
    # Modèle « Curviligne, Trio, Dossier, Bois, Métal, 3… » : on garde la famille et le nom du modèle
    simple("VDG_SEV_BANCS", "BANC", "VBA", lambda a: joindre("Banc " + " ".join(txt(a.get("MODELE")).split(",")[:2]).strip(), "parcs de la Ville de Genève")),
    simple("VDG_WC_PUBLIC", "WC", "VWC", lambda a: joindre(a.get("INTITULE"), a.get("ADRESSE"), a.get("ACCESSIBILITE")),
           ident=lambda a: a.get("ID_LOM")),
    # Défibrillateurs : jamais le code de déverrouillage du boîtier ni les téléphones
    simple("DEAS_144_DEFIBRILLATEURS", "DEFI", "DEF", lambda a: joindre(a.get("TYPE_DE_LIEU"), a.get("ADRESSE"), "24h/24" if txt(a.get("H24")).lower() in ("oui", "true", "1") else ""),
           ident=lambda a: a.get("IDENTIFIANT_DEFIBRILLATEUR")),
    simple("ECO_PLAGES", "PLAGE", "PLA", lambda a: joindre(a.get("NOM_PLAGE"), a.get("NOM_COMMUNE"), ("qualité de l'eau " + txt(a.get("QUALITE"))) if txt(a.get("QUALITE")) else ""),
           ident=lambda a: a.get("CODE_PLAGE")),
    simple("FFP_PLACES_PIQUE_NIQUE", "PARC", "PIQ", lambda a: joindre("Place de pique-nique", a.get("NOM"), "avec grill" if txt(a.get("EQUIPE_AVEC_GRILL")).lower() in ("oui", "true", "1") else "")),
    simple("FFP_PANNEAUX", "INFO", "PAN", lambda a: joindre("Panneau n° " + txt(a.get("NUM_DGNP")) if txt(a.get("NUM_DGNP")) else "Panneau",
                                                         a.get("CATEGORIES"), a.get("CONTENU"), ("état " + txt(a.get("ETAT_PANNEAU")).lower()) if txt(a.get("ETAT_PANNEAU")) else ""),
           ident=lambda a: a.get("NUM_DGNP"), filtre=lambda a: txt(a.get("STATUT_PANNEAU")) not in ("Non actuel", "Obsolète")),
    simple("GOL_DECHETTERIE", "TRI", "ECO", ecopoints, ident=lambda a: a.get("NO_SITE"), centroide=True,
           filtre=lambda a: txt(a.get("TYPE_CENTRE")) != "Privé"),
    simple("CAD_OBJETDIVERS_POLY", lambda a: OBJETS_DIVERS.get(txt(a.get("CODE_OBJET"))), "MO",
           lambda a: txt(a.get("CODE_OBJET")).capitalize() + " (mensuration officielle)",
           where="CODE_OBJET IN ('fontaine','monument','pont, passerelle','terrain de sport')", centroide=True),
    simple("DCS_OEUVRES_ART_ESPACE_PUBLIC", "MONU", "ART", lambda a: joindre(a.get("TITRE"), " ".join(x for x in [txt(a.get("PRENOM")), txt(a.get("NOM"))] if x), a.get("LIEU")),
           ident=lambda a: a.get("NUM_INV")),
    simple("OTC_SL_EQUIPEMENT_CARREFOUR", "FEU", "CAR", lambda a: joindre("Carrefour à feux", ("n° " + txt(a.get("NO_CARREFOUR_SL"))) if txt(a.get("NO_CARREFOUR_SL")) else "", a.get("TYPE_CARREFOUR_SL")),
           ident=lambda a: a.get("NO_CARREFOUR_SL")),
    simple("OTC_PARKING", "TRANSP", "PRK", lambda a: joindre("Parking " + txt(a.get("NOM")), (txt(a.get("NB_PL_PUBLIQUES")) + " places publiques") if txt(a.get("NB_PL_PUBLIQUES")) else ""),
           ident=lambda a: a.get("ID_PARKING"), filtre=lambda a: (a.get("NB_PL_PUBLIQUES") or 0) > 0),
    simple("OTC_STATION_TAXI", "TRANSP", "TAX", lambda a: joindre("Station de taxis", a.get("STATION"), a.get("LOCALISATION"))),
    simple("OTC_PLACE_HANDICAPE", "TRANSP", "PMR", lambda a: joindre("Place pour personnes handicapées", a.get("VOIE"), a.get("LOCALISATION"))),
    simple("OTC_STATIONNEMENT_V_PUBLIQUE", "VELO", "STV", lambda a: joindre("Stationnement " + txt(a.get("TYPE_STATIONNEMENT")).lower(), a.get("NOM_RUES"),
                                                                            (txt(a.get("NOMBRE_PLACES")) + " places") if txt(a.get("NOMBRE_PLACES")) else ""),
           where="TYPE_STATIONNEMENT IN ('Vélos','Cases 2 roues','Vélo cargo')"),
    simple("GMO_DEBARCADERE", "TRANSP", "DEB", lambda a: joindre("Débarcadère", a.get("NOM")), ident=lambda a: a.get("ID_GM_DEBARCADERE")),
    simple("POL_POSTE_POLICE", "BATP", "POL", lambda a: joindre(a.get("DENOMINATION") or "Poste de police", a.get("ADRESSE")), ident=lambda a: a.get("ID_POSTE")),
    simple("VDG_POSTE_POLICE_MUNI", "BATP", "PMU", lambda a: joindre("Police municipale", a.get("POSTE"), a.get("ADRESSE"))),
    simple("GEO_POSTE_PT", "BATP", "PTT", lambda a: joindre("Office de poste", a.get("NOM")), ident=lambda a: a.get("IDPADR")),
    simple("DAS_HOPITAUX_CLINIQUES", "SANTE", "HOP", lambda a: joindre(a.get("NOM_ETABLISSEMENT"), a.get("TYPE_ETABLISSEMENT"), a.get("ADRESSE"))),
    simple("DIP_INFRASTRUCTURE_CULTURELLE", "CULT", "CUL", lambda a: joindre(a.get("NOM"), a.get("TYPE"), a.get("COMMUNE")), ident=lambda a: a.get("ID_INFRASTRUCTURE")),
]


def arrets_tpg():
    """Arrêts TPG : un point par quai (SLOID), lignes regroupées."""
    quais = {}
    for a, E, N in interroger("TPG_ARRETS"):
        cle = txt(a.get("SLOID")) or pos_id("", E, N)
        q = quais.setdefault(cle, {"E": E, "N": N, "nom": txt(a.get("NOM_ARRET")), "quai": txt(a.get("LETTRE_DE_QUAI")), "lignes": set()})
        if txt(a.get("LIGNE")):
            q["lignes"].add(txt(a.get("LIGNE")))
    for cle, q in quais.items():
        lignes = sorted(q["lignes"], key=lambda s: (len(s), s))
        info = joindre(q["nom"], ("quai " + q["quai"]) if q["quai"] else "", ("lignes " + " ".join(lignes)) if lignes else "")
        yield "ARRET", q["E"], q["N"], "TPG" + re.sub(r"[^0-9A-Za-z]", "", cle.split("sloid:")[-1]), info


def signalisation():
    """Supports de signalisation (poteaux, candélabres…) avec la liste de leurs panneaux."""
    panneaux = {}
    for a, E, N in interroger("OTC_SV_SIGNAL", champs="ID_SUPPORT,CONTENU,CATEGORIE,ETAT"):
        if "supprim" in txt(a.get("ETAT")).lower():
            continue
        s = txt(a.get("ID_SUPPORT"))
        if s:
            panneaux.setdefault(s, []).append(txt(a.get("CONTENU")) or txt(a.get("CATEGORIE")))
    for a, E, N in interroger("OTC_SV_SUPPORT", champs="ID_SUPPORT,TYPE_SUPPORT,NOM_VOIE"):
        s = txt(a.get("ID_SUPPORT"))
        liste = [p for p in panneaux.get(s, []) if p]
        if not liste:
            continue
        uniques = list(dict.fromkeys(liste))
        yield "SIGN", E, N, "SV" + re.sub(r"[^0-9A-Za-z]", "", s), joindre(", ".join(uniques[:3]) + (" …" if len(uniques) > 3 else ""), a.get("NOM_VOIE"))


SITUATIONS_PUBLIQUES = ["Parc, square, espace vert", "Bords de voie", "Ecole", "Trottoir/Zone piétonnière", "Parking",
                        "Cimetière", "Place", "Place de jeux", "Terrain de sport"]


def arbres():
    for a, E, N in interroger("FFP_ARBRES_REMARQUABLES", champs="ID_ARBRE,ESPECE,ETAT"):
        yield "ARBRE", E, N, "REM" + re.sub(r"[^0-9A-Za-z]", "", txt(a.get("ID_ARBRE"))) if txt(a.get("ID_ARBRE")) else pos_id("REM", E, N), joindre(a.get("ESPECE"), "arbre remarquable")
    where = "SITUATION IN (" + ",".join("'" + s.replace("'", "''") + "'" for s in SITUATIONS_PUBLIQUES) + ")"
    for a, E, N in interroger("SIPV_ICA_ARBRE_ISOLE", where=where, champs="ID_ARBRE,NOM_COMPLET,SITUATION,REMARQUABLE"):
        i = txt(a.get("ID_ARBRE")).split(".")[0]
        yield "ARBRE", E, N, ("ICA" + i) if i else pos_id("ICA", E, N), joindre(a.get("NOM_COMPLET"), a.get("SITUATION"), n=70)


COUCHES_LOURDES = {
    "AVAL": ("./data/geneve-avaloirs.json", [simple("RAE_GRILLE_SAC", "AVAL", "RAE", lambda a: joindre("Grille", a.get("RESEAU"), a.get("NOM_OBJET_USUEL")),
                                                    ident=lambda a: a.get("ID_OBJET_UNIQUE"))]),
    "REG": ("./data/geneve-regards.json", [simple("RAE_REGARD_CHAMBRE", "REG", "RAE", lambda a: joindre(a.get("TYPE_REGARD") or "Regard", a.get("RESEAU"), a.get("NOM_OBJET_USUEL")),
                                                  ident=lambda a: a.get("ID_OBJET_UNIQUE"))]),
    "SIGN": ("./data/geneve-signalisation.json", [signalisation]),
    "ARBRE": ("./data/geneve-arbres.json", [arbres]),
}


# ---------------------------------------------------------------- Niveau d'accès (droits) de chaque couche
def niveau_acces(service):
    """Lit la fiche du jeu de données sur sitg.ge.ch : « A - Accès libre » (usage commercial permis avec mention
    de la source), « A* » (usage privé, commercial sur autorisation) ou « B » (restreint)."""
    url = "https://sitg.ge.ch/jeudonnees/" + service.lower().replace("_", "-")
    try:
        t = lire(url, 60, 2).decode("utf-8", "replace")
        m = re.search(r"Niveau d(?:&#x27;|&#39;|'|’)acc[èe]s\s*(?:<[^>]+>\s*)*([AB]\*?)\s*-\s*([^<]+)", t)
        return (m.group(1) + " - " + m.group(2).strip()) if m else "inconnu", url
    except Exception as e:
        return f"inconnu ({e})", url


def objets():
    journal, legers, lourds = [], [], {}

    def executer(gen, dest):
        nom = getattr(gen, "__name__", "?")
        n = 0
        try:
            for code, E, N, ident, info in gen():
                lat, lon = ch_vers_wgs(E, N)
                dest.append([code, lat, lon, ident, info])
                n += 1
        except Exception as e:
            print(f"  {nom} : ERREUR {e}", file=sys.stderr)
        service = {"couche_obs": "OBS_EQUIPEMENTS_ESPACES_PUB", "arrets_tpg": "TPG_ARRETS", "signalisation": "OTC_SV_SUPPORT",
                   "arbres": "SIPV_ICA_ARBRE_ISOLE"}.get(nom, nom)
        acces, fiche = niveau_acces(service)
        journal.append({"couche": service, "objets": n, "acces": acces, "fiche": fiche})
        print(f"{service} : {n} objets · accès {acces}", file=sys.stderr)

    for gen in COUCHES_LEGERES + [arrets_tpg]:
        executer(gen, legers)
    for code, (fichier, gens) in COUCHES_LOURDES.items():
        lourds[code] = []
        for gen in gens:
            executer(gen, lourds[code])
    # Arbres remarquables : vérifier aussi leur fiche (couche distincte)
    acces, fiche = niveau_acces("FFP_ARBRES_REMARQUABLES")
    journal.append({"couche": "FFP_ARBRES_REMARQUABLES", "objets": None, "acces": acces, "fiche": fiche, "note": "compté avec ARBRE"})
    acces, fiche = niveau_acces("OTC_SV_SIGNAL")
    journal.append({"couche": "OTC_SV_SIGNAL", "objets": None, "acces": acces, "fiche": fiche, "note": "panneaux rattachés aux supports"})

    def dedoublonner(items):
        sortie, deja = [], set()
        for it in items:
            k1, k2 = (it[0], round(it[1], 5), round(it[2], 5)), (it[0], it[3])
            if k1 in deja or k2 in deja:
                continue
            deja.add(k1); deja.add(k2)
            sortie.append(it)
        return sortie

    legers = dedoublonner(legers)
    comptes = {}
    for it in legers:
        comptes[it[0]] = comptes.get(it[0], 0) + 1
    entete = {"maj": date.today().isoformat(), "canton": "GE", "libelle": "SITG (canton et communes de Genève)",
              "source": "Données SITG, extraction hebdomadaire", "types": LIBELLES}
    differes, fichiers = {}, {}
    for code, (fichier, _) in COUCHES_LOURDES.items():
        items = dedoublonner(lourds[code])
        if not items:
            continue
        differes[code] = len(items)
        fichiers[code] = fichier
        with open(fichier.replace("./", ""), "w", encoding="utf-8") as f:
            json.dump(dict(entete, items=items), f, ensure_ascii=False, separators=(",", ":"))
    with open("data/officiel-geneve.json", "w", encoding="utf-8") as f:
        json.dump(dict(entete, comptes=comptes, differes=differes, fichiers_differes=fichiers, items=legers),
                  f, ensure_ascii=False, separators=(",", ":"))
    with open("data/geneve-sources.json", "w", encoding="utf-8") as f:
        json.dump({"maj": date.today().isoformat(), "couches": journal}, f, ensure_ascii=False, indent=1)
    print(f"Total : {len(legers)} objets légers + {sum(differes.values())} à la demande", file=sys.stderr)


# ---------------------------------------------------------------- Communes, contour, rues, adresses
def nom_commune(nom):
    return re.sub(r"\s*\(GE\)$", "", nom)


def simplifier(points, tol):
    """Douglas-Peucker (degrés)."""
    if len(points) < 3:
        return points
    a, b = points[0], points[-1]
    dmax, idx = 0, 0
    for i in range(1, len(points) - 1):
        p = points[i]
        dx, dy = b[0] - a[0], b[1] - a[1]
        if dx == dy == 0:
            d = math.hypot(p[0] - a[0], p[1] - a[1])
        else:
            d = abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / math.hypot(dx, dy)
        if d > dmax:
            dmax, idx = d, i
    if dmax > tol:
        return simplifier(points[:idx + 1], tol)[:-1] + simplifier(points[idx:], tol)
    return [a, b]


def base():
    # Contour du canton (swisstopo swissBOUNDARIES3D)
    d = json.loads(lire("https://api3.geo.admin.ch/rest/services/api/MapServer/find?layer=ch.swisstopo.swissboundaries3d-kanton-flaeche.fill"
                        "&searchText=GE&searchField=ak&returnGeometry=true&geometryFormat=geojson&sr=4326&contains=false"))
    geom = d["results"][0]["geometry"]
    polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    polys = [[[[round(x, 5), round(y, 5)] for x, y in simplifier([p[:2] for p in anneau], 0.00002)] for anneau in poly] for poly in polys]
    with open("data/canton-geneve.geojson", "w", encoding="utf-8") as f:
        json.dump({"type": "Feature", "properties": {"nom": "Canton de Genève", "source": "swisstopo swissBOUNDARIES3D"},
                   "geometry": {"type": "MultiPolygon", "coordinates": polys}}, f, ensure_ascii=False, separators=(",", ":"))
    print("Contour du canton : ok", file=sys.stderr)

    # Rues officielles (Répertoire officiel des rues, swisstopo) : nom de la commune, NPA, position
    z = zipfile.ZipFile(io.BytesIO(lire("https://data.geo.admin.ch/ch.swisstopo.amtliches-strassenverzeichnis/amtliches-strassenverzeichnis_ch/"
                                         "amtliches-strassenverzeichnis_ch_2056.csv.zip", 600)))
    nom_csv = [n for n in z.namelist() if n.endswith(".csv")][0]
    rues, npa, ofs = {}, {}, {}
    for r in csv.DictReader(io.TextIOWrapper(z.open(nom_csv), encoding="utf-8-sig"), delimiter=";"):
        if r["COM_CANTON"] != "GE" or r["STR_STATUS"] != "real":
            continue
        c = nom_commune(r["COM_NAME"])
        ofs[c] = int(r["COM_FOSNR"])
        rues.setdefault(c, set()).add(r["STN_LABEL"].strip())
        for z_ in (r["ZIP_LABEL"] or "").split(","):
            m = re.match(r"\s*(\d{4})", z_)
            if m:
                npa.setdefault(c, set()).add(m.group(1))
    with open("reeper-streets-geneve.js", "w", encoding="utf-8") as f:
        f.write("/* Rues officielles des 45 communes genevoises — source : Répertoire officiel des rues (swisstopo), "
                f"état du {date.today().isoformat()}.\n   Généré par outils/extraire-geneve.py. Complète window.REEPER_STREETS (reeper-streets.js). */\n")
        f.write("window.REEPER_STREETS = window.REEPER_STREETS || {};\n(function (s) {\n")
        for c in sorted(rues, key=lambda x: x.lower()):
            liste = sorted(rues[c], key=lambda x: x.lower())
            f.write("s[" + json.dumps(c, ensure_ascii=False) + "] = " + json.dumps(liste, ensure_ascii=False) + ";\n")
        f.write("})(window.REEPER_STREETS);\n")
    print(f"Rues : {sum(len(v) for v in rues.values())} dans {len(rues)} communes", file=sys.stderr)

    # Communes : position de l'étiquette = centre de gravité de la commune (SITG), sections de la Ville réunies
    groupes = {}
    for a, E, N in interroger("CAD_COMMUNE", champs="COMMUNE,NO_COM_FEDERAL,Shape__Area", centroide=True):
        o = int(a.get("NO_COM_FEDERAL") or 0)
        nom = next((c for c, n in ofs.items() if n == o), nom_commune(txt(a.get("COMMUNE"))))
        poids = a.get("Shape__Area") or 1
        g = groupes.setdefault(nom, [0, 0, 0, o])
        g[0] += E * poids; g[1] += N * poids; g[2] += poids
    communes = []
    for nom, (sE, sN, p, o) in sorted(groupes.items(), key=lambda x: x[0].lower()):
        lat, lon = ch_vers_wgs(sE / p, sN / p)
        communes.append([nom, round(lat, 5), round(lon, 5), sorted(npa.get(nom, [])), o])
    with open("data/communes-geneve.json", "w", encoding="utf-8") as f:
        json.dump(communes, f, ensure_ascii=False, separators=(",", ":"))
    print(f"Communes : {len(communes)}", file=sys.stderr)

    # Adresses officielles (bâtiments, mensuration officielle) : regroupées par rue pour un fichier léger
    noms = [c[0] for c in communes]
    par_rue = {}
    n = 0
    # Adresses postales, puis adresses officielles non postales (annexes, entrées secondaires) qui manquent encore.
    # Les adresses « en projet » sont écartées.
    vues = set()
    def toutes():
        for couche in ("CAD_ADRESSE", "CAD_ADRESSE_NON_POSTALE"):
            yield from interroger(couche, where="TYPE IS NULL OR TYPE <> 'Projet'",
                                  champs="IDPADR,NO_ADRESSE,NO_POSTAL,NO_COMMUNE_OFS,COMMUNE,ADRESSE")
    for a, E, N in toutes():
        rue = txt(a.get("ADRESSE"))
        no = txt(a.get("NO_ADRESSE"))
        if no and rue.endswith(" " + no):
            rue = rue[: -len(no) - 1]
        if not rue:
            continue
        o = int(a.get("NO_COMMUNE_OFS") or 0)
        nom = next((c for c, v in ofs.items() if v == o), nom_commune(txt(a.get("COMMUNE"))))
        ci = noms.index(nom) if nom in noms else -1
        if (rue, ci, no) in vues:
            continue
        vues.add((rue, ci, no))
        lat, lon = ch_vers_wgs(E, N)
        par_rue.setdefault((rue, ci, txt(a.get("NO_POSTAL"))), []).append([no, round(lat, 6), round(lon, 6)])
        n += 1
    def cle_no(x):
        m = re.match(r"(\d+)(.*)", x[0] or "")
        return (int(m.group(1)), m.group(2)) if m else (10 ** 6, x[0] or "")
    sortie = {"maj": date.today().isoformat(), "source": "Données SITG (CAD_ADRESSE et CAD_ADRESSE_NON_POSTALE, mensuration officielle)", "communes": noms,
              "format": "rues = [nom de la rue, index de la commune, NPA, [[numéro, lat, lon], ...]]",
              "rues": [[r, ci, p, sorted(l, key=cle_no)] for (r, ci, p), l in sorted(par_rue.items(), key=lambda x: (x[0][1], x[0][0].lower()))]}
    with open("data/adresses-geneve.json", "w", encoding="utf-8") as f:
        json.dump(sortie, f, ensure_ascii=False, separators=(",", ":"))
    print(f"Adresses : {n} sur {len(par_rue)} rues", file=sys.stderr)


if __name__ == "__main__":
    quoi = sys.argv[1] if len(sys.argv) > 1 else "tout"
    if quoi in ("tout", "base"):
        base()
    if quoi in ("tout", "objets"):
        objets()
