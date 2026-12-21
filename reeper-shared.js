(function () {
  "use strict";

  var LS_KEY = "reeper_store_v1";

  // Les photos (très lourdes, en base64) sont conservées dans IndexedDB et non dans localStorage
  // (limite ~5 Mo par site) : le JSON principal reste petit et l'écriture ne peut plus échouer.
  var PHOTO_DB_NAME = "reeper-photos";
  var PHOTO_STORE = "reeps";
  var _photoCache = {};      // id du Reep -> { id, photoUrl, photos, closePhotoUrl }
  var _photoIDB = null;      // connexion IndexedDB (null = indisponible : photos gardées dans localStorage)
  var _photoReady = false;   // lecture initiale d'IndexedDB terminée
  var _photoWaiters = [];

  // Version test : connexion sans mot de passe. Mettre à false pour réactiver
  // la vérification (les mots de passe existants sont conservés tels quels).
  var PASSWORDLESS = false;

  // --- Supabase sync (shared data across devices) ---------------------------
  var SUPABASE_URL = "https://vhvugbgjqhgwjyvsukds.supabase.co";
  var SUPABASE_KEY = "sb_publishable_D4Z3U17nFqt_i4HXvR71FA_yBIPiHXc";
  var SYNC_ON = !!(SUPABASE_URL && SUPABASE_KEY);

  // Jeton de session délivré par le serveur à la connexion (fonction reeper_login) :
  // envoyé avec chaque requête, il permet à la base de savoir qui demande.
  var _token;
  function sessionToken() {
    if (_token === undefined) {
      _token = null;
      try { var raw = JSON.parse(window.localStorage.getItem(LS_KEY) || "null"); _token = (raw && raw.session && raw.session.token) || null; } catch (e) {}
    }
    return _token;
  }
  function sbHeaders(extra) {
    var h = { apikey: SUPABASE_KEY, Authorization: "Bearer " + SUPABASE_KEY, "Content-Type": "application/json" };
    var tok = sessionToken();
    if (tok) h["x-reeper-token"] = tok;
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }
  function sbUpsertRaw(table, rows, pk) {
    return fetch(SUPABASE_URL + "/rest/v1/" + table + "?on_conflict=" + pk, {
      method: "POST",
      headers: sbHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify(rows)
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { return { ok: false, status: r.status, text: t }; });
      return { ok: true };
    }).catch(function (e) { return { ok: false, status: 0, text: String(e) }; });
  }
  // Lignes refusées par le serveur (droits insuffisants) pendant cette visite : on ne les renvoie plus.
  var _refused = {};
  // Renvoie la liste des lignes réellement enregistrées. Si le lot entier est refusé (une ligne
  // que la personne connectée n'a pas le droit d'écrire), chaque ligne est renvoyée séparément
  // pour que les autres soient quand même enregistrées.
  function sbUpsert(table, rows, pk) {
    if (!SYNC_ON || !rows || !rows.length) return Promise.resolve([]);
    return sbUpsertRaw(table, rows, pk).then(function (res) {
      if (res.ok) return rows;
      if (res.status === 0 || res.status >= 500) { try { console.warn("[reeper-sync] push failed:", table, res.status, res.text); } catch (x) {} return []; }
      if (rows.length === 1) {
        if (!_refused[table]) _refused[table] = {};
        _refused[table][rows[0][pk]] = rowHash(rows[0]);
        try { console.info("[reeper-sync] ligne non autorisée ignorée :", table, rows[0][pk]); } catch (x) {}
        return [];
      }
      return Promise.all(rows.map(function (row) { return sbUpsert(table, [row], pk); })).then(function (parts) {
        return parts.reduce(function (acc, p) { return acc.concat(p); }, []);
      });
    });
  }
  function sbRpcCall(name, args) {
    return fetch(SUPABASE_URL + "/rest/v1/rpc/" + name, { method: "POST", headers: sbHeaders(), body: JSON.stringify(args || {}) })
      .then(function (r) {
        if (!r.ok) return r.text().then(function (t) { return { ok: false, status: r.status, text: t }; });
        return r.text().then(function (t) { var v = null; try { v = t ? JSON.parse(t) : null; } catch (e) {} return { ok: true, value: v }; });
      })
      .catch(function (e) { return { ok: false, status: 0, text: String(e) }; });
  }
  function sbDelete(table, col, val) {
    if (!SYNC_ON) return Promise.resolve();
    return fetch(SUPABASE_URL + "/rest/v1/" + table + "?" + col + "=eq." + encodeURIComponent(val), {
      method: "DELETE",
      headers: sbHeaders({ Prefer: "return=minimal" })
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { try { console.warn("[reeper-sync] delete rejected:", table, r.status, t); } catch (x) {} });
    }).catch(function (e) { try { console.warn("[reeper-sync] delete failed:", table, e); } catch (x) {} });
  }
  function sbSelectAll(table) {
    if (!SYNC_ON) return Promise.resolve(null);
    return fetch(SUPABASE_URL + "/rest/v1/" + table + "?select=*", { headers: sbHeaders() })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .catch(function (e) { try { console.warn("[reeper-sync] pull failed:", table, e); } catch (x) {} return null; });
  }

  function accToRow(a) {
    return {
      key: a.key, type: a.type, username: a.username, password: a.password,
      display_name: a.displayName, first_name: a.firstName || "", last_name: a.lastName || "",
      email: a.email || "", phone: a.phone || "", address: a.address || "",
      initials: a.initials, av_bg: a.avBg, role: a.role, status: a.status,
      commune: a.commune || null, points: a.points || 0, pending_commune: a.pendingCommune || null,
      is_primary: !!a.primary, redeemed: a.redeemed || [],
      service: a.service || null, notify_by_email: a.notifyByEmail == null ? null : !!a.notifyByEmail,
      personal_journal: a.personalJournal || [],
      updated_at: Date.now()
    };
  }
  function rowToAcc(r) {
    var a = {
      key: r.key, type: r.type, username: r.username, password: r.password,
      displayName: r.display_name, firstName: r.first_name, lastName: r.last_name,
      email: r.email, phone: r.phone, address: r.address, initials: r.initials, avBg: r.av_bg,
      role: r.role, status: r.status, redeemed: r.redeemed || []
    };
    if (r.commune) a.commune = r.commune;
    if (r.type === "citizen") { a.points = r.points || 0; a.pendingCommune = r.pending_commune; }
    if (r.type === "gerant") a.primary = !!r.is_primary;
    if (r.type === "agent") { a.service = r.service || undefined; a.notifyByEmail = r.notify_by_email == null ? undefined : !!r.notify_by_email; a.personalJournal = r.personal_journal || []; }
    return a;
  }
  function reepToRow(r) {
    return {
      id: r.id, title: r.title, path: r.path || [], leaf: r.leaf, cat: r.cat, service: r.service,
      status: r.status, commune: r.commune, place: r.place, address: r.address,
      lat: r.lat, lon: r.lon, description: r.desc, photo_url: r.photoUrl, photos: r.photos || [],
      close_photo_url: r.closePhotoUrl, close_note: r.closeNote, agents_in: r.agentsIn || [],
      assigned_to: r.assignedTo || [],
      reporter_account: r.reporterAccount, created_at: r.createdAt, closed_at: r.closedAt,
      deleted: !!r.deleted, deleted_at: r.deletedAt, timeline: r.timeline || [],
      points_awarded: r.pointsAwarded || 0, abuse: r.abuse || null, updated_at: Date.now()
    };
  }
  function rowToReep(row) {
    return {
      id: row.id, title: row.title, path: row.path || [], leaf: row.leaf, cat: row.cat, service: row.service,
      status: row.status, commune: row.commune, place: row.place, address: row.address,
      lat: row.lat, lon: row.lon, desc: row.description, photoUrl: row.photo_url || (row.photos && row.photos[0]) || null, photos: row.photos || [],
      closePhotoUrl: row.close_photo_url, closeNote: row.close_note, agentsIn: row.agents_in || [],
      assignedTo: row.assigned_to || [],
      reporterAccount: row.reporter_account, createdAt: row.created_at, closedAt: row.closed_at,
      deleted: !!row.deleted, deletedAt: row.deleted_at, timeline: row.timeline || [],
      pointsAwarded: row.points_awarded || 0, abuse: row.abuse || null
    };
  }
  function msgToRow(m) {
    return {
      id: m.id, from_key: m.from, to_key: m.to || null, to_group: m.toGroup || null,
      text: m.text || "", when_ts: m.when, read: !!m.read, reep: m.reep || null,
      transfer: !!m.transfer, file: m.file || null, files: m.files || [], contact: m.contact || null,
      read_by: m.readBy || [], updated_at: Date.now()
    };
  }
  function rowToMsg(row) {
    var m = {
      id: row.id, from: row.from_key, text: row.text, when: row.when_ts, read: !!row.read,
      reep: row.reep, transfer: !!row.transfer, file: row.file, files: row.files || [], contact: row.contact
    };
    if (row.to_key) m.to = row.to_key;
    if (row.to_group) { m.toGroup = row.to_group; m.readBy = row.read_by || []; }
    return m;
  }
  function grpToRow(g) {
    return { id: g.id, name: g.name, members: g.members || [], created_by: g.createdBy, created_when: g.createdWhen, updated_at: Date.now() };
  }
  function rowToGrp(row) {
    return { id: row.id, name: row.name, members: row.members || [], createdBy: row.created_by, createdWhen: row.created_when };
  }
  function communeMetaToRow(m) {
    return { name: m.name, code: m.code, center: m.center, zip: m.zip || [], reep_order: m.order || null, updated_at: Date.now() };
  }
  function rowToCommuneMeta(row) {
    return { name: row.name, code: row.code, center: row.center, zip: row.zip || [], order: row.reep_order || null };
  }
  function contractToRow(c) {
    return {
      commune: c.commune, tier: c.tier, annual_amount: c.annualAmount || 0,
      contract_start: c.contractStart, status: c.status, renewal_date: c.renewalDate,
      contacts: c.contacts || [], budget_total: (c.budget5 && c.budget5.total) || 0,
      budget_projects: (c.budget5 && c.budget5.projects) || [],
      postal_address: c.postalAddress || "", contract_file_url: c.contractFileUrl || null,
      contract_file_name: c.contractFileName || null, satisfaction: c.satisfaction,
      invoices: c.invoices || [], journal: c.journal || [], documents: c.documents || [], updated_at: Date.now()
    };
  }
  function rowToContract(row) {
    return {
      commune: row.commune, tier: row.tier, annualAmount: row.annual_amount || 0,
      contractStart: row.contract_start, status: row.status, renewalDate: row.renewal_date,
      contacts: row.contacts || [], budget5: { total: row.budget_total || 0, projects: row.budget_projects || [] },
      postalAddress: row.postal_address || "", contractFileUrl: row.contract_file_url || null,
      contractFileName: row.contract_file_name || null, satisfaction: row.satisfaction,
      invoices: row.invoices || [], journal: row.journal || [], documents: row.documents || []
    };
  }

  function commConfigToRow(c) {
    return {
      commune: c.commune, general: c.general || {}, cats_off: c.catsOff || [],
      cat_overrides: c.catOverrides || {}, cat_extra: c.catExtra || [],
      services: c.services || [], status_visible: c.statusVisible || [],
      status_extra: c.statusExtra || [], messages: c.messages || {}, updated_at: Date.now()
    };
  }
  function rowToCommConfig(row) {
    return {
      commune: row.commune, general: row.general || {}, catsOff: row.cats_off || [],
      catOverrides: row.cat_overrides || {}, catExtra: row.cat_extra || [],
      services: row.services || [], statusVisible: row.status_visible || [],
      statusExtra: row.status_extra || [], messages: row.messages || {}
    };
  }

  function contactToRow(c) {
    return {
      id: c.id, kind: c.kind || "person", first_name: c.firstName || "", last_name: c.lastName || "",
      company: c.company || "", company_number: c.companyNumber || "", job_title: c.jobTitle || "",
      phone: c.phone || "", mobile: c.mobile || "", email: c.email || "",
      street: c.street || "", zip: c.zip || "", city: c.city || "", country: c.country || "Suisse",
      website: c.website || "", tags: c.tags || [], notes: c.notes || "", history: c.history || [],
      commune: c.commune || "", created_at: c.createdAt || null, updated_at: Date.now()
    };
  }
  function rowToContact(r) {
    return {
      id: r.id, kind: r.kind || "person", firstName: r.first_name || "", lastName: r.last_name || "",
      company: r.company || "", companyNumber: r.company_number || "", jobTitle: r.job_title || "",
      phone: r.phone || "", mobile: r.mobile || "", email: r.email || "",
      street: r.street || "", zip: r.zip || "", city: r.city || "", country: r.country || "Suisse",
      website: r.website || "", tags: r.tags || [], notes: r.notes || "", history: r.history || [],
      commune: r.commune || "", createdAt: r.created_at || 0
    };
  }

  // Agenda des travaux : une ligne par intervention planifiée (date, personne ou service).
  function workToRow(w) {
    return {
      id: w.id, commune: w.commune, reep_id: w.reepId || null, reep_title: w.reepTitle || "", place: w.place || "",
      date: w.date || "", time: w.time || "", assignee_type: w.assigneeType || "agent", assignee_key: w.assigneeKey || null,
      service: w.service || "", note: w.note || "", status: w.status || "Planifié",
      created_by: w.createdBy || "", created_by_key: w.createdByKey || null, created_at: w.createdAt || null,
      done_at: w.doneAt || null, done_by: w.doneBy || "", history: w.history || [], updated_at: Date.now()
    };
  }
  function rowToWork(r) {
    return {
      id: r.id, commune: r.commune || "", reepId: r.reep_id || null, reepTitle: r.reep_title || "", place: r.place || "",
      date: r.date || "", time: r.time || "", assigneeType: r.assignee_type || "agent", assigneeKey: r.assignee_key || null,
      service: r.service || "", note: r.note || "", status: r.status || "Planifié",
      createdBy: r.created_by || "", createdByKey: r.created_by_key || null, createdAt: r.created_at || 0,
      doneAt: r.done_at || null, doneBy: r.done_by || "", history: r.history || []
    };
  }

  // --- Synchronisation incrémentale ------------------------------------------
  // data.syncSig = { u: { table: { pk: updated_at connu } }, h: { table: { pk: empreinte de la ligne } } }
  // Pull : une requête minuscule (pk + updated_at) par table ; seules les lignes modifiées sont
  // téléchargées (et jamais les photos d'un Reep déjà connu). Push : seules les lignes modifiées sont envoyées.
  var SYNC_TABLES = [
    { name: "accounts", pk: "key", list: "accounts", toRow: accToRow, fromRow: rowToAcc },
    { name: "reeps", pk: "id", list: "reeps", toRow: reepToRow, fromRow: rowToReep },
    { name: "messages", pk: "id", list: "messages", toRow: msgToRow, fromRow: rowToMsg },
    { name: "groups", pk: "id", list: "groups", toRow: grpToRow, fromRow: rowToGrp },
    { name: "contracts", pk: "commune", list: "contracts", toRow: contractToRow, fromRow: rowToContract },
    { name: "communes_meta", pk: "name", list: "communesMeta", toRow: communeMetaToRow, fromRow: rowToCommuneMeta },
    { name: "commune_config", pk: "commune", list: "communeConfigs", toRow: commConfigToRow, fromRow: rowToCommConfig },
    { name: "contacts", pk: "id", list: "contacts", toRow: contactToRow, fromRow: rowToContact },
    // Table facultative : tant qu'elle n'existe pas dans Supabase, l'agenda reste local et le reste de la synchronisation continue.
    { name: "works", pk: "id", list: "works", toRow: workToRow, fromRow: rowToWork, optional: true }
  ];
  var REEP_FRESH_COLS = "id,title,path,leaf,cat,service,status,commune,place,address,lat,lon,description,photos,close_photo_url,close_note,agents_in,assigned_to,reporter_account,created_at,closed_at,deleted,deleted_at,timeline,points_awarded,abuse,updated_at";
  var REEP_UPDATE_COLS = "id,title,path,leaf,cat,service,status,commune,place,address,lat,lon,description,close_photo_url,close_note,agents_in,assigned_to,reporter_account,created_at,closed_at,deleted,deleted_at,timeline,points_awarded,abuse,updated_at";

  function hashStr(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return h + ":" + s.length;
  }
  function rowHash(row) {
    var c = {};
    for (var k in row) if (k !== "updated_at") c[k] = row[k];
    return hashStr(JSON.stringify(c));
  }
  function sigOf(data) {
    if (!data.syncSig) data.syncSig = { u: {}, h: {} };
    if (!data.syncSig.u) data.syncSig.u = {};
    if (!data.syncSig.h) data.syncSig.h = {};
    return data.syncSig;
  }
  function sbSelect(table, query) {
    if (!SYNC_ON) return Promise.resolve(null);
    return fetch(SUPABASE_URL + "/rest/v1/" + table + "?" + query, { headers: sbHeaders() })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .catch(function (e) { try { console.warn("[reeper-sync] pull failed:", table, e); } catch (x) {} return null; });
  }
  function sbSelectIn(table, cols, pk, ids) {
    if (!ids.length) return Promise.resolve([]);
    var chunks = [];
    for (var i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
    return Promise.all(chunks.map(function (ch) {
      var list = ch.map(function (id) { return '"' + String(id).replace(/"/g, '\\"') + '"'; }).join(",");
      return sbSelect(table, "select=" + cols + "&" + pk + "=in." + encodeURIComponent("(" + list + ")"));
    })).then(function (parts) {
      var out = [];
      for (var j = 0; j < parts.length; j++) { if (!parts[j]) return null; out = out.concat(parts[j]); }
      return out;
    });
  }

  var _pushTimer = null;
  var _pendingPushData = null;
  var _pushInFlight = false;
  function _runPush(data) {
    _pushInFlight = true;
    return photosReady().then(function () { return _doPush(data); }, function (e) { _pushInFlight = false; throw e; });
  }
  function _doPush(data) {
    attachPhotos(data);
    var sigNow = sigOf(load());
    var jobs = SYNC_TABLES.map(function (t) {
      var known = sigNow.h[t.name] || {};
      var list = data[t.list] || [];
      // Un Reep dont les photos sont indisponibles localement n'est jamais envoyé (cela effacerait celles du cloud).
      if (t.name === "reeps") list = list.filter(hasPhotoData);
      var refused = _refused[t.name] || {};
      var changed = list.map(t.toRow).filter(function (row) { var h = rowHash(row); return known[row[t.pk]] !== h && refused[row[t.pk]] !== h; });
      if (!changed.length) return Promise.resolve({ t: t, rows: [] });
      return sbUpsert(t.name, changed, t.pk).then(function (saved) { return { t: t, rows: saved }; });
    });
    return Promise.all(jobs).then(function (res) {
      var cur = load();
      var sig = sigOf(cur);
      var touched = false;
      res.forEach(function (x) {
        x.rows.forEach(function (row) {
          if (!sig.u[x.t.name]) sig.u[x.t.name] = {};
          if (!sig.h[x.t.name]) sig.h[x.t.name] = {};
          sig.u[x.t.name][row[x.t.pk]] = row.updated_at;
          sig.h[x.t.name][row[x.t.pk]] = rowHash(row);
          touched = true;
        });
      });
      if (touched) save(cur);
      _pushInFlight = false;
      return res;
    }, function (e) { _pushInFlight = false; throw e; });
  }
  function _schedulePush(data) {
    if (!SYNC_ON) return;
    _pendingPushData = data;
    clearTimeout(_pushTimer);
    _pushTimer = setTimeout(function () {
      _pushTimer = null;
      var d = _pendingPushData;
      _pendingPushData = null;
      _runPush(d);
    }, 500);
  }
  function flushPush() {
    if (!SYNC_ON || !_pendingPushData) return Promise.resolve();
    clearTimeout(_pushTimer);
    _pushTimer = null;
    var d = _pendingPushData;
    _pendingPushData = null;
    return _runPush(d);
  }

  function _notifySync(hasNew) {
    try { window.dispatchEvent(new CustomEvent("reeper:sync", { detail: { hasNew: hasNew } })); } catch (e) {}
  }

  // Première synchronisation (aucune signature locale) : récupération complète, le cloud remplace le local.
  function _fullPull() {
    return Promise.all(SYNC_TABLES.map(function (t) { return sbSelectAll(t.name); })).then(function (results) {
      var accRows = results[0], reepRows = results[1], msgRows = results[2], grpRows = results[3];
      if (!accRows || !reepRows || !msgRows || !grpRows) return false;
      var data = load();
      var oldReepCount = data.reeps.length, oldMsgCount = data.messages.length;
      SYNC_TABLES.forEach(function (t, i) {
        var rows = results[i];
        if (!rows) return;
        var local = data[t.list];
        // Tables optionnelles (ajoutées plus tard) : une table cloud vide n'efface jamais les données locales.
        var optional = i >= 4;
        if (optional && rows.length === 0 && local && local.length > 0 && !(t.name === "contracts" && local.every(function (c) { return !c.annualAmount && !c.journal.length; }))) return;
        data[t.list] = rows.map(t.fromRow);
      });
      data.syncSig = { u: {}, h: {} };
      SYNC_TABLES.forEach(function (t, i) {
        var rows = results[i];
        if (!rows) return;
        data.syncSig.u[t.name] = {};
        data.syncSig.h[t.name] = {};
        rows.forEach(function (row) {
          data.syncSig.u[t.name][row[t.pk]] = row.updated_at;
          data.syncSig.h[t.name][row[t.pk]] = rowHash(t.toRow(t.fromRow(row)));
        });
      });
      save(data);
      var hasNew = data.reeps.length > oldReepCount || data.messages.length > oldMsgCount;
      _notifySync(hasNew);
      return hasNew;
    });
  }

  function syncPull() {
    if (!SYNC_ON || _pushTimer || _pushInFlight) return Promise.resolve(false);
    return photosReady().then(_syncPullInner);
  }
  function _syncPullInner() {
    if (_pushTimer || _pushInFlight) return false;
    var local0 = load();
    if (!local0.syncSig) return _fullPull();
    return Promise.all(SYNC_TABLES.map(function (t) { return sbSelect(t.name, "select=" + t.pk + ",updated_at"); })).then(function (lights) {
      for (var q = 0; q < lights.length; q++) if (!lights[q] && !SYNC_TABLES[q].optional) return false;
      var data = load();
      var skip = {};
      lights = lights.map(function (l, i) { if (!l) { skip[i] = true; return []; } return l; });
      var sig = sigOf(data);
      var plan = SYNC_TABLES.map(function (t, i) {
        var known = sig.u[t.name] || {};
        var cloud = {};
        lights[i].forEach(function (r) { cloud[r[t.pk]] = r.updated_at; });
        return {
          t: t, cloud: cloud,
          changed: lights[i].filter(function (r) { return known[r[t.pk]] !== r.updated_at; }).map(function (r) { return r[t.pk]; }),
          removed: skip[i] ? [] : Object.keys(known).filter(function (k) { return !(k in cloud); })
        };
      });
      // Reeps connus mais dont les photos manquent localement (IndexedDB vide ou autre appareil) : à re-télécharger.
      plan.forEach(function (p) {
        if (p.t.name !== "reeps") return;
        (data.reeps || []).forEach(function (r) {
          if (!hasPhotoData(r) && (r.id in p.cloud) && p.changed.indexOf(r.id) < 0) p.changed.push(r.id);
        });
      });
      var anyChange = plan.some(function (p) { return p.changed.length || p.removed.length; });
      if (!anyChange) return false;
      // Télécharger uniquement les lignes modifiées (Reeps déjà connus : sans les photos d'origine).
      return Promise.all(plan.map(function (p) {
        if (!p.changed.length) return Promise.resolve([]);
        if (p.t.name !== "reeps") return sbSelectIn(p.t.name, "*", p.t.pk, p.changed);
        var haveIds = {};
        (data.reeps || []).forEach(function (r) { if (hasPhotoData(r)) haveIds[r.id] = true; });
        var knownIds = p.changed.filter(function (id) { return haveIds[id]; });
        var freshIds = p.changed.filter(function (id) { return !haveIds[id]; });
        return Promise.all([sbSelectIn("reeps", REEP_UPDATE_COLS, "id", knownIds), fetchFreshReeps(freshIds)]).then(function (two) {
          if (!two[0] || !two[1]) return null;
          two[0].forEach(function (row) { row.__partial = true; });
          return two[0].concat(two[1]);
        });
      })).then(function (fetched) {
        for (var q = 0; q < fetched.length; q++) if (!fetched[q]) return false;
        var fresh = load();
        var fsig = sigOf(fresh);
        var oldReepCount = fresh.reeps.length, oldMsgCount = fresh.messages.length;
        plan.forEach(function (p, i) {
          var t = p.t;
          var byPk = {};
          fetched[i].forEach(function (row) { byPk[row[t.pk]] = row; });
          var removed = {};
          p.removed.forEach(function (k) { removed[k] = true; });
          var seen = {};
          var next = [];
          (fresh[t.list] || []).forEach(function (obj) {
            var k = obj[t.pk];
            if (removed[k]) return;
            if (byPk[k]) {
              var row = byPk[k];
              if (row.__partial) { row.photo_url = obj.photoUrl; row.photos = obj.photos || []; }
              delete row.__partial;
              next.push(t.fromRow(row));
              seen[k] = true;
            } else next.push(obj);
          });
          Object.keys(byPk).forEach(function (k) {
            if (seen[k]) return;
            var row = byPk[k];
            delete row.__partial;
            next.push(t.fromRow(row));
          });
          fresh[t.list] = next;
          if (!fsig.u[t.name]) fsig.u[t.name] = {};
          if (!fsig.h[t.name]) fsig.h[t.name] = {};
          Object.keys(byPk).forEach(function (k) {
            var row = byPk[k];
            fsig.u[t.name][k] = p.cloud[k];
            fsig.h[t.name][k] = rowHash(t.toRow(t.fromRow(row)));
          });
          p.removed.forEach(function (k) { delete fsig.u[t.name][k]; delete fsig.h[t.name][k]; });
        });
        save(fresh);
        var hasNew = fresh.reeps.length > oldReepCount || fresh.messages.length > oldMsgCount;
        _notifySync(hasNew);
        return hasNew;
      });
    });
  }

  // Reeps nouveaux : toutes les colonnes sauf photo_url (doublon de photos[0]) ; photo_url n'est
  // redemandé que pour les anciens Reeps dont le tableau photos est vide.
  function fetchFreshReeps(ids) {
    return sbSelectIn("reeps", REEP_FRESH_COLS, "id", ids).then(function (rows) {
      if (!rows) return null;
      var bare = rows.filter(function (r) { return !r.photos || !r.photos.length; }).map(function (r) { return r.id; });
      if (!bare.length) return rows;
      return sbSelectIn("reeps", "id,photo_url", "id", bare).then(function (extra) {
        (extra || []).forEach(function (e) {
          var row = rows.find(function (r) { return r.id === e.id; });
          if (row) row.photo_url = e.photo_url;
        });
        return rows;
      });
    });
  }

  // Liste publique des communes (sans les codes d'inscription, réservés au gérant et aux agents).
  function pullPublicCommunes() {
    return sbSelect("communes_public", "select=*").then(function (rows) {
      if (!rows || !rows.length) return;
      var data = load();
      data.publicCommunes = rows.map(function (r) { return { name: r.name, center: r.center, zip: r.zip || [], order: r.reep_order || null }; });
      save(data);
      migrate(data);
      _notifySync(false);
    });
  }
  // Vérifie auprès du serveur que la session est toujours valable (sinon : déconnexion).
  function checkServerSession() {
    if (!sessionToken()) return Promise.resolve(true);
    return sbRpcCall("reeper_session", {}).then(function (res) {
      if (!res.ok) return true; // serveur injoignable ou ancienne base : on ne déconnecte pas
      if (res.value) {
        var data = load();
        var acc = rowToAcc(res.value);
        var i = data.accounts.findIndex(function (a) { return a.key === acc.key; });
        if (i < 0) { data.accounts.push(acc); save(data); }
        return true;
      }
      Store.logout();
      try { window.dispatchEvent(new CustomEvent("reeper:session-expired")); } catch (e) {}
      if (!/Reeper%20Web|Reeper Web|index\.html|\/$/.test(window.location.pathname)) window.location.href = "./Reeper Web.dc.html";
      else window.location.reload();
      return false;
    });
  }
  var _syncStarted = false;
  function startAutoSync() {
    if (!SYNC_ON || _syncStarted) return;
    _syncStarted = true;
    // Version test : une seule récupération au chargement de la page (chaque pull
    // télécharge toutes les photos, ce qui consomme l'egress Supabase).
    checkServerSession().then(function (ok) {
      if (!ok) return;
      pullPublicCommunes();
      syncPull();
    });
  }
  // --- end Supabase sync ------------------------------------------------------

  var TREE = {
    "Voirie": {
      "Avaloir": { "Avaloir bétonné": null, "Avaloir bouché": null, "Grille manquante": null },
      "Chaussée": { "Béton/ciment": null, "Endommagée": null, "Glissante (hors gel)": null, "Huile sur la chaussée": null, "Marquage": null },
      "Passage piéton": { "Avaloir gênant": null, "Bordure à modifier": null, "Dalles podotactiles": { "Endommagées": null, "Mal placées": null, "Non contrastées": null, "Obstacle gênant": null }, "Marquage": null },
      "Piste cyclable": { "Bordure à modifier": null, "Endommagée": null, "Glissante (hors gel)": null, "Marquage": null, "Verre sur piste cyclable": null },
      "Taque égout": { "Bruyante": null, "Cassée": null },
      "Trottoir": { "Endommagé": null, "Escaliers à sécuriser": null, "Glissant (hors gel)": null, "Obstacle gênant": null }
    },
    "Propreté publique": {
      "Bulle à verre": { "Débordante": { "Blanc": null, "Vert": null, "Brun": null }, "Déchets aux abords": null, "Sale": null },
      "Bulle à vêtements": { "Débordante": null, "Déchets aux abords": null, "Sale": null },
      "Poubelle publique": { "Débordante": null, "Sale": null },
      "Dépôt clandestin": { "Déchets verts/branches": null, "Encombrants": { "+ 1 m³": null, "− 1 m³": null }, "Spécial": { "Huile": null, "Peinture": null } },
      "Matériaux abandonnés": { "Déchets de chantier": null, "Signalisation": null },
      "Sac poubelle": { "Éventré": null, "Non collecté": null },
      "Tags": { "Façade": { "Privée": null, "Publique": null }, "Mobilier urbain": null, "Monument": null }
    },
    "Plantation": {
      "Arbre": null, "Branche": null, "Déchets verts": null, "Désherbage/tonte": null, "Élagage": null,
      "Gazon": null, "Protection métallique": null, "Tuteur en bois": null, "Végétation gênante": null, "Bacs à fleur": null
    },
    "Signalisation": {
      "Chantier mal balisé": null,
      "Feu tricolore": { "Bouton poussoir défectueux": null, "Endommagé": null, "Ne fonctionne pas": null, "Clignote orange": null, "Temps de traversée insuffisant": null },
      "Marquage": null,
      "Panneaux": { "Endommagé": null, "Erroné": null, "Manquant": null },
      "Panneaux LED dynamiques": { "Parking": { "Endommagé": null, "Ne fonctionne pas": null }, "Tunnel": { "Endommagé": null, "Ne fonctionne pas": null }, "Voie publique": { "Endommagé": null, "Ne fonctionne pas": null } },
      "Poteau": { "Endommagé": null, "Manquant": null }
    },
    "Éclairage": {
      "Poteau éclairage": { "Endommagé": null, "Ne fonctionne pas": null, "Reste allumé en continu": null, "Clignote": null }
    },
    "Mobilier urbain": {
      "Abribus": { "Endommagé": null },
      "Arceau à vélo": null, "Armoire électrique": null, "Ascenseurs": null,
      "Bacs à fleur": { "Endommagé": null, "Gênant": null, "Déplacé": null },
      "Banc": null,
      "Barrière": { "Endommagée": null, "Manquante": null },
      "Bloc de béton": { "Déplacé": null, "Endommagé": null, "Gênant": null },
      "Borne de recharge électrique": { "Endommagée": null, "Ne fonctionne pas": null },
      "Poubelle publique": { "Endommagée": null },
      "Dispositif publicitaire": { "Endommagé": null, "Gênant": null, "Ne fonctionne pas": null },
      "Horodateur": { "Endommagé": null, "Ne fonctionne pas": null },
      "Place de jeux": null,
      "Potelet": { "Endommagé": null, "Manquant": null }
    },
    "Monument": {
      "Fontaine": { "Borne à eau potable": null, "Déborde": null, "Hors service": null, "Mousse": null, "Endommagée": null },
      "Vandalisme": null
    },
    "Véhicule abandonné": {
      "Moto/scooter": null,
      "Trotinette": { "Partagée": null, "Privée": null },
      "Vélo": { "Partagé": null, "Privé": null },
      "Voiture": { "Partagée": null, "Privée": null }
    },
    "Lac / rivière": {
      "Plage": { "Déchets sur la plage": null, "Verre ou objet dangereux": null, "Algues, eau douteuse": null, "Équipement endommagé": null },
      "Douche de plage": { "Ne fonctionne pas": null, "Fuite d'eau": null, "Endommagée": null },
      "Bouée de sauvetage": { "Manquante": null, "Endommagée": null },
      "Poste de sauvetage": { "Matériel manquant ou endommagé": null },
      "Mise à l'eau": { "Endommagé": null, "Obstrué": null },
      "Pollution": { "Hydrocarbures / huile": null, "Déchets dans l'eau ou sur la rive": null, "Eau trouble, colorée ou mousse": null, "Autre": null },
      "Animaux": { "Animal mort": null, "Animal blessé ou en détresse": null, "Prolifération / nuisance": null }
    },
    "Hiver": {
      "Trottoir glissant (gel, verglas, neige)": null,
      "Route glissante (gel, verglas, neige)": null,
      "Escaliers glissants (gel, verglas, neige)": null
    }
  };

  var SERVICE = {
    "Voirie": "Voirie", "Propreté publique": "Propreté publique", "Plantation": "Espaces verts",
    "Signalisation": "Voirie", "Éclairage": "Éclairage", "Mobilier urbain": "Bâtiments",
    "Monument": "Bâtiments", "Véhicule abandonné": "Voirie",
    "Lac / rivière": "Espaces verts", "Hiver": "Voirie"
  };

  var SERVICE_NAMES = ["Voirie", "Propreté publique", "Éclairage", "Espaces verts", "Bâtiments"];

  var COMMUNES = {
    "Nyon": { center: { lat: 46.3833, lon: 6.2394 }, zip: ["1260", "1261", "1263", "1266"] },
    "Rolle": { center: { lat: 46.4574, lon: 6.3403 }, zip: ["1180", "1181", "1182"] },
    "Gland": { center: { lat: 46.4183, lon: 6.2664 }, zip: ["1196"] },
    "Aubonne": { center: { lat: 46.4953, lon: 6.3919 }, zip: ["1170"] }
  };

  // --- Password hashing (SHA-256, client-side) --------------------------------
  // Stored passwords are hashed hex strings. Legacy plaintext values (from data
  // created before this change) are still accepted on login and silently
  // upgraded to a hash at that point, so no bulk/synchronous migration is needed.
  function isHashedPassword(pw) { return typeof pw === "string" && /^[0-9a-f]{64}$/i.test(pw); }
  function hashPassword(plain) {
    var enc = new TextEncoder().encode(String(plain || "").trim());
    return crypto.subtle.digest("SHA-256", enc).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    });
  }
  function verifyPassword(input, stored) {
    if (isHashedPassword(stored)) return hashPassword(input).then(function (h) { return h === stored; });
    return Promise.resolve(String(input || "").trim() === String(stored || "").trim());
  }
  // Depuis le durcissement du 18/12/2026 (supabase-securite.sql), les mots de passe
  // ne sont plus lisibles dans la table publique des comptes : la vérification se fait
  // côté serveur (fonctions reeper_check_password / reeper_change_password).
  // Si ces fonctions n'existent pas encore (script non exécuté), on revient à
  // l'ancienne vérification locale pour ne rien casser.
  function sbRpc(name, args) {
    if (!SYNC_ON) return Promise.resolve({ missing: true });
    return fetch(SUPABASE_URL + "/rest/v1/rpc/" + name, { method: "POST", headers: sbHeaders(), body: JSON.stringify(args) })
      .then(function (r) {
        if (r.status === 404) return { missing: true };
        if (!r.ok) return { missing: true };
        return r.json().then(function (v) { return { value: v }; });
      })
      .catch(function () { return { missing: true }; });
  }
  function verifyLogin(account, input) {
    return hashPassword(input).then(function (h) {
      return sbRpc("reeper_check_password", { p_username: account.username, p_hash: h }).then(function (res) {
        if (res.missing) return account.password ? verifyPassword(input, account.password) : false;
        return res.value === true;
      });
    });
  }
  var REEPER_DEFAULT_PW_HASH = "9d6fe5301ca7581f618054c1372c3358a60eb841bb7438d6b4ac0ea94a7d00cd"; // sha256("Reeper")

  var DEFAULT_ACCOUNTS = [
    { key: "citizen_berger", type: "citizen", username: "mberger", password: REEPER_DEFAULT_PW_HASH, displayName: "M. Berger", firstName: "M.", lastName: "Berger", email: "m.berger@example.ch", phone: "", address: "", initials: "MB", avBg: "#1B2A41", role: "Espace citoyen", status: "active", pendingCommune: null, points: 40 },
    { key: "admin_aubonne", type: "agent", username: "test.admin.aubonne", password: REEPER_DEFAULT_PW_HASH, displayName: "Administrateur - Aubonne", firstName: "Administrateur", lastName: "Aubonne", email: "test.admin.aubonne@test-reeper.ch", phone: "", address: "", initials: "AD", avBg: "#A96A16", commune: "Aubonne", role: "Agent commune · Administrateur", status: "active", service: "Voirie", notifyByEmail: true },
    { key: "chef_aubonne", type: "agent", username: "test.chef.aubonne", password: REEPER_DEFAULT_PW_HASH, displayName: "Chef de service - Aubonne", firstName: "Chef de service", lastName: "Aubonne", email: "test.chef.aubonne@test-reeper.ch", phone: "", address: "", initials: "CS", avBg: "#31506F", commune: "Aubonne", role: "Chef de service", status: "active", service: "Voirie", notifyByEmail: true },
    { key: "agent_aubonne", type: "agent", username: "test.agent.aubonne", password: REEPER_DEFAULT_PW_HASH, displayName: "Agent - Aubonne", firstName: "Agent", lastName: "Aubonne", email: "test.agent.aubonne@test-reeper.ch", phone: "", address: "", initials: "AG", avBg: "#5A6B7E", commune: "Aubonne", role: "Agent", status: "active", service: "Voirie", notifyByEmail: true },
    { key: "gerant_lycops", type: "gerant", username: "qlycops", password: REEPER_DEFAULT_PW_HASH, displayName: "Quentin Lycops", firstName: "Quentin", lastName: "Lycops", email: "q.lycops@reeper.ch", phone: "", address: "", initials: "QL", avBg: "#1B2A41", role: "Gérant", status: "active", primary: true }
  ];

  var COMMUNE_CODES = { "NYON-2026": "Nyon", "ROLLE-2026": "Rolle", "GLAND-2026": "Gland", "AUBONNE-2026": "Aubonne" };

  var AV_COLORS = ["#1B2A41", "#D62839", "#3F8F63", "#5A6B7E", "#31506F", "#A96A16", "#7A6BC4", "#4E8FA8"];

  var REEPER_SUPPORT_KEY = "reeper_support";
  var POINTS_PER_REEP = 10;

  var REWARDS = [
    { id: "rw1", partner: "Café du Marché", title: "Un café offert", cost: 30, commune: "Nyon" },
    { id: "rw2", partner: "Boulangerie Perrier", title: "10% sur un achat", cost: 50, commune: "Rolle" },
    { id: "rw3", partner: "Cinélac", title: "Une entrée à prix réduit", cost: 80, commune: "Gland" },
    { id: "rw4", partner: "Vélo-Service Nyon", title: "Contrôle vélo gratuit", cost: 100, commune: "Nyon" },
    { id: "rw5", partner: "Piscine de Nyon", title: "Une entrée offerte", cost: 120, commune: "Nyon" },
    { id: "rw6", partner: "Épicerie Bio Rolle", title: "5.- de réduction", cost: 60, commune: "Rolle" }
  ];

  function now() { return Date.now(); }
  function daysAgo(n) { return now() - Math.round(n * 86400000); }
  function pad(n, len) { var s = String(n); while (s.length < len) s = "0" + s; return s; }

  function migrate(data) {
    // Avec la base en ligne, les comptes viennent uniquement du serveur (après connexion).
    if (!data.accounts) data.accounts = SYNC_ON ? [] : DEFAULT_ACCOUNTS.map(function (a) { return Object.assign({}, a); });
    if (!data.messages) data.messages = [];
    if (!data.emailLog) data.emailLog = [];
    if (!data.groups) data.groups = [];
    if (!data.contacts) data.contacts = [];
    if (!data.works) data.works = [];
    if (data.seq == null) data.seq = 4900;
    if (!SYNC_ON && !data.accounts.some(function (a) { return a.type === "gerant"; })) {
      var gerantSeed = DEFAULT_ACCOUNTS.filter(function (a) { return a.type === "gerant"; });
      gerantSeed.forEach(function (a) { data.accounts.push(Object.assign({}, a)); });
    }
    data.accounts.forEach(function (a) {
      if (a.key === "gerant_lycops" && a.primary == null) a.primary = true;
      if (a.type === "gerant" && a.primary == null) a.primary = false;
    });
    (data.reeps || []).forEach(function (r) {
      if (!r.photos) r.photos = r.photoUrl ? [r.photoUrl] : [];
      if (!r.assignedTo) r.assignedTo = [];
    });
    data.accounts.forEach(function (a) {
      if (a.type === "citizen" && a.points == null) a.points = 0;
    });
    var PURGE_AFTER_MS = 365 * 86400000;
    data.reeps = (data.reeps || []).filter(function (r) {
      return !(r.deleted && r.deletedAt && (now() - r.deletedAt) > PURGE_AFTER_MS);
    });
    if (!data.communesMeta) {
      data.communesMeta = Object.keys(COMMUNES).map(function (name) {
        var code = Object.keys(COMMUNE_CODES).filter(function (c) { return COMMUNE_CODES[c] === name; })[0];
        return { name: name, code: code, center: COMMUNES[name].center, zip: COMMUNES[name].zip };
      });
    }
    data.communesMeta.forEach(function (m) {
      COMMUNES[m.name] = { center: m.center, zip: m.zip || [] };
      if (m.code) COMMUNE_CODES[m.code] = m.name;
    });
    (data.publicCommunes || []).forEach(function (m) {
      if (m && m.name && m.center && !COMMUNES[m.name]) COMMUNES[m.name] = { center: m.center, zip: m.zip || [] };
    });
    data.communesMeta.forEach(function (m) {
      if (m.order == null) {
        var maxOrder = data.communesMeta.reduce(function (mx, x) { return Math.max(mx, x.order || 0); }, 0);
        m.order = maxOrder + 1;
      }
    });
    if (!data.contracts) data.contracts = [];
    Object.keys(COMMUNES).forEach(function (name) {
      if (!data.contracts.some(function (c) { return c.commune === name; })) {
        data.contracts.push({
          commune: name, tier: "Moyenne", annualAmount: 0,
          contractStart: now(), status: "Contrat annuel actif", renewalDate: null,
          contacts: [], budget5: { total: 0, projects: [] },
          postalAddress: "", contractFileUrl: null, contractFileName: null,
          satisfaction: null, invoices: [], journal: [], documents: []
        });
      }
    });
    data.contracts.forEach(function (c) {
      if (!c.contacts) c.contacts = [];
      if (!c.contacts.some(function (k) { return k.role === "principal"; })) c.contacts.unshift({ role: "principal", name: "", title: "", email: "", phone: "" });
      if (!c.contacts.some(function (k) { return k.role === "secours"; })) c.contacts.splice(1, 0, { role: "secours", name: "", title: "", email: "", phone: "" });
      if (!c.budget5) c.budget5 = { total: 0, projects: [] };
      if (!c.budget5.projects) c.budget5.projects = [];
      if (!c.invoices) c.invoices = [];
      if (!c.journal) c.journal = [];
      if (!c.documents) c.documents = [];
      if (c.contractFileUrl && !c.documents.some(function (d) { return d.fileUrl === c.contractFileUrl; })) {
        c.documents.unshift({
          id: "doc" + nextSeq(data), type: "Contrat",
          title: c.contractFileName || "Contrat signé", note: "",
          fileUrl: c.contractFileUrl, fileName: c.contractFileName || "contrat.pdf", uploadedAt: now()
        });
      }
    });
    data.accounts.forEach(function (a) {
      if (a.type === "agent") {
        if (a.service == null) a.service = "Voirie";
        if (a.notifyByEmail == null) a.notifyByEmail = true;
        if (!a.personalJournal) a.personalJournal = [];
      }
    });
    if (!data.communeConfigs) data.communeConfigs = [];
    Object.keys(COMMUNES).forEach(function (name) {
      if (!data.communeConfigs.some(function (c) { return c.commune === name; })) {
        data.communeConfigs.push(defaultCommuneConfig(name));
      }
    });
    data.communeConfigs.forEach(function (cc) {
      var d = defaultCommuneConfig(cc.commune);
      if (!cc.general) cc.general = d.general;
      if (!cc.catsOff) cc.catsOff = [];
      if (!cc.catOverrides) cc.catOverrides = {};
      if (!cc.catExtra) cc.catExtra = [];
      if (!cc.services) cc.services = d.services;
      if (!cc.statusVisible) cc.statusVisible = [];
      if (!cc.statusExtra) cc.statusExtra = [];
      if (!cc.messages) cc.messages = {};
    });
    // Postal address is a single source of truth shared between Commune >
    // Configuration > Général and Gérant > Contrats > Coordonnées. The
    // contract is authoritative; one-time backfill from the commune config
    // in case it already held a value the contract never had.
    data.communeConfigs.forEach(function (cc) {
      var contract = data.contracts.find(function (c) { return c.commune === cc.commune; });
      if (contract && !contract.postalAddress && cc.general.address) {
        contract.postalAddress = cc.general.address;
      }
    });
    return data;
  }

  function defaultCommuneConfig(commune) {
    return {
      commune: commune,
      general: { name: communeLabel(commune), address: "", email: "greffe@" + commune.toLowerCase() + ".ch", defaultView: "Carte", adminLang: "Français", accent: "#4E8FA8" },
      catsOff: [], catOverrides: {}, catExtra: [],
      services: SERVICE_NAMES.map(function (n) { return { name: n, emails: [] }; }),
      statusVisible: [], statusExtra: [],
      messages: {}
    };
  }

  var EMAIL_SENDER = "info@reeper.ch";

  function emailFor(kind, o) {
    var firstName = o.firstName || "";
    var commune = o.commune || "";
    if (kind === "citizen_welcome") {
      return {
        subject: "Bienvenue sur Reeper",
        body: "Bonjour " + firstName + ",\n\n" +
          "Votre compte Reeper a bien été créé.\n\n" +
          "Vous pouvez dès à présent signaler une anomalie dans l'espace public de votre commune : une photo, une localisation, une catégorie, et c'est envoyé.\n\n" +
          "Avec un compte, vous pouvez suivre l'évolution de vos Reeps et choisir de recevoir des notifications à chaque étape — modifiable à tout moment dans vos paramètres.\n\n" +
          "Si vous travaillez pour une commune partenaire de Reeper, vous pouvez à tout moment renseigner le code de votre commune depuis vos paramètres de profil pour passer en accès commune.\n\n" +
          "Bienvenue,\nL'équipe Reeper"
      };
    }
    if (kind === "commune_pending") {
      return {
        subject: "Votre demande d'accès Reeper a bien été reçue",
        body: "Bonjour " + firstName + ",\n\n" +
          "Votre demande de création de compte pour la commune de " + commune + " a bien été enregistrée.\n\n" +
          "Votre accès est en cours de validation par l'administrateur de votre commune sur Reeper. Vous recevrez un email dès que votre compte sera activé.\n\n" +
          "Si vous avez des questions, vous pouvez contacter votre administrateur communal ou notre équipe à info@reeper.ch.\n\n" +
          "À très vite,\nL'équipe Reeper"
      };
    }
    if (kind === "commune_active") {
      return {
        subject: "Votre accès commune Reeper est activé",
        body: "Bonjour " + firstName + ",\n\n" +
          "Votre compte pour la commune de " + commune + " a été validé par l'administrateur. Vous pouvez maintenant vous connecter à l'espace commune sur Reeper.\n\n" +
          "À très vite,\nL'équipe Reeper"
      };
    }
    return null;
  }

  function sendEmail(data, to, kind, o) {
    var tpl = emailFor(kind, o || {});
    if (!tpl || !to) return null;
    var mail = { id: "e" + nextSeq(data), from: EMAIL_SENDER, to: to, subject: tpl.subject, body: tpl.body, when: now(), kind: kind };
    data.emailLog.push(mail);
    try { console.info("[reeper] email simulé →", to, "—", tpl.subject); } catch (e) {}
    return mail;
  }

  // --- Photos hors localStorage -----------------------------------------------
  function _photosDone() {
    _photoReady = true;
    var w = _photoWaiters;
    _photoWaiters = [];
    w.forEach(function (f) { try { f(); } catch (e) {} });
  }
  function photosReady() {
    return _photoReady ? Promise.resolve() : new Promise(function (res) { _photoWaiters.push(res); });
  }
  function photosInit() {
    try {
      if (typeof indexedDB === "undefined" || !indexedDB) { _photosDone(); return; }
      var req = indexedDB.open(PHOTO_DB_NAME, 1);
      req.onupgradeneeded = function () { try { req.result.createObjectStore(PHOTO_STORE, { keyPath: "id" }); } catch (e) {} };
      req.onerror = function () { _photosDone(); };
      req.onblocked = function () { _photosDone(); };
      req.onsuccess = function () {
        var db = req.result;
        try {
          var all = db.transaction(PHOTO_STORE, "readonly").objectStore(PHOTO_STORE).getAll();
          all.onsuccess = function () {
            (all.result || []).forEach(function (e) { if (e && e.id && !_photoCache[e.id]) _photoCache[e.id] = e; });
            _photoIDB = db;
            _photosDone();
            // Migration immédiate d'un stockage historique (photos en ligne dans localStorage).
            try {
              var d0 = window.localStorage.getItem(LS_KEY) ? load() : { reeps: [] };
              if ((d0.reeps || []).some(function (r) { return !r.photosExt && (r.photos && r.photos.length || r.photoUrl); })) save(d0);
            } catch (e) {}
            _notifySync(false);   // les écrans se redessinent avec les photos
          };
          all.onerror = function () { _photosDone(); };
        } catch (e) { _photosDone(); }
      };
    } catch (e) { _photosDone(); }
  }
  function idbPut(entry) {
    if (!_photoIDB) return;
    try {
      var tx = _photoIDB.transaction(PHOTO_STORE, "readwrite");
      tx.objectStore(PHOTO_STORE).put(entry);
      tx.onerror = function () { try { console.warn("[reeper] écriture des photos impossible"); } catch (x) {} };
    } catch (e) {}
  }
  function rememberPhotos(r) {
    if (r.photos === undefined && r.photoUrl === undefined && r.closePhotoUrl === undefined) return;
    var e = _photoCache[r.id];
    var photos = r.photos !== undefined ? r.photos : (e ? e.photos : []);
    var p = r.photoUrl !== undefined ? r.photoUrl : (e ? e.photoUrl : null);
    var c = r.closePhotoUrl !== undefined ? r.closePhotoUrl : (e ? e.closePhotoUrl : null);
    if (e && e.photos === photos && e.photoUrl === p && e.closePhotoUrl === c) return;
    e = { id: r.id, photoUrl: p || null, photos: photos || [], closePhotoUrl: c || null };
    _photoCache[r.id] = e;
    idbPut(e);
  }
  // Vrai si les photos du Reep sont disponibles (en ligne dans l'objet, ou dans le cache IndexedDB).
  function hasPhotoData(r) { return !(r.photosExt && !_photoCache[r.id]); }
  function attachPhotos(data) {
    (data.reeps || []).forEach(function (r) {
      if (!r.photosExt) return;
      var e = _photoCache[r.id];
      if (e) { r.photoUrl = e.photoUrl; r.photos = e.photos; r.closePhotoUrl = e.closePhotoUrl; }
    });
  }
  var _storageErrShown = false;
  function _storageError(err) {
    try { console.warn("[reeper] écriture locale impossible", err); } catch (x) {}
    if (_storageErrShown) return;
    try {
      if (typeof document === "undefined" || !document.body) return;
      _storageErrShown = true;
      var d = document.createElement("div");
      d.style.cssText = "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9999;background:#9B1C2B;color:#fff;padding:12px 16px;border-radius:12px;font:600 13px/1.4 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.3);max-width:90vw";
      d.textContent = "Stockage du navigateur saturé : certaines données ne sont pas enregistrées localement. Libérez de l'espace (données du site) ou prévenez l'équipe Reeper.";
      document.body.appendChild(d);
      setTimeout(function () { try { d.remove(); } catch (x) {} }, 15000);
    } catch (x) {}
  }

  function load() {
    var raw = null;
    try { raw = window.localStorage.getItem(LS_KEY); } catch (e) {}
    if (!raw) return migrate(seed());
    try {
      var data = JSON.parse(raw);
      if (!data || !data.reeps) return migrate(seed());
      attachPhotos(data);
      return migrate(data);
    } catch (e) { return migrate(seed()); }
  }

  function save(data) {
    var out = data;
    if (_photoIDB && _photoReady) {
      out = Object.assign({}, data);
      out.reeps = (data.reeps || []).map(function (r) {
        var c = Object.assign({}, r);
        if (hasPhotoData(r)) rememberPhotos(r);
        delete c.photos; delete c.photoUrl; delete c.closePhotoUrl;
        c.photosExt = true;
        return c;
      });
    }
    try { window.localStorage.setItem(LS_KEY, JSON.stringify(out)); } catch (e) { _storageError(e); }
  }

  function timelineEntry(label, who, when, note, internal) {
    return { label: label, who: who || "Citoyen anonyme", when: when || now(), note: note || "", internal: !!internal };
  }

  function contactLabel(c) {
    if (c.kind === "company") return c.company || "—";
    var n = ((c.firstName || "") + " " + (c.lastName || "")).trim();
    return n || c.company || "—";
  }

  function pendingMod(r) { return !!(r.abuse && r.abuse.status === "pending"); }
  function maskView(r) {
    if (r.abuse && r.abuse.status === "masked") {
      var c = Object.assign({}, r);
      c.desc = "[Texte masqué par Reeper]";
      c.descMasked = true;
      return c;
    }
    return r;
  }

  function seedReep(o) {
    var createdAt = daysAgo(o.ageDays);
    var timeline = [timelineEntry("Reep reçu", "M. Berger", createdAt, "Photo et géolocalisation transmises", false)];
    if (o.status !== "Nouveau") {
      timeline.push(timelineEntry("Changement de statut", "Agent commune", daysAgo(o.ageDays - o.ageDays * 0.4), "Nouveau → " + o.status, true));
    }
    var closedAt = null;
    if (o.status === "Traité") {
      closedAt = daysAgo(o.closedDaysAgo != null ? o.closedDaysAgo : 0.5);
      timeline.push(timelineEntry("Reep clôturé", "Agent commune", closedAt, "Intervention réalisée.", false));
    }
    return {
      id: o.id, title: o.title, path: o.path, leaf: o.leaf, cat: o.path.join(" › ") + " › " + o.leaf,
      service: o.service, status: o.status, commune: o.commune, place: o.place, address: o.place + ", " + o.commune,
      lat: o.lat, lon: o.lon, desc: o.desc,
      photoUrl: o.photoUrl || null, photos: o.photoUrl ? [o.photoUrl] : [], closePhotoUrl: null, closeNote: "",
      agentsIn: o.status === "Traité" ? ["Agent - Aubonne"] : [],
      reporterAccount: "citizen_berger", createdAt: createdAt, closedAt: closedAt,
      deleted: false, deletedAt: null, timeline: timeline
    };
  }

  function seed() {
    var nyonSeed = [
      { id: "RE02-26-04822", title: "Chaussée glissante", path: ["Voirie", "Chaussée"], leaf: "Glissante", service: "Voirie", status: "Nouveau", place: "Route de Saint-Cergue 12", commune: "Nyon", lat: 46.3894, lon: 6.2316, desc: "Revêtement très glissant après la pluie à la sortie du virage, deux cyclistes ont chuté cette semaine.", ageDays: 0.3 },
      { id: "RE02-26-04818", title: "Dépôt sauvage", path: ["Propreté publique", "Dépôt clandestin"], leaf: "Encombrants", service: "Propreté publique", status: "En cours", place: "Chemin de Bourgogne 3", commune: "Nyon", lat: 46.3862, lon: 6.2438, desc: "Sacs et encombrants déposés à côté du point de collecte.", ageDays: 1 },
      { id: "RE02-26-04811", title: "Lampadaire éteint", path: ["Éclairage", "Poteau éclairage"], leaf: "Ne fonctionne pas", service: "Éclairage", status: "Planifié (travaux)", place: "Avenue Viollier 8", commune: "Nyon", lat: 46.3806, lon: 6.2372, desc: "Lampadaire éteint depuis plusieurs soirs, passage piéton très sombre.", ageDays: 2 },
      { id: "RE02-26-04803", title: "Tags sur abribus", path: ["Mobilier urbain", "Abribus"], leaf: "Endommagé", service: "Bâtiments", status: "En cours", place: "Place Perdtemps", commune: "Nyon", lat: 46.3831, lon: 6.2397, desc: "Graffitis sur les trois parois vitrées de l'abribus.", ageDays: 2.5 },
      { id: "RE02-26-04795", title: "Débordante", path: ["Propreté publique", "Poubelle publique"], leaf: "Débordante", service: "Propreté publique", status: "Traité", place: "Rue de la Colombière 24", commune: "Nyon", lat: 46.3847, lon: 6.2352, desc: "Poubelle publique débordante depuis plusieurs jours, déchets au sol autour.", ageDays: 8, closedDaysAgo: 2 },
      { id: "RE02-26-04702", title: "Nid-de-poule", path: ["Voirie", "Chaussée"], leaf: "Endommagée", service: "Voirie", status: "Traité", place: "Av. du Mont-Blanc", commune: "Nyon", lat: 46.3779, lon: 6.2321, desc: "Trou profond sur la voie de droite, dangereux pour les deux-roues par temps de pluie.", ageDays: 20, closedDaysAgo: 12 }
    ];
    var photoFor = {
      "Chaussée glissante": "./photos/chaussee-glissante.png",
      "Dépôt sauvage": "./photos/depot-sauvage.png",
      "Lampadaire éteint": "./photos/lampadaire-eteint.png",
      "Tags sur abribus": "./photos/tag-abribus.png",
      "Débordante": "./photos/depot-sauvage.png",
      "Nid-de-poule": "./photos/nid-de-poule.png"
    };
    var reeps = nyonSeed.map(function (o) {
      o.photoUrl = photoFor[o.title] || null;
      return seedReep(o);
    });
    return { version: 1, seq: 4900, reeps: reeps, session: null };
  }

  function persist(data) { save(data); _schedulePush(data); return data; }

  // Reep IDs are numbered per commune: RE<order>-<year>-<seq>, where <order>
  // is the commune's permanent rank (assigned in the order communes were
  // created — served communes via communesMeta.order; unserved real-world
  // communes, ranked after all served ones, by the timestamp of their first
  // Reep) and <seq> is that commune's own counter starting at 0001, growing
  // unpadded past 9999. Both are derived from already-synced data (communesMeta
  // + reeps) rather than a separate stored counter, so two devices computing
  // them from the same data always agree.
  function communeReepOrder(data, commune) {
    // Les visiteurs et citoyens ne lisent pas la table complète des communes : on complète avec la liste publique.
    var metas = (data.communesMeta || []).slice();
    (data.publicCommunes || []).forEach(function (p) {
      var i = metas.findIndex(function (x) { return x.name === p.name; });
      if (i < 0) metas.push(p); else if (p.order) metas[i] = Object.assign({}, metas[i], { order: p.order });
    });
    var m = metas.find(function (x) { return x.name === commune; });
    if (m && m.order) return m.order;
    var maxServed = metas.reduce(function (mx, x) { return Math.max(mx, x.order || 0); }, 0);
    var firstSeen = {};
    data.reeps.forEach(function (r) {
      if (!r.commune || metas.some(function (x) { return x.name === r.commune; })) return;
      if (!(r.commune in firstSeen) || r.createdAt < firstSeen[r.commune]) firstSeen[r.commune] = r.createdAt;
    });
    var unservedNames = Object.keys(firstSeen).sort(function (a, b) { return firstSeen[a] - firstSeen[b]; });
    var pos = unservedNames.indexOf(commune);
    return maxServed + (pos >= 0 ? pos + 1 : unservedNames.length + 1);
  }
  // Identifiant unique : compteur local + suffixe aléatoire, pour que deux appareils ne
  // produisent jamais le même identifiant (sinon l'un écraserait, ou se verrait refuser, l'autre).
  function nextSeq(data) {
    data.seq = (data.seq || 4900) + 1;
    return data.seq + "_" + Math.random().toString(36).slice(2, 6);
  }
  function nextReepId(data, commune) {
    var order = communeReepOrder(data, commune);
    var prefix = "RE" + pad(order, 2) + "-";
    var maxSeq = 0;
    data.reeps.forEach(function (r) {
      if (r.commune !== commune || !r.id || r.id.indexOf(prefix) !== 0) return;
      var m = /-(\d+)$/.exec(r.id);
      if (!m) return;
      var digits = m[1];
      // A leading-zero 5-digit number can only come from the old scheme's fixed
      // pad(seq,5) (e.g. "04822") — this scheme only ever produces exactly 4
      // digits (0001..9999) or 5+ digits with no leading zero (10000..), so this
      // check reliably ignores pre-fix ids without any date/value-range guessing.
      if (digits.length === 5 && digits[0] === "0") return;
      var n = parseInt(digits, 10);
      if (n > maxSeq) maxSeq = n;
    });
    var seq = maxSeq + 1;
    var year = String(new Date().getFullYear()).slice(-2);
    var seqStr = seq <= 9999 ? pad(seq, 4) : String(seq);
    return "RE" + pad(order, 2) + "-" + year + "-" + seqStr;
  }

  function findIndex(data, id) {
    for (var i = 0; i < data.reeps.length; i++) if (data.reeps[i].id === id) return i;
    return -1;
  }

  function startOfWeek(d) {
    var x = new Date(d);
    var day = (x.getDay() + 6) % 7;
    x.setHours(0, 0, 0, 0);
    x.setDate(x.getDate() - day);
    return x.getTime();
  }
  function startOfMonth(d) {
    var x = new Date(d);
    x.setHours(0, 0, 0, 0);
    x.setDate(1);
    return x.getTime();
  }

  function citizenStatus(status) {
    if (status === "Planifié (travaux)") return "En cours";
    if (status === "En attente de pièce") return "En cours";
    return status || "Nouveau";
  }

  function communeFromText(text) {
    if (!text) return null;
    var t = text.toLowerCase();
    // Nom exact d'abord, puis le nom de commune le plus long contenu dans le texte
    // (« Mont-sur-Rolle » ne doit pas être pris pour « Rolle »).
    var exact = null, longest = null;
    for (var name in COMMUNES) {
      var nl = name.toLowerCase();
      if (t.trim() === nl) exact = name;
      if (t.indexOf(nl) >= 0 && (!longest || name.length > longest.length)) longest = name;
    }
    if (exact) return exact;
    if (longest) return longest;
    for (var name2 in COMMUNES) {
      var zips = COMMUNES[name2].zip;
      for (var i = 0; i < zips.length; i++) if (t.indexOf(zips[i]) >= 0) return name2;
    }
    return null;
  }

  function downscaleImage(file, maxDim, quality) {
    maxDim = maxDim || 900;
    quality = quality || 0.78;
    return new Promise(function (resolve, reject) {
      if (!file) { reject(new Error("no file")); return; }
      var img = new Image();
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error("read failed")); };
      reader.onload = function () {
        img.onerror = function () { reject(new Error("decode failed")); };
        img.onload = function () {
          var scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          var w = Math.max(1, Math.round(img.width * scale));
          var h = Math.max(1, Math.round(img.height * scale));
          var canvas = document.createElement("canvas");
          canvas.width = w; canvas.height = h;
          var ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          var mime = "image/webp";
          var url;
          try { url = canvas.toDataURL(mime, quality); } catch (e) { url = canvas.toDataURL("image/jpeg", quality); }
          if (!url || url.indexOf("data:image/webp") !== 0) url = canvas.toDataURL("image/jpeg", quality);
          resolve(url);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // Recherche d'adresses dans le registre officiel suisse (swisstopo, numéro de rue inclus).
  // opts.bias : nom de commune à privilégier (ex. "Gland") ; les résultats de cette commune passent en premier.
  function searchAddresses(query, opts) {
    opts = opts || {};
    var limit = opts.limit || 12;
    var served = Object.keys(COMMUNES);
    function parse(r) {
      var a = (r && r.attrs) || {};
      var label = String(a.label || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      var m = label.match(/^(.*?)\s+(\d{4})\s+(.+)$/);
      var head = (m ? m[1] : label).replace(/\s+#$/, "");
      var zip = m ? m[2] : "", town = m ? m[3] : "";
      var nm = head.match(/^(.*?)\s+(\d+[a-zA-Z]?(?:[.\-\/]\d+)?)$/);
      return {
        id: String(a.featureId || label), street: nm ? nm[1] : head, num: nm ? nm[2] : "", zip: zip, town: town,
        label: head + (town ? ", " + town : ""), display: label, lat: a.lat, lon: a.lon, isServed: served.indexOf(town) !== -1
      };
    }
    function run(q) {
      var url = "https://api3.geo.admin.ch/rest/services/ech/SearchServer?type=locations&origins=address&sr=4326&lang=fr&limit=" + limit + "&searchText=" + encodeURIComponent(q);
      return fetch(url).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(function (j) { return (j.results || []).map(parse).filter(function (x) { return typeof x.lat === "number" && typeof x.lon === "number"; }); })
        .catch(function () { return []; });
    }
    var q0 = String(query || "").trim();
    if (!q0) return Promise.resolve([]);
    var queries = opts.bias ? [q0 + " " + opts.bias, q0] : [q0];
    return Promise.all(queries.map(run)).then(function (lists) {
      var seen = {}, out = [];
      lists.forEach(function (list) { list.forEach(function (x) { if (!seen[x.id]) { seen[x.id] = true; out.push(x); } }); });
      var rank = function (x) { return (opts.bias && x.town === opts.bias) ? 0 : x.isServed ? 1 : 2; };
      out = out.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) { return rank(a.x) - rank(b.x) || a.i - b.i; }).map(function (o) { return o.x; });
      return out.slice(0, limit);
    });
  }

  // --- Communes de référence (Vaud et Genève) : centre et NPA, pour créer une commune au bon endroit ---
  var COMMUNES_REF = {};
  if (typeof fetch === "function" && typeof window !== "undefined") {
    ["./data/communes-vaud.json", "./data/communes-geneve.json"].forEach(function (u) {
      fetch(u).then(function (r) { return r.ok ? r.json() : []; }).then(function (l) {
        (l || []).forEach(function (c) { COMMUNES_REF[normStreet(c[0])] = { name: c[0], lat: c[1], lon: c[2], zip: c[3] || [] }; });
      }).catch(function () {});
    });
  }

  // --- Rues d'une commune (liste fixe reeper-streets.js : rues seulement, sans numéros) ---------
  var _diacritics = new RegExp("[" + String.fromCharCode(768) + "-" + String.fromCharCode(879) + "]", "g");
  function normStreet(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(_diacritics, "").replace(/[^a-z0-9]+/g, " ").trim();
  }
  function streetsOf(commune) {
    var all = (typeof window !== "undefined" && window.REEPER_STREETS) || {};
    return all[commune] || [];
  }
  // Toutes les rues de la commune qui correspondent à la saisie (aucune limite de nombre) :
  // d'abord celles qui commencent par la saisie, puis celles qui contiennent un mot qui commence ainsi, puis le reste.
  function filterStreets(commune, query) {
    var list = streetsOf(commune);
    var q = normStreet(query);
    if (!q) return list.slice();
    var first = [], word = [], inside = [];
    list.forEach(function (name) {
      var n = normStreet(name);
      if (n.indexOf(q) === 0) first.push(name);
      else if (n.indexOf(" " + q) >= 0) word.push(name);
      else if (n.indexOf(q) >= 0) inside.push(name);
    });
    return first.concat(word, inside);
  }
  // « Commune de Gland », mais « Commune d'Aubonne » (élision devant une voyelle ou un h).
  function communeLabel(name) {
    var n = String(name || "");
    return "Commune " + (/^[AEIOUYHÀÂÉÈÊÎÔÛ]/i.test(n) ? "d'" : "de ") + n;
  }
  function communeNames() {
    return Object.keys(COMMUNES).sort(function (a, b) { return a.localeCompare(b, "fr"); });
  }
  // Communes proposées au fur et à mesure de la saisie : celles qui commencent par le texte, puis celles qui le contiennent.
  function searchCommunes(query) {
    var q = normStreet(query);
    if (!q) return [];
    var first = [], rest = [];
    communeNames().forEach(function (n) {
      var k = normStreet(n);
      if (k.indexOf(q) === 0) first.push(n);
      else if (k.indexOf(q) >= 0) rest.push(n);
    });
    return first.concat(rest);
  }

  // Canton de Genève : adresse officielle la plus proche (mensuration officielle, données SITG),
  // plus précise que le service collaboratif. Le fichier n'est téléchargé que si un point tombe à Genève.
  function dansGeneve(lat, lon) { return lat > 46.12 && lat < 46.38 && lon > 5.95 && lon < 6.32; }
  var _adressesGE = null;
  function adressesGeneve() {
    if (!_adressesGE) {
      _adressesGE = fetch("./data/adresses-geneve.json").then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(function (d) {
          var grille = {};
          d.rues.forEach(function (rue) {
            rue[3].forEach(function (a) {
              var cle = Math.floor(a[1] * 500) + ":" + Math.floor(a[2] * 500);
              (grille[cle] = grille[cle] || []).push({ rue: rue[0], commune: d.communes[rue[1]] || "", npa: rue[2], no: a[0], lat: a[1], lon: a[2] });
            });
          });
          return grille;
        }).catch(function () { _adressesGE = null; return null; });
    }
    return _adressesGE;
  }
  function adresseOfficielleGeneve(lat, lon) {
    return adressesGeneve().then(function (grille) {
      if (!grille) return null;
      var gy = Math.floor(lat * 500), gx = Math.floor(lon * 500), best = null, bestD = Infinity;
      var kx = Math.cos(lat * Math.PI / 180);
      for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
        (grille[(gy + dy) + ":" + (gx + dx)] || []).forEach(function (a) {
          var d = Math.pow(a.lat - lat, 2) + Math.pow((a.lon - lon) * kx, 2);
          if (d < bestD) { bestD = d; best = a; }
        });
      }
      // au-delà d'environ 80 m, l'adresse la plus proche ne décrit plus l'endroit : on laisse le service général répondre
      if (!best || Math.sqrt(bestD) * 111320 > 80) return null;
      var line = [best.rue, best.no].filter(Boolean).join(" ");
      return {
        address: line + ", " + [best.npa, best.commune].filter(Boolean).join(" "),
        commune: communeFromText(best.commune) || communeFromText(best.npa) || null,
        town: best.commune, street: best.rue, houseNumber: best.no, official: true
      };
    });
  }

  function reverseGeocode(lat, lon) {
    if (dansGeneve(lat, lon)) {
      return adresseOfficielleGeneve(lat, lon).then(function (res) { return res || reverseGeocodeOsm(lat, lon); });
    }
    return reverseGeocodeOsm(lat, lon);
  }

  function reverseGeocodeOsm(lat, lon) {
    var url = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=" + lat + "&lon=" + lon + "&zoom=18&addressdetails=1";
    return fetch(url, { headers: { "Accept": "application/json" } }).then(function (r) {
      if (!r.ok) throw new Error("geocode HTTP " + r.status);
      return r.json();
    }).then(function (j) {
      var a = j.address || {};
      var road = a.road || a.pedestrian || a.footway || "";
      var num = a.house_number || "";
      var town = a.city || a.town || a.village || a.municipality || "";
      var zip = a.postcode || "";
      var line = [road, num].filter(Boolean).join(" ");
      var full = [line, [zip, town].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      var commune = communeFromText(town) || communeFromText(zip) || communeFromText(j.display_name) || null;
      return { address: full || j.display_name || (lat.toFixed(4) + ", " + lon.toFixed(4)), commune: commune, town: town, street: road, houseNumber: num };
    });
  }

  function slugify(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "").slice(0, 16);
  }
  function initialsOf(name) {
    var parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "??";
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || "")).toUpperCase();
  }
  function findAccount(data, key) {
    for (var i = 0; i < data.accounts.length; i++) if (data.accounts[i].key === key) return data.accounts[i];
    return null;
  }

  var Store = {
    TREE: TREE, SERVICE: SERVICE, SERVICE_NAMES: SERVICE_NAMES, COMMUNES: COMMUNES, COMMUNE_CODES: COMMUNE_CODES,
    REEPER_SUPPORT_KEY: REEPER_SUPPORT_KEY,
    PASSWORDLESS: PASSWORDLESS, contactLabel: contactLabel,
    SYNC_ON: SYNC_ON, startAutoSync: startAutoSync, syncPull: syncPull, flushPush: flushPush,
    POINTS_PER_REEP: POINTS_PER_REEP, REWARDS: REWARDS,

    redeemReward: function (accountKey, rewardId) {
      var data = load();
      var acc = findAccount(data, accountKey);
      if (!acc) return { ok: false, error: "Compte introuvable." };
      var reward = REWARDS.filter(function (r) { return r.id === rewardId; })[0];
      if (!reward) return { ok: false, error: "Récompense introuvable." };
      if ((acc.points || 0) < reward.cost) return { ok: false, error: "Points insuffisants." };
      acc.points -= reward.cost;
      acc.redeemed = acc.redeemed || [];
      acc.redeemed.push({ rewardId: rewardId, when: now() });
      persist(data);
      return { ok: true, points: acc.points };
    },

    treeAt: function (path) {
      return (path || []).reduce(function (n, k) { return (n && n[k]) || null; }, TREE) || TREE;
    },

    citizenStatus: citizenStatus,
    communeFromText: communeFromText,
    downscaleImage: downscaleImage,
    reverseGeocode: reverseGeocode, searchAddresses: searchAddresses,
    streetsOf: streetsOf, filterStreets: filterStreets, communeNames: communeNames, searchCommunes: searchCommunes, communeLabel: communeLabel,

    getAccount: function (key) {
      var data = load();
      return findAccount(data, key);
    },
    listAccounts: function (opts) {
      opts = opts || {};
      var data = load();
      return data.accounts.filter(function (a) {
        if (opts.type && a.type !== opts.type) return false;
        if (opts.commune && a.commune !== opts.commune) return false;
        if (opts.status && a.status !== opts.status) return false;
        if (opts.excludeKey && a.key === opts.excludeKey) return false;
        if (opts.activeOnly && a.status !== "active") return false;
        return true;
      });
    },
    agentsForCommune: function (commune) {
      return this.listAccounts({ type: "agent", commune: commune, status: "active" });
    },
    adminsForCommune: function (commune) {
      return this.agentsForCommune(commune).filter(function (a) { return a.role.toLowerCase().indexOf("administra") >= 0; });
    },

    login: function (username, password) {
      // Transition : tant que le script supabase-connexion.sql n'a pas été exécuté, la
      // fonction de connexion du serveur n'existe pas encore (erreur 404) ; on utilise
      // alors l'ancienne vérification pour que personne ne soit bloqué.
      function legacyLogin(uname, pwd) {
        var data = load();
        var found = data.accounts.find(function (a) { return (a.username || "").toLowerCase() === uname || (a.email || "").toLowerCase() === uname; });
        if (!found) return { ok: false, error: "Identifiants incorrects." };
        return verifyLogin(found, pwd).then(function (match) {
          if (!match) return { ok: false, error: "Identifiants incorrects." };
          if (found.status === "pending") return { ok: false, error: "Ce compte est en attente de validation par l'administrateur de la commune." };
          var d = load();
          d.session = { accountKey: found.key, at: now(), token: "transition" };
          _token = "transition";
          save(d);
          return { ok: true, account: found };
        });
      }
      var uname = String(username || "").trim().toLowerCase();
      if (!uname) return Promise.resolve({ ok: false, error: "Indiquez votre nom d'utilisateur ou votre e-mail." });
      if (!SYNC_ON) return Promise.resolve({ ok: false, error: "Connexion indisponible." });
      return hashPassword(password).then(function (h) {
        return sbRpcCall("reeper_login", { p_username: uname, p_hash: h });
      }).then(function (res) {
        if (!res.ok && res.status === 404) return legacyLogin(uname, password);
        if (!res.ok) return { ok: false, error: "Connexion impossible pour le moment. Vérifiez votre connexion internet et réessayez." };
        var v = res.value || {};
        if (!v.ok) {
          if (v.error === "pending") return { ok: false, error: "Ce compte est en attente de validation par l'administrateur de la commune." };
          if (v.error === "locked") return { ok: false, error: "Trop d'essais. Patientez 15 minutes avant de réessayer." };
          return { ok: false, error: "Identifiants incorrects." };
        }
        var data = load();
        var acc = rowToAcc(v.account);
        var i = data.accounts.findIndex(function (a) { return a.key === acc.key; });
        if (i >= 0) data.accounts[i] = acc; else data.accounts.push(acc);
        data.session = { accountKey: acc.key, at: now(), token: v.token };
        _token = v.token;
        // Le compte vient du serveur : il est déjà à jour, inutile de le renvoyer.
        var sig = sigOf(data);
        if (!sig.h.accounts) sig.h.accounts = {};
        sig.h.accounts[acc.key] = rowHash(accToRow(acc));
        save(data);
        return syncPull().then(function () { return { ok: true, account: findAccount(load(), acc.key) || acc }; }, function () { return { ok: true, account: acc }; });
      });
    },
    logout: function () {
      var data = load();
      if (sessionToken()) sbRpcCall("reeper_logout", {});
      data.session = null;
      _token = null;
      // On efface de cet appareil les données réservées à la personne connectée.
      ["accounts", "messages", "groups", "works", "contacts", "contracts", "emailLog"].forEach(function (k) { data[k] = []; });
      delete data.communesMeta;
      if (data.syncSig) {
        ["accounts", "messages", "groups", "works", "contacts", "contracts", "communes_meta"].forEach(function (t) {
          if (data.syncSig.u) delete data.syncSig.u[t];
          if (data.syncSig.h) delete data.syncSig.h[t];
        });
      }
      _refused = {};
      save(migrate(data));
    },
    getSession: function () {
      var data = load();
      if (!data.session) return null;
      if (SYNC_ON && !data.session.token) return null;
      return findAccount(data, data.session.accountKey);
    },

    signup: function (o) {
      var firstName = String(o.firstName || "").trim();
      var lastName = String(o.lastName || "").trim();
      var email = String(o.email || "").trim().toLowerCase();
      if (!firstName || !lastName || !email) return Promise.resolve({ ok: false, error: "Prénom, nom et adresse e-mail sont requis." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Promise.resolve({ ok: false, error: "Adresse e-mail invalide." });
      var pwd = String(o.password || "").trim();
      if (pwd.length < 8) return Promise.resolve({ ok: false, error: "Choisissez un mot de passe d'au moins 8 caractères." });
      var displayName = (firstName + " " + lastName).trim();
      var data0 = load();
      var code = String(o.communeCode || "").trim().toUpperCase();
      return hashPassword(pwd).then(function (h) {
        return sbRpcCall("reeper_signup", { p: {
          first_name: firstName, last_name: lastName, email: email,
          username: String(o.username || "").trim().toLowerCase(), password_hash: h, commune_code: code,
          phone: String(o.phone || "").trim(), address: String(o.address || "").trim(),
          initials: initialsOf(displayName), av_bg: AV_COLORS[(data0.seq || 0) % AV_COLORS.length],
          key: (code ? "agent_" : "citizen_") + slugify(displayName) + "_" + Date.now().toString(36)
        } });
      }).then(function (res) {
        if (!res.ok) return { ok: false, error: "Création du compte impossible pour le moment. Réessayez dans un instant." };
        var v = res.value || {};
        if (!v.ok) {
          var errs = { email: "Cette adresse e-mail est déjà utilisée.", code: "Code commune invalide.", password: "Mot de passe invalide.", invalid: "Prénom, nom et adresse e-mail valides sont requis." };
          return { ok: false, error: errs[v.error] || "Création du compte impossible." };
        }
        var data = load();
        var account = rowToAcc(v.account);
        data.accounts = data.accounts.filter(function (a) { return a.key !== account.key; });
        data.accounts.push(account);
        var sig = sigOf(data);
        if (!sig.h.accounts) sig.h.accounts = {};
        sig.h.accounts[account.key] = rowHash(accToRow(account));
        if (v.token) { data.session = { accountKey: account.key, at: now(), token: v.token }; _token = v.token; }
        var tpl = account.type === "agent" ? (v.pending ? "commune_pending" : "commune_active") : "citizen_welcome";
        var mail = sendEmail(data, email, tpl, { firstName: firstName, commune: account.commune });
        save(data);
        return { ok: true, account: account, pending: !!v.pending, email: mail };
      });
    },

    // Renvoie une promesse : la vérification du code se fait sur le serveur.
    requestCommuneUpgrade: function (citizenKey, communeCode) {
      var data0 = load();
      var acc0 = findAccount(data0, citizenKey);
      if (!acc0 || acc0.type !== "citizen") return Promise.resolve({ ok: false, error: "Compte citoyen introuvable." });
      var code = String(communeCode || "").trim().toUpperCase();
      if (!code) return Promise.resolve({ ok: false, error: "Code commune invalide." });
      return sbRpcCall("reeper_request_commune", { p_code: code }).then(function (res) {
        if (!res.ok) return { ok: false, error: "Vérification du code impossible pour le moment. Réessayez dans un instant." };
        var v = res.value || {};
        if (!v.ok) return { ok: false, error: v.error === "code" ? "Code commune invalide." : "Connectez-vous pour utiliser un code commune." };
        var data = load();
        var acc = findAccount(data, citizenKey);
        if (acc) {
          if (v.bootstrap) { acc.type = "agent"; acc.commune = v.commune; acc.role = "Agent commune · Administrateur"; acc.status = "active"; acc.pendingCommune = null; }
          else acc.pendingCommune = v.commune;
          var sig = sigOf(data);
          if (!sig.h.accounts) sig.h.accounts = {};
          sig.h.accounts[acc.key] = rowHash(accToRow(acc));
          sendEmail(data, acc.email, v.bootstrap ? "commune_active" : "commune_pending", { firstName: acc.firstName || acc.displayName, commune: v.commune });
          save(data);
        }
        return { ok: true, commune: v.commune, bootstrap: !!v.bootstrap };
      });
    },

    inviteAgent: function (commune, o) {
      var data = load();
      var firstName = String(o.first || "").trim();
      var lastName = String(o.last || "").trim();
      var email = String(o.email || "").trim().toLowerCase();
      if (!firstName || !lastName || !email) return { ok: false, error: "Prénom, nom et adresse e-mail sont requis." };
      if (data.accounts.some(function (a) { return (a.email || "").toLowerCase() === email; })) return { ok: false, error: "Cette adresse e-mail est déjà utilisée." };
      var displayName = (firstName + " " + lastName).trim();
      var uname = email.split("@")[0], base = uname, n = 1;
      while (data.accounts.some(function (a) { return a.username.toLowerCase() === uname; })) { n++; uname = base + n; }
      var key = "agent_" + slugify(displayName) + "_" + nextSeq(data);
      var avBg = AV_COLORS[data.accounts.length % AV_COLORS.length];
      var role = o.role === "Administrateur" ? "Agent commune · Administrateur" : o.role === "Chef de service" ? "Chef de service" : "Agent";
      var account = { key: key, type: "agent", username: uname, password: "Reeper", displayName: displayName, firstName: firstName, lastName: lastName, email: email, phone: "", address: "", initials: initialsOf(displayName), avBg: avBg, commune: commune, role: role, status: "active", service: o.service || "Voirie", notifyByEmail: o.notifyByEmail !== false };
      data.accounts.push(account);
      persist(data);
      return { ok: true, account: account };
    },

    pendingAccountsForCommune: function (commune) {
      var data = load();
      return data.accounts.filter(function (a) {
        return (a.type === "agent" && a.commune === commune && a.status === "pending") ||
          (a.type === "citizen" && a.pendingCommune === commune);
      });
    },
    approveAccount: function (key, who) {
      var data = load();
      var acc = findAccount(data, key);
      if (!acc) return null;
      if (acc.type === "agent" && acc.status === "pending") {
        acc.status = "active";
      } else if (acc.type === "citizen" && acc.pendingCommune) {
        acc.type = "agent"; acc.commune = acc.pendingCommune; acc.role = "Agent"; acc.status = "active"; acc.pendingCommune = null;
      }
      sendEmail(data, acc.email, "commune_active", { firstName: acc.firstName || acc.displayName, commune: acc.commune });
      persist(data);
      return acc;
    },
    updateAccount: function (key, patch) {
      var data = load();
      var acc = findAccount(data, key);
      if (!acc) return null;
      Object.assign(acc, patch);
      persist(data);
      return acc;
    },

    changePassword: function (key, oldPassword, newPassword) {
      var data = load();
      var acc = findAccount(data, key);
      if (!acc) return Promise.resolve({ ok: false, error: "Compte introuvable." });
      var np = String(newPassword || "").trim();
      if (!np) return Promise.resolve({ ok: false, error: "Le nouveau mot de passe ne peut pas être vide." });
      return Promise.all([hashPassword(oldPassword), hashPassword(np)]).then(function (hs) {
        return sbRpc("reeper_change_password", { p_key: acc.key, p_old_hash: hs[0], p_new_hash: hs[1] }).then(function (res) {
          if (!res.missing) {
            if (res.value !== true) return { ok: false, error: "Ancien mot de passe incorrect." };
            acc.password = hs[1];
            persist(data);
            return { ok: true };
          }
          return verifyPassword(oldPassword, acc.password).then(function (match) {
            if (!match) return { ok: false, error: "Ancien mot de passe incorrect." };
            acc.password = hs[1];
            persist(data);
            return { ok: true };
          });
        });
      });
    },

    getEmailsFor: function (email) {
      var data = load();
      var addr = String(email || "").toLowerCase();
      return data.emailLog.filter(function (m) { return m.to.toLowerCase() === addr; }).sort(function (a, b) { return b.when - a.when; });
    },

    threadKey: function (a, b) { return [a, b].sort().join("::"); },
    getThread: function (a, b) {
      var data = load();
      var tk = this.threadKey(a, b);
      return data.messages.filter(function (m) { return this.threadKey(m.from, m.to) === tk; }, this)
        .sort(function (x, y) { return x.when - y.when; });
    },
    sendMessage: function (o) {
      var data = load();
      var files = o.files && o.files.length ? o.files.slice() : (o.file ? [o.file] : []);
      var msg = { id: "m" + nextSeq(data), from: o.from, to: o.to, text: o.text || "", when: now(), read: false, reep: o.reep || null, transfer: !!o.transfer, file: files[0] || null, files: files, contact: o.contact || null };
      data.messages.push(msg);
      persist(data);
      return msg;
    },
    inboxFor: function (accountKey) {
      var data = load();
      var mine = data.messages.filter(function (m) { return !m.toGroup && (m.from === accountKey || m.to === accountKey); });
      var byPartner = {};
      mine.forEach(function (m) {
        var partner = m.from === accountKey ? m.to : m.from;
        if (!byPartner[partner] || byPartner[partner].when < m.when) byPartner[partner] = m;
      });
      var self = this;
      return Object.keys(byPartner).map(function (partnerKey) {
        var isSupport = partnerKey === REEPER_SUPPORT_KEY;
        var acc = isSupport ? null : findAccount(data, partnerKey);
        var last = byPartner[partnerKey];
        var unread = data.messages.some(function (m) { return m.from === partnerKey && m.to === accountKey && !m.read; });
        return {
          withKey: partnerKey,
          withName: isSupport ? "Reeper" : (acc ? acc.displayName : partnerKey),
          withInitials: isSupport ? "RP" : (acc ? acc.initials : "??"),
          withAvBg: isSupport ? "#D62839" : (acc ? acc.avBg : "#8A98A8"),
          withRole: isSupport ? "Support Reeper" : (acc ? (acc.type === "citizen" ? "Citoyen" : acc.role + (acc.commune ? " · " + acc.commune : "")) : ""),
          lastText: last.text || (last.reep ? "Reep transmis" : ""), lastWhen: last.when, unread: unread
        };
      }).sort(function (a, b) { return b.lastWhen - a.lastWhen; });
    },
    markThreadRead: function (viewerKey, partnerKey) {
      var data = load();
      data.messages.forEach(function (m) { if (m.from === partnerKey && m.to === viewerKey) m.read = true; });
      persist(data);
    },

    createGroup: function (name, memberKeys, creatorKey) {
      var data = load();
      var id = "grp" + nextSeq(data);
      var members = [];
      [creatorKey].concat(memberKeys || []).forEach(function (k) { if (k && members.indexOf(k) === -1) members.push(k); });
      var group = { id: id, name: String(name || "Groupe").trim() || "Groupe", members: members, createdBy: creatorKey, createdWhen: now() };
      data.groups.push(group);
      persist(data);
      return group;
    },
    groupsFor: function (accountKey) {
      var data = load();
      return data.groups.filter(function (g) { return g.members.indexOf(accountKey) !== -1; });
    },
    getGroup: function (groupId) {
      var data = load();
      return data.groups.find(function (g) { return g.id === groupId; }) || null;
    },
    sendGroupMessage: function (o) {
      var data = load();
      var files = o.files && o.files.length ? o.files.slice() : (o.file ? [o.file] : []);
      var msg = { id: "m" + nextSeq(data), from: o.from, toGroup: o.groupId, text: o.text || "", when: now(), readBy: [o.from], reep: o.reep || null, transfer: !!o.transfer, file: files[0] || null, files: files, contact: o.contact || null };
      data.messages.push(msg);
      persist(data);
      return msg;
    },
    getGroupThread: function (groupId) {
      var data = load();
      return data.messages.filter(function (m) { return m.toGroup === groupId; }).sort(function (a, b) { return a.when - b.when; });
    },
    markGroupRead: function (groupId, viewerKey) {
      var data = load();
      data.messages.forEach(function (m) {
        if (m.toGroup === groupId && m.from !== viewerKey) {
          m.readBy = m.readBy || [];
          if (m.readBy.indexOf(viewerKey) === -1) m.readBy.push(viewerKey);
        }
      });
      persist(data);
    },

    transferToCommune: function (id, commune, note, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      var from = r.commune;
      if (from === commune) return r;
      r.commune = commune;
      r.timeline.push(timelineEntry("Transféré à une autre commune", who && who.displayName || "Agent commune", now(), from + " → " + commune + (note ? " — " + note : ""), true));
      persist(data);
      var admins = this.adminsForCommune(commune);
      var self = this;
      admins.forEach(function (admin) {
        self.sendMessage({ from: who ? who.key : "", to: admin.key, text: "Transfert du Reep " + r.id + " — " + r.title + " depuis " + from + (note ? " · " + note : ""), reep: r.id, transfer: true });
      });
      return r;
    },

    getReep: function (id) {
      var data = load();
      var i = findIndex(data, id);
      return i >= 0 ? maskView(data.reeps[i]) : null;
    },
    getReeps: function (opts) {
      opts = opts || {};
      var data = load();
      return data.reeps.filter(function (r) {
        if (!opts.includeDeleted && r.deleted) return false;
        if (!opts.includeModeration && pendingMod(r)) return false;
        if (opts.commune && r.commune !== opts.commune) return false;
        return true;
      }).sort(function (a, b) { return b.createdAt - a.createdAt; }).map(maskView);
    },
    getDeleted: function (commune) {
      var data = load();
      return data.reeps.filter(function (r) { return r.deleted && (!commune || r.commune === commune); })
        .sort(function (a, b) { return (b.deletedAt || 0) - (a.deletedAt || 0); }).map(maskView);
    },
    // Compteurs publics de signalements (jour / mois / année en cours), hors Reeps supprimés ou en modération.
    publicCounts: function () {
      var d = new Date();
      var day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      var month = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      var year = new Date(d.getFullYear(), 0, 1).getTime();
      var list = load().reeps.filter(function (r) { return !r.deleted && !pendingMod(r); });
      function since(ts) { return list.filter(function (r) { return r.createdAt >= ts; }).length; }
      return { day: since(day), month: since(month), year: since(year) };
    },
    listPublic: function (limit) {
      var data = load();
      return data.reeps.filter(function (r) { return !r.deleted && !pendingMod(r); })
        .sort(function (a, b) { return b.createdAt - a.createdAt; })
        .slice(0, limit || 20).map(maskView);
    },

    // --- Modération : signalement d'abus par une commune, décision du Gérant ---
    ABUSE_REASONS: ["Propos injurieux", "Faux signalement", "Photo de personnes", "Répétition"],
    reportAbuse: function (id, o) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return { ok: false, error: "Reep introuvable." };
      var r = data.reeps[i];
      if (pendingMod(r)) return { ok: false, error: "Un signalement d'abus est déjà en cours d'examen pour ce Reep." };
      var reasons = (o.reasons || []).slice();
      var note = (o.note || "").trim();
      if (!reasons.length && !note) return { ok: false, error: "Indiquez au moins un motif ou une précision." };
      r.abuse = { status: "pending", reasons: reasons, note: note, reportedBy: o.who || "Agent commune", reportedByKey: o.whoKey || null, reportedAt: now(), resolvedAt: null, resolvedBy: null, resolution: "", resolutionNote: "" };
      r.timeline.push(timelineEntry("Abus signalé à Reeper", o.who || "Agent commune", now(), reasons.join(", ") + (note ? (reasons.length ? " — " : "") + note : ""), true));
      persist(data);
      return { ok: true, reep: r };
    },
    getModeration: function () {
      var data = load();
      return data.reeps.filter(function (r) { return !!r.abuse; })
        .sort(function (a, b) {
          var pa = a.abuse.status === "pending" ? 0 : 1, pb = b.abuse.status === "pending" ? 0 : 1;
          if (pa !== pb) return pa - pb;
          return (b.abuse.resolvedAt || b.abuse.reportedAt || 0) - (a.abuse.resolvedAt || a.abuse.reportedAt || 0);
        });
    },
    pendingModerationCount: function () {
      return load().reeps.filter(pendingMod).length;
    },
    resolveAbuse: function (id, o) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return { ok: false, error: "Reep introuvable." };
      var r = data.reeps[i];
      if (!pendingMod(r)) return { ok: false, error: "Ce signalement a déjà été traité." };
      var action = o.action;
      var note = (o.note || "").trim();
      var who = o.who || "Gérant Reeper";
      var labels = { dismiss: "Classé sans suite", mask: "Texte masqué, signalement conservé", "delete": "Reep supprimé (corbeille)" };
      if (!labels[action]) return { ok: false, error: "Action inconnue." };
      r.abuse.status = action === "dismiss" ? "dismissed" : action === "mask" ? "masked" : "deleted";
      r.abuse.resolvedAt = now();
      r.abuse.resolvedBy = who;
      r.abuse.resolution = labels[action];
      r.abuse.resolutionNote = note;
      if (action === "delete") { r.deleted = true; r.deletedAt = now(); }
      r.timeline.push(timelineEntry("Modération : " + labels[action].toLowerCase(), who, now(), note, true));
      var recipients = {};
      this.adminsForCommune(r.commune).forEach(function (a) { recipients[a.key] = true; });
      if (r.abuse.reportedByKey) recipients[r.abuse.reportedByKey] = true;
      persist(data);
      var self = this;
      Object.keys(recipients).forEach(function (k) {
        self.sendMessage({ from: o.whoKey, to: k, text: "Modération du Reep " + r.id + " — " + r.title + " : " + labels[action] + "." + (note ? " " + note : ""), reep: r.id });
      });
      return { ok: true, reep: r };
    },

    addReep: function (o) {
      var data = load();
      var commune = o.commune || communeFromText(o.address) || "Commune à déterminer";
      var id = nextReepId(data, commune);
      var createdAt = now();
      var fallbackCenter = COMMUNES[commune] ? COMMUNES[commune].center : { lat: 46.5197, lon: 6.6323 };
      var photos = (o.photoUrls && o.photoUrls.length) ? o.photoUrls.slice() : (o.photoUrl ? [o.photoUrl] : []);
      var reep = {
        id: id, title: o.leaf || o.path[o.path.length - 1] || "Anomalie", path: o.path || [], leaf: o.leaf || "",
        cat: (o.path || []).join(" › ") + (o.leaf ? " › " + o.leaf : ""),
        service: SERVICE[(o.path || [])[0]] || "Voirie", status: "Nouveau", commune: commune,
        place: o.address || "", address: o.address || "",
        lat: o.lat != null ? o.lat : fallbackCenter.lat + (Math.random() - 0.5) * 0.006,
        lon: o.lon != null ? o.lon : fallbackCenter.lon + (Math.random() - 0.5) * 0.006,
        desc: o.desc || "", photoUrl: photos[0] || null, photos: photos, closePhotoUrl: null, closeNote: "",
        agentsIn: [], reporterAccount: o.reporterAccount || null,
        createdAt: createdAt, closedAt: null, deleted: false, deletedAt: null,
        timeline: [timelineEntry("Reep reçu", o.reporterAccount ? (findAccount(data, o.reporterAccount) || {}).displayName || "Citoyen anonyme" : "Citoyen anonyme", createdAt, "Photo et géolocalisation transmises", false)]
      };
      data.reeps.unshift(reep);
      var pointsAwarded = 0;
      if (o.reporterAccount) {
        var reporterAcc = findAccount(data, o.reporterAccount);
        if (reporterAcc && reporterAcc.type === "citizen") {
          reporterAcc.points = (reporterAcc.points || 0) + POINTS_PER_REEP;
          pointsAwarded = POINTS_PER_REEP;
        }
      }
      persist(data);
      reep.pointsAwarded = pointsAwarded;
      return reep;
    },

    updateStatus: function (id, status, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      var from = r.status;
      r.status = status;
      r.timeline.push(timelineEntry("Changement de statut", who || "Agent commune", now(), from + " → " + status, true));
      if (status === "Traité" && !r.closedAt) r.closedAt = now();
      persist(data);
      return r;
    },

    // Refus d'un nouveau Reep par la commune : motif + justification obligatoires, visibles du citoyen.
    // Le Reep reste dans la liste de la commune (statut "Refusé") et l'équipe Reeper est informée par la messagerie.
    refuseReep: function (id, o) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return { ok: false, error: "Reep introuvable." };
      var r = data.reeps[i];
      if (r.status !== "Nouveau") return { ok: false, error: "Seul un nouveau Reep peut être refusé." };
      var reason = String(o.reason || "").trim();
      var note = String(o.note || "").trim();
      if (!reason) return { ok: false, error: "Choisissez un motif de refus." };
      if (note.length < 10) return { ok: false, error: "Justifiez le refus en quelques mots (10 caractères minimum) : ce texte est visible par le citoyen." };
      r.status = "Refusé";
      r.timeline.push(timelineEntry("Reep refusé", o.who || "Agent commune", now(), reason + " — " + note, false));
      persist(data);
      this.sendMessage({ from: o.whoKey, to: REEPER_SUPPORT_KEY, text: "Reep " + r.id + " (" + r.title + ") refusé par la commune de " + r.commune + ". Motif : " + reason + " — " + note, reep: r.id });
      // Informer les responsables de la commune : administrateurs et chef(s) du service concerné.
      var self = this;
      var notified = {};
      this.adminsForCommune(r.commune).forEach(function (a) { notified[a.key] = a; });
      this.agentsForCommune(r.commune).forEach(function (a) {
        if ((a.role || "").toLowerCase().indexOf("chef") >= 0 && a.service === r.service) notified[a.key] = a;
      });
      delete notified[o.whoKey];
      Object.keys(notified).forEach(function (k) {
        self.sendMessage({ from: o.whoKey, to: k, text: "Reep " + r.id + " (" + r.title + ") refusé par " + (o.who || "un agent") + " — " + reason + " : " + note, reep: r.id });
      });
      return { ok: true, reep: r, notified: Object.keys(notified).map(function (k) { return notified[k].displayName; }) };
    },
    reopenReep: function (id, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      if (r.status !== "Refusé") return r;
      r.status = "Nouveau";
      r.timeline.push(timelineEntry("Reep rouvert", who || "Agent commune", now(), "Le refus a été annulé, le Reep est de nouveau à traiter.", false));
      persist(data);
      return r;
    },

    acceptReep: function (id, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      if (r.status !== "Nouveau") return r;
      r.status = "En cours";
      r.timeline.push(timelineEntry("Reep accepté", who || "Agent commune", now(), "Nouveau → En cours", true));
      persist(data);
      return r;
    },

    assignReep: function (id, accountKeys, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      var prev = r.assignedTo || [];
      var next = (accountKeys || []).slice();
      var added = next.filter(function (k) { return prev.indexOf(k) === -1; });
      r.assignedTo = next;
      var names = next.map(function (k) { var a = findAccount(data, k); return a ? a.displayName : k; });
      r.timeline.push(timelineEntry("Attribution", who || "Agent commune", now(), names.length ? names.join(", ") : "Aucune personne attribuée", true));
      added.forEach(function (key) {
        var acc = findAccount(data, key);
        if (!acc) return;
        if (!acc.personalJournal) acc.personalJournal = [];
        acc.personalJournal.unshift({ id: "pj" + nextSeq(data), reepId: r.id, reepTitle: r.title, by: who || "Agent commune", at: now() });
      });
      persist(data);
      return r;
    },

    // --- Agenda des travaux -------------------------------------------------
    // Un « travail » = une intervention planifiée sur un Reep : une date (AAAA-MM-JJ),
    // une heure facultative, et une personne OU un service entier.
    // Visibilité : administrateur = toute la commune ; chef de service = son service ;
    // agent = ce qui lui est attribué personnellement + ce qui est attribué à tout son service.
    workTier: function (account) {
      var r = String((account && account.role) || "").toLowerCase();
      if (r.indexOf("administra") >= 0) return "admin";
      if (r.indexOf("chef") >= 0) return "chef";
      return "agent";
    },
    listWorks: function (o) {
      o = o || {};
      var data = load();
      return (data.works || []).filter(function (w) {
        if (o.commune && w.commune !== o.commune) return false;
        if (o.reepId && w.reepId !== o.reepId) return false;
        return true;
      }).map(function (w) { return Object.assign({}, w); });
    },
    worksVisibleTo: function (account) {
      if (!account || !account.commune) return [];
      var tier = this.workTier(account);
      var mySvc = account.service || "";
      return this.listWorks({ commune: account.commune }).filter(function (w) {
        if (tier === "admin") return true;
        if (tier === "chef") return w.service === mySvc || w.assigneeKey === account.key;
        return w.assigneeKey === account.key || (w.assigneeType === "service" && w.service === mySvc);
      });
    },
    planWork: function (o) {
      var data = load();
      var i = findIndex(data, o.reepId);
      if (i < 0) return { ok: false, error: "Choisissez le Reep concerné." };
      var r = data.reeps[i];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date || "")) return { ok: false, error: "Indiquez la date des travaux." };
      var type = o.assigneeType === "service" ? "service" : "agent";
      var acc = null, service = "";
      if (type === "agent") {
        acc = findAccount(data, o.assigneeKey);
        if (!acc) return { ok: false, error: "Choisissez la personne qui fera les travaux." };
        service = acc.service || r.service || "";
      } else {
        service = o.service || "";
        if (!service) return { ok: false, error: "Choisissez le service qui fera les travaux." };
      }
      var who = o.who || "Agent commune";
      var w = o.id ? (data.works || []).find(function (x) { return x.id === o.id; }) : null;
      var isNew = !w;
      if (isNew) {
        w = { id: "w" + now().toString(36) + Math.random().toString(36).slice(2, 7), commune: r.commune, createdBy: who, createdByKey: o.whoKey || null, createdAt: now(), status: "Planifié", history: [] };
        data.works.push(w);
      }
      var prevKey = w.assigneeKey;
      w.reepId = r.id; w.reepTitle = r.title || ""; w.place = r.place || r.address || "";
      w.date = o.date; w.time = o.time || "";
      w.assigneeType = type; w.assigneeKey = type === "agent" ? acc.key : null; w.service = service;
      w.note = (o.note || "").trim();
      if (!isNew && w.status === "Annulé") w.status = "Planifié";
      var whoFor = type === "agent" ? acc.displayName : "service " + service;
      var dTxt = o.date.split("-").reverse().join(".") + (o.time ? " à " + o.time : "");
      w.history = (w.history || []).concat([{ label: isNew ? "Travaux planifiés" : "Travaux modifiés", who: who, when: now(), note: dTxt + " · " + whoFor }]);
      // Le Reep passe en « Planifié (travaux) » (le citoyen continue de voir « En cours »).
      if (r.status === "Nouveau" || r.status === "En cours") r.status = "Planifié (travaux)";
      r.timeline.push(timelineEntry(isNew ? "Travaux planifiés" : "Travaux replanifiés", who, now(), dTxt + " · " + whoFor + (w.note ? " — " + w.note : ""), true));
      // La personne choisie est aussi ajoutée aux personnes attribuées du Reep et prévenue par la messagerie.
      if (acc) {
        r.assignedTo = r.assignedTo || [];
        if (r.assignedTo.indexOf(acc.key) === -1) r.assignedTo.push(acc.key);
      }
      var notify = [];
      if (acc && acc.key !== prevKey) notify.push(acc);
      if (!acc) {
        data.accounts.forEach(function (a) {
          if (a.type === "agent" && a.status === "active" && a.commune === r.commune && a.service === service && String(a.role || "").toLowerCase().indexOf("chef") >= 0) notify.push(a);
        });
      }
      notify.forEach(function (a) {
        if (!o.whoKey || a.key === o.whoKey) return;
        data.messages.push({ id: "m" + nextSeq(data), from: o.whoKey, to: a.key, text: "Travaux planifiés le " + dTxt + (acc ? "" : " pour le service " + service) + " : " + (r.title || r.id) + (w.note ? " — " + w.note : ""), when: now(), read: false, reep: r.id, transfer: false, file: null, files: [], contact: null });
      });
      persist(data);
      return { ok: true, work: Object.assign({}, w) };
    },
    setWorkStatus: function (id, status, who) {
      var data = load();
      var w = (data.works || []).find(function (x) { return x.id === id; });
      if (!w) return null;
      if (["Planifié", "Fait", "Annulé"].indexOf(status) === -1) return null;
      w.status = status;
      if (status === "Fait") { w.doneAt = now(); w.doneBy = who || "Agent commune"; } else { w.doneAt = null; w.doneBy = ""; }
      var label = status === "Fait" ? "Travaux réalisés" : status === "Annulé" ? "Travaux annulés" : "Travaux à refaire";
      w.history = (w.history || []).concat([{ label: label, who: who || "Agent commune", when: now(), note: "" }]);
      var i = findIndex(data, w.reepId);
      if (i >= 0) {
        var r = data.reeps[i];
        r.timeline.push(timelineEntry(label, who || "Agent commune", now(), "Prévus le " + w.date.split("-").reverse().join("."), true));
        // Plus aucun travail prévu : le Reep revient « En cours » (la clôture reste un geste séparé).
        var stillPlanned = data.works.some(function (x) { return x.reepId === r.id && x.status === "Planifié"; });
        if (!stillPlanned && r.status === "Planifié (travaux)") r.status = "En cours";
        if (stillPlanned && r.status === "En cours") r.status = "Planifié (travaux)";
      }
      persist(data);
      return Object.assign({}, w);
    },

    personalJournalFor: function (accountKey) {
      var data = load();
      var acc = findAccount(data, accountKey);
      return acc && acc.personalJournal ? acc.personalJournal.slice() : [];
    },

    setNote: function (id, note, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      if (note && note.trim()) r.timeline.push(timelineEntry("Note interne ajoutée", who || "Agent commune", now(), note.trim(), true));
      persist(data);
      return r;
    },

    setService: function (id, service, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      var from = r.service;
      if (from === service) return r;
      r.service = service;
      r.timeline.push(timelineEntry("Service réassigné", who || "Agent commune", now(), from + " → " + service, true));
      persist(data);
      return r;
    },

    transferReep: function (id, opts) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      var fromService = r.service;
      r.service = opts.service;
      r.timeline.push(timelineEntry("Transféré vers un autre service", opts.who || "Agent commune", now(), fromService + " → " + opts.service + (opts.note ? " — " + opts.note : ""), true));
      persist(data);
      return r;
    },

    closeReep: function (id, opts) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      r.status = "Traité";
      r.closedAt = now();
      r.closePhotoUrl = opts.photoUrl || r.closePhotoUrl;
      r.closeNote = opts.note || "";
      r.agentsIn = opts.agents || r.agentsIn;
      r.timeline.push(timelineEntry("Reep clôturé", opts.who || "Agent commune", now(), opts.note || "Intervention réalisée.", false));
      persist(data);
      return r;
    },

    deleteReep: function (id, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      r.deleted = true;
      r.deletedAt = now();
      r.timeline.push(timelineEntry("Reep supprimé (archivé)", who || "Agent commune", now(), "Déplacé vers la corbeille.", true));
      persist(data);
      return r;
    },
    restoreReep: function (id, who) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return null;
      var r = data.reeps[i];
      if (r.abuse && r.abuse.status === "deleted") { r.abuse.status = "dismissed"; r.abuse.resolution = "Rétabli depuis la corbeille"; }
      r.deleted = false;
      r.deletedAt = null;
      r.timeline.push(timelineEntry("Reep restauré", who || "Agent commune", now(), "Restauré depuis la corbeille.", true));
      persist(data);
      return r;
    },

    // --- Gérant: carnet de contacts (personnes et entreprises) -----------------
    // Chaque contact appartient à une commune (c.commune) ; commune vide = carnet de l'équipe Reeper.
    // Une commune ne voit, ne modifie et n'utilise que ses propres contacts : toutes les fonctions
    // ci-dessous prennent la commune concernée (vide pour l'espace Gérant).
    listContacts: function (commune) {
      var scope = String(commune || "");
      return load().contacts.filter(function (c) { return (c.commune || "") === scope; }).sort(function (a, b) {
        return contactLabel(a).toLowerCase().localeCompare(contactLabel(b).toLowerCase());
      });
    },
    getContact: function (id, commune) {
      var scope = String(commune || "");
      return load().contacts.find(function (c) { return c.id === id && (c.commune || "") === scope; }) || null;
    },
    saveContact: function (o) {
      var data = load();
      var scope = String(o.commune || "");
      var email = String(o.email || "").trim();
      var first = String(o.firstName || "").trim(), last = String(o.lastName || "").trim(), company = String(o.company || "").trim();
      var kind = o.kind === "company" ? "company" : "person";
      if (kind === "company" ? !company : (!first && !last)) return { ok: false, error: kind === "company" ? "Le nom de l'entreprise est requis." : "Indiquez au moins un prénom ou un nom." };
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Adresse e-mail invalide." };
      var fields = {
        kind: kind, firstName: first, lastName: last, company: company,
        companyNumber: String(o.companyNumber || "").trim(), jobTitle: String(o.jobTitle || "").trim(),
        phone: String(o.phone || "").trim(), mobile: String(o.mobile || "").trim(), email: email,
        street: String(o.street || "").trim(), zip: String(o.zip || "").trim(), city: String(o.city || "").trim(),
        country: String(o.country || "").trim() || "Suisse", website: String(o.website || "").trim(),
        tags: (o.tags || []).map(function (t) { return String(t).trim(); }).filter(Boolean), notes: String(o.notes || "").trim()
      };
      var c = o.id ? data.contacts.find(function (x) { return x.id === o.id; }) : null;
      if (o.id && (!c || (c.commune || "") !== scope)) return { ok: false, error: "Contact introuvable." };
      if (c) Object.assign(c, fields);
      else {
        c = Object.assign({ id: "ct" + nextSeq(data), history: [], createdAt: now(), commune: scope }, fields);
        data.contacts.push(c);
      }
      persist(data);
      return { ok: true, contact: c };
    },
    deleteContact: function (id, commune) {
      var data = load();
      var scope = String(commune || "");
      var c = data.contacts.find(function (x) { return x.id === id; });
      if (!c || (c.commune || "") !== scope) return false;
      data.contacts = data.contacts.filter(function (x) { return x.id !== id; });
      persist(data);
      sbDelete("contacts", "id", id);
      return true;
    },
    // Transmission d'un Reep à une personne Reeper, un contact enregistré ou une adresse e-mail.
    // L'envoi d'e-mail est simulé (journal local), comme les autres e-mails de l'application.
    forwardReep: function (id, o) {
      var data = load();
      var i = findIndex(data, id);
      if (i < 0) return { ok: false, error: "Reep introuvable." };
      var r = data.reeps[i];
      // o.scopeCommune : envoi depuis l'espace d'une commune (le Reep et le contact doivent être de cette commune).
      var scope = String(o.scopeCommune || "");
      if (scope && r.commune !== scope) return { ok: false, error: "Ce Reep n'appartient pas à votre commune." };
      var name = "", email = "", account = null, contact = null;
      if (o.kind === "account") {
        account = findAccount(data, o.accountKey);
        if (!account) return { ok: false, error: "Personne introuvable." };
        name = account.displayName; email = account.email || "";
      } else if (o.kind === "contact") {
        contact = data.contacts.find(function (c) { return c.id === o.contactId && (c.commune || "") === scope; });
        if (!contact) return { ok: false, error: "Contact introuvable." };
        name = contactLabel(contact); email = contact.email || "";
        if (!email) return { ok: false, error: "Ce contact n'a pas d'adresse e-mail." };
      } else {
        email = String(o.email || "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Adresse e-mail invalide." };
        name = email;
      }
      var note = String(o.note || "").trim();
      var who = o.who || "Gérant Reeper";
      var desc = (r.abuse && r.abuse.status === "masked") ? "[Texte masqué par Reeper]" : (r.desc || "—");
      if (email) {
        data.emailLog.push({
          id: "e" + nextSeq(data), from: EMAIL_SENDER, to: email, kind: "reep_forward", when: now(), simulated: true,
          subject: "Reep " + r.id + " — " + r.title,
          body: "Bonjour,\n\n" + who + " (" + (scope ? communeLabel(scope) : "Reeper") + ") vous transmet le signalement suivant.\n\n" +
            "Référence : " + r.id + "\nCatégorie : " + r.cat + "\nCommune : " + r.commune + "\nLieu : " + (r.place || r.address || "—") + "\n\n" +
            "Description : " + desc + "\n" + (note ? "\nMessage : " + note + "\n" : "") + "\nCordialement,\n" + (scope ? communeLabel(scope) + " (via Reeper)" : "L'équipe Reeper")
        });
      }
      r.timeline.push(timelineEntry("Reep transmis à " + name, who, now(), (email ? email : "") + (note ? (email ? " — " : "") + note : ""), true));
      if (contact) {
        contact.history = contact.history || [];
        contact.history.unshift({ id: "h" + nextSeq(data), reepId: r.id, reepTitle: r.title, when: now(), by: who, note: note, email: email });
      }
      persist(data);
      if (account) this.sendMessage({ from: o.whoKey, to: account.key, text: "Reep " + r.id + " — " + r.title + " vous est transmis." + (note ? " " + note : ""), reep: r.id });
      return { ok: true, name: name, email: email, simulated: true };
    },

    // --- Gérant: commune contract CRM -----------------------------------------
    getContracts: function () {
      return load().contracts.slice().sort(function (a, b) { return a.commune.localeCompare(b.commune); });
    },
    getContract: function (commune) {
      var data = load();
      return data.contracts.find(function (c) { return c.commune === commune; }) || null;
    },
    updateContractInfo: function (commune, patch) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      Object.assign(c, patch);
      persist(data);
      return c;
    },
    setContractContacts: function (commune, contacts) {
      return this.updateContractInfo(commune, { contacts: contacts });
    },
    addContractDocument: function (commune, o) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      if (!c.documents) c.documents = [];
      c.documents.unshift({
        id: "doc" + nextSeq(data),
        title: o.title || "", note: o.note || "", fileUrl: o.fileUrl, fileName: o.fileName, fileSize: o.fileSize || 0, uploadedAt: now()
      });
      persist(data);
      return c;
    },
    removeContractDocument: function (commune, docId) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.documents = (c.documents || []).filter(function (d) { return d.id !== docId; });
      persist(data);
      return c;
    },
    addBudgetProject: function (commune, o) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.budget5.projects.push({ id: "bp" + nextSeq(data), name: o.name || "", amount: Number(o.amount) || 0, date: o.date || now() });
      persist(data);
      return c;
    },
    removeBudgetProject: function (commune, id) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.budget5.projects = c.budget5.projects.filter(function (p) { return p.id !== id; });
      persist(data);
      return c;
    },
    setBudgetTotal: function (commune, total) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.budget5.total = Number(total) || 0;
      persist(data);
      return c;
    },
    addInvoice: function (commune, o) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.invoices.push({ id: "inv" + nextSeq(data), label: o.label || "", amount: Number(o.amount) || 0, date: o.date || now(), status: o.status || "En attente" });
      persist(data);
      return c;
    },
    updateInvoice: function (commune, id, patch) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      var inv = c.invoices.find(function (i) { return i.id === id; });
      if (inv) Object.assign(inv, patch);
      persist(data);
      return c;
    },
    removeInvoice: function (commune, id) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.invoices = c.invoices.filter(function (i) { return i.id !== id; });
      persist(data);
      return c;
    },
    addContractNote: function (commune, text, who, dueDate) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c || !text || !text.trim()) return null;
      c.journal.unshift({ id: "jn" + nextSeq(data), when: now(), text: text.trim(), who: who || "", dueDate: dueDate || null });
      persist(data);
      return c;
    },
    upcomingDeadlines: function () {
      var data = load();
      var out = [];
      data.contracts.forEach(function (c) {
        (c.journal || []).forEach(function (j) {
          if (j.dueDate && j.dueDate >= now()) out.push({ commune: c.commune, entryId: j.id, text: j.text, dueDate: j.dueDate, who: j.who || "" });
        });
      });
      out.sort(function (a, b) { return a.dueDate - b.dueDate; });
      return out;
    },
    updateContractNote: function (commune, id, text) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      var n = c.journal.find(function (j) { return j.id === id; });
      if (n) n.text = text;
      persist(data);
      return c;
    },
    removeContractNote: function (commune, id) {
      var data = load();
      var c = data.contracts.find(function (x) { return x.commune === commune; });
      if (!c) return null;
      c.journal = c.journal.filter(function (j) { return j.id !== id; });
      persist(data);
      return c;
    },
    reepStatsForCommune: function (commune, sinceTs) {
      var data = load();
      var reeps = data.reeps.filter(function (r) { return r.commune === commune && !r.deleted && !pendingMod(r) && r.createdAt >= (sinceTs || 0); });
      var total = reeps.length;
      var since = sinceTs || (reeps.length ? Math.min.apply(null, reeps.map(function (r) { return r.createdAt; })) : now());
      var months = Math.max(1, (now() - since) / (30 * 86400000));
      var monthlyAvg = total / months;
      var buckets = [0, 0, 0];
      var d0 = now();
      reeps.forEach(function (r) {
        var monthsAgo = Math.floor((d0 - r.createdAt) / (30 * 86400000));
        if (monthsAgo === 0) buckets[2]++; else if (monthsAgo === 1) buckets[1]++; else if (monthsAgo === 2) buckets[0]++;
      });
      return { total: total, monthlyAvg: Math.round(monthlyAvg * 10) / 10, last3Months: buckets };
    },
    addCommune: function (name, opts) {
      opts = opts || {};
      var data = load();
      name = String(name || "").trim();
      if (!name) return { ok: false, error: "Nom requis." };
      if (data.communesMeta.some(function (m) { return m.name.toLowerCase() === name.toLowerCase(); })) {
        return { ok: false, error: "Cette entité existe déjà." };
      }
      var year = new Date().getFullYear();
      var baseCode = slugify(name).toUpperCase() || "ENTITE";
      var code = baseCode + "-" + year;
      var n = 2;
      while (data.communesMeta.some(function (m) { return m.code === code; })) {
        code = baseCode + n + "-" + year;
        n++;
      }
      // Commune vaudoise ou genevoise connue : on reprend son centre (et ses NPA pour Genève) plutôt que celui d'une autre commune.
      var ref = COMMUNES_REF[normStreet(name)];
      if (ref && !opts.center) { opts.center = { lat: ref.lat, lon: ref.lon }; if (!opts.zip && ref.zip.length) opts.zip = ref.zip; }
      var center = opts.center || (data.communesMeta[0] ? data.communesMeta[0].center : { lat: 46.5197, lon: 6.6323 });
      var maxOrder = data.communesMeta.reduce(function (mx, x) { return Math.max(mx, x.order || 0); }, 0);
      var meta = { name: name, code: code, center: center, zip: opts.zip || [], order: maxOrder + 1 };
      data.communesMeta.push(meta);
      COMMUNES[name] = { center: center, zip: meta.zip };
      COMMUNE_CODES[code] = name;
      data.contracts.push({
        commune: name, tier: "Moyenne", annualAmount: 0, contractStart: now(), status: "Pilote en cours", renewalDate: null,
        contacts: [{ role: "principal", name: "", title: "", email: "", phone: "" }, { role: "secours", name: "", title: "", email: "", phone: "" }],
        budget5: { total: 0, projects: [] }, postalAddress: "", contractFileUrl: null, contractFileName: null,
        satisfaction: null, invoices: [], journal: [], documents: []
      });
      persist(data);
      return { ok: true, commune: name, code: code };
    },
    isServedCommune: function (name) {
      var data = load();
      return data.communesMeta.some(function (m) { return m.name === name; }) ||
        (data.publicCommunes || []).some(function (m) { return m.name === name; });
    },
    communeCodeFor: function (name) {
      var data = load();
      var m = data.communesMeta.find(function (x) { return x.name === name; });
      return m ? m.code : null;
    },
    updateCommuneCode: function (name, newCode) {
      var data = load();
      var m = data.communesMeta.find(function (x) { return x.name === name; });
      if (!m) return { ok: false, error: "Entité introuvable." };
      newCode = String(newCode || "").trim().toUpperCase();
      if (!newCode) return { ok: false, error: "Code requis." };
      if (data.communesMeta.some(function (x) { return x.name !== name && x.code === newCode; })) {
        return { ok: false, error: "Ce code est déjà utilisé par une autre entité." };
      }
      if (m.code && COMMUNE_CODES[m.code] === name) delete COMMUNE_CODES[m.code];
      m.code = newCode;
      COMMUNE_CODES[newCode] = name;
      persist(data);
      return { ok: true, code: newCode };
    },
    removeCommune: function (name) {
      var data = load();
      var m = data.communesMeta.find(function (x) { return x.name === name; });
      if (!m) return { ok: false, error: "Entité introuvable." };
      var hasAgents = data.accounts.some(function (a) { return a.type === "agent" && a.commune === name && a.status === "active"; });
      if (hasAgents) return { ok: false, error: "Impossible : des comptes agents sont encore rattachés à " + name + ". Supprimez-les d'abord." };
      data.communesMeta = data.communesMeta.filter(function (x) { return x.name !== name; });
      data.contracts = data.contracts.filter(function (c) { return c.commune !== name; });
      data.communeConfigs = data.communeConfigs.filter(function (c) { return c.commune !== name; });
      delete COMMUNES[name];
      if (m.code && COMMUNE_CODES[m.code] === name) delete COMMUNE_CODES[m.code];
      persist(data);
      sbDelete("communes_meta", "name", name);
      sbDelete("contracts", "commune", name);
      sbDelete("commune_config", "commune", name);
      return { ok: true };
    },

    // --- Commune: per-commune Configuration (Général/Catégories/Services/Statuts/Messages) ---
    getCommuneConfig: function (commune) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; }) || defaultCommuneConfig(commune);
      var contract = data.contracts.find(function (c) { return c.commune === commune; });
      if (contract) cc = Object.assign({}, cc, { general: Object.assign({}, cc.general, { address: contract.postalAddress || "" }) });
      return cc;
    },
    updateGeneralSettings: function (commune, patch) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      Object.assign(cc.general, patch);
      if (patch.address != null) {
        var contract = data.contracts.find(function (c) { return c.commune === commune; });
        if (contract) contract.postalAddress = patch.address;
      }
      persist(data);
      return cc;
    },
    setCategoryActive: function (commune, key, active) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      cc.catsOff = cc.catsOff.filter(function (k) { return k !== key; });
      if (!active) cc.catsOff.push(key);
      persist(data);
      return cc;
    },
    renameCategoryLabel: function (commune, key, label) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      cc.catOverrides[key] = { label: label };
      persist(data);
      return cc;
    },
    addCategory: function (commune, o) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return { ok: false, error: "Commune introuvable." };
      var name = String(o.name || "").trim();
      if (!name) return { ok: false, error: "Nom requis." };
      var parentName = o.parentName || null;
      cc.catExtra.push({ name: name, parentName: parentName, service: o.service || SERVICE_NAMES[0] });
      if (!parentName && o.active === false) cc.catsOff.push(name);
      persist(data);
      return { ok: true, config: cc };
    },
    addService: function (commune, o) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return { ok: false, error: "Commune introuvable." };
      var name = String(o.name || "").trim();
      if (!name) return { ok: false, error: "Nom requis." };
      if (cc.services.some(function (s) { return s.name.toLowerCase() === name.toLowerCase(); })) return { ok: false, error: "Ce service existe déjà." };
      cc.services.push({ name: name, emails: (o.emails || []).filter(Boolean) });
      persist(data);
      return { ok: true, config: cc };
    },
    renameService: function (commune, oldName, newName) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      var svc = cc.services.find(function (s) { return s.name === oldName; });
      if (svc && newName && newName.trim()) svc.name = newName.trim();
      persist(data);
      return cc;
    },
    addServiceEmail: function (commune, serviceName, email) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      var svc = cc.services.find(function (s) { return s.name === serviceName; });
      var e = String(email || "").trim();
      if (svc && e && svc.emails.indexOf(e) === -1) svc.emails.push(e);
      persist(data);
      return cc;
    },
    removeServiceEmail: function (commune, serviceName, email) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      var svc = cc.services.find(function (s) { return s.name === serviceName; });
      if (svc) svc.emails = svc.emails.filter(function (e) { return e !== email; });
      persist(data);
      return cc;
    },
    addInternalStatus: function (commune, o) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return { ok: false, error: "Commune introuvable." };
      var name = String(o.name || "").trim();
      if (!name) return { ok: false, error: "Nom requis." };
      cc.statusExtra.push({ name: name, color: o.color || "#7A6BC4", mapsTo: o.mapsTo || "En cours" });
      persist(data);
      return { ok: true, config: cc };
    },
    setStatusVisible: function (commune, name, visible) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      cc.statusVisible = cc.statusVisible.filter(function (n) { return n !== name; });
      if (visible) cc.statusVisible.push(name);
      persist(data);
      return cc;
    },
    setMessageOverride: function (commune, trigger, text) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      var cur = cc.messages[trigger] || {};
      cc.messages[trigger] = { off: !!cur.off, text: text };
      persist(data);
      return cc;
    },
    toggleMessageOff: function (commune, trigger, off) {
      var data = load();
      var cc = data.communeConfigs.find(function (c) { return c.commune === commune; });
      if (!cc) return null;
      var cur = cc.messages[trigger] || {};
      cc.messages[trigger] = { off: off, text: cur.text };
      persist(data);
      return cc;
    },

    chartData: function (commune, mode) {
      var reeps = load().reeps.filter(function (r) { return r.commune === commune && !r.deleted && !pendingMod(r); });
      var d = new Date();
      if (mode === "Mois") {
        var monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
        var bars = [];
        var wkStart = startOfWeek(monthStart);
        var i = 1;
        while (wkStart < startOfWeek(now()) + 7 * 86400000) {
          var wkEnd = wkStart + 7 * 86400000;
          var count = reeps.filter(function (r) { return r.createdAt >= wkStart && r.createdAt < wkEnd; }).length;
          bars.push(["S" + i, count]);
          wkStart = wkEnd; i++;
        }
        var total = reeps.filter(function (r) { return r.createdAt >= monthStart; }).length;
        return { sub: "Reeps reçus par semaine · " + d.toLocaleDateString("fr-CH", { month: "long" }), total: String(total), totalLabel: "ce mois-ci", bars: bars };
      }
      if (mode === "Total") {
        var months = [];
        for (var m = 5; m >= 0; m--) {
          var md = new Date(d.getFullYear(), d.getMonth() - m, 1);
          var mStart = md.getTime();
          var mEnd = new Date(md.getFullYear(), md.getMonth() + 1, 1).getTime();
          var mCount = reeps.filter(function (r) { return r.createdAt >= mStart && r.createdAt < mEnd; }).length;
          months.push([md.toLocaleDateString("fr-CH", { month: "short" }), mCount]);
        }
        return { sub: "Reeps reçus par mois · 6 derniers mois", total: String(reeps.length), totalLabel: "au total", bars: months };
      }
      var days = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
      var wStart = startOfWeek(now());
      var wbars = days.map(function (label, i) {
        var dayStart = wStart + i * 86400000, dayEnd = dayStart + 86400000;
        var c = reeps.filter(function (r) { return r.createdAt >= dayStart && r.createdAt < dayEnd; }).length;
        return [label, c];
      });
      var wtotal = wbars.reduce(function (a, b) { return a + b[1]; }, 0);
      return { sub: "Reeps reçus par jour · semaine en cours", total: String(wtotal), totalLabel: "cette semaine", bars: wbars };
    },

    statsForCommune: function (commune) {
      var data = load();
      var all = data.reeps.filter(function (r) { return r.commune === commune && !r.deleted && !pendingMod(r); });
      var wk = startOfWeek(now()), mo = startOfMonth(now());
      var week = all.filter(function (r) { return r.createdAt >= wk; }).length;
      var month = all.filter(function (r) { return r.createdAt >= mo; }).length;
      var byStatus = { "Nouveau": 0, "En cours": 0, "Planifié (travaux)": 0, "Traité": 0, "Refusé": 0 };
      all.forEach(function (r) { if (byStatus[r.status] == null) byStatus[r.status] = 0; byStatus[r.status]++; });
      return { week: week, month: month, total: all.length, byStatus: byStatus };
    },

    statsGlobal: function () {
      var data = load();
      var all = data.reeps.filter(function (r) { return !r.deleted && !pendingMod(r); });
      var wk = startOfWeek(now()), mo = startOfMonth(now());
      var week = all.filter(function (r) { return r.createdAt >= wk; }).length;
      var month = all.filter(function (r) { return r.createdAt >= mo; }).length;
      var byStatus = { "Nouveau": 0, "En cours": 0, "Planifié (travaux)": 0, "Traité": 0, "Refusé": 0 };
      var byCommune = {};
      Object.keys(COMMUNES).forEach(function (c) { byCommune[c] = 0; });
      all.forEach(function (r) {
        if (byStatus[r.status] == null) byStatus[r.status] = 0;
        byStatus[r.status]++;
        byCommune[r.commune] = (byCommune[r.commune] || 0) + 1;
      });
      return { week: week, month: month, total: all.length, byStatus: byStatus, byCommune: byCommune };
    },

    chartDataGlobal: function (mode) {
      var reeps = load().reeps.filter(function (r) { return !r.deleted && !pendingMod(r); });
      var d = new Date();
      if (mode === "Mois") {
        var monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
        var bars = [];
        var wkStart = startOfWeek(monthStart);
        var i = 1;
        while (wkStart < startOfWeek(now()) + 7 * 86400000) {
          var wkEnd = wkStart + 7 * 86400000;
          var count = reeps.filter(function (r) { return r.createdAt >= wkStart && r.createdAt < wkEnd; }).length;
          bars.push(["S" + i, count]);
          wkStart = wkEnd; i++;
        }
        var total = reeps.filter(function (r) { return r.createdAt >= monthStart; }).length;
        return { sub: "Reeps reçus par semaine · toutes communes · " + d.toLocaleDateString("fr-CH", { month: "long" }), total: String(total), totalLabel: "ce mois-ci", bars: bars };
      }
      if (mode === "Total") {
        var months = [];
        for (var m = 5; m >= 0; m--) {
          var md = new Date(d.getFullYear(), d.getMonth() - m, 1);
          var mStart = md.getTime();
          var mEnd = new Date(md.getFullYear(), md.getMonth() + 1, 1).getTime();
          var mCount = reeps.filter(function (r) { return r.createdAt >= mStart && r.createdAt < mEnd; }).length;
          months.push([md.toLocaleDateString("fr-CH", { month: "short" }), mCount]);
        }
        return { sub: "Reeps reçus par mois · toutes communes · 6 derniers mois", total: String(reeps.length), totalLabel: "au total", bars: months };
      }
      var days = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
      var wStart = startOfWeek(now());
      var wbars = days.map(function (label, i) {
        var dayStart = wStart + i * 86400000, dayEnd = dayStart + 86400000;
        var c = reeps.filter(function (r) { return r.createdAt >= dayStart && r.createdAt < dayEnd; }).length;
        return [label, c];
      });
      var wtotal = wbars.reduce(function (a, b) { return a + b[1]; }, 0);
      return { sub: "Reeps reçus par jour · toutes communes · semaine en cours", total: String(wtotal), totalLabel: "cette semaine", bars: wbars };
    },

    isAdminRole: function (a) {
      return !!a && a.type === "agent" && (a.role || "").toLowerCase().indexOf("administra") >= 0;
    },

    removeAccount: function (key, opts) {
      opts = opts || {};
      var data = load();
      var acc = findAccount(data, key);
      if (!acc) return { ok: false, error: "Compte introuvable." };
      var isAdmin = this.isAdminRole(acc) && acc.status === "active";
      if (isAdmin) {
        var otherAdmins = data.accounts.filter(function (a) {
          return a.key !== key && a.type === "agent" && a.commune === acc.commune && a.status === "active" && (a.role || "").toLowerCase().indexOf("administra") >= 0;
        });
        if (otherAdmins.length === 0) {
          if (opts.replacementKey) {
            var repl = findAccount(data, opts.replacementKey);
            if (!repl || repl.key === key || repl.type !== "agent" || repl.commune !== acc.commune) return { ok: false, error: "Agent de remplacement invalide." };
            repl.role = "Agent commune · Administrateur";
          } else if (opts.newAdmin) {
            var firstName = String(opts.newAdmin.first || "").trim();
            var lastName = String(opts.newAdmin.last || "").trim();
            var email = String(opts.newAdmin.email || "").trim().toLowerCase();
            if (!firstName || !lastName || !email) return { ok: false, error: "Prénom, nom et e-mail requis pour le nouvel administrateur." };
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Adresse e-mail invalide." };
            if (data.accounts.some(function (a) { return (a.email || "").toLowerCase() === email; })) return { ok: false, error: "Cette adresse e-mail est déjà utilisée." };
            var displayName = (firstName + " " + lastName).trim();
            var uname = email.split("@")[0], base = uname, n = 1;
            while (data.accounts.some(function (a) { return a.username.toLowerCase() === uname; })) { n++; uname = base + n; }
            var newKey = "agent_" + slugify(displayName) + "_" + nextSeq(data);
            var avBg = AV_COLORS[data.accounts.length % AV_COLORS.length];
            data.accounts.push({ key: newKey, type: "agent", username: uname, password: "Reeper", displayName: displayName, firstName: firstName, lastName: lastName, email: email, phone: "", address: "", initials: initialsOf(displayName), avBg: avBg, commune: acc.commune, role: "Agent commune · Administrateur", status: "active" });
          } else {
            return { ok: false, error: "Dernier administrateur de " + acc.commune + " : choisissez un remplaçant avant de supprimer ce compte.", needsReplacement: true, commune: acc.commune };
          }
        }
      }
      data.accounts = data.accounts.filter(function (a) { return a.key !== key; });
      if (data.session && data.session.accountKey === key) data.session = null;
      persist(data);
      return { ok: true };
    },

    createAccount: function (o) {
      var data = load();
      var firstName = String(o.firstName || "").trim();
      var lastName = String(o.lastName || "").trim();
      var email = String(o.email || "").trim().toLowerCase();
      if (!firstName || !lastName || !email) return Promise.resolve({ ok: false, error: "Prénom, nom et adresse e-mail sont requis." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Promise.resolve({ ok: false, error: "Adresse e-mail invalide." });
      if (data.accounts.some(function (a) { return (a.email || "").toLowerCase() === email; })) return Promise.resolve({ ok: false, error: "Cette adresse e-mail est déjà utilisée." });
      if (o.role !== "citizen" && (!o.commune || !COMMUNES[o.commune])) return Promise.resolve({ ok: false, error: "Commune invalide." });
      var displayName = (firstName + " " + lastName).trim();
      var uname = String(o.username || "").trim().toLowerCase() || email.split("@")[0];
      var base = uname, n = 1;
      while (data.accounts.some(function (a) { return a.username.toLowerCase() === uname; })) { n++; uname = base + n; }
      return hashPassword(String(o.password || "").trim() || "Reeper").then(function (password) {
        var avBg = AV_COLORS[data.accounts.length % AV_COLORS.length];
        var common = { username: uname, password: password, displayName: displayName, firstName: firstName, lastName: lastName, email: email, phone: String(o.phone || "").trim(), address: String(o.address || "").trim(), initials: initialsOf(displayName), avBg: avBg };
        var account;
        if (o.role === "citizen") {
          var ckey = "citizen_" + slugify(displayName) + "_" + nextSeq(data);
          account = Object.assign({ key: ckey }, common, { type: "citizen", role: "Espace citoyen", status: "active", pendingCommune: null, points: 0 });
        } else {
          var akey = "agent_" + slugify(displayName) + "_" + nextSeq(data);
          var agentRole = o.role === "admin" ? "Agent commune · Administrateur" : o.role === "chef" ? "Chef de service" : "Agent";
          account = Object.assign({ key: akey }, common, { type: "agent", commune: o.commune, role: agentRole, status: "active" });
        }
        data.accounts.push(account);
        persist(data);
        return { ok: true, account: account };
      });
    },

    createGerant: function (callerKey, o) {
      var data = load();
      var caller = findAccount(data, callerKey);
      if (!caller || caller.type !== "gerant" || !caller.primary) return { ok: false, error: "Seul le gérant principal peut ajouter ce statut." };
      var firstName = String(o.firstName || "").trim();
      var lastName = String(o.lastName || "").trim();
      var email = String(o.email || "").trim().toLowerCase();
      if (!firstName || !lastName || !email) return { ok: false, error: "Prénom, nom et adresse e-mail sont requis." };
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Adresse e-mail invalide." };
      if (data.accounts.some(function (a) { return (a.email || "").toLowerCase() === email; })) return { ok: false, error: "Cette adresse e-mail est déjà utilisée." };
      var displayName = (firstName + " " + lastName).trim();
      var uname = email.split("@")[0], base = uname, n = 1;
      while (data.accounts.some(function (a) { return a.username.toLowerCase() === uname; })) { n++; uname = base + n; }
      var key = "gerant_" + slugify(displayName) + "_" + nextSeq(data);
      var avBg = AV_COLORS[data.accounts.length % AV_COLORS.length];
      var account = { key: key, type: "gerant", username: uname, password: "Reeper", displayName: displayName, firstName: firstName, lastName: lastName, email: email, phone: "", address: "", initials: initialsOf(displayName), avBg: avBg, role: "Gérant", status: "active", primary: false };
      data.accounts.push(account);
      persist(data);
      return { ok: true, account: account };
    }
  };

  photosInit();

  // --- Application installable (PWA) : enregistre le service worker ----------
  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js").catch(function (e) { try { console.warn("[reeper-pwa]", e); } catch (x) {} });
    });
  }
  window.ReeperStore = Store;
})();
