# بوابات قبول المرحلة الأولى

OWNS: **

Scope: خلفية ANU الجديدة المستقلة، Telegram أولاً وDSH وحيداً، دون مكالمات أو نظام ساعات.

- [x] G1: المشروع يجتاز فحص الأنواع وكل اختبارات الوحدات والتكامل والبناء
  CHECK: npm run verify
  EXPECT: ANU_VERIFY_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=3d039aa438aa400fe4581eec1148e3867b0727d6187ec5ee402fb9ae5bbe8872; exit=0; EXPECT=matched; output-sha256=eaefc3c53da162d33e4729ce58d658fc95f3e1b8cecea871ed2f5e2943a9dec5; output-bytes=4455; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G2: رحلة Telegram وهمية تثبت السر وdedupe وعزل المستخدمين وoutbox والإعلان المستقل
  CHECK: node --import tsx/esm --test tests/integration.test.ts
  EXPECT: ANU_INTEGRATION_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=6c0b86d988a31cbb0f1c012328e64d57a54f11b6b841abf592b6eab90b0726fe; exit=0; EXPECT=matched; output-sha256=b4ce0f600990afdfa5f17ed65130198a25fae534ef44168eac6b1b6a75cf0bae; output-bytes=849; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G3: تركيب DSH ومهاراته وسياسة الرفض الافتراضي تُفحص كسلوك لا كوجود ملفات
  CHECK: node --import tsx/esm --test tests/dsh.test.ts
  EXPECT: ANU_DSH_POLICY_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=79cd9c1d1237542cb8e4066467ea9d70db2ad7a1eee64109d53e65a28e151206; exit=0; EXPECT=matched; output-sha256=1e5d45d673b85abeae56e8268f04fb1bdf11498064538c98c9afdeeda6d84068; output-bytes=973; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G4: لا توجد آثار للمكالمات أو نظام الساعات أو المحرك البديل أو مسارات الواجهة القديمة
  CHECK: node scripts/verify-scope.mjs
  EXPECT: ANU_SCOPE_OK
  EVIDENCE: automatic-evidence=v1; definition-sha256=a15594a2eb1e2c1c4f3a390ec7908052565faf7a804a09b40f943ca5fd82a232; exit=0; EXPECT=matched; output-sha256=4722dcdfe66d07f6e24bb8aa1d96d0eaa166a5c4792efd414d9f8f488da72b15; output-bytes=13; shell=/bin/sh; cwd=/home/ai/t3project/anu; path=a193dbdd5785/12 entries

- [x] G5: التوثيق يشرح التشغيل والحدود والأمان والمراحل دون ادعاء تحقق خارجي غير منفذ
  EVIDENCE: رُوجعت README.md وdocs/ARCHITECTURE.md وdocs/SECURITY.md وPLAN.md؛ التحقق الخارجي غير المنفذ موسوم صراحة، وDSH smoke الموثق بلا prompt.
