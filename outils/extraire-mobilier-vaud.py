#!/usr/bin/env python3
"""
Extrait d'OpenStreetMap le mobilier urbain du canton de Vaud et l'écrit dans
data/mobilier-vaud.json, le fichier lu par carte-vaud.html.
Avec l'argument GE : même chose pour le canton de Genève → data/mobilier-geneve.json.

Lancé par l'action GitHub « Données de la carte vaudoise » (chaque lundi, ou à la
main depuis l'onglet Actions). Aucune clé n'est nécessaire : l'API Overpass est publique.

Format compact (pour un fichier léger) :
  items = [[code_type, lat, lon, "n123", "nom ou numéro officiel"], ...]
"""
import json
import sys
import time
import urllib.parse
import urllib.request
from datetime import date

SERVEURS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]

# code : (libellé, requête Overpass sur la zone .v)
TYPES = {
    "ECL":   ("Éclairage public",          'node[highway=street_lamp](area.v);'),
    "BANC":  ("Banc public",               'nwr[amenity=bench](area.v);nwr[leisure=picnic_table](area.v);'),
    "POUB":  ("Poubelle",                  'nwr[amenity=waste_basket](area.v);'),
    "JEUX":  ("Place de jeux",             'nwr[leisure=playground](area.v);'),
    "FONT":  ("Fontaine",                  'nwr[amenity=fountain](area.v);'),
    "EAU":   ("Eau potable",               'nwr[amenity=drinking_water](area.v);'),
    "WC":    ("Toilettes publiques",       'nwr[amenity=toilets](area.v);'),
    "TRI":   ("Point de collecte / tri",   'nwr[amenity=recycling](area.v);'),
    "CHIEN": ("Distributeur sacs à crottes", 'nwr[vending=excrement_bags](area.v);'),
    "ABRI":  ("Abribus",                   'nwr[amenity=shelter][shelter_type=public_transport](area.v);'),
    "HYD":   ("Borne hydrante",            'node[emergency=fire_hydrant](area.v);'),
    # Lac et baignade : seulement ce qu'on identifie sur place et qu'on peut signaler simplement
    "PLAGE": ("Plage / zone de baignade",  'nwr[natural=beach](area.v);nwr[leisure~"^(beach_resort|swimming_area|bathing_place)$"][access!~"^(private|customers|no)$"](area.v);'),
    "DOUCHE": ("Douche de plage",          'nwr[amenity=shower][access!~"^(private|customers|no)$"](area.v);'),
    "BOUEE": ("Bouée de sauvetage",        'nwr[emergency=life_ring](area.v);'),
    "SECOURS": ("Poste de sauvetage",      'nwr[emergency~"^(lifeguard|lifeguard_base|lifeguard_tower|water_rescue)$"](area.v);nwr[amenity=lifeguard](area.v);'),
    "MISE":  ("Mise à l'eau",              'nwr[leisure=slipway][access!~"^(private|no)$"](area.v);'),
}


def interroger(requete):
    corps = urllib.parse.urlencode({"data": requete}).encode()
    derniere = None
    for essai in range(6):
        for url in SERVEURS:
            try:
                req = urllib.request.Request(url, data=corps, headers={"User-Agent": "reeper-carte-vaud/1.0"})
                with urllib.request.urlopen(req, timeout=300) as r:
                    res = json.load(r)
                # Overpass répond parfois « 200 » avec une remarque d'erreur et une liste vide : on réessaie.
                if "error" in (res.get("remark") or "").lower() or "timed out" in (res.get("remark") or ""):
                    raise RuntimeError(res["remark"])
                return res
            except Exception as e:  # serveur saturé : on passe au suivant
                derniere = e
                print(f"  {url} : {e}", file=sys.stderr)
        time.sleep(20 * (essai + 1))
    raise RuntimeError(f"Overpass injoignable : {derniere}")


CANTONS = {"VD": ("CH-VD", "data/mobilier-vaud.json"), "GE": ("CH-GE", "data/mobilier-geneve.json")}


def principal():
    canton = (sys.argv[1] if len(sys.argv) > 1 else "VD").upper()
    iso, fichier = CANTONS[canton]
    items, comptes = [], {}
    for code, (libelle, filtre) in TYPES.items():
        q = f'[out:json][timeout:240];area["ISO3166-2"="{iso}"]->.v;({filtre});out center tags qt;'
        print(f"{libelle}…", file=sys.stderr)
        res = interroger(q)
        n = 0
        vus = set()
        for el in res.get("elements", []):
            lat = el.get("lat", (el.get("center") or {}).get("lat"))
            lon = el.get("lon", (el.get("center") or {}).get("lon"))
            if lat is None or lon is None:
                continue
            osm = el["type"][0] + str(el["id"])
            if osm in vus:
                continue
            vus.add(osm)
            t = el.get("tags", {})
            info = t.get("ref") or t.get("name") or ""
            items.append([code, round(lat, 6), round(lon, 6), osm, info[:60]])
            n += 1
        comptes[code] = n
        print(f"  {n}", file=sys.stderr)
        time.sleep(5)

    sortie = {
        "maj": date.today().isoformat(),
        "canton": canton,
        "libelle": "OpenStreetMap",
        "source": "© contributeurs OpenStreetMap (ODbL)",
        "types": {c: v[0] for c, v in TYPES.items()},
        "comptes": comptes,
        "items": items,
    }
    with open(fichier, "w", encoding="utf-8") as f:
        json.dump(sortie, f, ensure_ascii=False, separators=(",", ":"))
    print(f"Total : {len(items)} éléments", file=sys.stderr)


if __name__ == "__main__":
    principal()
