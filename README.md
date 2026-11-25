# ANU

خلفية لوكيل شخصي واحد عبر Telegram، مبنية على **Hermes Agent** فقط. يملك ANU هوية المستخدم والمحادثة والسجل والطابور والملفات؛ لا توجد واجهة ويب أو REST عام للواجهة، ولا محرك ردود بديل.

## ما بُني فعلاً

- webhook محمي بسر Telegram؛ وlong polling للتطوير فقط.
- SQLite لإزالة تكرار التحديثات، وملكية المستخدمين والمحادثات، والطابور وoutbox.
- **Hermes** هو المحرك الوحيد، ويعمل بوضع one-shot مع `"terminal"` و`"web"` و`"skills"`؛ أي أن `bash` متاح داخل مهمة الوكيل.
- **حقن سياق صريح في كل تشغيل**: هوية «أنو»، المهارات المختارة، سجل المحادثة، بيانات المستخدم، والرسالة الحالية تُرسل داخل prompt، ولا يُترك فهم الوكيل لمصادفة قراءة ملف.
- صلاحيات مرتبطة بمستخدم/مشروع محدد: أي مسار خارج workspace المستخدم أو `HERMES_HOME` الخاص به يُرفض ويُفشل التشغيل.
- `HERMES_HOME` مستقل لكل مستخدم، وworkspace منفصل لكل مهمة، وبيئة عملية محدودة.
- نص وصور ومستندات ضمن حد 10 MiB، وملفات نتائج تُجمع من workspace فقط.
- أوامر `/start` و`/help` و`/new` و`/ads on|off`.
- إعلان اختياري مستقل وموسوم، لا يدخل prompt ولا سجل المحادثة ولا إجابة الوكيل.
- لا ردود مصطنعة عند غياب النموذج.

## المتطلبات

- Node.js 24.9 أو أحدث.
- Hermes Agent مثبت وقابل للتنفيذ عبر `ANU_HERMES_BIN` (الافتراضي `/home/ai/.local/bin/hermes`).
- بوت Telegram ومسار نموذج OpenAI-compatible فعليان للتشغيل الخارجي.

## التهيئة

```bash
npm install
cp .env.example .env
```

اضبط `.env` محلياً ولا تلتزم به:

1. `TELEGRAM_BOT_TOKEN` و`TELEGRAM_WEBHOOK_SECRET`.
2. `ANU_HERMES_BIN` و`ANU_HERMES_HOME_ROOT`.
3. `ANU_MODEL_ID` و`ANU_MODEL_BASE_URL` و`ANU_MODEL_API_KEY`.

المسارات الافتراضية `data/anu.db` و`data/workspaces` و`data/hermes-home` محلية ومهملة من Git.

## فحص Hermes بلا prompt

```bash
npm run smoke:hermes
```

يتحقق من executable وملفات السياق لكل مستخدم دون إرسال سؤال للنموذج. النجاح يطبع `ANU_HERMES_SMOKE_OK`.

## التشغيل

### تطوير عبر polling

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

الخادم يستمع افتراضياً على `127.0.0.1:8787`. `/healthz` و`/readyz` للمراقبة فقط.

## التحقق المحلي

```bash
npm run verify
```

يشغل TypeScript strict وكل الاختبارات والبناء وفحص النطاق. العلامات المتوقعة:

- `ANU_HERMES_POLICY_OK`
- `ANU_INTEGRATION_OK`
- `ANU_TELEGRAM_OK`
- `ANU_SCOPE_OK`
- `ANU_VERIFY_OK`

## حدود صريحة

- نجاح `verify` لا يثبت صلاحية Telegram أو النموذج الخارجي.
- `smoke:hermes` لا يرسل prompt مدفوعاً.
- الصلاحيات هنا على مستوى مسارات ANU وسياق التشغيل، وليست عزلاً على مستوى kernel؛ استخدم container/VM عند توسيع الأدوات.
- التسليم الصادر at-least-once عند الانقطاع الغامض، لا exactly-once.
- المهمة الجارية أثناء إعادة تشغيل الخادم تُسجل فاشلة ولا تُعاد تلقائياً.
- التفاصيل في [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) و[docs/SECURITY.md](docs/SECURITY.md).
