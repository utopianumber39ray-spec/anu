# ANU

خلفية لوكيل شخصي واحد عبر Telegram، مبنية على **DSH فقط**. يملك ANU هوية المستخدم والمحادثة والسجل والطابور والملفات؛ لا توجد واجهة ويب أو REST عام للواجهة، ولا محرك ردود بديل.

## ما هو منفذ

- webhook محمي بسر Telegram، مع long polling للتطوير فقط.
- SQLite لإزالة تكرار التحديثات، وملكية المستخدمين والمحادثات، والطابور وoutbox.
- عامل DSH متسلسل، و`DSH_HOME` ثابت لكل مستخدم، وworkspace وجلسة جديدة لكل مهمة.
- نص وصور ومستندات حتى 10 MiB، وملفات نتائج محدودة من workspace فقط.
- أوامر `/start` و`/help` و`/new` و`/ads on` و`/ads off`.
- إعلان اختياري مستقل وموسوم بعد الإجابة؛ لا يدخل تاريخ المحادثة أو prompt.
- تقوية DSH تعطّل shell والوكلاء الفرعيين والجدولة الداخلية ومدير الإضافات، وترفض كل موافقة أو تصعيد.

التفاصيل في [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) و[docs/SECURITY.md](docs/SECURITY.md)، والقرار المنتجي والمراحل في [PLAN.md](PLAN.md).

## المتطلبات

- Node.js 24.9 أو أحدث.
- checkout لـ DSH. التكامل الحالي مثبت ومراجع على commit `ca33fd6843b205e279c7ccb6cb73a472c78f5760`، إصدار المستودع `0.2.2-rc.4`.
- بوت Telegram ونموذج OpenAI-compatible فعليان للتشغيل الخارجي.

## التهيئة

```bash
npm install
cp .env.example .env
```

عدّل `.env` محلياً ولا تلتزم به:

1. `TELEGRAM_BOT_TOKEN`: توكن البوت.
2. `ANU_DSH_REPO`: المسار المطلق لـ DSH.
3. `ANU_MODEL_ID` و`ANU_MODEL_BASE_URL` و`ANU_MODEL_API_KEY`: مسار النموذج.
4. عند webhook: سر عشوائي في `TELEGRAM_WEBHOOK_SECRET`، مثل ناتج `openssl rand -hex 32`، وعنوان HTTPS في `TELEGRAM_WEBHOOK_URL`.

المسارات الافتراضية `data/anu.db` و`data/workspaces` و`data/dsh-home` محلية ومهملة من Git.

## فحص DSH الحقيقي بلا prompt

```bash
npm run smoke:dsh
npm run smoke:dsh -- --source   # فقط لاختبار مسار المصدر صراحة
```

يشغّل عملية DSH، وينفذ JSON-RPC `initialize`، ثم `shutdown` وينظف العملية. لا يرسل رسالة للنموذج ولا يتصل بـ Telegram. النجاح يطبع `ANU_DSH_SMOKE_OK`.

## التشغيل

### تطوير عبر polling

احذف webhook أولاً؛ يمنع ANU تشغيل polling عند وجود webhook نشط:

```bash
# TELEGRAM_MODE=polling في .env
npm run telegram:webhook -- delete
npm run dev
```

### webhook

وفّر HTTPS عاماً يوجه إلى `POST /telegram/webhook`، ثم:

```bash
# TELEGRAM_MODE=webhook في .env
npm run telegram:webhook -- set
npm run telegram:webhook -- info
npm run build
npm start
```

الخادم يستمع افتراضياً على `127.0.0.1:8787`. لا تعرضه مباشرة بلا HTTPS ووكيل عكسي موثوق. `/healthz` و`/readyz` مساران تشغيليان فقط، وليسا API للمحادثة.

## أوامر المستخدم

| الأمر | السلوك |
|---|---|
| `/start` | تعريف بالبوت مع الحفاظ على الحساب والمحادثة |
| `/help` | عرض الأوامر |
| `/new` | أرشفة السياق النشط وبدء سياق جديد؛ يبقى السجل في SQLite |
| `/ads on` | السماح برسالة إعلانية مستقلة بعد الردود عند توفر محتوى |
| `/ads off` | إيقاف الإعلانات |
| `/ads` | عرض حالة الموافقة |

الإعلانات متوقفة افتراضياً، ولا يُرسل شيء عندما يكون `ANU_AD_TEXT` فارغاً. `ANU_AD_URL` اختياري ويجب أن يستخدم HTTPS.

## التحقق المحلي

```bash
npm run verify
```

يشغل TypeScript strict، واختبارات SQLite وDSH وTelegram والتكامل، والبناء، وفحص النطاق. الاختبارات الخارجية تستخدم بدائل وهمية ولا تحتاج مفاتيح أو شبكة. العلامات المتوقعة:

- `ANU_INTEGRATION_OK`
- `ANU_DSH_POLICY_OK`
- `ANU_TELEGRAM_OK`
- `ANU_SCOPE_OK`
- `ANU_VERIFY_OK`

## حدود صريحة

- نجاح `verify` يثبت منطق ANU، لا صلاحية توكن Telegram أو استجابة النموذج الحقيقي.
- نجاح `smoke:dsh` يثبت إقلاع DSH ومصافحته، لا إكمال prompt مدفوع.
- الرسائل الصوتية والمكالمات غير مدعومة؛ لا يوجد ادعاء تفريغ صوتي.
- التسليم الصادر at-least-once عند الانقطاع الغامض؛ Telegram لا يوفر idempotency key، لذلك لا يمكن وعد exactly-once.
- المهمة التي كان النموذج ينفذها أثناء انهيار الخادم تُعلّم فاشلة ولا تُعاد تلقائياً.
- عزل workspace ليس بديلاً عن container/VM إذا فُتحت أدوات أخطر لاحقاً.
