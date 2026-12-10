// Cloud sync: Google sign-in + Firestore.
// Each signed-in user's tasks live in one Firestore document: users/{uid}  →  { tasks: [...] }.
// Security rules (firestore.rules) only let a user read and write their own document.

import { firebaseConfig } from './firebase-config.js';

const FIREBASE_VERSION = '11.0.2';
const LINK_KEY = 'todo-organiser.syncedUid';   // which account this browser's tasks belong to
const app = window.todoApp;

const bar = document.getElementById('sync-bar');
const statusEl = document.getElementById('sync-status');
const btn = document.getElementById('sync-btn');

function setStatus(text, state) {
  statusEl.textContent = text;
  bar.dataset.state = state;   // used for the coloured dot
}

if (firebaseConfig && app) {
  start().catch(err => {
    console.error(err);
    bar.hidden = false;
    setStatus('Sync unavailable — working offline on this device', 'error');
    btn.hidden = true;
  });
}

async function start() {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [{ initializeApp }, A, F] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-firestore.js`),
  ]);

  const fbApp = initializeApp(firebaseConfig);
  const auth = A.getAuth(fbApp);
  // Offline cache: the app keeps working without a connection and syncs when back online
  const db = F.initializeFirestore(fbApp, {
    localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
  });

  bar.hidden = false;
  let user = null;
  let docRef = null;
  let unsubscribe = null;
  let ready = false;       // true once the first cloud snapshot has been reconciled
  let pushTimer = null;

  // ---------- Sign in / out ----------
  btn.addEventListener('click', async () => {
    if (user) {
      await A.signOut(auth);
      return;
    }
    const provider = new A.GoogleAuthProvider();
    try {
      await A.signInWithPopup(auth, provider);
    } catch (err) {
      if (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment') {
        await A.signInWithRedirect(auth, provider);
      } else if (err.code !== 'auth/popup-closed-by-user' && err.code !== 'auth/cancelled-popup-request') {
        console.error(err);
        setStatus(`Sign-in failed (${err.code || err.message})`, 'error');
      }
    }
  });

  A.onAuthStateChanged(auth, u => {
    unsubscribe?.();
    unsubscribe = null;
    ready = false;

    if (!u) {
      // Signed out: if this browser was holding an account's tasks, clear them from this device
      // (they're safe in the cloud and come back when you sign in again).
      if (user || localStorage.getItem(LINK_KEY)) {
        localStorage.removeItem(LINK_KEY);
        app.setTasks([]);
      }
      user = null;
      docRef = null;
      setStatus('Not syncing — tasks are only on this device', 'off');
      btn.textContent = 'Sign in with Google to sync';
      return;
    }

    user = u;
    docRef = F.doc(db, 'users', u.uid);
    btn.textContent = 'Sign out';
    setStatus('Connecting…', 'busy');
    unsubscribe = F.onSnapshot(docRef, { includeMetadataChanges: true }, onSnapshot, err => {
      console.error(err);
      setStatus(`Sync error (${err.code || err.message})`, 'error');
    });
  });

  // ---------- Cloud → app ----------
  function onSnapshot(snap) {
    const { fromCache, hasPendingWrites } = snap.metadata;

    if (!ready) {
      // A cached "doesn't exist" may just mean we haven't heard from the server yet —
      // wait for the real answer before deciding anything (avoids overwriting cloud data).
      if (fromCache && !snap.exists()) return;
      ready = true;

      const remote = snap.exists() ? (snap.data().tasks || []) : null;
      const local = app.getTasks();
      const alreadyLinked = localStorage.getItem(LINK_KEY) === user.uid;

      if (remote === null) {
        // First time this account syncs: upload whatever is in this browser
        push(local);
      } else if (!alreadyLinked && local.length) {
        // This browser has tasks that were never synced: merge them in (cloud wins on duplicates)
        const merged = mergeById(remote, local);
        app.setTasks(merged);
        if (merged.length !== remote.length) push(merged);
      } else {
        app.setTasks(remote);
      }
      localStorage.setItem(LINK_KEY, user.uid);
      updateStatus(snap);
      return;
    }

    if (!hasPendingWrites && snap.exists()) {
      app.setTasks(snap.data().tasks || []);   // a change from another device (or our own echo)
    }
    updateStatus(snap);
  }

  function updateStatus(snap) {
    const who = user?.email || 'your account';
    if (!navigator.onLine || snap?.metadata.fromCache) setStatus(`Offline — changes will sync when you're back online · ${who}`, 'busy');
    else if (snap?.metadata.hasPendingWrites) setStatus(`Saving… · ${who}`, 'busy');
    else setStatus(`Synced · ${who}`, 'on');
  }

  // ---------- App → cloud ----------
  app.onChange(tasks => {
    if (!user || !ready) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => push(tasks), 300);   // batch rapid clicks into one write
  });

  function push(tasks) {
    if (!docRef) return;
    // JSON round-trip strips anything Firestore can't store (e.g. undefined)
    const clean = JSON.parse(JSON.stringify(tasks));
    F.setDoc(docRef, { tasks: clean, updatedAt: F.serverTimestamp() }).catch(err => {
      console.error(err);
      setStatus(`Couldn't save to cloud (${err.code || err.message})`, 'error');
    });
  }

  window.addEventListener('online', () => user && setStatus('Reconnecting…', 'busy'));
  window.addEventListener('offline', () => user && updateStatus(null));
}

function mergeById(primary, extra) {
  const ids = new Set(primary.map(t => t.id));
  return [...primary, ...extra.filter(t => !ids.has(t.id))];
}
