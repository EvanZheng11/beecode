# BeeCode

يشغّل BeeCode كلًّا من Claude Code وCodex وPi وOpenCode وZCode عبر برامجها الخاصة، ويتواصل مع بقية الوكلاء عبر [Agent Client Protocol](https://agentclientprotocol.com)، فيحصل كلٌّ منهم على الواجهة المنظَّمة نفسها. ويأتي بواحد وعشرين وكيلاً مدمجًا، يتولّى تثبيت معظمهم وتثبيت إصداراتهم وتحديثهم نيابةً عنك.

يدعم BeeCode أيضًا [MiniMax Code](../agents/minimax-code.md) وإدارة حزم مهارات [ZCode](../agents/zcode.md)، مع الاستيراد الدفعي للمهارات.

[تنزيل BeeCode](https://github.com/EvanZheng11/beecode/releases/latest) · [تثبيت الخادم](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**عميل Codeg للهواتف والأجهزة اللوحية** — ثبّت [تطبيق iOS](https://apps.apple.com/app/codeg-client/id6785199071) أو [حزمة Android APK](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true)، ثم وجّهه إلى **خدمة الويب** في تطبيق سطح المكتب أو إلى خادم `codeg-server` الخاص بك: العنوان والرمز، وانتهى الأمر. خطوات الاقتران في [التطبيقات المحمولة](https://docs.codeg.app/getting-started/installation#mobile-apps).

BeeCode هو مساحة عمل للبرمجة باستخدام وكلاء مثل Claude Code وCodex CLI وOpenCode وGemini CLI وPi.

يمكنك استيراد المحادثات السابقة والبحث فيها ومتابعتها، ومراجعة استدعاءات الأدوات وتغييرات الشيفرة، وتنظيم المهام في مساحات Git worktree منفصلة. تتضمن مساحة العمل محررًا وطرفية ومتصفحًا ولوحة حرة، مع إعدادات للنماذج وخدمات MCP والمهارات.

[المساعدون الشخصيون](https://docs.codeg.app/guide/assistants): مساعدون لكل منهم شخصيته وذاكرته. تحدّث معهم في صفحتهم أو اذكرهم بـ `@` في أي محادثة؛ يوزّعون العمل ويتابعونه حتى طلب الدمج (PR).

[الامتدادات](https://docs.codeg.app/guide/extensions): أضف إلى BeeCode لوحات وأوامر وسمات وخطافات، أو امنح الوكلاء أدوات جديدة. ثبّتها من مركز الامتدادات أو npm أو GitHub.

يعمل BeeCode كتطبيق سطح مكتب على macOS وWindows وLinux، أو كخادم مستقل أو عبر Docker. افتح مشروعًا واضبط حساب الوكيل أو مفتاح API ثم ابدأ محادثة. تختلف الوظائف التي تحتاج إلى أذونات النظام حسب المنصة.

شكرًا لمؤلفي المشروع الأصلي والمساهمين فيه ولمشرفي الاعتماديات مفتوحة المصدر.

هذا المشروع مشتق من: https://github.com/spacering-net/codeg
