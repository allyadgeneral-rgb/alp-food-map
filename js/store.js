// Firebase 資料存取層：網頁只透過這裡讀寫資料
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, signInAnonymously, signInWithEmailAndPassword, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, doc, query, where, onSnapshot, runTransaction,
  writeBatch, serverTimestamp, deleteDoc, getDoc, setDoc, getCountFromServer
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const tsToStr = (t) => {
  if (!t || !t.toDate) return "";
  const d = t.toDate(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const toItem = (s) => {
  const v = s.data();
  return { id: s.id, ...v, signedAtText: tsToStr(v.signedAt), createdAtMs: v.createdAt && v.createdAt.toMillis ? v.createdAt.toMillis() : Date.now() };
};

/* ---------- 登入 ---------- */
// 同事（簽收表單）：背景匿名登入，不需要輸入帳號
export function ensureAnonymous() {
  return new Promise((resolve, reject) => {
    const off = onAuthStateChanged(auth, async (u) => {
      off();
      if (u) return resolve(u);
      try { resolve((await signInAnonymously(auth)).user); } catch (e) { reject(e); }
    });
  });
}
// 收發室：用 Email／密碼帳號登入；cb(user 或 null)，匿名登入視同未登入
export function onDeskUser(cb) {
  return onAuthStateChanged(auth, (u) => cb(u && !u.isAnonymous ? u : null));
}
export const deskLogin = (email, pw) => signInWithEmailAndPassword(auth, email, pw);
export const deskLogout = () => signOut(auth);

/* ---------- 讀取 ---------- */
// 某天某單位的來件（即時更新）
export function watchUnitDay(date, unit, cb, onErr) {
  const q = query(collection(db, "items"), where("date", "==", date), where("unit", "==", unit));
  return onSnapshot(q, (snap) => cb(snap.docs.map(toItem).sort((a, b) => a.seq - b.seq)), onErr);
}
// 一段日期內的所有來件（即時更新）
export function watchRange(from, to, cb, onErr) {
  const q = query(collection(db, "items"), where("date", ">=", from), where("date", "<=", to));
  return onSnapshot(q, (snap) => cb(snap.docs.map(toItem)), onErr);
}

/* ---------- 收發室：登記／刪除 ---------- */
// 編號規則：月日-當日流水號，例如 1209-03（用交易確保不重號）
// 一次可登記多件（同單位、同類型，寄件人一行一個），會拿到連續的編號
export async function addItems({ date, unit, type, senders, note }) {
  const counterRef = doc(db, "counters", date);
  return runTransaction(db, async (tx) => {
    const c = await tx.get(counterRef);
    let n = c.exists() ? c.data().n : 0;
    const out = [];
    for (const sender of senders) {
      n += 1;
      const ref = doc(collection(db, "items"));
      const code = date.slice(5, 7) + date.slice(8, 10) + "-" + String(n).padStart(2, "0");
      tx.set(ref, {
        date, unit, type, sender, note: note || "", seq: n, code,
        status: "待簽收", signer: "", signedAt: null,
        createdAt: serverTimestamp(), createdBy: auth.currentUser ? auth.currentUser.email || "" : ""
      });
      out.push({ id: ref.id, code, sender });
    }
    tx.set(counterRef, { n });
    return out;
  });
}
export const addItem = async (o) => (await addItems({ ...o, senders: [o.sender] }))[0];
export const deleteItem = (id) => deleteDoc(doc(db, "items", id));

/* ---------- 同事：簽收 ---------- */
export async function submitSignoff({ date, unit, signer, receivedIds, returnedIds }) {
  const b = writeBatch(db);
  receivedIds.forEach((id) => b.update(doc(db, "items", id), { status: "已領取", signer, signedAt: serverTimestamp() }));
  returnedIds.forEach((id) => b.update(doc(db, "items", id), { status: "退回", signer, signedAt: serverTimestamp() }));
  b.set(doc(collection(db, "signoffs")), {
    date, unit, signer, received: receivedIds, returned: returnedIds, createdAt: serverTimestamp()
  });
  await b.commit();
}

/* ---------- 通行碼（QR Code 網址裡的 k=...） ---------- */
// 收發室：讀取／設定目前的通行碼（只有收發室帳號能讀寫）
export async function getAccessKey() {
  const s = await getDoc(doc(db, "config", "access"));
  return s.exists() ? s.data().k || "" : "";
}
export const setAccessKey = (k) => setDoc(doc(db, "config", "access"), { k, updatedAt: serverTimestamp() });
// 同事：用 QR Code 裡的通行碼開通這台裝置；通行碼錯誤會被規則拒絕
export const grantAccess = (k) => setDoc(doc(db, "access", auth.currentUser.uid), { k, at: serverTimestamp() });

/* ---------- 容量估算（收發室） ---------- */
// 只計算筆數（每 1000 筆約算 1 次讀取），用來估算佔免費 1 GB 的比例
export async function getUsageCounts() {
  const [a, b] = await Promise.all([
    getCountFromServer(collection(db, "items")),
    getCountFromServer(collection(db, "signoffs"))
  ]);
  return { items: a.data().count, signoffs: b.data().count };
}
