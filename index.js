"use strict";
/**
 * ETOUR backend. টাকা, ফি, ব্যালেন্স, রেজাল্ট, XP — সব এখন শুধু এখানে বদলায়।
 * ক্লায়েন্টকে Rules দিয়ে এসব node-এ লেখা বন্ধ করা আছে (database.rules.json)।
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onValueCreated, onValueUpdated } = require("firebase-functions/v2/database");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.database();
const TS = admin.database.ServerValue.TIMESTAMP;

const ONESIGNAL_KEY = defineSecret("ONESIGNAL_REST_API_KEY");
const PUSH_SALT = defineSecret("PUSH_ID_SALT");
const APP_ID = "cc3ee16e-2486-46b4-86de-f5118a66f03a";
const OPTS = { region: "us-central1", maxInstances: 20 };

const BD_PHONE = /^01[3-9]\d{8}$/;
const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const METHODS = ["bkash", "nagad", "rocket"];
const VE_TIERS = [[100000, 500], [75000, 375], [50000, 250], [35000, 175], [25000, 125], [15000, 75], [10000, 50], [7500, 38], [5000, 25], [3000, 15], [2000, 12], [1000, 10]];
const MISSIONS = ["my_matches", "leaderboard", "tournament"];

// ---------- helpers ----------
const need = (req) => {
  if (!req.auth || !req.auth.uid) throw new HttpsError("unauthenticated", "আগে লগইন করুন।");
  return req.auth.uid;
};
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const bnDate = () => new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" });
const dhakaKey = (off = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date(Date.now() + off * 864e5));
const pushId = (uid, salt) => crypto.createHmac("sha256", salt).update(uid).digest("hex").slice(0, 32);

async function loadUser(uid, opts) {
  const u = (await db.ref(`users/${uid}`).once("value")).val();
  if (!u) throw new HttpsError("failed-precondition", "ইউজার প্রোফাইল পাওয়া যায়নি। অ্যাপ বন্ধ করে আবার খুলুন।");
  if (u.banned === true) throw new HttpsError("permission-denied", "আপনার অ্যাকাউন্ট ব্যান করা আছে।");
  // ফোন ব্যান: এই ইউজারের চেনা কোনো ফোন ব্যান হলে টাকার কাজ বন্ধ
  const ids = Object.keys((await db.ref(`user_devices/${uid}`).once("value")).val() || {});
  for (const d of ids) {
    if ((await db.ref(`banned_devices/${d}`).once("value")).exists())
      throw new HttpsError("permission-denied", "এই ফোন ব্যান করা আছে।");
  }
  if (opts && opts.needDevice && !ids.length)
    throw new HttpsError("failed-precondition", "অ্যাপ বন্ধ করে আবার খুলুন, তারপর চেষ্টা করুন।");
  return u;
}

async function rateLimit(uid, name, max, windowMs) {
  const r = await db.ref(`rate_limits/${uid}/${name}`).transaction((c) => {
    const now = Date.now();
    if (!c || now - c.start > windowMs) return { n: 1, start: now };
    if (c.n >= max) return; // abort
    return { n: c.n + 1, start: c.start };
  });
  if (!r.committed) throw new HttpsError("resource-exhausted", "অনেক বেশি চেষ্টা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।");
}

async function logTx(uid, obj) {
  const ref = db.ref(`transactions/${uid}`).push();
  await ref.set({ ...obj, date: bnDate(), ts: TS });
  return ref.key;
}

// ---------- সাম্প্রতিক সম্পন্ন লেনদেন (অ্যাপে বিশ্বাস বাড়াতে) ----------
// শুধু নাম (আংশিক গোপন), মাধ্যম, পরিমাণ ও সময় থাকে। ইউজার ID, নম্বর, ইমেইল কখনো নয়।
function maskName(n) {
  const a = Array.from(String(n || "").trim().split(/\s+/)[0] || "User");
  if (a.length <= 2) return a[0] + "***";
  return a.slice(0, 2).join("") + "***" + a[a.length - 1];
}
async function publicActivity(id, type, name, amount, method) {
  try {
    const a = Math.floor(Number(amount));
    if (!(a > 0) || !METHODS.includes(String(method).toLowerCase())) return;
    const ref = db.ref("public_activity");
    await ref.child(id).set({ n: maskName(name), t: type, a, m: String(method).toLowerCase(), ts: TS });
    if (Math.random() < 0.1) { // পুরোনো এন্ট্রি মুছে ছোট রাখা: শেষ ৬০টি থাকে
      const snap = await ref.orderByKey().limitToLast(60).once("value");
      const keys = Object.keys(snap.val() || {});
      if (keys.length >= 60) {
        const old = await ref.orderByKey().endAt(keys[0]).once("value");
        const up = {};
        Object.keys(old.val() || {}).forEach((k) => { if (k !== keys[0]) up[k] = null; });
        if (Object.keys(up).length) await ref.update(up);
      }
    }
  } catch (e) { console.warn("public_activity failed", e); }
}
async function notify(uid, title, body, type, extra) {
  try {
    await db.ref(`notifications/${uid}`).push({ title, body, type, time: bnDate(), ts: TS, read: false, ...(extra || {}) });
  } catch (e) { console.warn("notify failed", e); }
}
async function syncBonus(uid, total, name) {
  await db.ref(`player_stats/${uid}`).transaction((cur) => {
    const s = cur || {};
    return { ...s, username: s.username || name || "Player", bonusXp: Math.max(Number(s.bonusXp) || 0, Number(total) || 0) };
  });
}

// ---------- ০. ফোন নিবন্ধন / ফোন ব্যান ----------
exports.registerDevice = onCall(OPTS, async (req) => {
  const uid = need(req);
  const id = String((req.data && req.data.deviceId) || "");
  if (!/^[0-9a-f]{64}$/.test(id)) throw new HttpsError("invalid-argument", "ডিভাইস আইডি ঠিক নেই।");
  await rateLimit(uid, "device", 30, 24 * 3600e3);
  await db.ref(`devices/${id}/uids/${uid}`).set(TS);
  if ((await db.ref(`banned_devices/${id}`).once("value")).exists()) {
    const ex = (await db.ref(`users/${uid}`).once("value")).exists();
    if (ex) await db.ref(`users/${uid}`).update({ banned: true, banReason: "এই ফোন আগে নিয়ম ভাঙার কারণে ব্যান করা হয়েছে।", bannedAt: Date.now() });
    throw new HttpsError("permission-denied", "এই ফোন ব্যান করা হয়েছে।");
  }
  await db.ref(`user_devices/${uid}/${id}`).set(true);
  return { ok: true };
});

// ---------- ১. ডিপোজিট ----------
async function findPayment(trx) {
  const ref = db.ref("XNXANIKPAY");
  for (const q of [trx, trx.toUpperCase(), trx.toLowerCase()]) {
    const s = await ref.orderByChild("txid").equalTo(q).limitToFirst(1).once("value");
    if (s.exists()) return Object.values(s.val())[0];
  }
  const s = await ref.limitToLast(3000).once("value");
  let found = null;
  s.forEach((c) => {
    const p = c.val();
    if (p && p.txid && String(p.txid).toLowerCase() === trx.toLowerCase()) found = p;
  });
  return found;
}

exports.verifyDeposit = onCall(OPTS, async (req) => {
  const uid = need(req);
  const trx = String(req.data && req.data.trxId || "").replace(/\s+/g, "");
  const method = METHODS.includes(req.data && req.data.method) ? req.data.method : "bkash";
  if (!/^[A-Za-z0-9]{6,24}$/.test(trx)) throw new HttpsError("invalid-argument", "Transaction ID তে শুধু ইংরেজি অক্ষর ও সংখ্যা থাকবে (৬-২৪ অক্ষর)।");
  const depUser = await loadUser(uid, { needDevice: true });
  await rateLimit(uid, "deposit", 10, 3600e3);

  const found = await findPayment(trx);
  if (!found) throw new HttpsError("not-found", "এই Transaction ID টি পাওয়া যায়নি। টাকা পাঠানোর পর কয়েক মিনিট সময় লাগতে পারে।");
  const amount = Number(found.amount);
  const key = String(found.txid);
  if (!(amount > 0) || !isFinite(amount) || amount > 200000 || !/^[A-Za-z0-9]+$/.test(key))
    throw new HttpsError("failed-precondition", "এই পেমেন্টটি যাচাই করা যায়নি। অ্যাডমিনের সাথে যোগাযোগ করুন।");

  // একই TrxID শুধু একজনের: claim আটকানো (ক্লায়েন্ট আর কখনো এই node লিখতে/মুছতে পারে না)
  const claim = await db.ref(`Auto Pay/${key}`).transaction((cur) =>
    cur === null ? { amount, usedBy: uid, time: TS } : (cur.usedBy === uid ? cur : undefined));
  if (!claim.committed) throw new HttpsError("already-exists", "এই Transaction ID আগেই ব্যবহার করা হয়েছে।");

  // ক্রেডিট + "এই TrxID ক্রেডিট হয়েছে" চিহ্ন — একই transaction-এ, তাই exactly-once
  const r = await db.ref(`users/${uid}`).transaction((cur) => {
    if (cur === null) return cur;
    const done = cur.creditedTx || {};
    if (done[key]) return; // আগেই ক্রেডিট হয়েছে
    cur.deposit = (Number(cur.deposit) || 0) + amount;
    cur.creditedTx = { ...done, [key]: Date.now() };
    return cur;
  });
  if (r.committed) {
    await logTx(uid, { type: "Deposit (Auto)", amount, method, status: "Success", txID: trx });
    await notify(uid, "💰 ডিপোজিট সফল", `আপনার ৳${amount} ডিপোজিট ওয়ালেটে যোগ হয়েছে।`, "deposit_success");
    await publicActivity("d_" + key, "deposit", depUser && depUser.username, amount, method);
  }
  return { ok: true, amount };
});

// ---------- ২. টুর্নামেন্টে জয়েন ----------
exports.joinTournament = onCall(OPTS, async (req) => {
  const uid = need(req);
  const d = req.data || {};
  const tid = str(d.tid, 64);
  const playerName = str(d.playerName, 40), gameId = str(d.gameId, 30), ign = str(d.ign, 40), whatsapp = str(d.whatsapp, 14);
  if (!SAFE_KEY.test(tid)) throw new HttpsError("invalid-argument", "টুর্নামেন্ট ঠিক নেই।");
  if (!playerName || !gameId || !ign) throw new HttpsError("invalid-argument", "নাম, Game ID ও IGN দিন।");
  if (!BD_PHONE.test(whatsapp)) throw new HttpsError("invalid-argument", "সঠিক WhatsApp নম্বর দিন।");
  await loadUser(uid, { needDevice: true });
  await rateLimit(uid, "join", 20, 3600e3);

  const t = (await db.ref(`tournaments/${tid}`).once("value")).val();
  if (!t) throw new HttpsError("not-found", "টুর্নামেন্ট পাওয়া যায়নি।");
  if (!["registration_open", "upcoming"].includes(t.status)) throw new HttpsError("failed-precondition", "এই টুর্নামেন্টে এখন আর জয়েন করা যাবে না।");
  if ((await db.ref(`tournaments/${tid}/participants/${uid}`).once("value")).exists())
    throw new HttpsError("already-exists", "আপনি ইতোমধ্যে এই টুর্নামেন্টে জয়েন করেছেন।");

  const fee = Math.max(0, Number(t.entryFee) || 0);
  const max = Number(t.maxPlayers) || 0;
  const slotRef = db.ref(`tournaments/${tid}/currentPlayers`);
  const releaseSeat = () => slotRef.transaction((c) => Math.max((Number(c) || 0) - 1, 0));

  // ১) সিট আটকানো
  const slot = await slotRef.transaction((c) => {
    const n = Number(c) || 0;
    if (max && n >= max) return;
    return n + 1;
  });
  if (!slot.committed) throw new HttpsError("failed-precondition", "এই টুর্নামেন্টের সব সিট পূর্ণ হয়ে গেছে।");

  // ২) ফি কাটা + "জয়েন করেছে" চিহ্ন (একই transaction — দুই ডিভাইস থেকে একসাথে করলেও একবারই কাটবে)
  let charge = null;
  const userRef = db.ref(`users/${uid}`);
  try {
    const r = await userRef.transaction((cur) => {
      if (cur === null) return cur;
      if (cur.joinedTournaments && cur.joinedTournaments[tid]) return;
      const dep = Number(cur.deposit) || 0, win = Number(cur.winning) || 0;
      if (dep + win < fee) return;
      const fromD = Math.min(dep, fee), fromW = fee - fromD;
      cur.deposit = dep - fromD;
      cur.winning = win - fromW;
      cur.joinedTournaments = { ...(cur.joinedTournaments || {}), [tid]: { fee, fromD, fromW, at: Date.now() } };
      return cur;
    });
    if (!r.committed) {
      const v = r.snapshot.val();
      await releaseSeat();
      if (v && v.joinedTournaments && v.joinedTournaments[tid]) throw new HttpsError("already-exists", "আপনি ইতোমধ্যে এই টুর্নামেন্টে জয়েন করেছেন।");
      throw new HttpsError("failed-precondition", `ব্যালেন্স কম। এন্ট্রি ফি ৳${fee}। আগে Add Money করুন।`);
    }
    charge = r.snapshot.val().joinedTournaments[tid];
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    await releaseSeat();
    throw new HttpsError("internal", "জয়েন করা যায়নি, আবার চেষ্টা করুন।");
  }

  // ৩) প্লেয়ার যোগ — ব্যর্থ হলে ফি ও সিট ফেরত
  try {
    await db.ref().update({
      [`tournaments/${tid}/participants/${uid}`]: { uid, playerName, ign, joinedAt: bnDate(), joinedBy: uid },
      [`tournament_private/${tid}/${uid}`]: { uid, playerName, gameId, ign, whatsapp },
    });
  } catch (e) {
    console.error("join write failed, refunding", e);
    await userRef.transaction((cur) => {
      if (cur === null) return cur;
      const m = cur.joinedTournaments && cur.joinedTournaments[tid];
      if (!m) return cur;
      cur.deposit = (Number(cur.deposit) || 0) + (m.fromD || 0);
      cur.winning = (Number(cur.winning) || 0) + (m.fromW || 0);
      delete cur.joinedTournaments[tid];
      return cur;
    });
    await releaseSeat();
    throw new HttpsError("internal", "জয়েন করা যায়নি। টাকা কাটা গেলে তা ফেরত দেওয়া হয়েছে।");
  }

  try {
    await db.ref(`player_stats/${uid}/tournaments`).transaction((c) => (Number(c) || 0) + 1);
    await logTx(uid, { type: "Tournament Join", amount: fee, method: "Wallet", status: "Success", tournamentId: tid });
    await notify(uid, "⚽ টুর্নামেন্টে জয়েন সম্পন্ন", `আপনি "${t.name || "Tournament"}" টুর্নামেন্টে জয়েন করেছেন। শুভকামনা!`, "tournament_joined", { tournamentId: tid });
  } catch (e) { console.warn("post-join bookkeeping failed", e); }
  return { ok: true, fee };
});

// ---------- ৩. উইথড্র ----------
exports.requestWithdraw = onCall(OPTS, async (req) => {
  const uid = need(req);
  const d = req.data || {};
  const amount = Math.floor(Number(d.amount));
  const method = String(d.method || "").toLowerCase();
  const number = str(d.number, 14);
  if (!METHODS.includes(method)) throw new HttpsError("invalid-argument", "পেমেন্ট মাধ্যম ঠিক নেই।");
  if (!BD_PHONE.test(number)) throw new HttpsError("invalid-argument", "সঠিক মোবাইল নম্বর দিন।");
  if (!Number.isFinite(amount) || amount < 100) throw new HttpsError("invalid-argument", "সর্বনিম্ন ১০০ টাকা উইথড্র করা যায়।");
  if (amount > 50000) throw new HttpsError("invalid-argument", "এক রিকোয়েস্টে সর্বোচ্চ ৫০,০০০ টাকা।");
  const user = await loadUser(uid, { needDevice: true });
  await rateLimit(uid, "withdraw", 5, 24 * 3600e3);

  const r = await db.ref(`users/${uid}`).transaction((cur) => {
    if (cur === null) return cur;
    const w = Number(cur.winning) || 0;
    if (w < amount) return;
    cur.winning = w - amount;
    cur.lastWithdrawAt = Date.now();
    return cur;
  });
  if (!r.committed) throw new HttpsError("failed-precondition", "আপনার Winning ব্যালেন্স যথেষ্ট নয়।");

  const reqRef = db.ref("withdraw_requests").push();
  try {
    await reqRef.set({
      userId: uid,
      userName: str(user.username || (req.auth.token && req.auth.token.name) || "Unknown", 60),
      userEmail: (req.auth.token && req.auth.token.email) || user.email || "",
      amount, method, mobileNumber: number,
      registeredPhone: user.phone || "",
      numberMatchesProfile: !!user.phone && user.phone === number,
      walletDeducted: true,
      status: "pending", timestamp: bnDate(), requestedAt: TS,
    });
  } catch (e) {
    console.error("withdraw write failed, refunding", e);
    await db.ref(`users/${uid}/winning`).transaction((c) => (Number(c) || 0) + amount);
    throw new HttpsError("internal", "রিকোয়েস্ট পাঠানো যায়নি। কাটা টাকা ফেরত দেওয়া হয়েছে।");
  }
  try { await logTx(uid, { type: "Withdraw Request", amount, method, number, status: "Pending", requestId: reqRef.key }); } catch (e) { console.warn(e); }
  return { ok: true, requestId: reqRef.key };
});


// অ্যাডমিন উইথড্র সম্পন্ন করলে (status pending থেকে সফল) সাম্প্রতিক তালিকায় যোগ হয়
exports.publicWithdrawFeed = onValueUpdated({ ...OPTS, ref: "/withdraw_requests/{id}" }, async (event) => {
  const b = event.data.before.val() || {}, a = event.data.after.val() || {};
  const ok = (x) => /success|approve|paid|complete|done/i.test(String(x || ""));
  if (ok(b.status) || !ok(a.status)) return;
  await publicActivity("w_" + event.params.id, "withdraw", a.userName, a.amount, a.method);
});

// ---------- ৪. XP: স্ট্রিক ও মিশন (সার্ভারের তারিখে) ----------
exports.dailyCheckin = onCall(OPTS, async (req) => {
  const uid = need(req);
  const user = await loadUser(uid);
  const today = dhakaKey(0), yesterday = dhakaKey(-1);
  let awarded = null;
  const r = await db.ref(`users/${uid}`).transaction((cur) => {
    if (!cur || cur.streakLast === today) return;
    const prev = Number(cur.streakCount) || 0;
    const count = cur.streakLast === yesterday ? prev + 1 : 1;
    const reward = Math.min(count, 7) * 10;
    awarded = { count, reward };
    return { ...cur, streakCount: count, streakLast: today, bonusXp: (Number(cur.bonusXp) || 0) + reward };
  });
  const s = r.snapshot.val() || {};
  if (r.committed && awarded) await syncBonus(uid, s.bonusXp, user.username);
  return { awarded: r.committed ? awarded : null, state: { streakCount: s.streakCount || 0, streakLast: s.streakLast || "", bonusXp: s.bonusXp || 0 } };
});

exports.completeMission = onCall(OPTS, async (req) => {
  const uid = need(req);
  const key = String(req.data && req.data.key || "");
  if (!MISSIONS.includes(key)) throw new HttpsError("invalid-argument", "মিশন ঠিক নেই।");
  const user = await loadUser(uid);
  const today = dhakaKey(0);
  let awarded = false;
  const r = await db.ref(`users/${uid}`).transaction((cur) => {
    if (!cur) return;
    const p = cur.dailyMissionDate === today && cur.dailyMissionProgress && typeof cur.dailyMissionProgress === "object" ? { ...cur.dailyMissionProgress } : {};
    if (p[key]) return;
    p[key] = true; awarded = true;
    return { ...cur, dailyMissionDate: today, dailyMissionProgress: p, bonusXp: (Number(cur.bonusXp) || 0) + 10 };
  });
  const s = r.snapshot.val() || {};
  if (r.committed && awarded) await syncBonus(uid, s.bonusXp, user.username);
  return { awarded: r.committed && awarded, state: { bonusXp: s.bonusXp || 0, dailyMissionDate: s.dailyMissionDate || "", dailyMissionProgress: s.dailyMissionProgress || {} } };
});

// ---------- ৫. ম্যাচ রেজাল্ট ----------
exports.submitMatchResult = onCall(OPTS, async (req) => {
  const uid = need(req);
  const d = req.data || {};
  const tid = str(d.tid, 64), round = str(d.round, 64), mid = str(d.mid, 64);
  if (![tid, round, mid].every((x) => SAFE_KEY.test(x))) throw new HttpsError("invalid-argument", "ম্যাচ ঠিক নেই।");
  const myScore = Number.parseInt(d.myScore, 10), oppScore = Number.parseInt(d.oppScore, 10);
  if (![myScore, oppScore].every((n) => Number.isInteger(n) && n >= 0 && n <= 99)) throw new HttpsError("invalid-argument", "স্কোর ০ থেকে ৯৯ এর মধ্যে হতে হবে।");
  const screenshot = str(d.screenshot, 300), note = str(d.note, 300);
  if (screenshot && !/^https:\/\//i.test(screenshot)) throw new HttpsError("invalid-argument", "Screenshot URL অবশ্যই https:// দিয়ে শুরু হতে হবে।");
  const user = await loadUser(uid);
  await rateLimit(uid, "result", 30, 3600e3);

  const key = `${tid}_${round}_${mid}`;
  const bm = (await db.ref(`brackets/${tid}/${round}/${mid}`).once("value")).val();
  if (!bm || (bm.player1Id !== uid && bm.player2Id !== uid)) throw new HttpsError("permission-denied", "আপনি এই ম্যাচের প্লেয়ার নন।");
  const existing = (await db.ref(`match_results/${key}`).once("value")).val();
  if (bm.matchStatus === "completed" || bm.status === "completed" || bm.winner || (existing && String(existing.status || "").toLowerCase() === "approved"))
    throw new HttpsError("failed-precondition", "এই ম্যাচের রেজাল্ট আগেই চূড়ান্ত হয়ে গেছে।");

  const slot = bm.player1Id === uid ? "player1" : "player2";
  const score1 = slot === "player1" ? myScore : oppScore;
  const score2 = slot === "player1" ? oppScore : myScore;

  // দুজন একসাথে জমা দিলেও কেউ কারো সাবমিশন মুছবে না — প্রতি প্লেয়ারের আলাদা key, transaction-এ
  const sr = await db.ref(`match_submissions/${key}`).transaction((cur) => {
    cur = cur || {};
    if (cur[uid]) return;
    if (Object.keys(cur).length >= 2) return;
    cur[uid] = { score1, score2, slot, name: user.username || "Player", screenshot, note, at: Date.now() };
    return cur;
  });
  if (!sr.committed) throw new HttpsError("already-exists", "আপনি আগেই এই ম্যাচের রেজাল্ট দিয়েছেন।");
  const subs = sr.snapshot.val();
  const ids = Object.keys(subs);

  const base = {
    matchId: key, tournamentId: tid, round, bracketMatchId: mid,
    player1Name: bm.player1 || null, player2Name: bm.player2 || null,
    player1Id: bm.player1Id || null, player2Id: bm.player2Id || null,
    submittedBy: uid, submittedUids: Object.fromEntries(ids.map((k) => [k, true])),
    submittedByName: user.username || "Player", submittedAt: bnDate(),
  };
  let status = "pending_verification", result;
  if (ids.length < 2) {
    // প্রতিপক্ষ না দেওয়া পর্যন্ত স্কোর সবার কাছ থেকে লুকানো (কপি ঠেকাতে); অ্যাডমিন match_submissions-এ দেখবে
    result = { ...base, status, awaitingOpponent: true, p1Submitted: null, p2Submitted: null, screenshot: "", note: "" };
  } else {
    const s1 = subs[bm.player1Id], s2 = subs[bm.player2Id];
    if (!s1 || !s2) throw new HttpsError("internal", "ম্যাচের তথ্য মেলেনি। অ্যাডমিনের সাথে যোগাযোগ করুন।");
    if (s1.score1 !== s2.score1 || s1.score2 !== s2.score2) status = "disputed";
    result = {
      ...base, status, score1: s1.score1, score2: s1.score2,
      p1Submitted: `${s1.score1}-${s1.score2}`, p2Submitted: `${s2.score1}-${s2.score2}`,
      screenshot: s1.screenshot || s2.screenshot || "", note: s1.note || s2.note || "",
    };
  }
  const updates = { [`match_results/${key}`]: result };
  if (status === "disputed") {
    updates[`brackets/${tid}/${round}/${mid}/matchStatus`] = "disputed";
    updates[`brackets/${tid}/${round}/${mid}/dispute`] = true;
  }
  await db.ref().update(updates);
  await db.ref("admin_notifications").push({ type: "result_submitted", matchId: key, tournamentId: tid, status, time: bnDate(), ts: TS });
  return { ok: true, status };
});

// ---------- ৬. ভিডিও আয় ----------
exports.submitVideo = onCall(OPTS, async (req) => {
  const uid = need(req);
  const user = await loadUser(uid);
  const cfg = (await db.ref("app_settings/video_earn").once("value")).val() || {};
  if (cfg.enabled === false) throw new HttpsError("failed-precondition", "ভিডিও আয় ফিচারটি এখন বন্ধ আছে।");
  let u;
  try { u = new URL(str(req.data && req.data.link, 300)); } catch (e) { throw new HttpsError("invalid-argument", "সঠিক TikTok ভিডিও লিংক দিন।"); }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (u.protocol !== "https:" || !(host === "tiktok.com" || host.endsWith(".tiktok.com")))
    throw new HttpsError("invalid-argument", "শুধু https://www.tiktok.com/... লিংক চলবে।");
  const m = u.pathname.match(/^\/@([\w.]{1,40})\/video\/(\d{8,25})/);
  if (!m) throw new HttpsError("invalid-argument", "পুরো ভিডিও লিংক দিন (tiktok.com/@আইডি/video/সংখ্যা)। ছোট (vm.tiktok.com) লিংক চলবে না।");
  const views = Math.floor(Number(req.data && req.data.views));
  if (!Number.isFinite(views) || views < 1000 || views > 1e9) throw new HttpsError("invalid-argument", "কমপক্ষে ১,০০০ ভিউ হলে সাবমিট করা যাবে।");
  const stats = (await db.ref(`video_stats/${uid}`).once("value")).val() || {};
  if ((Number(stats.lockUntil) || 0) > Date.now()) throw new HttpsError("failed-precondition", "পরপর ৩টি ভিডিও বাতিল হওয়ায় ২৪ ঘণ্টা সাবমিট বন্ধ আছে।");
  await rateLimit(uid, "video", 10, 24 * 3600e3);

  const linkKey = "v" + m[2];
  const claim = await db.ref(`video_links/${linkKey}`).transaction((cur) => (cur === null ? { uid, time: TS } : undefined));
  if (!claim.committed) throw new HttpsError("already-exists", "এই ভিডিও লিংক আগেই জমা হয়েছে।");
  const tier = VE_TIERS.find((x) => views >= x[0]);
  const reward = tier ? tier[1] : 0; // reward সার্ভার হিসাব করে — ক্লায়েন্টের পাঠানো সংখ্যা কখনো ধরা হয় না
  try {
    await db.ref(`video_submissions/${uid}`).push({
      link: `https://www.tiktok.com/@${m[1]}/video/${m[2]}`, linkKey, views, reward, tiktokHandle: m[1],
      status: "pending", userName: str(user.username, 60), userEmail: (req.auth.token && req.auth.token.email) || "", createdAt: Date.now(),
    });
  } catch (e) {
    await db.ref(`video_links/${linkKey}`).remove();
    throw new HttpsError("internal", "সাবমিট হয়নি। আবার চেষ্টা করুন।");
  }
  return { ok: true, reward };
});

// ---------- ৭. মার্কেটপ্লেস: সেলারের Accept/Reject ----------
exports.respondMarketplaceOffer = onCall(OPTS, async (req) => {
  const uid = need(req);
  const id = str(req.data && req.data.listingId, 64);
  const decision = req.data && req.data.decision;
  if (!SAFE_KEY.test(id) || !["accept", "reject"].includes(decision)) throw new HttpsError("invalid-argument", "অনুরোধ ঠিক নেই।");
  await loadUser(uid);
  const lst = (await db.ref(`id_marketplace/listings/${id}`).once("value")).val();
  const offer = lst && lst.adminOffer;
  if (!lst || lst.sellerUid !== uid || !offer || offer.status !== "pending") throw new HttpsError("failed-precondition", "এই প্রস্তাবটি এখন আর নেই।");
  const now = Date.now();
  const L = `id_marketplace/listings/${id}`, P = `id_marketplace/public_listings/${id}`, S = `id_marketplace/seller_views/${uid}/${id}`;
  if (decision === "accept") {
    const done = { ...offer, status: "accepted", respondedAt: now };
    await db.ref().update({
      [`${L}/status`]: "approved", [`${L}/adminOffer`]: done,
      [`${L}/deal`]: { sellerPayout: offer.sellerPayout, buyerTotal: offer.buyerTotal, commission: offer.commission, updatedAt: now }, [`${L}/updatedAt`]: now,
      [`${P}/status`]: "approved", [`${P}/askingPrice`]: offer.buyerTotal, [`${P}/sellerPayout`]: offer.sellerPayout, [`${P}/adminCommission`]: offer.commission, [`${P}/sellerUid`]: uid, [`${P}/updatedAt`]: now,
      [`${S}/status`]: "approved", [`${S}/askingPrice`]: offer.sellerPayout, [`${S}/adminOffer`]: done, [`${S}/updatedAt`]: now,
    });
  } else {
    const rej = { ...offer, status: "rejected", respondedAt: now };
    await db.ref().update({
      [`${L}/status`]: "rejected_by_seller", [`${L}/adminOffer`]: rej, [`${L}/updatedAt`]: now,
      [`${P}/status`]: "rejected_by_seller", [`${P}/updatedAt`]: now,
      [`${S}/status`]: "rejected_by_seller", [`${S}/adminOffer`]: rej, [`${S}/updatedAt`]: now,
    });
  }
  return { ok: true };
});

// ---------- ৮. পুশ ----------
exports.getPushId = onCall({ ...OPTS, secrets: [PUSH_SALT] }, async (req) => {
  const uid = need(req);
  return { id: pushId(uid, PUSH_SALT.value()) };
});

exports.pushOnNotification = onValueCreated(
  { ref: "/notifications/{uid}/{nid}", secrets: [ONESIGNAL_KEY, PUSH_SALT], region: "us-central1", maxInstances: 10 },
  async (event) => {
    const n = event.data.val();
    if (!n || typeof n !== "object" || typeof n.title !== "string" || !n.title) return;
    try {
      const res = await fetch("https://api.onesignal.com/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Key " + ONESIGNAL_KEY.value() },
        body: JSON.stringify({
          app_id: APP_ID,
          target_channel: "push",
          // UID নয়, গোপন salt দিয়ে বানানো আইডি: UID জানলেও অন্যের পুশ ধরা যায় না
          include_aliases: { external_id: [pushId(event.params.uid, PUSH_SALT.value())] },
          headings: { en: n.title.slice(0, 100) },
          contents: { en: String(n.body || "").slice(0, 300) },
          data: { type: String(n.type || "").slice(0, 40), tournamentId: String(n.tournamentId || "").slice(0, 64) },
        }),
      });
      if (!res.ok) console.error("OneSignal error", res.status, await res.text());
    } catch (e) { console.error("OneSignal fetch failed", e); }
  }
);

// ডিসপিউট মেসেজ এলে অ্যাডমিনকে জানানো (ক্লায়েন্ট আর admin_notifications লিখতে পারে না)
exports.onDisputeMessage = onValueCreated(
  { ref: "/dispute_messages/{key}/{mid}", region: "us-central1", maxInstances: 5 },
  async (event) => {
    const m = event.data.val();
    if (!m || m.role === "admin") return;
    await db.ref("admin_notifications").push({ type: "dispute_message", matchId: event.params.key, time: bnDate(), ts: TS });
  }
);
