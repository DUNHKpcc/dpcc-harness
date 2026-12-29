# 受影响测试和完整回归共用测试清单

关联：scripts/agent-workflow/affected.mjs, scripts/agent-workflow/review.sh, package.json, .github/workflows/quality.yml, shared/contracts/code-review-map.json
测试：scripts/agent-workflow/workflow.test.mjs, scripts/lessons/lessons.test.mjs

## 问题
手动拼接 Vitest 与 Workflow 自测会遗漏新增的打包脚本测试，Pi 子进程又在常规 Vitest 和集成阶段重复运行。

## 决策
完整校验统一执行 pnpm test 与独立 Pi 集成套件。只在映射完整且不涉及运行时的界面改动中缩小测试范围。文档单独处理，未知文件回退全量。

## 验证
本地完整复核通过 11 项检查及 18 个关联桌面用例，打包脚本套件和真实 Pi 子进程套件各运行一次。独立克隆仅改 NotificationsSettings.tsx 时命中 4 个测试文件、50 个用例，聚焦验证 5 项通过。仅改 README 时进入文档检查。
