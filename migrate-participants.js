"use strict";
// একবারই চালাবেন: পুরোনো participants থেকে WhatsApp/GameID সরিয়ে private node-এ রাখে।
// ব্যবহার: GOOGLE_APPLICATION_CREDENTIALS=serviceAccount.json node migrate-participants.js
const admin = require("firebase-admin");
admin.initializeApp({ databaseURL: "https://bangla-tour-x-default-rtdb.firebaseio.com" });
(async () => {
  const db = admin.database();
  const all = (await db.ref("tournaments").once("value")).val() || {};
  const up = {}; let n = 0;
  for (const [tid, t] of Object.entries(all)) {
    for (const [uid, p] of Object.entries((t && t.participants) || {})) {
      if (!p || (p.whatsapp === undefined && p.gameId === undefined)) continue;
      up[`tournament_private/${tid}/${uid}`] = { uid, playerName: p.playerName || "", gameId: p.gameId || "", ign: p.ign || "", whatsapp: p.whatsapp || "" };
      up[`tournaments/${tid}/participants/${uid}/whatsapp`] = null;
      up[`tournaments/${tid}/participants/${uid}/gameId`] = null;
      n++;
    }
  }
  if (n) await db.ref().update(up);
  console.log("migrated participants:", n);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
