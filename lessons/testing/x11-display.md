# Xvfb 回归测试必须隔离显示器占用状态

关联：electron/src/lib/pcc-remote-desktop.ts, .github/workflows/quality.yml
测试：electron/src/lib/__tests__/pcc-remote-desktop.test.ts

## 问题
Linux 回归在 xvfb-run 内执行时，默认显示器 :99 可能已由测试环境占用。生成的脚本会重新探测可用编号，覆盖用例预设的 DISP_NUM，导致本地通过而 CI 选择 :98。

## 决策
将脚本探测的 X11 套接字和锁文件路径重定向到每次测试独立的临时目录。保留真实的编号分配、凭据生成和失败清理逻辑，显式模拟 :99 已有锁文件。

## 验证
本地 pcc-remote-desktop.test.ts 的 14 个用例通过。无锁时断言 :99，有锁时断言 :98，并验证两次凭据不同和 xauth 失败后清理。此测试不连接真实远程主机。
