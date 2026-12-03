# LuCI 静态检查

在宿主机运行：

```powershell
powershell -ExecutionPolicy Bypass -File tests/luci/check-static.ps1
```

该命令检查 JSON、LuCI JavaScript、交互合同、RPC 方法和 ACL。在仓库根目录使用 OpenWrt 25.12 SDK 的 host ucode 检查随包交付的控制器、模块和 rpcd 插件，并执行两个运行时合同：

```sh
sh tests/ci/check-ucode.sh sdk/staging_dir/hostpkg/bin/ucode
(cd sdk && staging_dir/hostpkg/bin/ucode ../tests/luci/ucode-popen-contract.uc)
sdk/staging_dir/hostpkg/bin/ucode tests/luci/lifecycle-backend-contract.uc
```

语法检查会丢弃编译产物。两个运行时合同分别执行固定命令和源码树中的生命周期入口，验证目标运行时的 `fs.popen()` 行为及后端调用。
