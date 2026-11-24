# معمارية ANU

## المسار

```text
Telegram update
  → Fastify secret check + raw body limit
  → lossless JSON parsing + private-chat normalization
  → SQLite channel_updates claim / dedupe
  → user + conversation + message + queued agent_run (transaction)
  → serial AnuWorker
       → bounded attachment download
       → DshRuntimeRouter
       → DSH JSON-RPC initialize + fresh session/prompt
       → assistant message + bounded workspace artifacts
  → complete run + assistant history + outbox rows (transaction)
  → Telegram sendMessage / sendDocument with retry metadata
```

لا ينتظر webhook النموذج. يستجيب بعد الحفظ، ويتولى العامل الإجابة والإرسال.

## ملكية البيانات

- `users`: المستخدم الداخلي وموافقة الإعلان.
- `channel_identities`: ربط Telegram بالمستخدم؛ المعرّفات الخارجية نصوص حفاظاً على int64.
- `conversations`: سياق نشط واحد وسياقات مؤرشفة لكل مستخدم.
- `messages` و`attachments`: سجل ANU ومرفقاته، مع `user_id` في الاستعلامات.
- `agent_runs`: مهمة واحدة مرتبطة برسالة واردة واحدة، وحالات queued/running/completed/failed.
- `channel_updates`: مفتاح `(channel, update_id)` لمنع أثر التحديث المكرر.
- `outbox`: مفتاح dedupe منطقي، حالة الإرسال، المحاولات، وموعد الإعادة.

`schema_migrations` يسجل إصدار المخطط. إصدار أحدث من التطبيق يُرفض بدلاً من تشغيل غير متوافق.

## السياق والذاكرة

ANU هو مصدر الحقيقة. عند كل run يمرر آخر 20 رسالة بحد أقصى 24,000 حرف إلى DSH كسياق صريح، مع الرسالة الحالية والمرفقات. `/new` يؤرشف المحادثة النشطة، لذلك لا يدخل تاريخها في الطلب التالي، لكنه لا يحذفه من قاعدة البيانات.

## DSH

- المرجع المثبت: `/home/ai/aa/deepseek-harness` على commit `ca33fd6843b205e279c7ccb6cb73a472c78f5760` (`0.2.2-rc.4`). المسار قابل للتغيير عبر `ANU_DSH_REPO`، وأي ترقية تحتاج مراجعة وتوثيقاً.
- `src/agent/launch.ts` يفضل `apps/cli/lib/bin.js`. مسار المصدر يستخدم `apps/cli/src/bin.ts` و`sdk-source.cordis.patch.yml` و`TSX_TSCONFIG_PATH`، بلا ready sleep.
- `src/agent/protocol.ts` ينفذ JSON-RPC سطرياً مع `StringDecoder` وحد buffer وtimeouts وAbortSignal.
- `src/agent/runtime.ts` ينشئ session UUID جديداً لكل run، ويجمع `assistant/message` حتى idle، ويغلق العملية عبر shutdown ثم EOF/SIGTERM/SIGKILL عند الحاجة.
- `src/agent/router.ts` يحتفظ بـ `data/dsh-home/<userId>`، ويشغل DSH في `data/workspaces/<userId>/<runId>`. العامل متسلسل ولا توجد مشاركة عملية بين مستخدمين.
- بيئة العملية allowlist فقط؛ لا يرث DSH بقية `process.env`. مفتاح النموذج يصل كقيمة بيئية للعملية ولا يكتب في patch أو السجل.

## الإضافات والمهارات

`config/anu-model.patch.yml` يعرّف مسار `openai-completions` من `ANU_MODEL_*`. `config/anu-hardening.patch.yml` يعطّل صفوف shell والعمليات والوكلاء الفرعيين والفرق وworkflow والجدولة وPTC ومدير الإضافات وHMR والأهداف والأسئلة التفاعلية وMCP ومسارات الحساب الرسمية. هذا تعطيل تركيب، وليس الاعتماد على رفض الموافقة وحده.

تبقى قراءة/كتابة workspace والبحث/جلب الويب ضمن سياسة DSH. `skill-filesystem` يقرأ `skills/` المحدد فقط مع `includeDefaultRoots: false`. المهارات الحالية:

- `anu-identity`: الهوية العربية وحدود الوكيل الشخصي.
- `personal-document-summary`: تلخيص مستندات المستخدم دون اختلاق.
- `safe-web-research`: بحث واضح المصدر وحدود للخصوصية.

## النتائج والإعلان

الملفات الجديدة فقط تُجمع من workspace، مع رفض symlink واستبعاد المدخلات وحدود العدد والحجم. النص يقسم إلى رسائل Telegram لا تتجاوز 4000 حرف، والملفات ترسل `sendDocument` multipart.

الإجابة والملفات وإعلان run تُنشأ كعناصر outbox في معاملة إكمال واحدة. يحتفظ `run_id` وترتيب الإدراج بتسلسلها، ولا يصبح العنصر التالي مستحقاً قبل إرسال سابقه؛ الفشل النهائي يلغي التابعين بدلاً من تقديم إعلان بلا إجابة. الإعلان لا يحفظ كرسالة assistant ولا يمر إلى DSH، وفشل مزوده لا يغيّر نجاح إجابة DSH. مزود `StaticSponsorProvider` تهيئة أولية فقط؛ لا توجد منصة معلنين أو قياس نقرات.

## الاستعادة والفشل

- فشل إدراج/معالجة update يعيده إلى حالة قابلة للمطالبة؛ النجاح فقط يجعله processed.
- run كان running أثناء restart يصبح failed برمز `SERVER_RESTARTED` ولا يعاد تلقائياً.
- outbox يعيد المحاولة ب-backoff و`retry_after` حتى ثماني محاولات فاشلة، ثم failed. إشعارات المرفقات غير المدعومة تمر بالمسار نفسه ولا تُرسل مباشرة من webhook.
- نجاح Telegram بعد استجابة مفقودة قد يعني إعادة إرسال؛ الضمان at-least-once وليس exactly-once.
