# ETOUR — সিকিউরিটি ফিক্স (ডিপ্লয়ের ধাপ)

**ক্রম মানতে হবে।** Rules আগে দিলে অ্যাডমিন অ্যাপ আটকে যাবে।

## ১. নতুন release keystore (পুরোনো debug key পুড়ে গেছে)
```
keytool -genkeypair -v -keystore release.keystore -alias etour -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 release.keystore   # আউটপুট কপি করে নিচের secret-এ
```
GitHub → Settings → Secrets → Actions: `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS` (= etour), `KEY_PASSWORD`.
`release.keystore` কখনো রিপোতে দেবেন না। পুরোনো `debug.keystore` git history থেকেও মুছুন (BFG/git filter-repo)।
⚠️ সিগনেচার বদলালে বর্তমান ইউজাররা in-place আপডেট পাবে না: একবার আনইনস্টল → নতুন APK ইনস্টল। (Firebase অ্যাকাউন্ট ঠিক থাকে।)

## ২. অ্যাডমিন চিহ্নিত করা
Firebase Console → Realtime Database → `admins/<অ্যাডমিনের Firebase UID>` = `true`।
অ্যাডমিন অ্যাপ যে অ্যাকাউন্টে লগইন করে তার UID দিন। পেমেন্ট-ফরওয়ার্ডার (`XNXANIKPAY` লেখে) ক্লায়েন্ট-লগইন হলে তার UID-ও যোগ করুন; Admin SDK/সার্ভিস অ্যাকাউন্ট হলে লাগবে না।

## ৩. Functions
```
cd functions && npm install
openssl rand -hex 32 | firebase functions:secrets:set PUSH_ID_SALT
firebase functions:secrets:set ONESIGNAL_REST_API_KEY   # আগে থেকে থাকলে এড়িয়ে যান
firebase deploy --only functions
GOOGLE_APPLICATION_CREDENTIALS=serviceAccount.json node migrate-participants.js   # পুরোনো WhatsApp/GameID সরায়
```

## ৪. Rules (সবশেষে)
Rules Playground-এ আগে টেস্ট করুন (সাধারণ ইউজার দিয়ে `users/<uid>/deposit` লেখা ব্যর্থ হতে হবে), তারপর:
```
firebase deploy --only database
```

## ৫. অ্যাডমিন অ্যাপে যা বদলাতে হবে (সোর্স আমার কাছে নেই)
- WhatsApp/GameID এখন `tournament_private/{tid}/{uid}`-এ (participants-এ আর নেই)।
- প্রতিপক্ষ জমা না দিলে `match_results/{key}`-এ স্কোর ফাঁকা (`awaitingOpponent:true`); আসল স্কোর `match_submissions/{key}/{uid}`-এ।
- `withdraw_requests`-এ নতুন ফিল্ড: `walletDeducted`, `registeredPhone`, `numberMatchesProfile`।
- `app_settings/force_update.sha256` বাধ্যতামূলক — workflow-র Summary-তে APK-র SHA-256 ছাপা হয়।
- ভিডিও `reward` এখন সার্ভার হিসাব করে (ভিউ ঘোষণা তবুও যাচাই করতে হবে)।

## যা এখনো বাকি / যাচাই হয়নি
- Android build, CSP আর Functions কোনোটাই এখানে চালিয়ে দেখা যায়নি। প্রথমে টেস্ট ফোনে চালান। CSP-তে সমস্যা হলে `index.html`-এর `Content-Security-Policy` meta সরিয়ে কারণ খুঁজুন।
- ইমেইল ভেরিফিকেশন/মাল্টি-অ্যাকাউন্ট ঠেকানো যোগ হয়নি (প্রোডাক্ট সিদ্ধান্ত দরকার)।
- `targetSdk 34`, `GoogleSignIn` (deprecated), OneSignal `5.1.0` পিন — পরে আপডেট করুন।
- আইনি ঝুঁকি (এন্ট্রি ফি + প্রাইজ, ID বিক্রি) কোডে ঠিক হয় না।
