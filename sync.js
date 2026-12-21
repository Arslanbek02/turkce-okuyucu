// Синхронизация между устройствами: вход через Google (Firebase Auth) + Firestore.
// Приложение уже умеет сохранять прогресс, закладки и слова в «облако» через window.claude
// (так было в артефакте Claude). Здесь то же самое API сделано поверх Firebase.
// Если FIREBASE_CONFIG пустой, этот файл ничего не делает.
(function () {
  "use strict";

  // Firebase project mybooks-reader (console.firebase.google.com). This web config is public by design; firestore.rules protect the data.
  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyCxyukRIb2ZgcGp3d3WWh8pGvg6TUiQnqI",
    authDomain: "mybooks-reader.firebaseapp.com",
    projectId: "mybooks-reader",
    storageBucket: "mybooks-reader.firebasestorage.app",
    messagingSenderId: "277405523948",
    appId: "1:277405523948:web:84a0e15de5b13985486ac9",
  };

  if (!FIREBASE_CONFIG) return;

  var SDK = "https://www.gstatic.com/firebasejs/13.5.1/";
  var FLAG = "tko-sync"; // "1" после входа на этом устройстве: только тогда грузим Firebase

  function flagOn() {
    try { return localStorage.getItem(FLAG) === "1"; } catch (e) { return false; }
  }
  function setFlag(on) {
    try { on ? localStorage.setItem(FLAG, "1") : localStorage.removeItem(FLAG); } catch (e) { /* storage unavailable */ }
  }

  // как в приложении: владелец открывает сайт один раз с #owner
  function isOwner() {
    try {
      if (location.hash === "#owner") localStorage.setItem("tko-owner", "1");
      if (location.hash === "#guest") localStorage.removeItem("tko-owner");
      return localStorage.getItem("tko-owner") === "1" || ["localhost", "127.0.0.1"].includes(location.hostname);
    } catch (e) { return false; }
  }

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = res;
      s.onerror = function () { rej(new Error("load " + src)); };
      document.head.appendChild(s);
    });
  }
  function withTimeout(p, ms) {
    return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error("timeout")); }, ms); })]);
  }

  var fbP = null, fbReady = null;
  /** Load Firebase, wait for the saved sign-in. Resolves {auth, db}. */
  function fb() {
    if (!fbP) {
      fbP = withTimeout((async function () {
        if (!window.firebase) {
          await loadScript(SDK + "firebase-app-compat.js");
          await Promise.all([loadScript(SDK + "firebase-auth-compat.js"), loadScript(SDK + "firebase-firestore-compat.js")]);
        }
        var app = firebase.apps.length ? firebase.app() : firebase.initializeApp(FIREBASE_CONFIG);
        var auth = app.auth();
        var db = app.firestore();
        await new Promise(function (r) { var u = auth.onAuthStateChanged(function () { u(); r(); }); });
        fbReady = { auth: auth, db: db };
        return fbReady;
      })(), 15000);
    }
    return fbP;
  }
  async function currentUser() {
    if (!flagOn()) return null;
    try { var c = await fb(); return c.auth.currentUser; } catch (e) { return null; }
  }

  /* ── local IndexedDB of the app ── */
  function idb() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open("turkce-okuyucu");
      r.onsuccess = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains("meta")) { d.close(); rej(new Error("no app db")); } else res(d);
      };
      r.onerror = function () { rej(r.error); };
      r.onupgradeneeded = function () { r.transaction.abort(); };
    });
  }
  function req(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); }
  async function getAll(store) {
    var d = await idb();
    try { return await req(d.transaction(store).objectStore(store).getAll()); } finally { d.close(); }
  }
  async function putAll(store, items) {
    if (!items.length) return;
    var d = await idb();
    try {
      var tx = d.transaction(store, "readwrite");
      items.forEach(function (it) { tx.objectStore(store).put(it); });
      await new Promise(function (res, rej) { tx.oncomplete = res; tx.onerror = function () { rej(tx.error); }; });
    } finally { d.close(); }
  }
  async function deleteAll(store, keys) {
    if (!keys.length) return;
    var d = await idb();
    try {
      var tx = d.transaction(store, "readwrite");
      keys.forEach(function (k) { tx.objectStore(store).delete(k); });
      await new Promise(function (res, rej) { tx.oncomplete = res; tx.onerror = function () { rej(tx.error); }; });
    } finally { d.close(); }
  }

  // the same document id the app uses (hash of the word / book id)
  function docId(e) {
    var t = 0x811c9dc5, n = 16777619;
    for (var r = 0; r < e.length; r++) {
      var i = e.charCodeAt(r);
      t = Math.imul(t ^ i, 16777619) >>> 0;
      n = Math.imul(n ^ i, 0x85ebca77) >>> 0;
    }
    return "k" + t.toString(36) + n.toString(36);
  }

  /* ── deleted words ──
     The app deletes a word's cloud document, and another device would then upload its own copy again.
     So a deleted word leaves a marker {_del, at} instead, and the other devices remove their copy. */
  function isWordDoc(path) { return path.split("/").length === 4; } // data/users/<uid>/<word>
  async function dropDeletedWords(dead) {
    try {
      var local = await getAll("words");
      var byDoc = {};
      local.forEach(function (w) { byDoc[docId(w.id)] = w; });
      var gone = [];
      dead.forEach(function (x) {
        var w = byDoc[x.id];
        if (w && (w.updatedAt || w.addedAt || 0) <= (x.data().at || 0)) gone.push(w.id);
      });
      await deleteAll("words", gone);
      if (gone.length) setTimeout(function () { if (document.querySelector(".page.lib") && window.__tkoLib) window.__tkoLib(); }, 0);
    } catch (e) { /* keep local words */ }
  }

  function wrapDb(db) {
    return {
      doc: function (path) {
        var d = db.doc(path);
        return {
          set: function (v) { return d.set(v); },
          get: function () { return d.get(); },
          delete: function () { return isWordDoc(path) ? d.set({ _del: 1, at: Date.now() }) : d.delete(); },
        };
      },
      collection: function (path) {
        var c = db.collection(path);
        return {
          get: async function () {
            var s = await c.get();
            var live = [], dead = [];
            s.docs.forEach(function (x) { (x.data() && x.data()._del ? dead : live).push(x); });
            if (dead.length) await dropDeletedWords(dead);
            return { metadata: s.metadata, docs: live, empty: !live.length, size: live.length };
          },
        };
      },
    };
  }

  /* ── reading positions and bookmarks of all books, so the library shows the right progress ── */
  async function syncLibrary(db, uid) {
    var base = "data/users/" + uid + "/lists/";
    var got = await Promise.all([getAll("meta"), db.collection(base + "pos").get(), db.collection(base + "bm").get()]);
    var metas = got[0], pos = {}, bm = {};
    got[1].docs.forEach(function (x) { var v = x.data(); if (v && v.bookId) pos[v.bookId] = v; });
    got[2].docs.forEach(function (x) { var v = x.data(); if (v && v.bookId) bm[v.bookId] = v; });
    var changed = [], ups = [];
    metas.forEach(function (m) {
      var p = pos[m.id], b = bm[m.id], n = null;
      if (p && (p.at || 0) > (m.lastReadAt || 0)) {
        n = Object.assign({}, m, { lastReadAt: p.at });
        if (p.page !== m.page) { n.page = p.page; n.scroll = p.scroll || 0; }
      } else if (!p && (m.page || m.scroll)) {
        ups.push(db.doc(base + "pos/" + docId(m.id)).set({ bookId: m.id, page: m.page || 0, scroll: m.scroll || 0, at: m.lastReadAt || Date.now() }));
      }
      var list = (n || m).bookmarks || [];
      var lastBm = Math.max.apply(null, [0].concat(list.map(function (x) { return x.at || 0; })));
      if (b && Array.isArray(b.list) && (b.at || 0) > lastBm) {
        n = Object.assign({}, n || m, { bookmarks: b.list });
      } else if (!b && list.length) {
        ups.push(db.doc(base + "bm/" + docId(m.id)).set({ bookId: m.id, list: list, at: lastBm }));
      }
      if (n) changed.push(n);
    });
    await putAll("meta", changed);
    await Promise.all(ups).catch(function () {});
    if (changed.length && document.querySelector(".page.lib") && window.__tkoLib) window.__tkoLib();
  }

  /* ── the host API the app looks for (see cloud.ts) ── */
  var userApi = {
    id: async function () { var u = await currentUser(); return u ? u.uid : null; },
    isOwner: async function () { return isOwner(); },
  };
  window.claude = {
    use: async function (name) {
      if (name === "user") return userApi;
      if (name === "db") {
        var u = await currentUser();
        if (!u) return null;
        return wrapDb((await fb()).db);
      }
      return null; // downloads etc.: the app falls back to its own way
    },
  };

  /* ── sign in / out ── */
  // Called straight from the click: the popup must open inside the click, so Firebase is loaded beforehand
  // (see renderBlock). Redirect sign-in is not used: on github.io it loses the result in today's browsers.
  function signIn() {
    if (!fbReady) { toast("Секунду, загружаю вход Google…"); return; }
    var c = fbReady;
    var provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    c.auth.signInWithPopup(provider).then(function () {
      setFlag(true);
      location.reload(); // the app picks up the account and merges this device's data
    }).catch(function (e) {
      var code = (e && e.code) || "";
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return;
      if (code === "auth/popup-blocked") return toast("Браузер не открыл окно входа. Разрешите всплывающие окна для этого сайта и нажмите ещё раз.");
      toast("Не удалось войти: " + (code || (e && e.message) || e));
    });
  }
  async function signOut() {
    try { var c = await fb(); await c.auth.signOut(); } catch (e) { /* offline */ }
    setFlag(false);
    location.reload();
  }
  function toast(t) {
    var el = document.createElement("div");
    el.className = "toast";
    el.textContent = t;
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 4000);
  }

  /* ── block in the settings page ── */
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; }); }
  async function renderBlock(box) {
    box.innerHTML = '<b>Синхронизация</b><p class="muted small">Проверяю…</p>';
    var u = await currentUser();
    if (u) {
      box.innerHTML = "<b>Синхронизация</b>" +
        '<p class="muted small">Вы вошли как ' + esc(u.email || u.displayName || "пользователь Google") +
        ". Прогресс чтения, закладки и сохранённые слова общие для всех устройств, где вы вошли этим аккаунтом.</p>" +
        '<button type="button" class="tko-out">Выйти</button>';
      box.querySelector(".tko-out").onclick = signOut;
    } else {
      box.innerHTML = "<b>Синхронизация</b>" +
        '<p class="muted small">Войдите на ноутбуке и на телефоне одним аккаунтом Google, и прогресс чтения, закладки и сохранённые слова будут общими.</p>' +
        '<button type="button" class="primary tko-in">Войти через Google</button>';
      var btn = box.querySelector(".tko-in");
      btn.onclick = signIn;
      if (!fbReady) {
        btn.disabled = true;
        fb().then(function () { btn.disabled = false; }, function () {
          fbP = null;
          btn.disabled = false;
          box.querySelector("p").textContent = "Не удалось загрузить вход Google. Проверьте интернет и откройте Настройки ещё раз.";
        });
      }
    }
  }
  function injectUi() {
    var form = document.querySelector(".page .form");
    if (!form || !form.querySelector('[name="theme"]') || form.querySelector(".tko-sync")) return;
    var box = document.createElement("div");
    box.className = "tko-sync";
    box.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:12px;border:1px solid var(--line);border-radius:10px";
    var save = form.querySelector(".save");
    form.insertBefore(box, save || null);
    renderBlock(box);
  }

  /* ── button in the library header, next to ⚙ ── */
  function injectHeader() {
    var nav = document.querySelector(".page.lib header.top nav");
    if (!nav || nav.querySelector(".tko-hb")) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "tko-hb";
    b.style.cssText = "font-size:.8em;padding:.45em 1em;white-space:nowrap;align-self:center;height:auto;min-height:0;width:auto;line-height:1.2;border-radius:8px";
    nav.insertBefore(b, nav.firstChild);
    var signedOut = function () {
      b.textContent = "Войти";
      b.className = "primary tko-hb";
      b.setAttribute("aria-label", "Войти через Google для синхронизации");
      b.onclick = signIn;
      if (!fbReady) {
        b.disabled = true;
        fb().then(function () { b.disabled = false; }, function () { fbP = null; b.disabled = false; });
      }
    };
    if (!flagOn()) return signedOut();
    b.textContent = "☁";
    b.className = "ghost tko-hb";
    b.style.fontSize = "";
    currentUser().then(function (u) {
      if (!u) return signedOut();
      var who = u.email || u.displayName || "";
      b.setAttribute("aria-label", "Синхронизация включена: " + who);
      b.title = "Синхронизация: " + who;
      b.onclick = function () { accountMenu(b, who); };
    });
  }
  function accountMenu(anchor, who) {
    var old = document.querySelector(".tko-menu");
    if (old) { old.remove(); return; }
    var r = anchor.getBoundingClientRect();
    var m = document.createElement("div");
    m.className = "tko-menu";
    m.style.cssText = "position:fixed;z-index:70;right:" + Math.max(8, innerWidth - r.right) + "px;top:" + (r.bottom + 6) +
      "px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;max-width:280px;display:flex;flex-direction:column;gap:8px;box-shadow:0 4px 16px #0002";
    m.innerHTML = '<div class="small">Синхронизация включена</div><div class="muted small"></div><button type="button">Выйти</button>';
    m.querySelector(".muted").textContent = who;
    m.querySelector("button").onclick = signOut;
    document.body.appendChild(m);
    setTimeout(function () {
      document.addEventListener("click", function close(e) {
        if (!m.contains(e.target)) { m.remove(); document.removeEventListener("click", close); }
      });
    }, 0);
  }

  function start() {
    new MutationObserver(function () { injectUi(); injectHeader(); }).observe(document.body, { childList: true, subtree: true });
    injectHeader();
    injectUi();
    if (!flagOn()) return;
    fb().then(function (c) {
      var u = c.auth.currentUser;
      if (!u) { setFlag(false); return; }
      return syncLibrary(c.db, u.uid);
    }).catch(function () { /* offline: the app works as before */ });
  }
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
