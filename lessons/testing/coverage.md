# 受影响测试和完整回归共用测试清单

关联：scripts/lessons/classify.mjs, scripts/lessons/library.mjs, scripts/lessons/cli.mjs, scripts/verify/affected.mjs, scripts/verify/review.sh, package.json, .github/workflows/quality.yml, shared/contracts/code-review-map.json
测试：scripts/verify/verify.test.mjs, scripts/lessons/lessons.test.mjs

## 问题
手动拼接 Vitest 与脚本自测会遗漏新增的打包脚本测试，Pi 子进程又在常规 Vitest 和集成阶段重复运行。仅按文件路径分流也会把改一个按钮间距和修改它的点击逻辑混为一谈。旧流程还把本地工具配置和会话记录绑定到了验证步骤。

## 决策
完整校验统一执行 pnpm test 与独立 Pi 集成套件。只在映射完整且不涉及运行时的界面改动中缩小测试范围。Stop、pre-push、本地验证和 CI 共用内容分级。只豁免可识别的文档和展示改动，混合改动以最高风险为准。CI 先用完整提交范围选测试，再把路径列表传给浅克隆任务，避免在干净的检出目录里误判无改动。

验证脚本直接执行检查并返回首个失败的退出码。日常验证不依赖本地索引、会话状态或工具调用日志。单独运行 Pi 资料检索基准，完整回归保留锁定版本、真实子进程、恢复和离线运行时检查。

## 验证
本地完整复核通过 11 项检查及 18 个关联桌面用例，打包脚本套件和真实 Pi 子进程套件各运行一次。独立克隆仅改 NotificationsSettings.tsx 时命中 4 个测试文件、50 个用例，聚焦验证 5 项通过。仅改 README 时进入文档检查。

分级回归用临时仓库验证纯翻译通过 Stop、pre-push 和 CI，混入逻辑后仅关联翻译的经验会被拦截。工作流测试还覆盖 L2 可选桌面任务、L3 必跑任务、空测试列表与未知等级。

验证脚本自测用临时命令模拟测试和扫描失败，确认返回原始退出码、后续构建未执行。本地全量模式不打包，模拟 Linux CI 时才执行打包与冒烟命令。
