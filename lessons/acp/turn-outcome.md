# Pi 重试耗尽时不能把 ACP end_turn 当作回答成功

关联：shared/lib/acp-turn.ts
测试：src/lib/engine/__tests__/acp-turn.test.ts, src/lib/engine/__tests__/pi-acp-child.integration.test.ts

## 问题
适配器可能在只发送重试提示后正常结束请求。把诊断文本当作回答会误报成功。

## 决策
区分诊断信息与有效输出。结合终态、上游错误和重试情况进行分类，保留实际取消与传输错误的区别。

## 验证
本地分类用例和真实 pi-acp 子进程用例覆盖仅重试、重试后产生有效回答和取消。上游响应来自隔离测试环境。
