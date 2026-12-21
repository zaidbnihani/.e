# KingstonPass — Cloudflare Unified Deployment (`kingston.zmrt.online`)

هذا المجلد يحتوي على **الموقع الكامل باللون الأسود (بما يشمل سياسة الخصوصية وشروط الاستخدام) + وكيل التنزيلات والتحديثات من مستودع GitHub الخاص** لرفعهما معاً على الدومين الفرعي:

**`https://kingston.zmrt.online`**

## محتويات المجلد (والحزمة المضغوطة `kingston-zmrt-online.zip`)
- `worker.js`: يقدّم الموقع، وصفحات الخصوصية والشروط، وأمر التثبيت التلقائي `/install.sh`، وبيانات التحديث `/api/latest`، وبث ملفات GitHub الخاصة عبر `/download/*` دون كشف التوكن.
- `wrangler.toml`: إعدادات Cloudflare Worker + ربط الملفات الثابتة في مجلد `public/`.
- `public/index.html`: الموقع الرسمي باللون الأسود (عربي RTL + إنجليزي LTR، كشف تلقائي للنظام، دعم أندرويد و ChromeOS والأجهزة اللوحية، رمز QR، جدول توافق، أسئلة شائعة).
- `public/privacy.html`: صفحة سياسة الخصوصية (عربي + إنجليزي).
- `public/terms.html`: صفحة شروط الاستخدام (عربي + إنجليزي).
- `public/hero-dark.jpg`, `public/android-qr.svg`, `public/favicon.svg`: الصور والأيقونات الجاهزة.
- `public/_worker.js` و `public/_routes.json`: لتشغيل جميع مسارات `/download/*` و `/api/*` تلقائياً حتى عند الرفع على **Cloudflare Pages** (بدل خطأ 404).
- `public/.assetsignore`: يمنع رفع `_worker.js` و `_routes.json` كملفات عامة عند النشر عبر **Cloudflare Workers** (`wrangler deploy`).

> الحزمة المضغوطة `kingston-zmrt-online.zip` **لا تحتوي على أي توكنات أو أسرار**.

## أسماء المتغيرات والأسرار في Cloudflare
من لوحة Cloudflare: **Workers & Pages ← kingstonpass-downloads ← Settings ← Variables and Secrets**

| الاسم (Name) | النوع (Type) | القيمة (Value) |
| --- | --- | --- |
| `GITHUB_TOKEN` | **Secret** (مشفّر) | Fine-grained GitHub PAT بصلاحية `Contents: Read-only` على المستودع الخاص فقط |
| `GITHUB_OWNER` | Variable | `zaidbnihani` |
| `GITHUB_REPO` | Variable | `Pass` (عدّله إذا كان اسم مستودعك الخاص مختلفاً) |
| `ALLOWED_ORIGIN` | Variable | `https://kingston.zmrt.online` |

## خطوات النشر على Cloudflare
1. فك ضغط `kingston-zmrt-online.zip` وشغّل من داخل المجلد:
   ```sh
   npx wrangler login
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler deploy
   ```
   (أو ارفع المشروع وأضف المتغيرات الأربعة المذكورة أعلاه من لوحة Cloudflare.)
2. من **Settings ← Domains & Routes ← Add ← Custom Domain** أضف:
   ```
   kingston.zmrt.online
   ```
   Cloudflare يربط DNS وشهادة SSL تلقائياً خلال ثوانٍ.

## الروابط بعد النشر
- الموقع الرسمي: `https://kingston.zmrt.online`
- سياسة الخصوصية: `https://kingston.zmrt.online/privacy.html` (أو `/privacy`)
- شروط الاستخدام: `https://kingston.zmrt.online/terms.html` (أو `/terms`)
- أمر تثبيت وتحديث Linux & macOS: `curl -fsSL https://kingston.zmrt.online/install.sh | sh`
- فحص أحدث إصدار (يستخدمه تطبيق ويندوز): `https://kingston.zmrt.online/api/latest`
- قائمة جميع الإصدارات والملفات المتاحة: `https://kingston.zmrt.online/api/list`
- Android APK: `https://kingston.zmrt.online/download/android`
- Windows Installer: `https://kingston.zmrt.online/download/windows`
- Windows Portable: `https://kingston.zmrt.online/download/windows?portable=1`
- Browser Extension: `https://kingston.zmrt.online/download/extension`
- Linux AppImage: `https://kingston.zmrt.online/download/linux`
- Linux `.deb`: `https://kingston.zmrt.online/download/linux?pkg=deb`
- macOS `.dmg`: `https://kingston.zmrt.online/download/macos`
