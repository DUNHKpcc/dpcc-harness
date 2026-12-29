# 远程桌面切换配置或关闭面板后回收延迟连接

关联：src/components/remote-desktop/RemoteDesktopPanel.tsx, electron/src/lib/pcc-remote-desktop.ts
测试：tests/ui/remote-desktop.e2e.ts

## 问题
启动请求返回时，用户可能已关闭面板或切换到另一个 SSH 配置。即使旧面板卸载，主进程仍可能有一条新建的连接。

## 决策
异步启动完成时重新核对请求和当前配置，失效会话按返回的 sessionId 释放。避免旧请求清理新配置的会话。

## 验证
remote-desktop.e2e.ts 模拟延迟 IPC，分别覆盖关闭与切换后返回的连接。这个用例不能证明真实 SSH 和 VNC 主机可用。
