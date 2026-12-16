#!/usr/bin/env python3
"""
Complète data/proprietes-communales-sources.json (biens d'une commune situés sur une autre
commune, relevés à la main dans des documents publics) avec la commune territoriale et le
numéro de parcelle officiel (swisstopo / cadastre), et écrit data/proprietes-communales.json.

Le nom du propriétaire ne vient PAS du registre foncier (consultation limitée et interdite
pour constituer un fichier) : il vient du document public cité pour chaque bien.
"""
import json
import urllib.request

UA = {"User-Agent": "reeper-carte-vaud/1.0 (donnees publiques)"}


def identifier(lat, lon, couche):
    d = 0.002
    url = ("https://api3.geo.admin.ch/rest/services/api/MapServer/identify?geometryType=esriGeometryPoint"
           f"&geometry={lon},{lat}&sr=4326&layers=all:{couche}&tolerance=0"
           f"&mapExtent={lon - d},{lat - d},{lon + d},{lat + d}&imageDisplay=400,400,96&returnGeometry=false&lang=fr")
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        res = json.load(r).get("results", [])
    return res[0]["attributes"] if res else {}


def principal():
    src = json.load(open("data/proprietes-communales-sources.json", encoding="utf-8"))
    biens = []
    for b in src["biens"]:
        com = identifier(b["lat"], b["lon"], "ch.swisstopo.swissboundaries3d-gemeinde-flaeche.fill")
        par = identifier(b["lat"], b["lon"], "ch.kantone.cadastralwebmap-farbe")
        b = dict(b, commune_territoriale=com.get("gemname") or com.get("label"),
                 no_commune_ofs=com.get("gde_nr") or com.get("bfs_nummer"),
                 parcelle=par.get("number"), egrid=par.get("egris_egrid"))
        b["hors_territoire"] = bool(b["commune_territoriale"]) and b["commune_territoriale"] != b["proprietaire"]
        biens.append(b)
        print(f'{b["proprietaire"]:10} {b["lieu"][:45]:45} → {b["commune_territoriale"]}, parcelle {b["parcelle"]}')
    with open("data/proprietes-communales.json", "w", encoding="utf-8") as f:
        json.dump({"explication": src["explication"], "biens": biens}, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    principal()
