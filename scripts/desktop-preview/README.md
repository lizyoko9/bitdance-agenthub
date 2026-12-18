# Apple Silicon 桌面预览版

[手动构建工作流](../../.github/workflows/desktop-preview.yml) 使用与在线演示分开的源码快照。工作流的 `SOURCE` 固定客户端提交，`DRAFT` 指向预发布标签，`DMG` 与应用版本和架构一致。改版前应同时核对这三项、打包配置和第三方程序的哈希清单。

1. 从 Actions 选择 **Build Apple Silicon preview**。默认只生成保留两天的构建产物。使用 `stage` 前先在 GitHub 建好指向同一提交的预发布草稿，并为新文件留出空位。
2. 构建机在临时目录用锁文件安装依赖，检查 Electron 的 SQLite 绑定，生成应用并进行 ad hoc 签名。打包钩子只读挂载磁盘映像，逐文件核对内容、权限和符号链接。随后检查镜像、签名与包内的 Claude、Codex、rg 和 zsh。
3. `package-smoke.py` 以临时用户目录启动应用，检查本地页面和 API，向独立数据库写入模拟 Agent，验证流式对话和落库结果。仅在一次性构建目录中运行。
4. 只有在 main 上手动勾选 `stage`，独立的上传任务才会核验对应草稿、重新计算摘要并附加 DMG 和 `SHA256SUMS`。上传不会覆盖已有附件，也不会公开草稿。发布前核对 GitHub 记录的 DMG 摘要与本次构建输出，保留旧版本。

新构建的签名、时间戳和 Next.js 构建标识可能不同。只使用同一次构建的校验文件。预览版没有 Apple Developer ID 签名或公证，macOS 可能阻止首次启动。日常使用请参阅[项目文档](../../README.zh-CN.md)。
