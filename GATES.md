# بوابات قبول المرحلة الأولى

OWNS: **

Scope: خلفية ANU الجديدة المستقلة، Telegram أولاً وHermes وحيداً، دون مكالمات أو نظام ساعات.

- [x] G1: المشروع يجتاز فحص الأنواع وكل اختبارات الوحدات والتكامل والبناء
  CHECK: npm run verify
  EXPECT: ANU_VERIFY_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=3d039aa438aa400fe4581eec1148e3867b0727d6187ec5ee402fb9ae5bbe8872; exit=0; EXPECT=matched; output-sha256=8f9cb83f9079569079d9bd1726cfc3a83d9ad3461898f9f2d08d9ef8cfdc55d1; output-bytes=4127; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G2: رحلة Telegram وهمية تثبت السر وdedupe وعزل المستخدمين وoutbox والإعلان المستقل
  CHECK: node --import tsx/esm --test tests/integration.test.ts
  EXPECT: ANU_INTEGRATION_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=6c0b86d988a31cbb0f1c012328e64d57a54f11b6b841abf592b6eab90b0726fe; exit=0; EXPECT=matched; output-sha256=740d217fb001e647c72bcc2784fcb9b6923981100001b503ef07999a76bb2596; output-bytes=867; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G3: حقن السياق والمهارات وصلاحيات Hermes المحددة بمستخدم/مشروع تُفحص كسلوك لا كوجود ملفات
  CHECK: node --import tsx/esm --test tests/hermes.test.ts
  EXPECT: ANU_HERMES_POLICY_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=157f678b93b942791e7c40247fc1894dafb8b87121bf30f70e7f40cadc57827b; exit=0; EXPECT=matched; output-sha256=e5e24e891fd53960f53ceecdc9ac2099bb2d0407c7e9232d78bc5f1c63d30026; output-bytes=603; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G4: لا توجد آثار للمكالمات أو نظام الساعات أو المحرك البديل أو مسارات الواجهة القديمة
  CHECK: node scripts/verify-scope.mjs
  EXPECT: ANU_SCOPE_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=a15594a2eb1e2c1c4f3a390ec7908052565faf7a804a09b40f943ca5fd82a232; exit=0; EXPECT=matched; output-sha256=4722dcdfe66d07f6e24bb8aa1d96d0eaa166a5c4792efd414d9f8f488da72b15; output-bytes=13; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G5: التوثيق يشرح التشغيل والحدود والأمان والمراحل دون ادعاء تحقق خارجي غير منفذ
  EVIDENCE: رُوجعت README.md وdocs/ARCHITECTURE.md وdocs/SECURITY.md وPLAN.md؛ التحقق الخارجي غير المنفذ موسوم صراحة، وHermes smoke الموثق بلا prompt.
