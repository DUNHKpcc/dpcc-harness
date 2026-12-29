# 所有平台构建与冒烟测试成功后再发布安装包

关联：.github/workflows/build.yml, scripts/publish-assets.sh, .github/workflows/account-secure-storage-matrix.yml
测试：electron/src/lib/__tests__/release-artifacts.test.ts

## 问题
重跑标签构建时，提前清空附件会在后续测试失败时丢失旧安装包。独立账户测试也曾因 macos-14 不受支持而取消。

## 决策
构建只产生 Actions artifacts。统一发布任务检查三平台附件，先上传安装包，再更新清单并核对文件名。不要批量删除旧附件。账户测试与发布使用同一代 macOS Runner。

## 验证
actionlint 通过。模拟命令验证了附件缺失时不调用上传、上传失败时不发布，以及附件完整时核对清单后发布。未运行云端打包和真实上传，macOS 账户矩阵仍待远端验证。
