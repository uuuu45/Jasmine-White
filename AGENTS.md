# Jasmine White 版本迭代

- 每次完成一轮项目更新时，按改动影响自行确定并递增 `MAJOR.MINOR.PATCH`。
- 修复、文案和局部优化递增补丁号。兼容的新功能递增次版本号，并将补丁号归零。主要工作流变更、大规模重构或不兼容变更递增主版本号，并将次版本号与补丁号归零。
- 同步 `package.json`、`package-lock.json` 中 Jasmine White 的版本、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`，以及文档中标为当前版本的版本号。界面版本从 `package.json` 读取。
- 交付 Windows 构建时，核对 `Jasmine White.exe` 的文件版本与界面版本一致。用户要求在 GitHub 发布版本时，沿用 `vMAJOR.MINOR.PATCH` 标签。
- 常规本机构建运行 `npm.cmd run tauri build -- --no-bundle -- --locked`，只生成主程序。需要交付安装包时再构建 NSIS。

## Git 分支

- 默认在 `main` 开发、提交并推送到 GitHub。用户明确指定其他分支时，按指定分支执行。
