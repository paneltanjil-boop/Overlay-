# ETOUR v19 — নতুন অ্যাপের ওপর (পুরোনো অ্যাপ থেকে কিছু নেওয়া হয়নি)
## লগইন/বাটন কেন কাজ করছিল না (মূল কারণ)
নতুন অ্যাপের index.html `/assets/vendor/sweetalert2.all.min.js` ও `material-ui.min.css` লোকাল ফাইল খুঁজত, যা রিপোতে/APK-তে ছিল না। ফলে "Swal is not defined" হয়ে লগইনসহ সব পপআপ/বাটন বন্ধ ছিল।
এখন এগুলো jsdelivr CDN থেকে লোড হয় (CSP-তেও অনুমতি দেওয়া হয়েছে)।
## সাম্প্রতিক ৫টি লেনদেন কোথায়
Add Money ও Withdraw — দুই পেজেই "সাম্প্রতিক ৫টি লেনদেন" বক্স (নাম আংশিক গোপন)।
দেখাতে হলে একবার Firebase deploy: index.js + database.rules.json (`firebase deploy --only functions,database`)। না করলে বক্স লুকানো থাকে, অ্যাপ ঠিক চলে।
- CSP-তে apis.google.com/accounts.google.com যোগ (Firebase লগইনের জন্য)।
