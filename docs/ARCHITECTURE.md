# معمارية ANU

## المسار

```text
Telegram update
  → secret check + bounded body
  → private-message normalization
  → SQLite dedupe → user/conversation/message/run
  → serial worker → bounded attachment download
  → Hermes one-shot (context injected, terminal/web/skills)
  → final text + workspace files
  → atomic run completion + outbox
  → Telegram sendMessage / sendDocument
```

لا ينتظر webhook المحرك. يستجيب بعد الحفظ، ويتولى العامل الإرسال.

## ملكية البيانات

- `users` و`channel_identities`: هوية Telegram مرتبطة بمستخدم ANU واحد.
- `conversations` و`messages`: السجل؛ `/new` يؤرشف السياق دون حذف السجل.
- `agent_runs`: مهمة واحدة لكل رسالة واردة.
- `channel_updates`: مفتاح `(channel, update_id)` لمنع تكرار الأثر.
- `outbox`: إرسال محفوظ بـ `run_id` وترتيب إدراج؛ التابع لا يُرسل قبل السابق، والفشل النهائي يلغي التوابع.

## Hermes

- المحرك الوحيد. no fallback، لا CurrentEngine ولا ردود مصطنعة.
- `src/agent/hermes.ts` يشغّل:
  `hermes chat --oneshot --query-file - --format stream-json --source tool --safe-mode --provider custom --base-url ... --api-key ... --model ... --toolsets terminal,web,skills --yolo`.
- `--yolo` يمنع تعليق الموافقات في وضع غير تفاعلي؛ الضمان الحقيقي هو تحديد الأدوات ومسار العمل والبيئة، وليس سؤال موافقة عام.
- `terminal` يعني أن bash متاح داخل مهمة الوكيل، لكن `enforceHermesPermission` يفحص كل `tool_use`: أي مسار مطلق خارج workspace المستخدم أو `HERMES_HOME` يُرفض، و`..` ممنوع， وروابط http ممنوعة.
- `src/agent/hermes-prompt.ts` يحقن السياق صراحة: هوية أنو، المهارات من `skills/`， آخر 20 رسالة، الرسالة الحالية， وملاحظات المرفقات. لا يعتمد على اكتشاف ملف عشوائي.
- `HERMES_HOME` لكل مستخدم يحوي `SOUL.md` و`AGENTS.md`، وworkspace لكل تشغيل منفصل.
- بيئة العملية allowlist: `PATH` و`HOME` و`HERMES_HOME` و`LANG` فقط؛ بقية `process.env` لا تمر.

## الفرق عن تنفيذ سابق

كان ANU يستقبل سجلاً محدداً ويستخدم محركاً عبر JSON-RPC بأدوات مقفلة. الآن المحرك هو Hermes، والقدرة الوكيلية توسعت إلى terminal/bash وweb وأدوات الملفات، لكنها محصورة بمشروع المستخدم. حقن السياق صار صريحاً وموثقاً بدل الاعتماد على اكتشاف المهارات بالصدفة.

## الإعلانات

رسالة ثانية موسومة بموافقة `/ads on`، تُخزن كعنصر outbox مستقل، ولا تُضاف إلى prompt أو سجل assistant. فشل مزوّدها لا يلغي إجابة Hermes.

## الاستعادة

- update فاشل يعود إلى حالة قابلة للمطالبة؛ النجاح فقط يجعله processed.
- run كان running عند إعادة التشغيل يصبح failed ولا يعاد تلقائياً.
- outbox يعيد المحاولة بـ `retry_after` حتى ثماني محاولات.
