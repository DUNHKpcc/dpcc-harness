# SSH 生命周期测试在带空格的仓库路径下启动失败

关联：electron/src/lib/__tests__/fixtures/desktop-ssh.cjs
测试：electron/src/lib/__tests__/pcc-remote-lifecycle.test.ts

## 问题
外置盘卷名包含空格时，测试将仓库绝对路径拼入按空白分词的 sshCommand，模拟子进程找不到完整脚本路径，五个用例全部失败。

## 决策
把独立的 desktop-ssh.cjs 复制到每例已有的临时目录。保持产品 SSH 参数解析和环境白名单逻辑不变。

## 验证
带空格的仓库路径下五例聚焦测试及全量 Vitest 复测通过。测试使用本机模拟进程，没有连接真实 SSH 主机。
