/* 北大周邊美食地圖：自架版資料層
 * 把 Firebase（匿名登入 + Firestore）包裝成網站原本使用的 window.claude.use('db'|'user'|'assets') 介面。
 * 使用者不需要登入：背景自動匿名登入，只要填暱稱。
 */
(function () {
  'use strict';
  window.__SELFHOST = true;
  var CFG = window.FIREBASE_CONFIG || {};
  var LAT = 25.0565818, LNG = 121.5375397;
  var configured = !!(CFG.apiKey && CFG.projectId && !/貼上|PASTE/i.test(CFG.apiKey + CFG.projectId));
  if (!configured) window.__SELFHOST_ERR = '網站還沒設定 Firebase（config.js），互動功能暫時無法使用';

  var fs = null, uid = null, ready;
  function boot() {
    if (ready) return ready;
    ready = new Promise(function (resolve, reject) {
      if (!configured) return reject(mk('unavailable', window.__SELFHOST_ERR));
      if (!window.firebase) { window.__SELFHOST_ERR = '無法載入 Firebase，請檢查網路（公司防火牆可能擋住 gstatic.com / googleapis.com）'; return reject(mk('unavailable', window.__SELFHOST_ERR)); }
      try {
        if (!firebase.apps.length) firebase.initializeApp(CFG);
        fs = firebase.firestore();
        // 開啟離線快取：重新整理頁面時少讀一些資料，省免費額度
        try { fs.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}
        var done = false;
        firebase.auth().onAuthStateChanged(function (u) {
          if (u && !done) { done = true; uid = u.uid; resolve(fs); }
        });
        firebase.auth().signInAnonymously().catch(function (e) {
          if (done) return;
          window.__SELFHOST_ERR = e && e.code === 'auth/operation-not-allowed'
            ? 'Firebase 尚未開啟「匿名登入」，請管理者到 Authentication 開啟'
            : '連不上共用資料庫，請稍後再試';
          reject(mapErr(e));
        });
        setTimeout(function () { if (!done) { window.__SELFHOST_ERR = '連不上共用資料庫，請稍後再試'; reject(mk('unavailable', '逾時')); } }, 15000);
      } catch (e) { reject(mapErr(e)); }
    });
    ready.catch(function () {});
    return ready;
  }

  function mk(code, msg) { var e = new Error(msg || code); e.code = code; return e; }
  function mapErr(e) {
    var c = e && e.code || '';
    if (c === 'permission-denied') return mk('invalid_argument', '沒有權限');
    if (c === 'resource-exhausted') return mk('quota_exceeded', '資料庫已達上限');
    return mk(c || 'unknown', e && e.message || String(e));
  }

  // 文件內容以 JSON 字串存放（避開 Firestore 對巢狀陣列、undefined 的限制）
  function encode(data) {
    return { j: JSON.stringify(data == null ? {} : data), by: uid, at: firebase.firestore.FieldValue.serverTimestamp() };
  }
  function decode(raw) {
    if (!raw) return raw;
    if (typeof raw.j === 'string') { try { return JSON.parse(raw.j); } catch (e) { return {}; } }
    var o = {}; Object.keys(raw).forEach(function (k) { if (k !== 'by' && k !== 'at') o[k] = raw[k]; }); return o;
  }
  function wrapDoc(s) {
    var d = s.exists ? decode(s.data()) : undefined;
    return { id: s.id, exists: s.exists, data: function () { return d; }, metadata: s.metadata || { fromCache: false } };
  }

  // ---------- 天氣（open-meteo，不經過資料庫） ----------
  function wmo(c) {
    c = +c;
    if (c === 0) return 'clear';
    if (c === 1 || c === 2) return 'partly_cloudy';
    if (c === 3) return 'cloudy';
    if (c === 45 || c === 48) return 'fog';
    if (c >= 51 && c <= 57) return 'drizzle';
    if ((c >= 61 && c <= 67)) return 'rain';
    if (c >= 80 && c <= 82) return 'showers';
    if (c >= 95) return 'thunderstorm';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow';
    return 'cloudy';
  }
  var wxCache = null, wxAt = 0;
  function fetchWeather() {
    if (wxCache && Date.now() - wxAt < 20 * 60e3) return Promise.resolve(wxCache);
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + LAT + '&longitude=' + LNG +
      '&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
      '&timezone=Asia%2FTaipei&forecast_days=3';
    return fetch(url).then(function (r) { if (!r.ok) throw new Error('weather ' + r.status); return r.json(); }).then(function (j) {
      var d = j.daily || {}, days = [];
      (d.time || []).forEach(function (t, i) {
        days.push({ date: t, high: d.temperature_2m_max[i], low: d.temperature_2m_min[i], pop: d.precipitation_probability_max ? (d.precipitation_probability_max[i] || 0) : 0, condition: wmo(d.weather_code[i]) });
      });
      wxCache = { updatedAt: new Date().toISOString(), source: 'open-meteo', current: j.current ? { temp: j.current.temperature_2m, condition: wmo(j.current.weather_code) } : null, days: days };
      wxAt = Date.now();
      return wxCache;
    });
  }
  function weatherRef() {
    return {
      id: 'current',
      get: function () { return fetchWeather().then(function (w) { return { id: 'current', exists: true, data: function () { return w; }, metadata: { fromCache: false } }; }); },
      set: function () { return Promise.resolve(); },
      onSnapshot: function (next, err) {
        var stop = false;
        function tick() { fetchWeather().then(function (w) { if (!stop) next({ id: 'current', exists: true, data: function () { return w; }, metadata: { fromCache: false } }); }).catch(function (e) { if (!stop && err) err(e); }); }
        tick(); var t = setInterval(tick, 30 * 60e3);
        return function () { stop = true; clearInterval(t); };
      }
    };
  }

  // ---------- 資料庫 ----------
  function DocRef(path) { this.path = path; this.id = path.split('/').pop(); }
  DocRef.prototype.get = function () {
    var p = this.path;
    return boot().then(function (f) { return f.doc(p).get(); }).then(function (s) {
      var w = wrapDoc(s);
      if (!w.exists && p === 'userStores/from-claude') return legacy().then(function (L) { return L ? { id: w.id, exists: true, data: function () { return JSON.parse(JSON.stringify(L)); }, metadata: w.metadata } : w; });
      return w;
    }, function (e) { throw mapErr(e); });
  };
  DocRef.prototype.set = function (data) {
    var p = this.path;
    return boot().then(function (f) { return f.doc(p).set(encode(data)); }).then(function () {}, function (e) { throw mapErr(e); });
  };
  DocRef.prototype['delete'] = function () {
    var p = this.path;
    return boot().then(function (f) { return f.doc(p)['delete'](); }).then(function () {}, function (e) { throw mapErr(e); });
  };
  DocRef.prototype.onSnapshot = function (next, err) {
    var p = this.path, un = null, stop = false;
    boot().then(function (f) {
      if (stop) return;
      un = f.doc(p).onSnapshot(function (s) { next(wrapDoc(s)); }, function (e) { if (err) err(mapErr(e)); });
    }, function (e) { if (err) err(e); });
    return function () { stop = true; if (un) un(); };
  };
  function ColRef(name) { this.name = name; }
  ColRef.prototype.doc = function (id) { return new DocRef(this.name + '/' + id); };
  function wrapQuery(qs) { return { docs: qs.docs.map(wrapDoc), size: qs.size, empty: qs.empty, metadata: qs.metadata || { fromCache: false } }; }
  ColRef.prototype.get = function () {
    var n = this.name;
    return boot().then(function (f) { return f.collection(n).get(); }).then(wrapQuery, function (e) { throw mapErr(e); });
  };
  // 從 Claude 版搬過來的同事新增店家（靜態檔），管理者修改後就會改存進資料庫
  var LEGACY_ID = 'from-claude', legacyP = null;
  function legacy() {
    if (!legacyP) legacyP = fetch('data/legacy-userStores.json').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    return legacyP;
  }
  function withLegacy(q) {
    return legacy().then(function (L) {
      if (!L || q.docs.some(function (d) { return d.id === LEGACY_ID; })) return q;
      var docs = q.docs.concat([{ id: LEGACY_ID, exists: true, data: function () { return L; }, metadata: q.metadata }]);
      return { docs: docs, size: docs.length, empty: false, metadata: q.metadata };
    });
  }
  ColRef.prototype.onSnapshot = function (next, err) {
    var n = this.name, un = null, stop = false;
    boot().then(function (f) {
      if (stop) return;
      un = f.collection(n).onSnapshot(function (qs) { var q = wrapQuery(qs); if (n === 'userStores') withLegacy(q).then(next); else next(q); }, function (e) { if (err) err(mapErr(e)); });
    }, function (e) { if (err) err(e); });
    return function () { stop = true; if (un) un(); };
  };
  var dbApi = {
    collection: function (n) { return new ColRef(n); },
    doc: function (p) { return p === 'weather/current' ? weatherRef() : new DocRef(p); }
  };

  // ---------- 使用者（匿名 ID + 暱稱） ----------
  var PROFS = {}, profWatch = false;
  function watchProfiles() {
    if (profWatch) return; profWatch = true;
    fs.collection('profiles').onSnapshot(function (qs) { qs.docs.forEach(function (d) { var v = d.data() || {}; PROFS[d.id] = { name: String(v.name || ''), since: tsMs(v.since, v.sinceC) }; }); }, function () {});
  }
  function tsMs(v, c) { if (v && typeof v.toMillis === 'function') return v.toMillis(); if (v && typeof v.seconds === 'number') return v.seconds * 1000; return typeof c === 'number' ? c : 0; }
  // 暱稱：第一次建立時記下「身分建立時間」(since，伺服器時間)，之後不變；投票時用來標示投票開始後才出現的新身分
  function putProfile(f, n) {
    var ref = f.collection('profiles').doc(uid);
    return ref.get().then(function (s) {
      var o = s.exists ? (s.data() || {}) : {}, d = { name: String(n).slice(0, 20), by: uid };
      if (o.since) { d.since = o.since; d.sinceC = typeof o.sinceC === 'number' ? o.sinceC : Date.now(); }
      else { d.since = firebase.firestore.FieldValue.serverTimestamp(); d.sinceC = Date.now(); }
      return ref.set(d);
    });
  }
  function nick() { try { return (localStorage.getItem('alp-nick') || '').trim(); } catch (e) { return ''; } }
  function adminKeyFromUrl() {
    try {
      var u = new URL(location.href), k = u.searchParams.get('admin');
      if (k) { u.searchParams.delete('admin'); history.replaceState(null, '', u.pathname + u.search + u.hash); }
      return k;
    } catch (e) { return null; }
  }
  var userApi = {
    me: function () {
      return boot().then(function (f) {
        watchProfiles();
        var key = adminKeyFromUrl(), ref = f.collection('admins').doc(uid);
        return ref.get().then(function (s) {
          if (s.exists || !key) return s.exists;
          return ref.set({ key: key, at: firebase.firestore.FieldValue.serverTimestamp() }).then(function () { return true; }, function () { return false; });
        }, function () { return false; }).then(function (isAdmin) {
          var n = nick();
          if (n) putProfile(f, n).catch(function () {});
          if (key) setTimeout(function () { alert(isAdmin ? '已設定為管理者，這台裝置可以使用後台功能。' : '管理者密碼不正確。'); }, 300);
          return { id: uid, name: n, canEdit: !!isAdmin, isOwner: false };
        });
      });
    },
    setName: function (name) {
      return boot().then(function (f) { return putProfile(f, name); }).then(function () { PROFS[uid] = { name: name, since: (PROFS[uid] && PROFS[uid].since) || 0 }; }, function (e) { throw mapErr(e); });
    },
    profiles: function (ids) {
      return boot().then(function (f) {
        var out = {}, miss = [];
        ids.forEach(function (i) { if (PROFS[i]) out[i] = PROFS[i]; else miss.push(i); });
        return Promise.all(miss.map(function (i) {
          return f.collection('profiles').doc(i).get().then(function (s) { if (s.exists) { var v = s.data() || {}; PROFS[i] = { name: String(v.name || ''), since: tsMs(v.since, v.sinceC) }; out[i] = PROFS[i]; } }, function () {});
        })).then(function () { return out; });
      });
    }
  };

  // ---------- 菜單照片（存在 Firestore，免付費方案也能用） ----------
  var BLOB = {}, BLOB_LOADING = {};
  var PIX = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
  function loadBlob(id) {
    if (BLOB_LOADING[id]) return; BLOB_LOADING[id] = 1;
    boot().then(function (f) { return f.collection('blobs').doc(id).get(); }).then(function (s) {
      if (!s.exists) return; BLOB[id] = String(s.data().d || '');
      document.querySelectorAll('img[data-blob="' + id + '"]').forEach(function (im) { im.src = BLOB[id]; });
    }).catch(function () { BLOB_LOADING[id] = 0; });
  }
  window.__blobAttr = function (id) {
    id = String(id).replace(/[^A-Za-z0-9_\-]/g, '');
    if (BLOB[id]) return 'src="' + BLOB[id] + '"';
    loadBlob(id);
    return 'src="' + PIX + '" data-blob="' + id + '"';
  };
  function blobToDataUrl(b) { return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(r.result); }; r.onerror = rej; r.readAsDataURL(b); }); }
  function shrink(b, max, q) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(b), im = new Image();
      im.onload = function () { var k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight)), c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k); c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(url); res(c.toDataURL('image/jpeg', q)); };
      im.onerror = function () { URL.revokeObjectURL(url); rej(new Error('圖片讀取失敗')); };
      im.src = url;
    });
  }
  var LIMIT = 700000; // Firestore 單筆上限 1MB，留空間
  var assetsApi = {
    upload: function (blob) {
      return blobToDataUrl(blob).then(function (d) {
        if (d.length <= LIMIT) return d;
        return shrink(blob, 1200, 0.75).then(function (d2) { return d2.length <= LIMIT ? d2 : shrink(blob, 900, 0.6); });
      }).then(function (d) {
        if (d.length > LIMIT) throw mk('too_large', '照片太大');
        var id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        return boot().then(function (f) { return f.collection('blobs').doc(id).set({ d: d, by: uid, at: firebase.firestore.FieldValue.serverTimestamp() }); })
          .then(function () { BLOB[id] = d; return { id: id }; }, function (e) { throw mapErr(e); });
      });
    }
  };

  window.claude = window.claude || {};
  window.claude.use = function (name) {
    if (name === 'db') { boot(); return Promise.resolve(dbApi); }
    if (name === 'user') return Promise.resolve(userApi);
    if (name === 'assets') return Promise.resolve(assetsApi);
    return Promise.reject(mk('unavailable', name));
  };
})();
