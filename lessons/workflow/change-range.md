# 分层提交与开发经验校验需要共享变更范围

关联：scripts/lessons/cli.mjs, scripts/lessons/agent.mjs, scripts/lessons/git.mjs, scripts/lessons/library.mjs, .githooks/pre-push, .codex/hooks.json, .claude/settings.json
测试：scripts/lessons/lessons.test.mjs

## 问题
逐个 commit 要求写经验会打断分层提交。推送时读工作区还可能让未提交的笔记替已提交代码通过检查。

## 决策
同一个任务允许分层提交。pre-push 和 CI 校验旧、新提交的树。模型在提交前可从工作区检索和校验，Stop 仅检查该轮新增的修改。保持直接推送 master。

## 验证
临时仓库中，缺少经验、只改元数据、经验未提交均被拦截。分层提交后通过。独立克隆中两个客户端的命令均返回匹配经验，未修改文件时 Stop 放行。仅模拟事件和 pre-push 标准输入，未向远端推送。
