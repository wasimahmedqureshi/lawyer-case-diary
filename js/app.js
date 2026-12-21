import { auth, db } from "./firebase-config.js";
import { TRIAL_DAYS, FEATURES, PLANS, PAYMENT } from "./config.js";
import * as CFG from "./config.js";
// Payment / UPI switch lives in js/config.js (PAYMENTS_ENABLED). Anything but `true` = payments OFF.
const PAYMENTS_ENABLED = CFG.PAYMENTS_ENABLED === true;
// Auto-logout after N idle minutes (js/config.js → INACTIVITY_MINUTES, 0 = off). Defaults to 30 if the setting is missing.
const IDLE_MIN = Number.isFinite(CFG.INACTIVITY_MINUTES) ? CFG.INACTIVITY_MINUTES : 30;
const MIN_SIGNUP_PASSWORD = 8;
// only allow normal web links for legacy document URLs (blocks javascript: and similar)
const safeHref = (u) => (/^https?:\/\//i.test(String(u || "")) ? u : "#");
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, updateProfile, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, query, where,
  onSnapshot, runTransaction, serverTimestamp, Timestamp, deleteField
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

/* =====================================================================
   helpers
   ===================================================================== */
window.__appBooted = true;   // set only if every import above loaded fine (used by the start-up watchdog)
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => "₹" + Number(n).toLocaleString("en-IN");
const DAY = 86400000;
const MAX_FILE = 5 * 1024 * 1024;     // 5 MB per document (images / Word / text)
// A PDF may not be bigger than (number of pages × this many KB). Change in js/config.js → PDF_MAX_KB_PER_PAGE.
const PDF_KB_PER_PAGE = Number.isFinite(CFG.PDF_MAX_KB_PER_PAGE) && CFG.PDF_MAX_KB_PER_PAGE > 0 ? CFG.PDF_MAX_KB_PER_PAGE : 100;
const CHUNK = 700000;                 // base64 characters per Firestore chunk (< 1 MiB doc limit)

/* ---------- case categories, case types and disposal results ---------- */
const CATEGORY_LABEL = { Criminal: "Criminal", Revenue: "Revenue", Other: "Other" };
const CASE_TYPES = {
  Criminal: [
    "क्रिमिनल अपील", "क्रिमिनल रिवीजन", "सिविल अपील", "सिविल मिसलेनियस अपील",
    "Bail Application (जमानत प्रार्थना पत्र)", "एंटीसिपेटरी बेल (अग्रिम जमानत)",
    "क्रिमिनल मिसलेनियस प्रार्थना पत्र", "Criminal Misc. Bail Application",
    "Bail Cancellation Application (जमानत निरस्तीकरण)", "Sessions Trial (सत्र परीक्षण)",
    "Criminal Trial (आपराधिक वाद)", "Complaint Case (परिवाद)",
    "Cheque Bounce – Sec. 138 NI Act", "Maintenance – Sec. 125 CrPC / 144 BNSS (भरण-पोषण)",
    "Domestic Violence Act Case (घरेलू हिंसा)", "FIR Quashing – Sec. 482 CrPC / 528 BNSS",
    "Discharge Application (उन्मुक्ति प्रार्थना पत्र)", "Suspension of Sentence (दंडादेश निलंबन)",
    "Parole / Furlough (पैरोल)", "Release of Property – Supurdagi (सुपुर्दगी)",
    "Protest Petition / Final Report (प्रोटेस्ट पिटीशन)", "Juvenile Justice Case (किशोर न्याय)",
    "Criminal Transfer Application (स्थानांतरण)", "Criminal Writ Petition (आपराधिक रिट)",
    "Execution of Sentence / Fine (दण्ड निष्पादन)", "Other Criminal Case (अन्य आपराधिक)"
  ],
  Revenue: [
    "Appeal", "Revision", "Revenue Suit", "Review", "Reference", "Execution",
    "Partition", "Demarcation", "Mutation Dispute", "Miscellaneous"
  ],
  Other: [
    "Civil Suit (दीवानी वाद)", "Consumer Case (उपभोक्ता)", "Family / Matrimonial Case (पारिवारिक)",
    "Writ Petition (रिट)", "Arbitration (मध्यस्थता)", "Labour / Industrial Dispute (श्रम)",
    "Tenancy / Rent Case (किरायेदारी)", "Other (अन्य)"
  ]
};
const SECTION_HINT = {
  Criminal: "e.g. BNSS 483 / CrPC 439 / IPC 302 / NI Act 138",
  Revenue: "e.g. Sec. 75 / 250",
  Other: "e.g. Order 7 Rule 11 CPC / Art. 226"
};
const DISPOSAL_NATURES = [
  "Allowed (स्वीकार)", "Dismissed (खारिज)", "Partly allowed (आंशिक स्वीकार)",
  "Withdrawn (वापस लिया)", "Compromise / Settled (समझौता)", "Decreed (डिक्री)",
  "Dismissed in default (अनुपस्थिति में खारिज)", "Remanded (प्रतिप्रेषित)",
  "Bail granted (जमानत स्वीकार)", "Bail rejected (जमानत अस्वीकार)",
  "Acquitted (दोषमुक्त)", "Convicted (दोषसिद्ध)", "Quashed (निरस्त)",
  "Transferred (स्थानांतरित)", "Abated (उपशमित)", "Disposed – other (अन्य)"
];
const catOf = (c) => (c && c.category) || "Revenue";     // older cases (before categories existed) count as Revenue

function toast(msg, ms = 3400, action) {          // action = { label, fn } adds a button such as "Undo"
  const t = $("toast");
  t.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "toast-act"; b.textContent = action.label;
    b.onclick = () => { clearTimeout(toast._t); t.classList.add("hidden"); action.fn(); };
    t.appendChild(b);
  }
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function todayISO() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}
function addDaysISO(iso, n) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}
function fmtDate(iso) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}
function fmtDateObj(d) {
  return d ? d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";
}
function fmtLongDate(iso) {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-IN", { weekday: "long", day: "2-digit", month: "long", year: "numeric" });
}
function daysBetween(aISO, bISO) {
  return Math.round((new Date(bISO + "T00:00:00") - new Date(aISO + "T00:00:00")) / DAY);
}
function authMessage(e) {
  const map = {
    "auth/invalid-credential": "Wrong email or password.",
    "auth/invalid-email": "Please enter a valid email address.",
    "auth/email-already-in-use": "This email is already registered. Please login.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/too-many-requests": "Too many attempts. Try again later.",
    "auth/network-request-failed": "Network error. Check your internet connection.",
    "auth/operation-not-allowed": "Email/Password sign-in is not enabled in Firebase Console."
  };
  return map[e.code] || e.message;
}

/* =====================================================================
   state
   ===================================================================== */
let currentUser = null;
let advocate = { name: "", enrolment: "" };
let account = { trialStart: null, subscribedUntil: null, accessUntil: null };
let isAdmin = false;              // true if /admins/{uid} exists (created by you in Firebase Console)
let adminUsers = [], adminDrafts = {}, unsubAdmin = null;
let cases = [];
let orders = [];
let editing = null;
let keptDocs = [];
let signupMode = false;
let signupInProgress = false;
let locked = false;               // true while the trial/plan has expired
let trialFixRequested = false;
let cart = null;                  // plan id or null
let checkoutOpen = false;
let screen = "splash";
let unsubCases = null, unsubAccount = null, unsubOrders = null, accessTimer = null;

const SCREENS = { splash: "splash", auth: "authScreen", plan: "planScreen", app: "appScreen", admin: "adminScreen" };
function showScreen(name) {
  screen = name;
  Object.entries(SCREENS).forEach(([k, id]) => $(id).classList.toggle("hidden", k !== name));
  window.scrollTo(0, 0);
}

/* =====================================================================
   authentication
   ===================================================================== */
function setAuthMode(signup) {
  signupMode = signup;
  $("tabLogin").classList.toggle("active", !signup);
  $("tabSignup").classList.toggle("active", signup);
  $("signupOnly").classList.toggle("hidden", !signup);
  $("authSubmit").textContent = signup ? `Create account · ${TRIAL_DAYS} days free` : "Login";
  $("authHeading").textContent = signup ? "Create your account" : "Welcome back";
  $("authSub").textContent = signup ? `Start your ${TRIAL_DAYS}-day free trial. No card needed.` : "Login to open your case diary.";
  $("authPassword").autocomplete = signup ? "new-password" : "current-password";
  $("authPassword").placeholder = signup ? `At least ${MIN_SIGNUP_PASSWORD} characters` : "Your password";
  $("authPassword").minLength = signup ? MIN_SIGNUP_PASSWORD : 6;      // old accounts may still have 6-character passwords
  $("authError").textContent = "";
}

// show / hide password
$("pwToggle").onclick = () => {
  const inp = $("authPassword");
  const show = inp.type === "password";
  inp.type = show ? "text" : "password";
  $("pwToggle").textContent = show ? "🙈" : "👁";
  $("pwToggle").setAttribute("aria-label", show ? "Hide password" : "Show password");
};
$("tabLogin").onclick = () => setAuthMode(false);
$("tabSignup").onclick = () => setAuthMode(true);

$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("authEmail").value.trim();
  const password = $("authPassword").value;
  $("authError").textContent = "";
  $("authSubmit").disabled = true;
  try {
    if (signupMode) {
      const name = $("authName").value.trim();
      if (!name) throw { code: "x", message: "Please enter the advocate name." };
      if (password.length < MIN_SIGNUP_PASSWORD) throw { code: "x", message: `Password must be at least ${MIN_SIGNUP_PASSWORD} characters.` };
      signupInProgress = true;
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      try {
        await updateProfile(cred.user, { displayName: name });
        await setDoc(doc(db, "advocates", cred.user.uid), {
          name, email, enrolment: $("authEnrol").value.trim(),
          trialStart: serverTimestamp(), createdAt: serverTimestamp()
        });
      } catch (inner) {
        await signOut(auth);
        throw inner;
      }
    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }
  } catch (err) {
    $("authError").textContent = authMessage(err);
  } finally {
    signupInProgress = false;
    $("authSubmit").disabled = false;
  }
});

$("forgotBtn").onclick = async () => {
  const email = $("authEmail").value.trim();
  if (!email) { $("authError").textContent = "Enter your email above first."; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    $("authError").textContent = "";
    toast("Password reset link sent to your email.");
  } catch (err) { $("authError").textContent = authMessage(err); }
};

$("logoutBtn").onclick = () => signOut(auth);
$("planLogout").onclick = () => signOut(auth);
$("adminLogout").onclick = () => signOut(auth);

/* ---------- safety: automatic logout after inactivity ---------- */
let lastActive = Date.now(), idleWarned = false;
function markActive() { lastActive = Date.now(); idleWarned = false; }
["click", "keydown", "touchstart", "mousemove", "scroll", "wheel"].forEach((ev) =>
  document.addEventListener(ev, markActive, { passive: true, capture: true }));
if (IDLE_MIN > 0) {
  setInterval(() => {
    if (!currentUser) { markActive(); return; }
    const idleMs = Date.now() - lastActive, limit = IDLE_MIN * 60000;
    if (idleMs >= limit) {
      markActive();
      signOut(auth).then(() => {
        $("authError").textContent = `You were logged out after ${IDLE_MIN} minutes of inactivity. Please login again.`;
      });
    } else if (idleMs >= limit - 60000 && !idleWarned) {
      idleWarned = true;
      toast("⏱ You will be logged out in 1 minute because of inactivity. Tap or move the mouse to stay logged in.", 9000);
    }
  }, 15000);
}

function stopAll() {
  [unsubCases, unsubAccount, unsubOrders, unsubAdmin].forEach((u) => u && u());
  unsubCases = unsubAccount = unsubOrders = unsubAdmin = null;
  live.server = false; live.lastSync = null;
  clearInterval(accessTimer);
  accessTimer = null;
}

onAuthStateChanged(auth, (user) => {
  stopAll();
  currentUser = user;
  cases = []; orders = []; cart = null; checkoutOpen = false;
  locked = false; trialFixRequested = false;
  account = { trialStart: null, subscribedUntil: null, accessUntil: null };
  isAdmin = false; adminUsers = []; adminDrafts = {};
  $("adminBtn").classList.add("hidden");
  if (!user) { showScreen("auth"); return; }

  showScreen("splash");
  const accRef = doc(db, "advocates", user.uid);

  // is this person an admin? (the /admins/{uid} document can only be created by you in Firebase Console)
  getDoc(doc(db, "admins", user.uid)).then((s) => {
    if (currentUser !== user) return;
    isAdmin = s.exists();
    $("adminBtn").classList.toggle("hidden", !isAdmin);
    applyAccess();
  }).catch(() => { /* not an admin */ });

  unsubAccount = onSnapshot(accRef, async (snap) => {
    if (!snap.exists()) {
      if (signupInProgress) return;               // the sign-up form is creating it right now
      try {
        await setDoc(accRef, {
          name: user.displayName || "", email: user.email || "", enrolment: "",
          trialStart: serverTimestamp(), createdAt: serverTimestamp()
        });
      } catch (err) { console.error(err); toast("Could not create your account profile: " + err.message); }
      return;
    }
    const d = snap.data({ serverTimestamps: "estimate" });
    if (!d.trialStart) {                          // older account without a trial date
      if (!trialFixRequested) {
        trialFixRequested = true;
        updateDoc(accRef, { trialStart: serverTimestamp() }).catch((e) => console.error(e));
      }
      return;
    }
    advocate = { name: d.name || user.displayName || user.email, enrolment: d.enrolment || "" };
    account = {
      trialStart: d.trialStart.toDate(),
      subscribedUntil: d.subscribedUntil ? d.subscribedUntil.toDate() : null,
      accessUntil: d.accessUntil ? d.accessUntil.toDate() : null      // set by the admin; overrides trial / plan
    };
    applyAccess();
  }, (err) => {
    console.error(err);
    showScreen("auth");
    $("authError").textContent = "Could not load your account: " + err.message;
  });

  unsubOrders = onSnapshot(query(collection(db, "orders"), where("uid", "==", user.uid)), (snap) => {
    orders = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    orders.sort((a, b) => (b.createdAt?.toMillis?.() ?? Date.now()) - (a.createdAt?.toMillis?.() ?? Date.now()));
    renderOrders();
  }, () => { /* orders are optional */ });

  accessTimer = setInterval(applyAccess, 60000);
});

/* =====================================================================
   trial / subscription state
   ===================================================================== */
function accessState(acc = account) {
  const now = Date.now();
  if (acc.accessUntil) {            // the admin decided this user's access date: it overrides trial and plan
    const left = acc.accessUntil.getTime() - now;
    return left > 0
      ? { status: "granted", daysLeft: Math.ceil(left / DAY), end: acc.accessUntil }
      : { status: "expired", daysLeft: 0, end: acc.accessUntil, byAdmin: true };
  }
  if (acc.subscribedUntil && acc.subscribedUntil.getTime() > now) {
    return { status: "paid", daysLeft: Math.ceil((acc.subscribedUntil.getTime() - now) / DAY), end: acc.subscribedUntil };
  }
  if (!acc.trialStart) return { status: "trial", daysLeft: TRIAL_DAYS, end: null };
  const end = new Date(acc.trialStart.getTime() + TRIAL_DAYS * DAY);
  if (now < end.getTime()) return { status: "trial", daysLeft: Math.ceil((end.getTime() - now) / DAY), end };
  return { status: "expired", daysLeft: 0, end };
}

function updatePill(st) {
  const p = $("planPill");
  p.classList.remove("warn", "ok");
  const s = st.daysLeft === 1 ? "" : "s";
  if (st.status === "granted") {
    p.textContent = `✔ Access · ${st.daysLeft} day${s} left`;
    p.classList.add(st.daysLeft <= 7 ? "warn" : "ok");
  } else if (st.status === "expired") {
    p.textContent = "⛔ Access ended";
    p.classList.add("warn");
  } else if (st.status === "paid") {
    p.textContent = `✔ Premium · ${st.daysLeft} day${s} left`;
    p.classList.add(st.daysLeft <= 7 ? "warn" : "ok");
  } else {
    p.textContent = `🎁 Free trial · ${st.daysLeft} day${s} left`;
    if (st.daysLeft <= 7) p.classList.add("warn");
  }
}

function applyAccess() {
  if (!currentUser || !account.trialStart) return;
  const st = accessState();
  $("advName").textContent = advocate.name;
  $("welcome").textContent = `Welcome, ${advocate.name}`;

  if (st.status === "expired" && !isAdmin) {          // admins are never locked out of the panel
    if (unsubCases) { unsubCases(); unsubCases = null; }
    locked = true;
    openPlans();
    return;
  }
  updatePill(st);
  if (locked) {
    locked = false;
    showScreen("app");
    toast("✔ Your access is active. Thank you!");
  } else if (screen === "splash") {
    showScreen("app");
  }
  if (!unsubCases) startCases();
  if (screen === "plan") renderPlanHeader();
}

function startCases() {
  const q = query(collection(db, "cases"), where("advocateId", "==", currentUser.uid));
  unsubCases = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
    live.server = !snap.metadata.fromCache;       // true = data confirmed by the Firebase server
    if (live.server) live.lastSync = new Date();
    updateLive();
    cases = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    cases.sort((a, b) => (b.createdAt?.toMillis?.() ?? Date.now()) - (a.createdAt?.toMillis?.() ?? Date.now()));
    render();
  }, (err) => {
    console.error(err);
    live.server = false;
    updateLive();
    toast("Could not load cases: " + err.message);
  });
}

/* ---------- live connection indicator (green dot) ---------- */
const live = { server: false, lastSync: null };
function updateLive() {
  const el = $("liveDot");
  if (!el) return;
  const online = navigator.onLine !== false;
  let state = "connecting", label = "Connecting…", tip = "Connecting to the server…";
  if (!online) { state = "off"; label = "Offline"; tip = "No internet connection. Changes are saved on this device and will sync when you are back online."; }
  else if (live.server) {
    state = "on"; label = "Live";
    tip = "Live: connected to the backend database" + (live.lastSync ? ` · last synced ${live.lastSync.toLocaleTimeString("en-IN")}` : "");
  }
  el.className = "live " + state;
  el.title = tip;
  el.querySelector("b").textContent = label;
}
window.addEventListener("online", updateLive);
window.addEventListener("offline", updateLive);

/* =====================================================================
   plans · cart · checkout
   ===================================================================== */
$("planPill").onclick = () => openPlans();
$("planBack").onclick = () => { if (!locked) showScreen("app"); };

function openPlans() {
  showScreen("plan");
  $("planBack").classList.toggle("hidden", locked);
  renderPlanHeader();
  renderPlanGrid();
  renderCart();
  renderOrders();
  $("payOffNotice").classList.toggle("hidden", PAYMENTS_ENABLED);
  const parts = [];
  if (PAYMENT.supportWhatsApp) parts.push(`<a href="https://wa.me/${esc(PAYMENT.supportWhatsApp)}" target="_blank" rel="noopener">WhatsApp support</a>`);
  if (PAYMENT.supportEmail) parts.push(`<a href="mailto:${esc(PAYMENT.supportEmail)}">${esc(PAYMENT.supportEmail)}</a>`);
  $("planSupport").innerHTML = parts.length ? (PAYMENTS_ENABLED ? "Need help with payment? " : "Need help? ") + parts.join(" · ") : "";
}

function renderPlanHeader() {
  if (!account.trialStart) return;
  const st = accessState();
  const h = $("planHeading"), s = $("planSub");
  if (st.status === "expired" && st.byAdmin) {
    h.textContent = "Your access period has ended";
    s.textContent = "Your cases and documents are safe. Please contact the administrator to get your access extended.";
  } else if (st.status === "granted") {
    h.textContent = "Your access is active";
    s.textContent = `Access is valid until ${fmtDateObj(st.end)} (${st.daysLeft} day${st.daysLeft === 1 ? "" : "s"} left).`;
  } else if (st.status === "expired") {
    h.textContent = `Your ${TRIAL_DAYS}-day free trial has ended`;
    s.textContent = PAYMENTS_ENABLED
      ? "Subscribe to continue using Lawyer Case Diary. Your cases and documents are safe and will be back as soon as your plan is active."
      : "Your cases and documents are safe. Online payment is not available yet — please contact support to continue.";
  } else if (st.status === "paid") {
    h.textContent = "Your plan is active";
    s.textContent = `Premium is valid until ${fmtDateObj(st.end)} (${st.daysLeft} days left). You can renew early below.`;
  } else {
    h.textContent = "Choose your plan";
    s.textContent = `You have ${st.daysLeft} day${st.daysLeft === 1 ? "" : "s"} of free trial left (until ${fmtDateObj(st.end)}).` +
      (PAYMENTS_ENABLED ? " Subscribe any time to keep going without a break." : " Paid plans will be available soon.");
  }
}

function renderPlanGrid() {
  $("planGrid").innerHTML = PLANS.map((p) => `
    <div class="plan ${p.best ? "best" : ""}">
      ${p.tag ? `<div class="ribbon">${esc(p.tag)}</div>` : ""}
      <h3>${esc(p.name)}</h3>
      <div class="price">${money(p.price)}<small> / ${esc(p.period)}</small></div>
      <ul>${FEATURES.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
      ${PAYMENTS_ENABLED
        ? `<button class="btn ${p.best ? "gold" : "primary"} block" type="button" data-act="add" data-plan="${esc(p.id)}">🛒 Add to cart</button>`
        : `<button class="btn block" type="button" disabled>Coming soon</button>`}
    </div>`).join("");
}

function renderCart() {
  const plan = PLANS.find((p) => p.id === cart);
  const cartBox = $("cartBox"), coBox = $("checkoutBox");
  if (!PAYMENTS_ENABLED) { cart = null; checkoutOpen = false; cartBox.classList.add("hidden"); coBox.classList.add("hidden"); return; }
  if (!plan) { cartBox.classList.add("hidden"); coBox.classList.add("hidden"); return; }

  cartBox.classList.remove("hidden");
  cartBox.innerHTML = `
    <h3 class="sec">🛒 Your cart</h3>
    <div class="cart-row">
      <div><b>Lawyer Case Diary — ${esc(plan.name)}</b><div class="muted small">${plan.days} days of full access</div></div>
      <div><b>${money(plan.price)}</b> &nbsp; <button class="btn sm danger" type="button" data-act="remove">Remove</button></div>
    </div>
    <div class="cart-total"><span>Total</span><span>${money(plan.price)}</span></div>
    ${checkoutOpen ? "" : `<div class="cart-actions"><button class="btn gold lg" type="button" data-act="checkout">Proceed to checkout →</button></div>`}`;

  if (!checkoutOpen) { coBox.classList.add("hidden"); return; }

  const upiLink = `upi://pay?pa=${encodeURIComponent(PAYMENT.upiId)}&pn=${encodeURIComponent(PAYMENT.payeeName)}&am=${plan.price}&cu=INR&tn=${encodeURIComponent("Lawyer Case Diary " + plan.name)}`;
  const notSet = /^yourupiid/i.test(PAYMENT.upiId);
  coBox.classList.remove("hidden");
  coBox.innerHTML = `
    <h3 class="sec">Checkout · ${money(plan.price)}</h3>
    ${notSet ? `<p class="error">Owner note: set your real UPI ID in <code>js/config.js</code> before publishing.</p>` : ""}
    <div class="steps">
      <div class="step"><div class="step-n">1</div><div>
        <b>Pay ${money(plan.price)} by UPI</b>
        <div class="upi-box"><span>${esc(PAYMENT.upiId)}</span><button class="btn sm" type="button" data-act="copy">Copy</button></div>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <a class="btn gold sm" href="${esc(upiLink)}">Pay with UPI app</a>
          ${PAYMENT.paymentLink ? `<a class="btn sm" href="${esc(PAYMENT.paymentLink)}" target="_blank" rel="noopener">Pay online</a>` : ""}
        </div>
      </div></div>
      <div class="step"><div class="step-n">2</div><div style="flex:1">
        <b>Enter your payment details</b>
        <label style="margin-top:8px">UPI transaction ID / UTR number
          <input id="payRef" type="text" placeholder="e.g. 4061xxxxxxx" />
        </label>
        <label>Your mobile number
          <input id="payPhone" type="tel" inputmode="numeric" maxlength="15" placeholder="10-digit mobile" />
        </label>
      </div></div>
      <div class="step"><div class="step-n">3</div><div style="flex:1">
        <b>Submit for activation</b>
        <p class="muted small" style="margin:4px 0 8px">Your plan is switched on after the payment is verified (usually within a few hours). This page updates by itself.</p>
        <div class="cart-actions" style="justify-content:flex-start">
          <button class="btn ghost" type="button" data-act="backcart">← Back</button>
          <button class="btn primary lg" type="button" data-act="submit" id="submitOrder">Submit payment</button>
        </div>
        <p id="checkoutError" class="error"></p>
      </div></div>
    </div>`;
}

function renderOrders() {
  const box = $("orderBox");
  if (!orders.length) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `<h3 class="sec">Your payment requests</h3>` + orders.map((o) => {
    const ok = o.status === "approved";
    return `<div class="order-row">
      <span><b>${esc(o.planName)}</b> · ${money(o.amount)}</span>
      <span class="muted">Ref: ${esc(o.reference)}</span>
      <span class="badge ${ok ? "ok" : "warn"}">${ok ? "Activated" : "Pending verification"}</span>
    </div>`;
  }).join("");
}

$("planScreen").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn || !PAYMENTS_ENABLED) return;            // payments are switched off
  const act = btn.dataset.act;
  if (act === "add") { cart = btn.dataset.plan; checkoutOpen = false; renderCart(); $("cartBox").scrollIntoView({ behavior: "smooth", block: "center" }); }
  if (act === "remove") { cart = null; checkoutOpen = false; renderCart(); }
  if (act === "checkout") { checkoutOpen = true; renderCart(); $("checkoutBox").scrollIntoView({ behavior: "smooth", block: "start" }); }
  if (act === "backcart") { checkoutOpen = false; renderCart(); }
  if (act === "copy") {
    try { await navigator.clipboard.writeText(PAYMENT.upiId); toast("UPI ID copied"); }
    catch (_) { toast("Copy not available — please type the UPI ID."); }
  }
  if (act === "submit") submitOrder();
});

async function submitOrder() {
  const plan = PLANS.find((p) => p.id === cart);
  if (!plan) return;
  const reference = ($("payRef").value || "").trim();
  const phone = ($("payPhone").value || "").replace(/\D/g, "");
  const err = $("checkoutError");
  err.textContent = "";
  if (reference.length < 6) { err.textContent = "Please enter the UPI transaction ID / UTR number."; return; }
  if (phone.length < 10) { err.textContent = "Please enter a valid mobile number."; return; }
  const btn = $("submitOrder");
  btn.disabled = true; btn.textContent = "Submitting…";
  try {
    await withTimeout(addDoc(collection(db, "orders"), {
      uid: currentUser.uid, email: currentUser.email || "", name: advocate.name,
      planId: plan.id, planName: plan.name, amount: plan.price, days: plan.days,
      reference, phone, status: "pending", createdAt: serverTimestamp()
    }), 20000, "Request timed out. Check your internet and try again.");
    cart = null; checkoutOpen = false;
    renderCart();
    toast("✔ Payment submitted. We will activate your plan after verification.", 6000);
    $("orderBox").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) {
    err.textContent = "Could not submit: " + (e.message || e);
    btn.disabled = false; btn.textContent = "Submit payment";
  }
}

/* =====================================================================
   case list rendering
   ===================================================================== */
function dayLabel(iso, today) {
  const n = daysBetween(today, iso);
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  if (n > 1) return `In ${n} days`;
  return `${-n} day${n === -1 ? "" : "s"} ago`;
}

function upItem(c, today, cls = "") {
  const [, m, d] = c.nextHearing.split("-");
  const mon = new Date(c.nextHearing + "T00:00:00").toLocaleDateString("en-IN", { month: "short" });
  return `<div class="up-item" data-detail="${esc(c.id)}" role="button" tabindex="0" title="Open case details">
    <div class="up-date ${cls}"><b>${esc(d)}</b><span>${esc(mon)}</span></div>
    <div>
      <div class="up-title">${esc(c.appellant)} vs ${esc(c.respondent)}</div>
      <div class="up-sub">${esc(c.caseNumber)} · ${esc(dayLabel(c.nextHearing, today))}</div>
    </div>
  </div>`;
}

/* ---------- court filter (drop-down built from the user's own cases) ---------- */
const courtKey = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
function refreshCourtOptions() {
  const sel = $("courtFilter");
  const map = new Map();                       // key -> { label, n }
  cases.forEach((c) => {
    const label = String(c.courtName || "").replace(/\s+/g, " ").trim();
    if (!label) return;
    const k = courtKey(label);
    if (!map.has(k)) map.set(k, { label, n: 0 });
    map.get(k).n++;
  });
  const list = [...map.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label));
  const cur = sel.value;
  sel.innerHTML = `<option value="all">All courts (${cases.length})</option>` +
    list.map(([k, v]) => `<option value="${esc(k)}" data-label="${esc(v.label)}">${esc(v.label)} (${v.n})</option>`).join("");
  sel.value = map.has(cur) ? cur : "all";
  // court names used before are suggested in the case form, so the same court is always spelled the same way
  $("courtNames").innerHTML = list.map(([, v]) => `<option value="${esc(v.label)}"></option>`).join("");
}

let lastFiltered = [];                          // cases currently shown in the dashboard list

function render() {
  refreshCourtOptions();
  const term = $("searchInput").value.trim().toLowerCase();
  const status = $("statusFilter").value;
  const catFilter = $("categoryFilter").value;
  const courtSel = $("courtFilter").value;
  const hDate = $("hearingFilter").value;
  const anyFilter = !!(term || status !== "all" || catFilter !== "all" || courtSel !== "all" || hDate);
  const today = todayISO();
  const weekEnd = addDaysISO(today, 7);
  const pending = cases.filter((c) => c.status !== "Disposed");

  $("statTotal").textContent = cases.length;
  $("statPending").textContent = pending.length;
  $("statDisposed").textContent = cases.length - pending.length;
  $("statWeek").textContent = pending.filter((c) => c.nextHearing >= today && c.nextHearing <= weekEnd).length;

  // side panels
  const upcoming = pending.filter((c) => c.nextHearing && c.nextHearing >= today)
    .sort((a, b) => a.nextHearing.localeCompare(b.nextHearing)).slice(0, 8);
  $("upcomingList").innerHTML = upcoming.length
    ? upcoming.map((c) => upItem(c, today, c.nextHearing === today ? "today" : "")).join("")
    : `<div class="up-empty">No upcoming hearings.</div>`;
  const overdue = pending.filter((c) => c.nextHearing && c.nextHearing < today)
    .sort((a, b) => b.nextHearing.localeCompare(a.nextHearing)).slice(0, 6);
  $("overduePanel").classList.toggle("hidden", !overdue.length);
  $("overdueList").innerHTML = overdue.map((c) => upItem(c, today, "late")).join("");

  // main list
  const filtered = cases.filter((c) => {
    if (status !== "all" && (c.status || "Pending") !== status) return false;
    if (catFilter !== "all" && catOf(c) !== catFilter) return false;
    if (courtSel !== "all" && courtKey(c.courtName) !== courtSel) return false;
    if (hDate && !(c.status !== "Disposed" && c.nextHearing === hDate)) return false;   // pending cases whose next hearing is that day
    if (!term) return true;
    const hay = [c.caseNumber, c.appellant, c.respondent, c.clientName, c.section, c.caseType, c.courtName,
      c.division, c.district, c.tehsil, c.village, c.khasra, c.notes, c.clientPhone,
      catOf(c), c.disposalNature, c.disposalNote].join(" ").toLowerCase();
    return hay.includes(term);
  });

  // result summary + clear button + empty-state text
  const bits = [];
  if (courtSel !== "all") bits.push(`Court: ${$("courtFilter").selectedOptions[0].dataset.label}`);
  if (hDate) bits.push(`Hearing date: ${fmtDate(hDate)}`);
  $("filterSummary").textContent = cases.length
    ? `Showing ${filtered.length} of ${cases.length} case${cases.length === 1 ? "" : "s"}${bits.length ? " · " + bits.join(" · ") : ""}`
    : "";
  $("clearFilters").classList.toggle("hidden", !anyFilter);
  $("filterToggle").classList.toggle("on", courtSel !== "all" || !!hDate);   // dot on the mobile "filters" button when court/date is applied
  $("emptyMsg").querySelector("h3").textContent = anyFilter ? "No cases match these filters" : "No cases found";
  $("emptyMsg").querySelector("p").textContent = anyFilter ? "Try another court or date, or press “Clear filters”." : "Click “New case” to add your first case.";
  $("emptyMsg").classList.toggle("hidden", filtered.length > 0);
  lastFiltered = filtered;                       // the list on screen = what "Print / Excel" exports
  $("caseList").innerHTML = filtered.map((c) => {
    const disposed = c.status === "Disposed";
    const isToday = !disposed && c.nextHearing === today;
    const late = !disposed && c.nextHearing && c.nextHearing < today;
    const docs = (c.documents || []).map((d) => d.url
      ? `<a class="doc-chip ${d.kind === "order" ? "order" : ""}" href="${esc(safeHref(d.url))}" target="_blank" rel="noopener noreferrer">${d.kind === "order" ? "📜 Order: " : "📎 "}${esc(d.name)}</a>`
      : `<button class="doc-chip ${d.kind === "order" ? "order" : ""}" type="button" data-open="${esc(c.id)}" data-file="${esc(d.id)}">${d.kind === "order" ? "📜 Order: " : "📎 "}${esc(d.name)}</button>`).join("");
    let badge;
    if (disposed) badge = `<span class="badge ok">Disposed ${esc(fmtDate(c.disposalDate))}</span>`;
    else if (isToday) badge = `<span class="badge warn">Hearing TODAY</span>`;
    else if (late) badge = `<span class="badge late">Date passed · ${esc(fmtDate(c.nextHearing))}</span>`;
    else if (c.nextHearing) badge = `<span class="badge">Next: ${esc(fmtDate(c.nextHearing))}</span>`;
    else badge = `<span class="badge">No hearing date</span>`;
    return `
    <article class="case-card ${disposed ? "disposed" : ""} ${isToday ? "today" : ""} ${late ? "late" : ""}" data-detail="${esc(c.id)}" title="Click to open case details">
      <div class="case-head"><span class="case-no">${esc(c.caseNumber)} <span class="cat-badge cat-${esc(catOf(c))}">${esc(CATEGORY_LABEL[catOf(c)] || catOf(c))}</span></span>${badge}</div>
      <div class="parties"><b>${esc(c.appellant)}</b><span class="vs">vs</span><b>${esc(c.respondent)}</b></div>
      <div class="meta">
        <span><b>Type:</b> ${esc(c.caseType)}</span>
        <span><b>Section:</b> ${esc(c.section)}</span>
        <span><b>Court:</b> ${esc(c.courtName)}</span>
        ${c.clientName ? `<span><b>Client:</b> ${esc(c.clientName)}</span>` : ""}
        <span><b>Location:</b> ${esc([c.village, c.tehsil, c.district, c.division].filter(Boolean).join(", ") || "—")}</span>
        ${c.khasra ? `<span><b>Khasra:</b> ${esc(c.khasra)}</span>` : ""}
      </div>
      ${disposed && (c.disposalNature || c.disposalNote) ? `<p class="disp-line">✔ <b>Disposal:</b> ${esc(c.disposalNature || "Disposed")}${c.disposalNote ? ` — ${esc(c.disposalNote)}` : ""}</p>` : ""}
      ${c.notes ? `<p class="muted" style="margin:8px 0 0">${esc(c.notes)}</p>` : ""}
      ${(c.hearingHistory || []).length ? `<p class="muted small" style="margin:6px 0 0"><b>Previous dates:</b> ${
        c.hearingHistory.slice(-5).map((h) => esc(fmtDate(h.date)) + (h.note ? ` (${esc(h.note)})` : "")).join(" · ")}</p>` : ""}
      ${miniRow(c)}
      <div class="case-actions">
        <button class="btn sm primary" data-detail="${esc(c.id)}" type="button">👁 View details</button>
        ${disposed ? "" : `<button class="btn sm gold" data-next="${esc(c.id)}" type="button">📅 Next date</button>`}
        ${disposed
          ? `<button class="btn sm" data-reopen="${esc(c.id)}" type="button">↩ Reopen</button>`
          : `<button class="btn sm ok" data-dispose="${esc(c.id)}" type="button">✔ Dispose</button>`}
        <button class="btn sm" data-edit="${esc(c.id)}" type="button">✏️ Edit</button>
        <button class="btn sm danger" data-del="${esc(c.id)}" type="button">🗑 Delete</button>
        ${docs}
      </div>
    </article>`;
  }).join("");
  renderBanner(pending, today);
  refreshViews();
}

$("filterToggle").addEventListener("click", () => {           // mobile only: show / hide the court-date-print box
  const box = $("filtersBox"), open = box.classList.toggle("open");
  $("filterToggle").setAttribute("aria-expanded", String(open));
});
$("searchInput").addEventListener("input", render);
$("statusFilter").addEventListener("change", render);
$("categoryFilter").addEventListener("change", render);
$("courtFilter").addEventListener("change", render);
$("hearingFilter").addEventListener("input", render);
$("hearingFilter").addEventListener("change", render);
$("hfToday").onclick = () => { $("hearingFilter").value = todayISO(); render(); };
$("hfTomorrow").onclick = () => { $("hearingFilter").value = addDaysISO(todayISO(), 1); render(); };
$("clearFilters").onclick = () => {
  $("searchInput").value = ""; $("statusFilter").value = "all"; $("categoryFilter").value = "all";
  $("courtFilter").value = "all"; $("hearingFilter").value = "";
  render();
};

function onListClick(e) {
  const edit = e.target.closest("[data-edit]");
  const del = e.target.closest("[data-del]");
  const open = e.target.closest("[data-open]");
  const nxt = e.target.closest("[data-next]");
  const sh = e.target.closest("[data-share]");
  if (sh) { const c = cases.find((x) => x.id === sh.dataset.share); if (c) openWhatsApp(phoneDigits(c.clientPhone), caseShareText(c)); return; }
  const dsp = e.target.closest("[data-dispose]");
  const reo = e.target.closest("[data-reopen]");
  if (dsp) { openDisposeModal(cases.find((c) => c.id === dsp.dataset.dispose)); return; }
  if (reo) { reopenCase(cases.find((c) => c.id === reo.dataset.reopen)); return; }
  if (open) { openPreview(open.dataset.open, open.dataset.file); return; }
  if (nxt) { openDateModal(cases.find((c) => c.id === nxt.dataset.next)); return; }
  if (edit) { openCaseModal(cases.find((c) => c.id === edit.dataset.edit)); return; }
  if (del) { deleteCase(cases.find((c) => c.id === del.dataset.del)); return; }
  // click on the case itself (card / upcoming item / calendar entry) → open its details
  const dv = e.target.closest("[data-detail]");
  if (dv) {
    const inner = e.target.closest("a, button");
    if (!inner || inner === dv) openView(dv.dataset.detail);
  }
}
function onListKey(e) {                          // Enter / Space on a focused upcoming-hearing item
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.("[data-detail][tabindex]")) {
    e.preventDefault();
    openView(e.target.dataset.detail);
  }
}
$("caseList").addEventListener("click", onListClick);
$("upcomingList").addEventListener("click", onListClick);
$("overdueList").addEventListener("click", onListClick);
$("upcomingList").addEventListener("keydown", onListKey);
$("overdueList").addEventListener("keydown", onListKey);

/* =====================================================================
   case details – opens when a case is clicked anywhere on the dashboard
   ===================================================================== */
let viewId = null;
const vrow = (label, html) => `<div class="vd-row"><span>${esc(label)}</span><b>${html || "—"}</b></div>`;
const vtxt = (label, v) => vrow(label, v ? esc(v) : "");
const tsDate = (t) => { try { const d = t && t.toDate ? t.toDate() : (t instanceof Date ? t : null); return d ? fmtDateObj(d) : "—"; } catch (_) { return "—"; } };

function renderView() {
  const c = cases.find((x) => x.id === viewId);
  if (!c) { closeViewModal(); return; }
  const today = todayISO();
  const disposed = c.status === "Disposed";
  const late = !disposed && c.nextHearing && c.nextHearing < today;
  const cat = catOf(c);

  $("viewTitle").innerHTML = `${esc(c.caseNumber)} <span class="cat-badge cat-${esc(cat)}">${esc(CATEGORY_LABEL[cat] || cat)}</span>`;

  let statusBadge;
  if (disposed) statusBadge = `<span class="badge ok">Disposed${c.disposalDate ? " · " + esc(fmtDate(c.disposalDate)) : ""}</span>`;
  else if (c.nextHearing === today) statusBadge = `<span class="badge warn">Hearing TODAY</span>`;
  else if (late) statusBadge = `<span class="badge late">Date passed · ${esc(fmtDate(c.nextHearing))}</span>`;
  else if (c.nextHearing) statusBadge = `<span class="badge">Next hearing · ${esc(fmtDate(c.nextHearing))} (${esc(dayLabel(c.nextHearing, today))})</span>`;
  else statusBadge = `<span class="badge">No hearing date</span>`;

  const ph = phoneDigits(c.clientPhone);
  const phoneHtml = c.clientPhone ? (ph ? `<a href="tel:+${esc(ph)}">${esc(c.clientPhone)}</a>` : esc(c.clientPhone)) : "";
  const total = Number(c.totalFee) || 0;
  const docs = (c.documents || []).map((d) => d.url
    ? `<a class="doc-chip ${d.kind === "order" ? "order" : ""}" href="${esc(safeHref(d.url))}" target="_blank" rel="noopener noreferrer">${d.kind === "order" ? "📜 Order: " : "📎 "}${esc(d.name)}</a>`
    : `<button class="doc-chip ${d.kind === "order" ? "order" : ""}" type="button" data-open="${esc(c.id)}" data-file="${esc(d.id)}">${d.kind === "order" ? "📜 Order: " : "📎 "}${esc(d.name)}</button>`).join("");
  const hist = [...(c.hearingHistory || [])].sort((a, b) => String(b.date).localeCompare(String(a.date)));

  $("viewBody").innerHTML = `
    <div class="vd-status">${statusBadge}</div>

    <div class="vd-sec"><h4>Parties</h4><div class="vd-grid">
      ${vtxt("Appellant / Petitioner", c.appellant)}
      ${vtxt("Respondent / Opposite party", c.respondent)}
      ${vtxt("Client", c.clientName)}
      ${vrow("Client mobile", phoneHtml)}
    </div></div>

    <div class="vd-sec"><h4>Case details</h4><div class="vd-grid">
      ${vtxt("Case type", c.caseType)}
      ${vtxt("Legal section", c.section)}
      ${vtxt("Court", c.courtName)}
      ${vtxt("Category", CATEGORY_LABEL[cat] || cat)}
    </div></div>

    <div class="vd-sec"><h4>Location</h4><div class="vd-grid">
      ${vtxt("Division", c.division)}
      ${vtxt("District", c.district)}
      ${vtxt("Tehsil", c.tehsil)}
      ${vtxt("Village", c.village)}
      ${vtxt("Khasra number", c.khasra)}
    </div></div>

    <div class="vd-sec"><h4>Hearing &amp; status</h4><div class="vd-grid">
      ${vtxt("Status", disposed ? "Disposed" : "Pending")}
      ${disposed ? vtxt("Disposal date", c.disposalDate ? fmtDate(c.disposalDate) : "") : vtxt("Next hearing date", c.nextHearing ? `${fmtDate(c.nextHearing)} (${dayLabel(c.nextHearing, today)})` : "")}
      ${disposed ? vtxt("Disposal result", c.disposalNature) : ""}
      ${disposed ? vtxt("Disposal remarks", c.disposalNote) : ""}
    </div></div>

    ${c.notes ? `<div class="vd-sec"><h4>Notes / purpose of hearing</h4><p class="vd-notes">${esc(c.notes)}</p></div>` : ""}

    ${total > 0 ? `<div class="vd-sec"><h4>Fees</h4><div class="vd-grid">
      ${vtxt("Total fee", money(total))}
      ${vtxt("Received", money(Number(c.feeReceived) || 0))}
      ${vtxt("Balance", money(feeBalance(c)))}
    </div></div>` : ""}

    ${hist.length ? `<div class="vd-sec"><h4>Previous hearing dates (${hist.length})</h4>
      <ul class="vd-hist">${hist.map((h) => `<li><b>${esc(fmtDate(h.date))}</b>${h.note ? ` — ${esc(h.note)}` : ""}</li>`).join("")}</ul></div>` : ""}

    <div class="vd-sec"><h4>Documents (${(c.documents || []).length})</h4>
      ${docs ? `<div class="chip-row">${docs}</div>` : `<p class="muted small">No documents attached.</p>`}</div>

    <p class="muted small vd-meta">Added on ${esc(tsDate(c.createdAt))} · Last updated ${esc(tsDate(c.updatedAt))}</p>`;

  $("viewActions").innerHTML = `
    ${disposed ? "" : `<button class="btn gold" type="button" data-next="${esc(c.id)}">📅 Next date</button>`}
    ${disposed
      ? `<button class="btn" type="button" data-reopen="${esc(c.id)}">↩ Reopen</button>`
      : `<button class="btn ok" type="button" data-dispose="${esc(c.id)}">✔ Dispose</button>`}
    <button class="btn" type="button" data-edit="${esc(c.id)}">✏️ Edit</button>
    <button class="btn" type="button" data-share="${esc(c.id)}">${ph ? "💬 WhatsApp client" : "📤 Share"}</button>
    <button class="btn primary" type="button" id="viewClose">Close</button>`;
}
function openView(id) {
  if (!cases.some((c) => c.id === id)) return;
  viewId = id;
  renderView();
  $("viewModal").classList.remove("hidden");
  $("viewModal").scrollTop = 0;
}
function closeViewModal() { $("viewModal").classList.add("hidden"); viewId = null; }
$("closeViewModal").onclick = closeViewModal;
$("viewBody").addEventListener("click", onListClick);          // document chips open the preview
$("viewActions").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "viewClose") { closeViewModal(); return; }
  if (b.dataset.edit) closeViewModal();                         // the edit form replaces the details window
  onListClick(e);
});

/* =====================================================================
   documents (stored inside Firestore as small chunks – no Storage needed)
   ===================================================================== */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error || new Error("Could not read the file."));
    r.readAsDataURL(file);
  });
}

/* ---------- upload rules ----------
   • PDF: at most PDF_KB_PER_PAGE KB for every page  (size ≤ pages × 100 KB)
   • any file: at most 5 MB                                                   */
const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(2) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const isPdf = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const pgs = (n) => `${n} page${n === 1 ? "" : "s"}`;

async function countPdfPages(file) {
  try {
    const lib = await ensurePdfJs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const n = pdf.numPages;
    try { pdf.destroy(); } catch (_) { /* ignore */ }
    if (n > 0) return n;
  } catch (e) { console.warn("pdf.js page count failed, using fallback", e); }
  try {                                   // fallback: count the page objects in the raw file
    const txt = new TextDecoder("latin1").decode(new Uint8Array(await file.arrayBuffer()));
    const m = txt.match(/\/Type\s*\/Page(?![A-Za-z])/g);
    return m ? m.length : 0;
  } catch (_) { return 0; }
}

async function checkUploadFile(file) {
  if (file.size > MAX_FILE) {
    return { file, ok: false, msg: `"${file.name}" is ${fmtSize(file.size)} — larger than the 5 MB limit.` };
  }
  if (!isPdf(file)) return { file, ok: true, msg: `${file.name} — ${fmtSize(file.size)}` };

  const perPage = PDF_KB_PER_PAGE * 1024;
  const pages = await countPdfPages(file);
  if (!pages) {
    if (file.size <= perPage) return { file, ok: true, msg: `${file.name} — ${fmtSize(file.size)}` };
    return { file, ok: false, msg: `The page count of "${file.name}" (${fmtSize(file.size)}) could not be read, so only PDFs up to ${PDF_KB_PER_PAGE} KB are accepted. Please compress the PDF and try again.` };
  }
  const maxBytes = pages * perPage;
  const kbPerPage = Math.ceil(file.size / pages / 1024);
  if (file.size > maxBytes) {
    return { file, ok: false, msg: `"${file.name}" has ${pgs(pages)} and is ${fmtSize(file.size)} (about ${kbPerPage} KB per page). The limit is ${PDF_KB_PER_PAGE} KB per page — maximum ${fmtSize(maxBytes)} for ${pgs(pages)}. Please compress the PDF (scan at a lower quality or use "Reduce file size") and upload again.` };
  }
  return { file, ok: true, msg: `${file.name} — ${pgs(pages)}, ${fmtSize(file.size)} (${kbPerPage} KB per page)` };
}

// online tool the user can open to make a PDF smaller (change in js/config.js → COMPRESS_PDF_URL)
const COMPRESS_PDF_URL = typeof CFG.COMPRESS_PDF_URL === "string" && /^https:\/\//i.test(CFG.COMPRESS_PDF_URL)
  ? CFG.COMPRESS_PDF_URL : "https://bigpdf.11zon.com/en/compress-pdf/compress-pdf-to-200kb.php";
const compressLink = (cls = "") =>
  `<a class="compress-link ${cls}" href="${esc(COMPRESS_PDF_URL)}" target="_blank" rel="noopener noreferrer">🗜 Compress PDF online — open tool (नई टैब में खुलेगा)</a>`;

function renderFileMsg(msgEl, results) {
  const anyBad = results.some((r) => !r.ok);
  msgEl.innerHTML = results.map((r) => `<div class="${r.ok ? "good" : "bad"}">${r.ok ? "✔" : "⛔"} ${esc(r.msg)}</div>`).join("") +
    (anyBad
      ? `<div class="bad"><b>Files that are too big were removed. Please choose a smaller PDF.</b><div class="compress-help">Need to reduce the size? Compress your PDF online, then upload the smaller file here again.<br/>${compressLink("btn-like")}</div></div>`
      : "");
}

// checks files the moment they are chosen, shows the message under the upload box and drops the rejected files
function attachFileCheck(input, msgEl) {
  let seq = 0;
  input.addEventListener("change", async () => {
    const my = ++seq;
    const files = [...input.files];
    msgEl.innerHTML = "";
    if (!files.length) return;
    msgEl.innerHTML = `<div class="muted">Checking files…</div>`;
    const results = await Promise.all(files.map(checkUploadFile));
    if (my !== seq) return;
    if (results.some((r) => !r.ok)) {
      try {
        const dt = new DataTransfer();
        results.filter((r) => r.ok).forEach((r) => dt.items.add(r.file));
        input.files = dt.files;
      } catch (_) { input.value = ""; }
    }
    renderFileMsg(msgEl, results);
  });
}

// last check right before saving; returns "" when everything is fine
async function checkFilesBeforeSave(files, msgEl) {
  if (!files.length) return "";
  const results = await Promise.all(files.map(checkUploadFile));
  if (results.every((r) => r.ok)) return "";
  renderFileMsg(msgEl, results);
  return results.find((r) => !r.ok).msg;
}

async function saveFile(caseId, file, onProgress) {
  const b64 = await fileToBase64(file);
  const fileId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const n = Math.max(1, Math.ceil(b64.length / CHUNK));
  for (let i = 0; i < n; i++) {
    await withTimeout(
      setDoc(doc(db, "cases", caseId, "chunks", `${fileId}_${i}`), {
        fileId, index: i, data: b64.slice(i * CHUNK, (i + 1) * CHUNK)
      }),
      30000, "Upload timed out. Check your internet connection and the Firestore rules."
    );
    onProgress((i + 1) / n);
  }
  return { id: fileId, name: file.name, size: file.size, type: file.type || "application/octet-stream", chunks: n };
}

async function removeFileChunks(caseId, d) {
  if (!d.chunks) return;
  await Promise.all(Array.from({ length: d.chunks }, (_, i) =>
    deleteDoc(doc(db, "cases", caseId, "chunks", `${d.id}_${i}`)).catch(() => {})));
}

const blobCache = new Map();
async function loadDocBlob(caseId, d) {
  const key = caseId + "_" + d.id;
  if (blobCache.has(key)) return blobCache.get(key);
  const snaps = await withTimeout(
    Promise.all(Array.from({ length: d.chunks }, (_, i) => getDoc(doc(db, "cases", caseId, "chunks", `${d.id}_${i}`)))),
    40000, "Timed out while loading the document."
  );
  const b64 = snaps.map((s) => s.data().data).join("");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: d.type || "application/octet-stream" });
  if (blobCache.size > 4) blobCache.delete(blobCache.keys().next().value);
  blobCache.set(key, blob);
  return blob;
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
async function ensurePdfJs() {
  if (window.pdfjsLib) return window.pdfjsLib;
  await new Promise((resolve, reject) => {
    const sc = document.createElement("script");
    sc.src = PDFJS + "pdf.min.js";
    sc.onload = resolve;
    sc.onerror = () => reject(new Error("PDF viewer could not be loaded"));
    document.head.appendChild(sc);
  });
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.min.js";
  return window.pdfjsLib;
}

async function renderPdfPages(container, blob, token) {
  const lib = await ensurePdfJs();
  const pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const maxPages = Math.min(pdf.numPages, 40);
  const width = Math.max(240, container.clientWidth - 6);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  container.innerHTML = "";
  for (let n = 1; n <= maxPages; n++) {
    if (container._tok !== token) return;
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: (width / base.width) * dpr });
    const canvas = document.createElement("canvas");
    canvas.className = "pv-page";
    canvas.width = vp.width; canvas.height = vp.height;
    canvas.style.width = width + "px";
    canvas.style.height = vp.height / dpr + "px";
    container.appendChild(canvas);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  }
  if (pdf.numPages > maxPages) {
    const note = document.createElement("p");
    note.className = "muted center";
    note.textContent = `Showing first ${maxPages} of ${pdf.numPages} pages. Download to see all.`;
    container.appendChild(note);
  }
}

// Draws a preview of document `d` of case `caseId` into `container`
async function renderPreview(container, caseId, d) {
  const token = Symbol();
  container._tok = token;
  container.innerHTML = `<div class="pv-loading"><span class="spin"></span> Loading preview…</div>`;
  try {
    const blob = await loadDocBlob(caseId, d);
    if (container._tok !== token) return blob;
    const type = (d.type || "").toLowerCase();
    const name = (d.name || "").toLowerCase();
    if (type.startsWith("image/")) {
      container.innerHTML = "";
      const img = document.createElement("img");
      img.className = "pv-img";
      img.alt = d.name;
      img.src = URL.createObjectURL(blob);
      container.appendChild(img);
    } else if (type === "application/pdf" || name.endsWith(".pdf")) {
      try {
        await renderPdfPages(container, blob, token);
      } catch (pdfErr) {
        console.warn("pdf.js failed, falling back to the browser viewer", pdfErr);
        container.innerHTML = "";
        const fr = document.createElement("iframe");
        fr.className = "pv-frame";
        fr.src = URL.createObjectURL(blob);
        container.appendChild(fr);
      }
    } else if (type.startsWith("text/") || name.endsWith(".txt")) {
      container.innerHTML = "";
      const pre = document.createElement("pre");
      pre.className = "pv-text";
      pre.textContent = (await blob.text()).slice(0, 30000);
      container.appendChild(pre);
    } else {
      container.innerHTML = `<div class="pv-loading">Preview is not available for this file type.<br/>Use <b>Download</b> to open it.</div>`;
    }
    return blob;
  } catch (err) {
    console.error(err);
    if (container._tok === token) container.innerHTML = `<p class="error">Could not load the preview: ${esc(err.message || err)}</p>`;
  }
}

let previewCurrent = null;
async function openPreview(caseId, fileId) {
  const c = cases.find((x) => x.id === caseId);
  const d = (c?.documents || []).find((x) => x.id === fileId);
  if (!d) return;
  previewCurrent = { caseId, d };
  $("previewTitle").textContent = d.name;
  $("previewModal").classList.remove("hidden");
  await renderPreview($("previewBody"), caseId, d);
}
$("closePreview").onclick = () => { $("previewModal").classList.add("hidden"); $("previewBody").innerHTML = ""; previewCurrent = null; };
$("previewDownload").onclick = async () => {
  if (!previewCurrent) return;
  try { triggerDownload(await loadDocBlob(previewCurrent.caseId, previewCurrent.d), previewCurrent.d.name); }
  catch (err) { toast("Could not download: " + (err.message || err), 5000); }
};

/* =====================================================================
   case modal
   ===================================================================== */
const form = $("caseForm");
const FIELDS = ["category", "clientName", "appellant", "respondent", "caseType", "section", "courtName", "division",
  "district", "tehsil", "village", "khasra", "nextHearing", "status", "disposalDate", "disposalNature", "notes",
  "clientPhone", "totalFee", "feeReceived"];

function toggleDisposal() {
  const on = form.status.value === "Disposed";
  $("disposalWrap").classList.toggle("hidden", !on);
  $("natureWrap").classList.toggle("hidden", !on);
  if (on && !form.disposalDate.value) form.disposalDate.value = todayISO();
}
form.status.addEventListener("change", toggleDisposal);

// case-type suggestions follow the selected category
function fillOptions(listId, items) {
  $(listId).innerHTML = items.map((t) => `<option value="${esc(t)}"></option>`).join("");
}
function applyCategory(clearType) {
  const cat = form.category.value || "Revenue";
  fillOptions("caseTypes", CASE_TYPES[cat] || []);
  form.section.placeholder = SECTION_HINT[cat] || "";
  if (clearType) {
    const v = form.caseType.value.trim();
    const isListed = Object.values(CASE_TYPES).some((arr) => arr.includes(v));
    if (isListed && !(CASE_TYPES[cat] || []).includes(v)) form.caseType.value = "";
  }
}
form.category.addEventListener("change", () => applyCategory(true));
fillOptions("disposalNatures", DISPOSAL_NATURES);

function openCaseModal(c = null) {
  editing = c;
  form.reset();
  $("caseError").textContent = "";
  $("fileInput").value = "";
  $("fileMsg").innerHTML = "";
  $("uploadProgress").classList.add("hidden");
  $("uploadBar").style.width = "0";
  $("uploadLabel").textContent = "";
  $("caseModalTitle").textContent = c ? "Edit case" : "New case";
  $("caseNoPreview").textContent = c ? c.caseNumber : "Will be generated automatically on save";
  $("manualNoWrap").classList.toggle("hidden", !!c);      // the number of a saved case cannot be changed
  keptDocs = c ? [...(c.documents || [])] : [];
  if (c) {
    FIELDS.forEach((f) => { if (form[f]) form[f].value = c[f] ?? ""; });
    form.category.value = catOf(c);
  } else {
    form.status.value = "Pending";
    form.category.value = $("categoryFilter").value !== "all" ? $("categoryFilter").value : "Criminal";
    if ($("courtFilter").value !== "all") form.courtName.value = $("courtFilter").selectedOptions[0].dataset.label || "";   // court already chosen in the filter
  }
  applyCategory(false);
  toggleDisposal();
  renderExistingDocs();
  $("caseModal").classList.remove("hidden");
  formSnap = formSnapshot();
}
function closeCaseModal() { $("caseModal").classList.add("hidden"); editing = null; }

// warn before throwing away typed-in data (Cancel, ✕ or Esc)
let formSnap = "";
function formSnapshot() {
  return JSON.stringify([FIELDS.map((f) => (form[f] ? form[f].value : "")), form.manualCaseNo.value,
    $("fileInput").files.length, keptDocs.length]);
}
function requestCloseCaseModal() {
  if ($("saveCase").disabled) return;                       // a save is in progress
  if (formSnapshot() !== formSnap && !confirm("You have unsaved changes. Close without saving?")) return;
  closeCaseModal();
}

function renderExistingDocs() {
  $("existingDocs").innerHTML = keptDocs.map((d, i) => `
    <div class="doc-row">
      <span>📎 ${esc(d.name)}</span>
      <button class="btn sm danger" type="button" data-rm="${i}">Remove</button>
    </div>`).join("");
}
$("existingDocs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-rm]");
  if (!b) return;
  keptDocs.splice(Number(b.dataset.rm), 1);
  renderExistingDocs();
});

$("addBtn").onclick = () => openCaseModal(null);
$("fabAdd").onclick = () => openCaseModal(null);
$("closeCaseModal").onclick = requestCloseCaseModal;
$("cancelCase").onclick = requestCloseCaseModal;

async function createCaseWithNumber(uid, data, manualNumber = "") {
  const year = new Date().getFullYear();
  const counterRef = doc(db, "counters", uid);
  const caseRef = doc(collection(db, "cases"));
  if (manualNumber) {                       // user typed the case number: use it, auto counter stays untouched
    await setDoc(caseRef, {
      ...data, advocateId: uid, caseNumber: manualNumber, manualNumber: true,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp()
    });
    return { id: caseRef.id, caseNumber: manualNumber };
  }
  const caseNumber = await runTransaction(db, async (tx) => {
    const snap = await tx.get(counterRef);
    const last = snap.exists() ? (snap.data()[`y${year}`] || 0) : 0;
    const next = last + 1;
    const number = `CD/${year}/${String(next).padStart(4, "0")}`;
    tx.set(counterRef, { [`y${year}`]: next }, { merge: true });
    tx.set(caseRef, {
      ...data, advocateId: uid, caseNumber: number,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp()
    });
    return number;
  });
  return { id: caseRef.id, caseNumber };
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  $("caseError").textContent = "";
  const files = [...$("fileInput").files];
  const fileProblem = await checkFilesBeforeSave(files, $("fileMsg"));
  if (fileProblem) { $("caseError").textContent = fileProblem; return; }

  const data = {};
  FIELDS.forEach((f) => { data[f] = (form[f].value || "").trim(); });
  data.totalFee = Math.max(0, Number(data.totalFee) || 0);
  data.feeReceived = Math.max(0, Number(data.feeReceived) || 0);
  if (data.status !== "Disposed") { data.disposalDate = ""; data.disposalNature = ""; data.disposalNote = ""; }
  else if (editing) data.disposalNote = editing.disposalNote || "";
  if (data.status === "Disposed" && !data.disposalDate) {
    $("caseError").textContent = "Please enter the disposal date."; return;
  }

  // optional manual case number (new cases only)
  const normNo = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const manualNo = editing ? "" : String(form.manualCaseNo.value || "").replace(/\s+/g, " ").trim();
  if (manualNo && cases.some((x) => normNo(x.caseNumber) === normNo(manualNo))) {
    $("caseError").textContent = `Case number "${manualNo}" already exists. Please enter a different number or leave it empty for auto number.`;
    form.manualCaseNo.focus();
    return;
  }

  $("saveCase").disabled = true;
  $("saveCase").textContent = "Saving…";
  try {
    const uid = currentUser.uid;
    let caseId, savedNumber = "", removedDocs = [];

    if (editing) {
      caseId = editing.id;
      savedNumber = editing.caseNumber;
      removedDocs = (editing.documents || []).filter((d) => !keptDocs.some((k) => k.id === d.id));
      await withTimeout(updateDoc(doc(db, "cases", caseId), { ...data, documents: keptDocs, updatedAt: serverTimestamp() }),
        20000, "Saving timed out. Check your internet connection.");
    } else {
      const created = await withTimeout(createCaseWithNumber(uid, { ...data, documents: [] }, manualNo),
        20000, "Saving timed out. Check your internet connection and Firestore rules.");
      caseId = created.id;
      savedNumber = created.caseNumber;
    }

    let uploadWarning = "";
    let uploadedItems = [];
    if (files.length) {
      $("uploadProgress").classList.remove("hidden");
      const uploaded = [];
      try {
        for (let i = 0; i < files.length; i++) {
          $("uploadLabel").textContent = `Uploading ${i + 1} of ${files.length}: ${files[i].name}`;
          const item = await saveFile(caseId, files[i], (p) => {
            $("uploadBar").style.width = `${((i + p) / files.length) * 100}%`;
          });
          uploaded.push(item);
        }
      } catch (upErr) {
        console.error(upErr);
        uploadWarning = "Case saved, but a document could not be uploaded: " + (upErr.message || upErr) +
          " You can open the case with Edit and attach it again.";
      }
      if (uploaded.length) {
        uploadedItems = uploaded;
        await updateDoc(doc(db, "cases", caseId), { documents: [...keptDocs, ...uploaded], updatedAt: serverTimestamp() });
      }
    }

    await Promise.all(removedDocs.map((d) => removeFileChunks(caseId, d)));

    const wasEdit = !!editing;
    closeCaseModal();
    showSuccess(wasEdit ? "Case updated successfully" : "Case saved successfully", savedNumber, uploadWarning, caseId, uploadedItems);
  } catch (err) {
    console.error(err);
    $("caseError").textContent = "Save failed: " + (err.message || err);
  } finally {
    $("saveCase").disabled = false;
    $("saveCase").textContent = "Save case";
  }
});

let successDocs = { caseId: "", items: [] };
function showSuccess(title, caseNumber, warning = "", caseId = "", uploaded = []) {
  $("successTitle").textContent = title;
  $("successCaseNo").textContent = caseNumber || "";
  $("successWarn").textContent = warning;
  $("successWarn").classList.toggle("hidden", !warning);
  successDocs = { caseId, items: uploaded };
  const has = uploaded.length > 0;
  $("successBox").classList.toggle("wide", has);
  $("successDocsWrap").classList.toggle("hidden", !has);
  $("successDocList").innerHTML = uploaded.map((d, i) =>
    `<button class="doc-chip" type="button" data-sprev="${i}">👁 ${esc(d.name)}</button>`).join("");
  $("successPreview").innerHTML = "";
  $("successModal").classList.remove("hidden");
  if (has) renderPreview($("successPreview"), caseId, uploaded[0]);   // show the first uploaded document right away
}
$("successDocList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sprev]");
  if (b) renderPreview($("successPreview"), successDocs.caseId, successDocs.items[Number(b.dataset.sprev)]);
});
$("successOk").onclick = () => { $("successModal").classList.add("hidden"); $("successPreview").innerHTML = ""; };
$("successAdd").onclick = () => { $("successModal").classList.add("hidden"); $("successPreview").innerHTML = ""; openCaseModal(null); };

/* ---------- quick "next hearing date" update ---------- */
let dateCase = null;
function openDateModal(c) {
  if (!c) return;
  dateCase = c;
  $("dateCaseInfo").textContent = `${c.caseNumber} · ${c.appellant} vs ${c.respondent}` +
    (c.nextHearing ? ` · Current date: ${fmtDate(c.nextHearing)}` : " · No date set yet");
  $("newHearingDate").value = "";
  $("hearingNote").value = "";
  $("dateError").textContent = "";
  $("dateModal").classList.remove("hidden");
}
const closeDateModal = () => { $("dateModal").classList.add("hidden"); dateCase = null; };
$("closeDateModal").onclick = closeDateModal;
$("cancelDate").onclick = closeDateModal;
$("dateModal").addEventListener("click", (e) => {
  const b = e.target.closest("[data-plus]");
  if (!b || !dateCase) return;
  const base = dateCase.nextHearing || todayISO();
  $("newHearingDate").value = addDaysISO(base, Number(b.dataset.plus));
});
$("saveDate").onclick = async () => {
  if (!dateCase) return;
  const val = $("newHearingDate").value;
  const note = $("hearingNote").value.trim();
  if (!val) { $("dateError").textContent = "Please choose the new hearing date."; return; }
  if (val === dateCase.nextHearing) { $("dateError").textContent = "This is already the current hearing date."; return; }
  $("saveDate").disabled = true;
  try {
    const history = [...(dateCase.hearingHistory || [])];
    if (dateCase.nextHearing) history.push({ date: dateCase.nextHearing, note, on: todayISO() });
    await withTimeout(updateDoc(doc(db, "cases", dateCase.id), {
      nextHearing: val, hearingHistory: history, updatedAt: serverTimestamp()
    }), 20000, "Saving timed out. Check your internet connection.");
    closeDateModal();
    toast(`✔ Next hearing date set: ${fmtDate(val)}`);
  } catch (err) {
    $("dateError").textContent = "Could not save: " + (err.message || err);
  } finally {
    $("saveDate").disabled = false;
  }
};

/* ---------- dispose a case (file disposal) / reopen ---------- */
let disposeCase = null;
function openDisposeModal(c) {
  if (!c) return;
  disposeCase = c;
  $("disposeCaseInfo").textContent = `${c.caseNumber} · ${c.appellant} vs ${c.respondent}`;
  $("disposeDate").value = todayISO();
  $("disposeNature").value = "";
  $("disposeNote").value = "";
  $("disposeFile").value = "";
  $("disposeFileMsg").innerHTML = "";
  $("disposeProgress").classList.add("hidden");
  $("disposeBar").style.width = "0";
  $("disposeUploadLabel").textContent = "";
  $("disposeError").textContent = "";
  $("disposeModal").classList.remove("hidden");
}
const closeDisposeModal = () => { $("disposeModal").classList.add("hidden"); disposeCase = null; };
$("closeDisposeModal").onclick = closeDisposeModal;
$("cancelDispose").onclick = closeDisposeModal;
$("saveDispose").onclick = async () => {
  if (!disposeCase) return;
  const date = $("disposeDate").value;
  if (!date) { $("disposeError").textContent = "Please choose the disposal date."; return; }
  const c = disposeCase;
  const files = [...$("disposeFile").files];            // optional: copy of the order
  const fileProblem = await checkFilesBeforeSave(files, $("disposeFileMsg"));
  if (fileProblem) { $("disposeError").textContent = fileProblem; return; }
  $("disposeError").textContent = "";
  $("saveDispose").disabled = true;
  $("saveDispose").textContent = "Saving…";
  let warning = "";
  try {
    const history = [...(c.hearingHistory || [])];
    if (c.nextHearing && !history.some((h) => h.date === c.nextHearing)) {
      history.push({ date: c.nextHearing, note: "Disposed", on: todayISO() });
    }
    // 1) save the disposal first, so it is never lost even if the upload fails
    await withTimeout(updateDoc(doc(db, "cases", c.id), {
      status: "Disposed", disposalDate: date,
      disposalNature: $("disposeNature").value.trim(),
      disposalNote: $("disposeNote").value.trim(),
      hearingHistory: history, updatedAt: serverTimestamp()
    }), 20000, "Saving timed out. Check your internet connection.");

    // 2) then attach the order file(s), if any were chosen
    if (files.length) {
      $("disposeProgress").classList.remove("hidden");
      const uploaded = [];
      try {
        for (let i = 0; i < files.length; i++) {
          $("disposeUploadLabel").textContent = `Uploading order ${i + 1} of ${files.length}: ${files[i].name}`;
          const item = await saveFile(c.id, files[i], (p) => {
            $("disposeBar").style.width = `${((i + p) / files.length) * 100}%`;
          });
          item.kind = "order";
          uploaded.push(item);
        }
      } catch (upErr) {
        console.error(upErr);
        warning = " The order file could not be uploaded (" + (upErr.message || upErr) + "). Use Edit to attach it again.";
      }
      if (uploaded.length) {
        await updateDoc(doc(db, "cases", c.id), {
          documents: [...(c.documents || []), ...uploaded], updatedAt: serverTimestamp()
        });
      }
    }
    closeDisposeModal();
    const prevHistory = c.hearingHistory || [];
    toast(`✔ Case ${c.caseNumber} marked as disposed (${fmtDate(date)})${warning}`, warning ? 10000 : 10000, {
      label: "↩ Undo (galti se hua?)",
      fn: async () => {
        try {
          await withTimeout(updateDoc(doc(db, "cases", c.id), {
            status: "Pending", disposalDate: "", disposalNature: "", disposalNote: "",
            hearingHistory: prevHistory, updatedAt: serverTimestamp()
          }), 20000, "Saving timed out. Check your internet connection.");
          toast(`↩ Undone — case ${c.caseNumber} is Pending again.`);
        } catch (err) { toast("Could not undo: " + (err.message || err), 5000); }
      }
    });
  } catch (err) {
    $("disposeError").textContent = "Could not save: " + (err.message || err);
  } finally {
    $("saveDispose").disabled = false;
    $("saveDispose").textContent = "✔ Mark as disposed";
  }
};

async function reopenCase(c) {
  if (!c) return;
  if (!confirm(`Reopen case ${c.caseNumber} (${c.appellant} vs ${c.respondent})?\nIt will move back to Pending and the disposal details will be cleared.`)) return;
  try {
    // drop the "Disposed" entry that disposing added, so it does not show as a past hearing of a live case
    const history = (c.hearingHistory || []).filter((h) => !(h.note === "Disposed" && h.date === c.nextHearing));
    await withTimeout(updateDoc(doc(db, "cases", c.id), {
      status: "Pending", disposalDate: "", disposalNature: "", disposalNote: "",
      hearingHistory: history, updatedAt: serverTimestamp()
    }), 20000, "Saving timed out. Check your internet connection.");
    if (!$("viewModal").classList.contains("hidden")) closeViewModal();
    if (!$("disposalModal").classList.contains("hidden")) closeDisposalModal();
    toast("✔ Case reopened (Pending again). Now set the next hearing date.", 5000);
    if (!c.nextHearing || c.nextHearing < todayISO()) openDateModal({ ...c, status: "Pending", hearingHistory: history });
  } catch (err) {
    toast("Could not reopen: " + (err.message || err), 5000);
  }
}

async function deleteCase(c) {
  if (!c) return;
  if (!confirm(`Delete case ${c.caseNumber} (${c.appellant} vs ${c.respondent})?\nIts documents will also be deleted. This cannot be undone.`)) return;
  try {
    await Promise.all((c.documents || []).map((d) => removeFileChunks(c.id, d)));
    await deleteDoc(doc(db, "cases", c.id));
    toast("Case deleted.");
  } catch (err) {
    toast("Delete failed: " + err.message);
  }
}

/* =====================================================================
   hearings report (browser print → "Save as PDF")
   ===================================================================== */
$("reportBtn").onclick = () => {
  $("repFrom").value = todayISO();
  $("repTo").value = addDaysISO(todayISO(), 30);
  $("reportError").textContent = "";
  $("reportModal").classList.remove("hidden");
};
const closeReport = () => $("reportModal").classList.add("hidden");
$("closeReportModal").onclick = closeReport;
$("cancelReport").onclick = closeReport;

$("makePdf").onclick = () => {
  const from = $("repFrom").value, to = $("repTo").value;
  if (!from || !to || from > to) { $("reportError").textContent = "Choose a valid date range."; return; }

  const repCat = $("repCategory").value;
  const list = cases
    .filter((c) => repCat === "all" || catOf(c) === repCat)
    .filter((c) => c.status !== "Disposed" && c.nextHearing && c.nextHearing >= from && c.nextHearing <= to)
    .sort((a, b) => a.nextHearing.localeCompare(b.nextHearing) || a.caseNumber.localeCompare(b.caseNumber));
  if (!list.length) { $("reportError").textContent = "No pending hearings in this date range."; return; }

  const groups = {};
  list.forEach((c) => (groups[c.nextHearing] ||= []).push(c));
  const th = "border:1px solid #b9c4d6;padding:4px;text-align:left";
  const td = "border:1px solid #b9c4d6;padding:4px;vertical-align:top";

  const html = `
    <div style="font-family:'Segoe UI','Noto Sans','Noto Sans Devanagari',Arial,sans-serif;color:#111;width:100%">
      <div style="text-align:center;border-bottom:2px solid #0f2742;padding-bottom:8px;margin-bottom:12px">
        <div style="font-size:20px;font-weight:700;color:#0f2742">Upcoming Hearings Report</div>
        <div style="font-size:12px;margin-top:4px">Advocate: <b>${esc(advocate.name)}</b>${advocate.enrolment ? ` &nbsp;|&nbsp; Enrolment: ${esc(advocate.enrolment)}` : ""}</div>
        <div style="font-size:12px">Period: ${esc(fmtDate(from))} to ${esc(fmtDate(to))} &nbsp;|&nbsp; Total hearings: ${list.length}${repCat !== "all" ? ` &nbsp;|&nbsp; Category: ${esc(repCat)}` : ""}</div>
      </div>
      ${Object.keys(groups).map((date) => `
        <div style="page-break-inside:avoid;margin-bottom:14px">
          <div style="background:#0f2742;color:#fff;padding:5px 10px;font-weight:600;font-size:13px">
            ${esc(fmtLongDate(date))} &nbsp;(${groups[date].length} ${groups[date].length > 1 ? "cases" : "case"})
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:11px;table-layout:fixed">
            <thead>
              <tr style="background:#e9eef6">
                <th style="${th};width:15%">Case No.</th>
                <th style="${th};width:27%">Appellant vs Respondent</th>
                <th style="${th};width:14%">Type / Section</th>
                <th style="${th};width:19%">Court</th>
                <th style="${th};width:25%">Village / Khasra / Notes</th>
              </tr>
            </thead>
            <tbody>
              ${groups[date].map((c) => `
                <tr style="page-break-inside:avoid">
                  <td style="${td}"><b>${esc(c.caseNumber)}</b></td>
                  <td style="${td}">${esc(c.appellant)}<br/><i>vs</i><br/>${esc(c.respondent)}${c.clientName ? `<br/><small>Client: ${esc(c.clientName)}</small>` : ""}</td>
                  <td style="${td}">${esc(c.caseType)}<br/>${esc(c.section)}<br/><small>(${esc(catOf(c))})</small></td>
                  <td style="${td}">${esc(c.courtName)}<br/><small>${esc([c.tehsil, c.district].filter(Boolean).join(", "))}</small></td>
                  <td style="${td}">${esc(c.village || "")}${c.khasra ? `<br/>Khasra: ${esc(c.khasra)}` : ""}${c.notes ? `<br/><small>${esc(c.notes)}</small>` : ""}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>`).join("")}
      <div style="font-size:10px;color:#666;text-align:right;margin-top:10px">Generated on ${esc(fmtDate(todayISO()))} · Lawyer Case Diary</div>
    </div>`;

  const fileTitle = `Hearings_${from}_to_${to}`;
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
  document.body.appendChild(frame);
  const fdoc = frame.contentWindow.document;
  fdoc.open();
  fdoc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${fileTitle}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm; }
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: #fff; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      table { table-layout: fixed; width: 100%; }
      td, th { word-wrap: break-word; overflow-wrap: anywhere; }
      tr, thead { page-break-inside: avoid; }
    </style></head><body>${html}</body></html>`);
  fdoc.close();

  const oldTitle = document.title;
  const cleanup = () => { document.title = oldTitle; setTimeout(() => frame.remove(), 500); };
  setTimeout(() => {
    try {
      document.title = fileTitle;
      frame.contentWindow.focus();
      frame.contentWindow.onafterprint = cleanup;
      frame.contentWindow.print();
      closeReport();
      toast('In the print window choose "Save as PDF" to download.', 5000);
    } catch (err) {
      console.error(err);
      $("reportError").textContent = "Could not open print window: " + (err.message || err);
      cleanup();
    }
  }, 400);
};

/* =====================================================================
   v3 features: today banner · calendar · insights · WhatsApp · export · dark mode
   ===================================================================== */
const phoneDigits = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = "91" + d;
  return d.length >= 11 ? d : "";
};
const feeBalance = (c) => Math.max(0, (Number(c.totalFee) || 0) - (Number(c.feeReceived) || 0));
const localISO = (d) => { const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 10); };
const isPending = (c) => c.status !== "Disposed";

function openWhatsApp(phone, text) {
  const base = phone ? `https://wa.me/${phone}` : "https://wa.me/";
  window.open(`${base}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
}
function caseShareText(c) {
  return [
    "⚖️ *Case update*",
    `Case No.: ${c.caseNumber}`,
    `${c.appellant} vs ${c.respondent}`,
    `Court: ${c.courtName}`,
    `Type / Section: ${c.caseType} · ${c.section}`,
    c.status === "Disposed" ? `Status: Disposed on ${fmtDate(c.disposalDate)}${c.disposalNature ? ` (${c.disposalNature})` : ""}` : (c.nextHearing ? `Next hearing: ${fmtDate(c.nextHearing)}` : "Next hearing: will be informed"),
    `— ${advocate.name}`
  ].join("\n");
}
function dayListText(iso) {
  const list = cases.filter((c) => isPending(c) && c.nextHearing === iso);
  return [`⚖️ *Hearings on ${fmtDate(iso)}* (${list.length})`, "",
    ...list.map((c, i) => `${i + 1}. ${c.caseNumber} — ${c.appellant} vs ${c.respondent}\n    ${c.courtName}`),
    "", `— ${advocate.name}`].join("\n");
}

function miniRow(c) {
  const ph = phoneDigits(c.clientPhone);
  const bits = [];
  if (ph) bits.push(`<a class="mini-btn call" href="tel:+${esc(ph)}">📞 Call</a>`);
  bits.push(ph
    ? `<button class="mini-btn wa" type="button" data-share="${esc(c.id)}">💬 WhatsApp client</button>`
    : `<button class="mini-btn" type="button" data-share="${esc(c.id)}">📤 Share</button>`);
  const total = Number(c.totalFee) || 0;
  if (total > 0) {
    const bal = feeBalance(c);
    bits.push(bal > 0
      ? `<span class="fee-chip">Fee ${money(total)} · Received ${money(Number(c.feeReceived) || 0)} · Balance ${money(bal)}</span>`
      : `<span class="fee-chip clear">Fee ${money(total)} received in full ✓</span>`);
  }
  return `<div class="mini-row">${bits.join("")}</div>`;
}

/* ---------- today banner ---------- */
function renderBanner(pending, today) {
  const hour = new Date().getHours();
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const tomorrow = addDaysISO(today, 1);
  const tdy = pending.filter((c) => c.nextHearing === today);
  const tmr = pending.filter((c) => c.nextHearing === tomorrow);
  const late = pending.filter((c) => c.nextHearing && c.nextHearing < today).length;
  const bal = cases.reduce((a, c) => a + feeBalance(c), 0);
  $("todayBanner").innerHTML = `
    <div style="z-index:1">
      <h2>नमस्ते, ${esc(advocate.name || "Advocate")} 👋</h2>
      <div class="hdate">${esc(greet)} · ${esc(fmtLongDate(today))}</div>
      <div class="hero-nums">
        <div class="hero-num gold"><b>${tdy.length}</b><span>Hearings today</span></div>
        <div class="hero-num"><b>${tmr.length}</b><span>Tomorrow</span></div>
        ${late ? `<div class="hero-num"><b>${late}</b><span>Dates passed</span></div>` : ""}
        ${bal ? `<div class="hero-num"><b>${money(bal)}</b><span>Fees pending</span></div>` : ""}
      </div>
      ${tdy.length ? `<ul class="hero-lines">${tdy.slice(0, 3).map((c) => `<li>• ${esc(c.appellant)} vs ${esc(c.respondent)} · ${esc(c.courtName)}</li>`).join("")}${tdy.length > 3 ? `<li>+ ${tdy.length - 3} more</li>` : ""}</ul>` : `<ul class="hero-lines"><li>No hearings today — a calm day ☕</li></ul>`}
    </div>
    <div class="hero-actions">
      ${tdy.length ? `<button class="btn gold" type="button" data-hero="today">📤 Share today's list</button>` : ""}
      ${tmr.length ? `<button class="btn" type="button" data-hero="tomorrow">📤 Share tomorrow's list</button>` : ""}
      <button class="btn" type="button" data-hero="cal">📆 Open calendar</button>
    </div>`;
}
$("todayBanner").addEventListener("click", (e) => {
  const b = e.target.closest("[data-hero]");
  if (!b) return;
  const t = todayISO();
  if (b.dataset.hero === "today") openWhatsApp("", dayListText(t));
  if (b.dataset.hero === "tomorrow") openWhatsApp("", dayListText(addDaysISO(t, 1)));
  if (b.dataset.hero === "cal") { calMonth = new Date(); calMonth.setDate(1); calSel = t; setView("calendar"); }
});

/* ---------- tabs ---------- */
let currentView = "cases";
function setView(v) {
  currentView = v;
  document.querySelectorAll(".vtab").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
  $("viewCases").classList.toggle("hidden", v !== "cases");
  $("viewCalendar").classList.toggle("hidden", v !== "calendar");
  $("viewInsights").classList.toggle("hidden", v !== "insights");
  refreshViews();
}
function refreshViews() {
  if (!$("viewModal").classList.contains("hidden")) renderView();                // keep an open case-details window up to date
  if (!$("disposalModal").classList.contains("hidden")) renderDisposalList();   // keep the open disposal list up to date
  if (currentView === "calendar") renderCalendar();
  if (currentView === "insights") renderInsights();
}
$("viewTabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-view]");
  if (b) setView(b.dataset.view);
});

/* ---------- calendar ---------- */
let calMonth = new Date(); calMonth.setDate(1);
let calSel = null;
function renderCalendar() {
  const today = todayISO();
  if (!calSel) calSel = today;
  const y = calMonth.getFullYear(), m = calMonth.getMonth();
  const offset = new Date(y, m, 1).getDay();                      // Sunday first
  const byDate = {};
  cases.filter((c) => isPending(c) && c.nextHearing).forEach((c) => (byDate[c.nextHearing] ||= []).push(c));

  let cells = "";
  const rows = (offset + new Date(y, m + 1, 0).getDate()) > 35 ? 42 : 35;
  for (let i = 0; i < rows; i++) {
    const d = new Date(y, m, 1 - offset + i);
    const iso = localISO(d);
    const n = (byDate[iso] || []).length;
    cells += `<button type="button" data-day="${iso}" class="cal-cell ${d.getMonth() !== m ? "other" : ""} ${d.getDay() === 0 ? "sun" : ""} ${iso === today ? "today" : ""} ${iso === calSel ? "sel" : ""}">
      <span class="d">${d.getDate()}</span>
      ${n ? `<span class="cnt ${iso < today ? "late" : n >= 3 ? "many" : ""}">${n}</span>` : ""}
    </button>`;
  }
  const dayList = byDate[calSel] || [];
  $("viewCalendar").innerHTML = `
    <div class="cal-wrap">
      <div class="cal">
        <div class="cal-head">
          <h3>${esc(calMonth.toLocaleDateString("en-IN", { month: "long", year: "numeric" }))}</h3>
          <div class="cal-nav">
            <button class="btn sm" type="button" data-calnav="prev" aria-label="Previous month">‹</button>
            <button class="btn sm" type="button" data-calnav="today">Today</button>
            <button class="btn sm" type="button" data-calnav="next" aria-label="Next month">›</button>
          </div>
        </div>
        <div class="cal-grid">
          ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((w) => `<div class="cal-dow">${w}</div>`).join("")}
          ${cells}
        </div>
        <div class="cal-legend">
          <span><i style="background:var(--s1)"></i>Hearings</span>
          <span><i style="background:var(--s2)"></i>3 or more</span>
          <span><i style="background:var(--danger)"></i>Date passed (pending)</span>
        </div>
      </div>
      <div class="panel">
        <h3 class="panel-title">${esc(fmtLongDate(calSel))}</h3>
        <p class="muted small" style="margin:-4px 0 6px">${dayList.length ? `${dayList.length} hearing${dayList.length > 1 ? "s" : ""}` : "No hearings on this day."}</p>
        ${dayList.map((c) => `
          <div class="day-case" data-detail="${esc(c.id)}" title="Click to open case details">
            <div class="t">${esc(c.appellant)} vs ${esc(c.respondent)}</div>
            <div class="s">${esc(c.caseNumber)} · ${esc(c.courtName)}</div>
            <div class="mini-row">
              <button class="mini-btn" type="button" data-next="${esc(c.id)}">📅 Next date</button>
              <button class="mini-btn" type="button" data-dispose="${esc(c.id)}">✔ Dispose</button>
              <button class="mini-btn" type="button" data-edit="${esc(c.id)}">✏️ Edit</button>
              <button class="mini-btn wa" type="button" data-share="${esc(c.id)}">💬 Share</button>
            </div>
          </div>`).join("")}
        ${dayList.length ? `<button class="btn sm block" type="button" data-shareday="${esc(calSel)}">📤 Share this day's list on WhatsApp</button>` : ""}
      </div>
    </div>`;
}
$("viewCalendar").addEventListener("click", (e) => {
  const day = e.target.closest("[data-day]");
  const nav = e.target.closest("[data-calnav]");
  const sd = e.target.closest("[data-shareday]");
  if (day) { calSel = day.dataset.day; renderCalendar(); return; }
  if (sd) { openWhatsApp("", dayListText(sd.dataset.shareday)); return; }
  if (nav) {
    if (nav.dataset.calnav === "today") { calMonth = new Date(); calMonth.setDate(1); calSel = todayISO(); }
    else calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + (nav.dataset.calnav === "next" ? 1 : -1), 1);
    renderCalendar();
    return;
  }
  onListClick(e);
});

/* ---------- insights (charts) ---------- */
function tally(list, keyFn) {
  const m = new Map();
  list.forEach((c) => { const k = (keyFn(c) || "—").toString().trim() || "—"; m.set(k, (m.get(k) || 0) + 1); });
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function donutSvg(items, total) {
  const R = 62, C = 2 * Math.PI * R;
  let acc = 0;
  const segs = items.map((it, i) => {
    const len = (it.n / total) * C;
    const dash = Math.max(len - (items.length > 1 ? 2.5 : 0), 0.6);
    const el = `<circle class="seg" cx="84" cy="84" r="${R}" fill="none" stroke="${it.color}" stroke-width="24"
      stroke-dasharray="${dash} ${C}" stroke-dashoffset="${-acc}" transform="rotate(-90 84 84)"><title>${esc(it.label)}: ${it.n} (${Math.round(it.n / total * 100)}%)</title></circle>`;
    acc += len;
    return el;
  }).join("");
  return `<svg class="donut" viewBox="0 0 168 168" role="img" aria-label="Cases by type">
    ${segs}
    <text x="84" y="82" text-anchor="middle" font-size="26" font-weight="800">${total}</text>
    <text x="84" y="100" text-anchor="middle" font-size="10" style="fill:var(--muted)">cases</text>
  </svg>`;
}
function vbars(vals, labels) {
  const max = Math.max(1, ...vals);
  return `<div class="vbars">${vals.map((v, i) => `
      <div class="vbar" title="${esc(labels[i])}: ${v}">
        <span class="val">${v}</span><div class="bar" style="height:${Math.max(2, Math.round(v / max * 78))}%"></div>
      </div>`).join("")}</div>
    <div class="vlabels">${labels.map((l) => `<span>${esc(l)}</span>`).join("")}</div>`;
}
function renderInsights() {
  const box = $("viewInsights");
  if (!cases.length) {
    box.innerHTML = `<div class="empty"><div class="empty-ic">📊</div><h3>No data yet</h3><p class="muted">Add a few cases and your charts will appear here.</p></div>`;
    return;
  }
  const total = cases.length;
  const disposed = cases.filter((c) => !isPending(c)).length;
  const pend = total - disposed;
  const rate = Math.round(disposed / total * 100);
  const feeTotal = cases.reduce((a, c) => a + (Number(c.totalFee) || 0), 0);
  const feeGot = cases.reduce((a, c) => a + Math.min(Number(c.feeReceived) || 0, Number(c.totalFee) || 0), 0);
  const feeBal = feeTotal - feeGot;
  const feePct = feeTotal ? Math.round(feeGot / feeTotal * 100) : 0;

  // by case type: top 5 + Other
  const types = tally(cases, (c) => c.caseType);
  const colors = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)"];
  const items = types.slice(0, 5).map(([label, n], i) => ({ label, n, color: colors[i] }));
  const rest = types.slice(5).reduce((a, [, n]) => a + n, 0);
  if (rest) items.push({ label: "Other", n: rest, color: "var(--sx)" });

  // registered per month (last 6)
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 5 + i, 1));
  const perMonth = months.map((m) => cases.filter((c) => {
    const t = new Date(c.createdAt?.toMillis?.() ?? Date.now());
    return t.getFullYear() === m.getFullYear() && t.getMonth() === m.getMonth();
  }).length);

  // workload: next 4 weeks
  const today = todayISO();
  const weeks = [0, 1, 2, 3].map((k) => {
    const from = addDaysISO(today, k * 7), to = addDaysISO(today, k * 7 + 6);
    return cases.filter((c) => isPending(c) && c.nextHearing >= from && c.nextHearing <= to).length;
  });
  const weekLabels = [0, 1, 2, 3].map((k) => k === 0 ? "This week" : `+${k} wk`);

  const courts = tally(cases, (c) => c.courtName).slice(0, 5);
  const cmax = courts[0] ? courts[0][1] : 1;

  box.innerHTML = `
    <div class="ins-kpis">
      <div class="kpi"><div class="k">Disposal rate</div><div class="v">${rate}%</div><div class="sub">${disposed} disposed · ${pend} pending</div><div class="meter"><div style="width:${rate}%"></div></div></div>
      <div class="kpi"><div class="k">Total fee agreed</div><div class="v">${money(feeTotal)}</div><div class="sub">across ${cases.filter((c) => Number(c.totalFee) > 0).length} cases</div></div>
      <div class="kpi"><div class="k">Fee received</div><div class="v">${money(feeGot)}</div><div class="sub">${feePct}% collected</div><div class="meter"><div style="width:${feePct}%"></div></div></div>
      <div class="kpi"><div class="k">Fee balance</div><div class="v" style="color:${feeBal ? "var(--warn)" : "var(--ok)"}">${money(feeBal)}</div><div class="sub">${feeBal ? "still to collect" : "all clear"}</div></div>
    </div>
    <div class="ins-grid">
      <div class="chart-card"><h3>Cases by type</h3><div class="cap">Share of all your cases</div>
        <div class="donut-row">${donutSvg(items, total)}
          <div class="legend">${items.map((it) => `<div><i style="background:${it.color}"></i><span>${esc(it.label)}</span><b>${it.n}</b><span class="p">${Math.round(it.n / total * 100)}%</span></div>`).join("")}</div>
        </div></div>
      <div class="chart-card"><h3>Upcoming workload</h3><div class="cap">Pending hearings in the next 4 weeks</div>${vbars(weeks, weekLabels)}</div>
      <div class="chart-card"><h3>Cases registered</h3><div class="cap">Last 6 months</div>${vbars(perMonth, months.map((m) => m.toLocaleDateString("en-IN", { month: "short" })))}</div>
      <div class="chart-card"><h3>Busiest courts</h3><div class="cap">Cases per court (top 5)</div>
        <div class="hbars">${courts.map(([name, n]) => `<div class="hbar"><div class="row1"><span title="${esc(name)}">${esc(name)}</span><b>${n}</b></div><div class="track"><div class="fill" style="width:${Math.round(n / cmax * 100)}%"></div></div></div>`).join("")}</div></div>
    </div>`;
}

/* ---------- export to Excel (CSV) ---------- */
function csvCell(v) {
  let t = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;                  // stop spreadsheet formula injection
  return `"${t.replace(/"/g, '""')}"`;
}
$("exportBtn").onclick = () => {
  if (!cases.length) { toast("No cases to export yet."); return; }
  const head = ["Case No.", "Category", "Client", "Client mobile", "Appellant", "Respondent", "Case type", "Section", "Court", "Division",
    "District", "Tehsil", "Village", "Khasra", "Status", "Next hearing", "Disposal date", "Disposal result", "Total fee", "Fee received", "Fee balance", "Notes"];
  const rows = [...cases].sort((a, b) => String(a.caseNumber).localeCompare(String(b.caseNumber))).map((c) => [
    c.caseNumber, catOf(c), c.clientName, c.clientPhone, c.appellant, c.respondent, c.caseType, c.section, c.courtName, c.division,
    c.district, c.tehsil, c.village, c.khasra, c.status || "Pending", fmtDate(c.nextHearing === "" ? "" : c.nextHearing).replace("—", ""),
    fmtDate(c.disposalDate).replace("—", ""), c.disposalNature || "", c.totalFee || 0, c.feeReceived || 0, feeBalance(c), c.notes]);
  const csv = "﻿" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `Case-Diary_${todayISO()}.csv`);
  toast(`✔ Exported ${cases.length} cases (opens in Excel)`);
};

/* ---------- print / Excel of the list that is on screen (date, court, category … filters) ---------- */
function listFilterBits() {
  const bits = [];
  const hDate = $("hearingFilter").value;
  if (hDate) bits.push(`Hearing date: ${fmtDate(hDate)}`);
  if ($("courtFilter").value !== "all") bits.push(`Court: ${$("courtFilter").selectedOptions[0].dataset.label}`);
  if ($("categoryFilter").value !== "all") bits.push(`Category: ${$("categoryFilter").value}`);
  if ($("statusFilter").value !== "all") bits.push(`Status: ${$("statusFilter").value}`);
  const term = $("searchInput").value.trim();
  if (term) bits.push(`Search: “${term}”`);
  return bits;
}
// by hearing date (cases without a date last), then case number
function listSorted() {
  return [...lastFiltered].sort((a, b) => {
    const da = a.nextHearing || "9999-99-99", db = b.nextHearing || "9999-99-99";
    return da.localeCompare(db) || String(a.caseNumber).localeCompare(String(b.caseNumber));
  });
}

$("listExcel").onclick = () => {
  const list = listSorted();
  if (!list.length) { toast("No cases in this list to export."); return; }
  const head = ["S.No.", "Case No.", "Category", "Case type", "Section", "Court", "Appellant", "Respondent", "Client", "Client mobile",
    "Next hearing", "Status", "Disposal date", "Disposal result", "Tehsil", "Village", "Khasra", "Notes / purpose"];
  const rows = list.map((c, i) => [i + 1, c.caseNumber, catOf(c), c.caseType, c.section, c.courtName, c.appellant, c.respondent,
    c.clientName, c.clientPhone, c.nextHearing ? fmtDate(c.nextHearing) : "", c.status || "Pending",
    c.disposalDate ? fmtDate(c.disposalDate) : "", c.disposalNature || "", c.tehsil, c.village, c.khasra, c.notes]);
  const csv = "﻿" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  const h = $("hearingFilter").value;
  triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `Case-list_${h || todayISO()}.csv`);
  toast(`✔ Exported ${list.length} case${list.length === 1 ? "" : "s"} (opens in Excel)`);
};

// open the browser print window for a block of HTML ("Save as PDF" is one of its choices)
function printHtmlDocument(html, fileTitle, orientation, onError) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
  document.body.appendChild(frame);
  const fdoc = frame.contentWindow.document;
  fdoc.open();
  fdoc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(fileTitle)}</title>
    <style>
      @page { size: A4 ${orientation}; margin: 10mm; }
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: #fff; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      table { table-layout: fixed; width: 100%; }
      td, th { word-wrap: break-word; overflow-wrap: anywhere; }
      tr, thead { page-break-inside: avoid; }
      thead { display: table-header-group; }
    </style></head><body>${html}</body></html>`);
  fdoc.close();
  const oldTitle = document.title;
  const cleanup = () => { document.title = oldTitle; setTimeout(() => frame.remove(), 500); };
  setTimeout(() => {
    try {
      document.title = fileTitle;
      frame.contentWindow.focus();
      frame.contentWindow.onafterprint = cleanup;
      frame.contentWindow.print();
      toast('In the print window choose "Save as PDF" to download.', 5000);
    } catch (err) {
      console.error(err);
      onError("Could not open the print window: " + (err.message || err));
      cleanup();
    }
  }, 400);
}

$("listPdf").onclick = () => {
  const list = listSorted();
  if (!list.length) { toast("No cases in this list to print."); return; }
  const bits = listFilterBits();
  const th = "border:1px solid #b9c4d6;padding:4px 5px;text-align:left";
  const td = "border:1px solid #b9c4d6;padding:4px 5px;vertical-align:top";
  const hDate = $("hearingFilter").value;
  const title = hDate ? `Case List — Hearing on ${fmtDate(hDate)}` : "Case List";
  const html = `
    <div style="font-family:'Segoe UI','Noto Sans','Noto Sans Devanagari',Arial,sans-serif;color:#111;width:100%">
      <div style="text-align:center;border-bottom:2px solid #0f2742;padding-bottom:8px;margin-bottom:12px">
        <div style="font-size:20px;font-weight:700;color:#0f2742">${esc(title)}</div>
        <div style="font-size:12px;margin-top:4px">Advocate: <b>${esc(advocate.name)}</b>${advocate.enrolment ? ` &nbsp;|&nbsp; Enrolment: ${esc(advocate.enrolment)}` : ""}</div>
        <div style="font-size:12px">${bits.length ? esc(bits.join("  |  ")) + " &nbsp;|&nbsp; " : ""}Total cases: ${list.length}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:11px;table-layout:fixed">
        <thead>
          <tr style="background:#e9eef6">
            <th style="${th};width:4%">#</th>
            <th style="${th};width:12%">Case No.</th>
            <th style="${th};width:25%">Appellant vs Respondent</th>
            <th style="${th};width:17%">Case type / Section</th>
            <th style="${th};width:16%">Court</th>
            <th style="${th};width:11%">Hearing / Status</th>
            <th style="${th};width:15%">Notes / purpose</th>
          </tr>
        </thead>
        <tbody>
          ${list.map((c, i) => `
            <tr style="page-break-inside:avoid">
              <td style="${td}">${i + 1}</td>
              <td style="${td}"><b>${esc(c.caseNumber)}</b><br/><small>${esc(catOf(c))}</small></td>
              <td style="${td}">${esc(c.appellant)}<br/><i>vs</i><br/>${esc(c.respondent)}${c.clientName ? `<br/><small>Client: ${esc(c.clientName)}</small>` : ""}</td>
              <td style="${td}">${esc(c.caseType)}<br/><small>${esc(c.section)}</small></td>
              <td style="${td}">${esc(c.courtName)}</td>
              <td style="${td}">${c.status === "Disposed"
                ? `Disposed<br/><small>${esc(fmtDate(c.disposalDate))}${c.disposalNature ? `<br/>${esc(c.disposalNature)}` : ""}</small>`
                : esc(c.nextHearing ? fmtDate(c.nextHearing) : "—")}</td>
              <td style="${td}">${esc(c.notes || "")}</td>
            </tr>`).join("")}
        </tbody>
      </table>
      <div style="font-size:10px;color:#666;text-align:right;margin-top:10px">Generated on ${esc(fmtDate(todayISO()))} · Lawyer Case Diary</div>
    </div>`;
  printHtmlDocument(html, `Case-list_${hDate || todayISO()}`, "landscape", (m) => toast(m, 6000));
};

/* ---------- dark mode ---------- */
let theme = "light";
try { theme = localStorage.getItem("lcd-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"); } catch (_) {}
function applyTheme(t) {
  theme = t;
  document.documentElement.setAttribute("data-theme", t);
  $("themeBtn").textContent = t === "dark" ? "☀️" : "🌙";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#0b1b30" : "#0f2742");
}
applyTheme(theme);
$("themeBtn").onclick = () => {
  applyTheme(theme === "dark" ? "light" : "dark");
  try { localStorage.setItem("lcd-theme", theme); } catch (_) {}
  refreshViews();
};

attachFileCheck($("fileInput"), $("fileMsg"));
attachFileCheck($("disposeFile"), $("disposeFileMsg"));

/* =====================================================================
   disposal list – every disposed case, grouped by case type
   ===================================================================== */
function disposedList() {
  const from = $("dlFrom").value, to = $("dlTo").value, cat = $("dlCategory").value;
  return cases
    .filter((c) => c.status === "Disposed")
    .filter((c) => cat === "all" || catOf(c) === cat)
    .filter((c) => (!from || (c.disposalDate && c.disposalDate >= from)) && (!to || (c.disposalDate && c.disposalDate <= to)));
}
function disposalGroups(list) {
  const map = new Map();
  list.forEach((c) => {
    const key = (c.caseType || "").trim() || "Case type not set";
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  });
  const groups = [...map.entries()].map(([type, items]) => ({
    type,
    items: items.sort((a, b) => (b.disposalDate || "").localeCompare(a.disposalDate || "") || String(a.caseNumber).localeCompare(String(b.caseNumber)))
  }));
  groups.sort((a, b) => b.items.length - a.items.length || a.type.localeCompare(b.type));
  return groups;
}
function renderDisposalList() {
  const list = disposedList();
  const groups = disposalGroups(list);
  $("dlSummary").textContent = list.length
    ? `${list.length} disposed case${list.length === 1 ? "" : "s"} in ${groups.length} case type${groups.length === 1 ? "" : "s"}`
    : "";
  $("dlBody").innerHTML = groups.length ? groups.map((g) => `
    <div class="dl-group">
      <h3 class="dl-title">${esc(g.type)} <span class="badge">${g.items.length}</span></h3>
      <div class="dl-scroll"><table class="dl-table">
        <thead><tr><th>#</th><th>Case No.</th><th>Appellant vs Respondent</th><th>Court / Section</th><th>Disposed on</th><th>Result</th><th>Action</th></tr></thead>
        <tbody>${g.items.map((c, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><b>${esc(c.caseNumber)}</b><br/><span class="cat-badge cat-${esc(catOf(c))}" style="margin-left:0">${esc(catOf(c))}</span></td>
            <td>${esc(c.appellant)} <i>vs</i> ${esc(c.respondent)}${c.clientName ? `<br/><small>Client: ${esc(c.clientName)}</small>` : ""}</td>
            <td>${esc(c.courtName)}<br/><small>${esc(c.section)}</small></td>
            <td>${esc(fmtDate(c.disposalDate))}</td>
            <td>${esc(c.disposalNature || "—")}${c.disposalNote ? `<br/><small>${esc(c.disposalNote)}</small>` : ""}${(c.documents || []).some((d) => d.kind === "order") ? ` <span title="Order attached">📜</span>` : ""}</td>
            <td><button class="btn sm" type="button" data-reopen="${esc(c.id)}" title="Wrongly disposed? Move it back to Pending">↩ Reopen</button></td>
          </tr>`).join("")}
        </tbody>
      </table></div>
    </div>`).join("")
    : `<div class="empty"><div class="empty-ic">✔</div><h3>No disposed cases found</h3><p class="muted">Disposed cases will appear here, grouped by case type.</p></div>`;
}
$("disposalBtn").onclick = () => {
  $("dlFrom").value = ""; $("dlTo").value = ""; $("dlCategory").value = "all";
  $("dlError").textContent = "";
  renderDisposalList();
  $("disposalModal").classList.remove("hidden");
};
const closeDisposalModal = () => $("disposalModal").classList.add("hidden");
$("closeDisposalModal").onclick = closeDisposalModal;
$("dlBody").addEventListener("click", (e) => {                 // Reopen from the disposal list
  const b = e.target.closest("[data-reopen]");
  if (b) reopenCase(cases.find((c) => c.id === b.dataset.reopen));
});
$("dlClose").onclick = closeDisposalModal;
["dlFrom", "dlTo", "dlCategory"].forEach((id) => $(id).addEventListener("change", renderDisposalList));

$("dlExcel").onclick = () => {
  const groups = disposalGroups(disposedList());
  if (!groups.length) { $("dlError").textContent = "No disposed cases to export."; return; }
  $("dlError").textContent = "";
  const head = ["Case type", "Category", "Case No.", "Appellant", "Respondent", "Client", "Court", "Section",
    "Tehsil", "Village", "Khasra", "Disposal date", "Disposal result", "Remarks"];
  const rows = groups.flatMap((g) => g.items.map((c) => [g.type, catOf(c), c.caseNumber, c.appellant, c.respondent, c.clientName,
    c.courtName, c.section, c.tehsil, c.village, c.khasra, fmtDate(c.disposalDate).replace("—", ""), c.disposalNature || "", c.disposalNote || ""]));
  const csv = "﻿" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  triggerDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), `Disposal-list_${todayISO()}.csv`);
  toast(`✔ Exported ${rows.length} disposed cases (opens in Excel)`);
};

$("dlPrint").onclick = () => {
  const list = disposedList();
  const groups = disposalGroups(list);
  if (!groups.length) { $("dlError").textContent = "No disposed cases to print."; return; }
  $("dlError").textContent = "";
  const from = $("dlFrom").value, to = $("dlTo").value, cat = $("dlCategory").value;
  const th = "border:1px solid #b9c4d6;padding:4px;text-align:left";
  const td = "border:1px solid #b9c4d6;padding:4px;vertical-align:top";
  const period = from || to ? `Disposed ${from ? "from " + esc(fmtDate(from)) : ""} ${to ? "to " + esc(fmtDate(to)) : ""}` : "All disposed cases";
  const html = `
    <div style="font-family:'Segoe UI','Noto Sans','Noto Sans Devanagari',Arial,sans-serif;color:#111;width:100%">
      <div style="text-align:center;border-bottom:2px solid #0f2742;padding-bottom:8px;margin-bottom:12px">
        <div style="font-size:20px;font-weight:700;color:#0f2742">Disposal List — Case Type Wise</div>
        <div style="font-size:12px;margin-top:4px">Advocate: <b>${esc(advocate.name)}</b>${advocate.enrolment ? ` &nbsp;|&nbsp; Enrolment: ${esc(advocate.enrolment)}` : ""}</div>
        <div style="font-size:12px">${period}${cat !== "all" ? ` &nbsp;|&nbsp; Category: ${esc(cat)}` : ""} &nbsp;|&nbsp; Total disposed: ${list.length}</div>
      </div>
      ${groups.map((g) => `
        <div style="margin-bottom:14px">
          <div style="background:#0f2742;color:#fff;padding:5px 10px;font-weight:600;font-size:13px;page-break-after:avoid">
            ${esc(g.type)} &nbsp;(${g.items.length})
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:11px;table-layout:fixed">
            <thead>
              <tr style="background:#e9eef6">
                <th style="${th};width:5%">#</th>
                <th style="${th};width:16%">Case No.</th>
                <th style="${th};width:29%">Appellant vs Respondent</th>
                <th style="${th};width:20%">Court / Section</th>
                <th style="${th};width:12%">Disposed on</th>
                <th style="${th};width:18%">Result</th>
              </tr>
            </thead>
            <tbody>
              ${g.items.map((c, i) => `
                <tr style="page-break-inside:avoid">
                  <td style="${td}">${i + 1}</td>
                  <td style="${td}"><b>${esc(c.caseNumber)}</b></td>
                  <td style="${td}">${esc(c.appellant)}<br/><i>vs</i><br/>${esc(c.respondent)}</td>
                  <td style="${td}">${esc(c.courtName)}<br/><small>${esc(c.section)}</small></td>
                  <td style="${td}">${esc(fmtDate(c.disposalDate))}</td>
                  <td style="${td}">${esc(c.disposalNature || "—")}${c.disposalNote ? `<br/><small>${esc(c.disposalNote)}</small>` : ""}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>`).join("")}
      <div style="font-size:10px;color:#666;text-align:right;margin-top:10px">Generated on ${esc(fmtDate(todayISO()))} · Lawyer Case Diary</div>
    </div>`;

  const fileTitle = `Disposal-list_${todayISO()}`;
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
  document.body.appendChild(frame);
  const fdoc = frame.contentWindow.document;
  fdoc.open();
  fdoc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${fileTitle}</title>
    <style>
      @page { size: A4 portrait; margin: 12mm; }
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: #fff; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      table { table-layout: fixed; width: 100%; }
      td, th { word-wrap: break-word; overflow-wrap: anywhere; }
      tr, thead { page-break-inside: avoid; }
    </style></head><body>${html}</body></html>`);
  fdoc.close();

  const oldTitle = document.title;
  const cleanup = () => { document.title = oldTitle; setTimeout(() => frame.remove(), 500); };
  setTimeout(() => {
    try {
      document.title = fileTitle;
      frame.contentWindow.focus();
      frame.contentWindow.onafterprint = cleanup;
      frame.contentWindow.print();
      toast('In the print window choose "Save as PDF" to download.', 5000);
    } catch (err) {
      console.error(err);
      $("dlError").textContent = "Could not open print window: " + (err.message || err);
      cleanup();
    }
  }, 400);
};

/* =====================================================================
   admin panel – the admin decides how many days of access each user gets
   (works without any payment; users can never change these fields themselves)
   ===================================================================== */
$("adminBtn").onclick = () => { showScreen("admin"); startAdmin(); renderAdmin(); };
$("adminBack").onclick = () => showScreen("app");

function startAdmin() {
  if (unsubAdmin || !isAdmin) return;
  $("adminError").textContent = "";
  unsubAdmin = onSnapshot(collection(db, "advocates"), (snap) => {
    adminUsers = snap.docs.map((d) => {
      const x = d.data({ serverTimestamps: "estimate" });
      return {
        uid: d.id, name: x.name || "", email: x.email || "", enrolment: x.enrolment || "", note: x.accessNote || "",
        acc: {
          trialStart: x.trialStart ? x.trialStart.toDate() : null,
          subscribedUntil: x.subscribedUntil ? x.subscribedUntil.toDate() : null,
          accessUntil: x.accessUntil ? x.accessUntil.toDate() : null
        },
        joined: x.createdAt ? x.createdAt.toDate() : (x.trialStart ? x.trialStart.toDate() : null)
      };
    });
    adminUsers.sort((a, b) => (b.joined?.getTime() ?? 0) - (a.joined?.getTime() ?? 0));
    renderAdmin();
  }, (err) => {
    console.error(err);
    unsubAdmin = null;
    $("adminError").textContent = "Could not load users: " + err.message + " — publish the latest firestore.rules and make sure your /admins document exists.";
  });
}

function adminStatus(st) {
  const s = st.daysLeft === 1 ? "" : "s";
  const until = st.end ? ` <span class="muted small">until ${esc(fmtDateObj(st.end))}</span>` : "";
  if (st.status === "granted") return `<span class="badge ok">Admin access · ${st.daysLeft} day${s} left</span>${until}`;
  if (st.status === "paid") return `<span class="badge ok">Paid · ${st.daysLeft} day${s} left</span>${until}`;
  if (st.status === "trial") return `<span class="badge warn">Default trial · ${st.daysLeft} day${s} left</span>${until}`;
  return `<span class="badge late">${st.byAdmin ? "No access (cut by admin)" : "No access (trial ended)"}</span>${until}`;
}

function renderAdmin() {
  if (screen !== "admin") return;
  const term = $("adminSearch").value.trim().toLowerCase();
  const states = adminUsers.map((u) => ({ u, st: accessState(u.acc) }));
  const withAccess = states.filter((x) => x.st.status !== "expired").length;
  $("adminStats").innerHTML = `
    <div class="kpi"><div class="k">Total users</div><div class="v">${adminUsers.length}</div></div>
    <div class="kpi"><div class="k">With access now</div><div class="v" style="color:var(--ok)">${withAccess}</div></div>
    <div class="kpi"><div class="k">No access</div><div class="v" style="color:${adminUsers.length - withAccess ? "var(--danger)" : "var(--ink)"}">${adminUsers.length - withAccess}</div></div>`;

  const list = states.filter(({ u }) => !term || [u.name, u.email, u.enrolment].join(" ").toLowerCase().includes(term));
  $("adminList").innerHTML = list.length ? list.map(({ u, st }) => {
    const dr = adminDrafts[u.uid] || {};
    const days = dr.days ?? "";
    const note = dr.note ?? u.note;
    return `
    <div class="adm-row" data-uid="${esc(u.uid)}">
      <div class="adm-info">
        <div class="adm-name">${esc(u.name || "(no name)")}${u.uid === currentUser.uid ? ` <span class="badge">You</span>` : ""}</div>
        <div class="muted small">${esc(u.email)}${u.enrolment ? " · " + esc(u.enrolment) : ""}${u.joined ? " · joined " + esc(fmtDateObj(u.joined)) : ""}</div>
        <div class="adm-status">${adminStatus(st)}</div>
      </div>
      <div class="adm-actions">
        <div class="adm-line">
          <input class="adm-days" type="number" min="1" max="3650" step="1" inputmode="numeric" placeholder="Days" value="${esc(days)}" aria-label="Days of access" />
          <button class="btn sm primary" type="button" data-adm="grant" data-uid="${esc(u.uid)}" title="Access = today + these days">Set from today</button>
          <button class="btn sm" type="button" data-adm="extend" data-uid="${esc(u.uid)}" title="Add these days after the current end date">+ Extend</button>
        </div>
        <div class="adm-line">
          ${[30, 90, 180, 365].map((n) => `<button class="btn sm ghost" type="button" data-adm="preset" data-days="${n}" data-uid="${esc(u.uid)}">${n}d</button>`).join("")}
          <button class="btn sm danger" type="button" data-adm="cut" data-uid="${esc(u.uid)}">⛔ Cut access</button>
          <button class="btn sm" type="button" data-adm="reset" data-uid="${esc(u.uid)}" title="Go back to the normal free trial">↺ Default</button>
        </div>
        <input class="adm-note" type="text" maxlength="160" placeholder="Note (optional) – e.g. paid cash, demo user" value="${esc(note)}" aria-label="Note" />
      </div>
    </div>`;
  }).join("") : `<div class="empty"><div class="empty-ic">👥</div><h3>No users found</h3></div>`;
}
$("adminSearch").addEventListener("input", renderAdmin);

// keep what the admin has typed even if the list refreshes in the background
$("adminList").addEventListener("input", (e) => {
  const row = e.target.closest(".adm-row");
  if (!row) return;
  adminDrafts[row.dataset.uid] = { days: row.querySelector(".adm-days").value, note: row.querySelector(".adm-note").value };
});

async function adminSave(u, data, okMsg) {
  try {
    await withTimeout(updateDoc(doc(db, "advocates", u.uid), {
      ...data, accessUpdatedAt: serverTimestamp(), accessUpdatedBy: currentUser.email || currentUser.uid
    }), 20000, "Saving timed out. Check your internet connection.");
    delete adminDrafts[u.uid];
    toast(okMsg);
  } catch (err) {
    toast("Could not update: " + (err.message || err), 7000);
  }
}

$("adminList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-adm]");
  if (!b || !isAdmin) return;
  const u = adminUsers.find((x) => x.uid === b.dataset.uid);
  const row = b.closest(".adm-row");
  if (!u || !row) return;
  const act = b.dataset.adm;
  const input = row.querySelector(".adm-days");
  if (act === "preset") {
    input.value = b.dataset.days;
    adminDrafts[u.uid] = { days: input.value, note: row.querySelector(".adm-note").value };
    return;
  }
  const note = row.querySelector(".adm-note").value.trim();
  const n = Math.floor(Number(input.value));
  const who = u.name || u.email;
  const st = accessState(u.acc);

  if (act === "grant" || act === "extend") {
    if (!(n >= 1 && n <= 3650)) { toast("Enter the number of days (1 to 3650)."); input.focus(); return; }
    let base = Date.now();
    if (act === "extend" && st.status !== "expired" && st.end && st.end.getTime() > base) base = st.end.getTime();
    const end = new Date(base + n * DAY);
    adminSave(u, { accessUntil: Timestamp.fromDate(end), accessNote: note },
      `✔ ${who}: access until ${fmtDateObj(end)} (${n} day${n === 1 ? "" : "s"} ${act === "extend" ? "added" : "from today"})`);
  } else if (act === "cut") {
    if (!confirm(`Cut access for ${who} right now?\nTheir cases stay safe, but they cannot use the app until you give access again.`)) return;
    adminSave(u, { accessUntil: Timestamp.fromMillis(Date.now()), accessNote: note }, `⛔ ${who}: access cut`);
  } else if (act === "reset") {
    if (!confirm(`Reset ${who} to the default ${TRIAL_DAYS}-day free trial?`)) return;
    adminSave(u, { accessUntil: deleteField(), accessNote: note }, `↺ ${who}: back to the default trial`);
  }
});

/* =====================================================================
   misc
   ===================================================================== */
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("caseModal").classList.contains("hidden")) requestCloseCaseModal();
  if (!$("reportModal").classList.contains("hidden")) closeReport();
  if (!$("dateModal").classList.contains("hidden")) closeDateModal();
  if (!$("disposeModal").classList.contains("hidden")) closeDisposeModal();
  if (!$("viewModal").classList.contains("hidden")) closeViewModal();
  if (!$("disposalModal").classList.contains("hidden")) closeDisposalModal();
  if (!$("previewModal").classList.contains("hidden")) $("closePreview").click();
});

// Installable app (PWA / APK wrapper)
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
