(function () {
  "use strict";

  // Carte de l'application (citoyen et commune) : même rendu que la carte du canton
  // (carte-vaud.html) : fond satellite swisstopo, objets publics identifiables et cliquables.
  var LEAFLET_JS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
  var LEAFLET_CSS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";

  var FONDS = {
    sat: { nom: "Satellite", url: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg", natif: 20 },
    plan: { nom: "Plan", url: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg", natif: 18 }
  };
  // Objets publics : chargés une seule fois pour toute la page, à partir du zoom ZOOM_OBJETS.
  // (Vaud et Genève ; les couches très denses — regards, arbres… — restent sur la carte du canton.)
  var FICHIERS_OBJETS = ["./data/plans-communaux.json", "./data/officiel-vaud.json", "./data/mobilier-vaud.json",
    "./data/officiel-geneve.json", "./data/mobilier-geneve.json"];
  var ZOOM_OBJETS = 16;
  var MAX_OBJETS = 1500;

  function fixDefaultIcon() {
    var L = window.L;
    delete L.Icon.Default.prototype._getIconUrl;
    L.Icon.Default.mergeOptions({
      iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
      iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
      shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png"
    });
  }

  function ensureLeaflet() {
    if (window.L) return Promise.resolve();
    if (window.__reeperLeafletPromise) return window.__reeperLeafletPromise;
    window.__reeperLeafletPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = LEAFLET_JS;
      s.onload = function () { fixDefaultIcon(); resolve(); };
      s.onerror = function () { reject(new Error("leaflet failed to load")); };
      document.head.appendChild(s);
    });
    return window.__reeperLeafletPromise;
  }

  // Grille simple (0,01°) pour retrouver vite les objets visibles parmi des dizaines de milliers.
  function chargerObjets() {
    if (window.__reeperObjets) return window.__reeperObjets;
    window.__reeperObjets = Promise.all(FICHIERS_OBJETS.map(function (f) {
      return fetch(f).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    })).then(function (liste) {
      var grille = {}, vus = {};
      liste.forEach(function (d) {
        if (!d) return;
        d.items.forEach(function (it) {
          var id = (d.canton || "VD") + "-" + it[0] + "-" + it[3];
          if (vus[id]) return;
          vus[id] = 1;
          var cle = Math.floor(it[1] * 100) + ":" + Math.floor(it[2] * 100);
          (grille[cle] = grille[cle] || []).push({ it: it, id: id, lib: d.types[it[0]] || it[0] });
        });
      });
      return grille;
    });
    return window.__reeperObjets;
  }

  function chargerCommunes() {
    if (!window.__reeperCommunes) window.__reeperCommunes = Promise.all(["./data/communes-vaud.json", "./data/communes-geneve.json"].map(function (u) {
      return fetch(u).then(function (r) { return r.json(); }).catch(function () { return []; });
    })).then(function (l) { return l[0].concat(l[1]); });
    return window.__reeperCommunes;
  }

  function variable(nom) { return getComputedStyle(document.documentElement).getPropertyValue(nom).trim(); }

  var stylesheet =
    ":host{display:block;position:relative;isolation:isolate;width:100%;height:100%;aspect-ratio:16/10;background:var(--surface-3)}" +
    ".wrap{position:absolute;inset:0}" +
    ".fonds{position:absolute;top:10px;right:10px;z-index:1000;display:flex;gap:4px;padding:4px;border-radius:var(--r-pill);background:var(--surface);box-shadow:var(--shadow-card)}" +
    ".fonds button{font:inherit;font-size:11.5px;font-weight:700;border:0;padding:6px 10px;border-radius:var(--r-pill);background:none;color:var(--ink-2);cursor:pointer}" +
    ".fonds button.on{background:var(--ink);color:var(--surface)}" +
    ".fonds .sep{width:1px;margin:4px 2px;background:var(--line-strong)}" +
    ".fonds button.elements.on{background:var(--accent);color:var(--surface)}" +
    ".aide{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);z-index:1000;font-size:11.5px;font-weight:600;color:var(--ink);background:var(--surface);border-radius:var(--r-pill);padding:6px 12px;box-shadow:var(--shadow-card);pointer-events:none;white-space:nowrap}" +
    ".attr{position:absolute;bottom:4px;right:6px;font-size:9.5px;color:var(--ink-3);background:var(--surface);opacity:.85;border-radius:4px;padding:2px 6px;z-index:1000;pointer-events:none}" +
    ".leaflet-container{background:var(--surface-3);font-family:inherit}" +
    ".nom-commune{font-weight:800;font-size:12px;letter-spacing:.14em;text-transform:uppercase;white-space:nowrap;color:var(--surface);opacity:.6;text-shadow:0 1px 3px var(--ink),0 0 10px var(--ink);pointer-events:none;transform:translate(-50%,-50%)}" +
    ".leaflet-tooltip{font-family:inherit;font-size:12px;font-weight:600;border-radius:var(--r-md);color:var(--ink)}";

  class ReeperMapEl extends HTMLElement {
    static get observedAttributes() { return ["center", "zoom", "markers", "draggable-marker", "click-to-place"]; }

    constructor() {
      super();
      var root = this.attachShadow({ mode: "open" });
      root.innerHTML =
        "<style>" + stylesheet + "</style>" +
        '<link rel="stylesheet" href="' + LEAFLET_CSS + '">' +
        '<div class="wrap"><div class="map" style="width:100%;height:100%"></div></div>' +
        '<div class="fonds"></div><span class="aide" hidden></span>' +
        '<span class="attr">© swisstopo · OFT · contributeurs OpenStreetMap · communes et géoportails vaudois · Données SITG</span>';
      this._container = root.querySelector(".map");
      this._fonds = root.querySelector(".fonds");
      this._aide = root.querySelector(".aide");
      this._map = null;
      this._layer = null;
      this._marker = null;
      this._objets = null;
      this._ro = new ResizeObserver(function () { this._invalidate(); }.bind(this));
    }

    connectedCallback() {
      var self = this;
      ensureLeaflet().then(function () {
        if (!self.isConnected) return;
        self._init();
      }).catch(function (e) { console.error("[reeper-map]", e); });
      this._ro.observe(this);
    }

    disconnectedCallback() {
      this._ro.disconnect();
      if (this._map) { this._map.remove(); this._map = null; }
    }

    _parseCenter() {
      var raw = this.getAttribute("center") || "";
      var parts = raw.split(",").map(Number);
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) return parts;
      return [46.3833, 6.2394];
    }

    _choisirFond(cle) {
      var L = window.L;
      if (this._fond) this._map.removeLayer(this._fond);
      var f = FONDS[cle];
      this._fond = L.tileLayer(f.url, { maxNativeZoom: f.natif, maxZoom: 20, attribution: "" }).addTo(this._map);
      this._fond.bringToBack();
      this._fonds.querySelectorAll("button[data-cle]").forEach(function (b) { b.classList.toggle("on", b.dataset.cle === cle); });
    }

    _init() {
      var L = window.L;
      if (this._map || !this._container) return;
      var self = this;
      var center = this._parseCenter();
      var zoom = parseFloat(this.getAttribute("zoom")) || 15;
      this._map = L.map(this._container, { zoomControl: true, scrollWheelZoom: false, attributionControl: false, maxZoom: 20 }).setView(center, zoom);
      Object.keys(FONDS).forEach(function (cle) {
        var b = document.createElement("button");
        b.type = "button"; b.textContent = FONDS[cle].nom; b.dataset.cle = cle;
        b.onclick = function () { self._choisirFond(cle); };
        self._fonds.appendChild(b);
      });
      // Objets publics affichés d'office sur les cartes où l'on désigne un lieu (signalement) ;
      // ailleurs (cartes de suivi de la commune) ils sont masqués par défaut et rien n'est chargé
      // tant qu'on ne les demande pas. L'attribut objets="on|off" force le choix.
      var choixObjets = this.getAttribute("objets");
      this._voirObjets = choixObjets ? choixObjets !== "off" : (this.hasAttribute("click-to-place") || this.hasAttribute("draggable-marker"));
      var sep = document.createElement("span"); sep.className = "sep"; self._fonds.appendChild(sep);
      var be = document.createElement("button");
      be.type = "button"; be.className = "elements"; be.textContent = "Éléments";
      be.title = "Afficher ou masquer les lampadaires, poubelles, bancs…";
      be.classList.toggle("on", this._voirObjets);
      be.onclick = function () {
        self._voirObjets = !self._voirObjets;
        be.classList.toggle("on", self._voirObjets);
        self._renderObjets();
      };
      self._fonds.appendChild(be);
      this._choisirFond("sat");
      this._renderer = L.canvas({ padding: 0.3 });
      this._objets = L.layerGroup().addTo(this._map);
      this._layer = L.layerGroup().addTo(this._map);
      // Noms des communes en transparence (de 11 à 16), pour se repérer
      this._noms = L.layerGroup();
      chargerCommunes().then(function (liste) {
        liste.forEach(function (c) {
          L.marker([c[1], c[2]], { interactive: false, keyboard: false, icon: L.divIcon({ className: "", html: '<div class="nom-commune">' + String(c[0]).replace(/</g, "&lt;") + "</div>", iconSize: [0, 0] }) }).addTo(self._noms);
        });
        self._majNoms();
      });
      this._map.on("zoomend", function () { self._majNoms(); });
      this._renderMarkers();
      this._renderDraggable();
      this._map.on("moveend", function () { self._renderObjets(); });
      this._renderObjets();
      this._container.addEventListener("wheel", function (e) {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        self._map.setZoom(self._map.getZoom() + (e.deltaY < 0 ? 1 : -1), { animate: false });
      }, { passive: false });
      if (this.hasAttribute("click-to-place")) {
        this._map.on("click", function (e) {
          self._placeDraggable(e.latlng.lat, e.latlng.lng);
          self.dispatchEvent(new CustomEvent("reeper-map:marker-moved", {
            bubbles: true, composed: true, detail: { lat: e.latlng.lat, lon: e.latlng.lng }
          }));
        });
      }
      setTimeout(function () { self._invalidate(); }, 50);
    }

    // Objets publics (lampadaires, avaloirs, poubelles, bancs…) visibles à fort zoom.
    // Un clic place le repère sur l'objet et transmet son identifiant à l'application.
    _renderObjets() {
      var L = window.L, self = this;
      if (!this._map || !this._objets) return;
      var choisir = this.hasAttribute("click-to-place") || this.hasAttribute("draggable-marker");
      if (!this._voirObjets) {
        this._objets.clearLayers();
        this._aide.hidden = true;
        return;
      }
      if (this._map.getZoom() < ZOOM_OBJETS) {
        this._objets.clearLayers();
        this._aide.hidden = false;
        this._aide.textContent = "Zoomez pour voir les lampadaires, poubelles, bancs…";
        return;
      }
      chargerObjets().then(function (grille) {
        if (!self._map || !self._voirObjets || self._map.getZoom() < ZOOM_OBJETS) return;
        self._objets.clearLayers();
        var b = self._map.getBounds(), n = 0;
        for (var la = Math.floor(b.getSouth() * 100); la <= Math.floor(b.getNorth() * 100); la++) {
          for (var lo = Math.floor(b.getWest() * 100); lo <= Math.floor(b.getEast() * 100); lo++) {
            (grille[la + ":" + lo] || []).forEach(function (o) {
              if (n >= MAX_OBJETS || !b.contains([o.it[1], o.it[2]])) return;
              n++;
              var c = variable("--map-" + o.it[0].toLowerCase()) || variable("--ink-3");
              var m = L.circleMarker([o.it[1], o.it[2]], { renderer: self._renderer, radius: 6, color: variable("--map-halo"), weight: 2, fillColor: c, fillOpacity: 1 });
              m.bindTooltip(o.lib + " · " + o.id + (o.it[4] ? "<br>" + String(o.it[4]).replace(/</g, "&lt;") : ""), { direction: "top", offset: [0, -6] });
              m.on("click", function (e) {
                L.DomEvent.stopPropagation(e);
                if (choisir) self._placeDraggable(o.it[1], o.it[2]);
                self.dispatchEvent(new CustomEvent("reeper-map:object-picked", {
                  bubbles: true, composed: true,
                  detail: { lat: o.it[1], lon: o.it[2], id: o.id, type: o.it[0], label: o.lib, info: o.it[4] || "" }
                }));
              });
              m.addTo(self._objets);
            });
          }
        }
        self._aide.hidden = !choisir || n === 0;
        self._aide.textContent = "Touchez un objet pour le signaler précisément";
      });
    }

    _majNoms() {
      if (!this._map || !this._noms) return;
      var z = this._map.getZoom();
      if (z >= 11 && z <= 16) { if (!this._map.hasLayer(this._noms)) this._noms.addTo(this._map); }
      else if (this._map.hasLayer(this._noms)) this._map.removeLayer(this._noms);
    }

    _invalidate() {
      if (this._map) this._map.invalidateSize();
    }

    invalidate() {
      this._invalidate();
    }

    attributeChangedCallback(name) {
      if (!this._map) return;
      if (name === "center" || name === "zoom") {
        this._map.setView(this._parseCenter(), parseFloat(this.getAttribute("zoom")) || this._map.getZoom());
      } else if (name === "markers") {
        this._renderMarkers();
      } else if (name === "draggable-marker") {
        this._renderDraggable();
      }
    }

    _renderMarkers() {
      var L = window.L;
      if (!this._layer) return;
      this._layer.clearLayers();
      var raw = this.getAttribute("markers");
      if (!raw) return;
      var list;
      try { list = JSON.parse(raw); } catch (e) { return; }
      var self = this;
      list.forEach(function (m) {
        var cm = L.circleMarker([m.lat, m.lon], {
          radius: m.size || 10, color: variable("--map-halo"), weight: 2.5,
          fillColor: m.color || variable("--accent"), fillOpacity: 1
        });
        if (m.label) cm.bindTooltip(String(m.label), { direction: "top", offset: [0, -6] });
        cm.on("click", function () {
          self.dispatchEvent(new CustomEvent("reeper-map:marker-click", {
            bubbles: true, composed: true, detail: { id: m.id }
          }));
        });
        cm.addTo(self._layer);
      });
    }

    _renderDraggable() {
      if (!this._map) return;
      var want = this.hasAttribute("draggable-marker");
      if (!want) {
        if (this._marker) { this._map.removeLayer(this._marker); this._marker = null; }
        return;
      }
      var center = this._parseCenter();
      this._placeDraggable(center[0], center[1]);
    }

    _placeDraggable(lat, lon) {
      var L = window.L;
      if (!this._map) return;
      if (this._marker) {
        this._marker.setLatLng([lat, lon]);
        return;
      }
      var self = this;
      this._marker = L.marker([lat, lon], { draggable: true, zIndexOffset: 1000 }).addTo(this._map);
      this._marker.on("dragend", function () {
        var ll = self._marker.getLatLng();
        self.dispatchEvent(new CustomEvent("reeper-map:marker-moved", {
          bubbles: true, composed: true, detail: { lat: ll.lat, lon: ll.lng }
        }));
      });
    }

    panTo(lat, lon, zoom) {
      if (!this._map) return;
      this._map.setView([lat, lon], zoom || this._map.getZoom());
      this._placeDraggable(lat, lon);
    }
  }

  customElements.define("reeper-map", ReeperMapEl);
})();
