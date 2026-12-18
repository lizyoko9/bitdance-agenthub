# AgentHub 在线体验

[进入演示](https://lizyoko9.github.io/bitdance-agenthub/) · [下载 Apple Silicon 桌面预览版](https://github.com/lizyoko9/bitdance-agenthub/releases/tag/desktop-5332892) · [完整项目文档](../README.zh-CN.md)

演示在浏览器中回放人工编写的示例事件。每次体验都从示例数据开始，切换场景、重置或刷新会放弃本次选择。仓库没有发布任何私人聊天记录或用户工作区。演示中显示的工具输出仅用于说明协作流程，不能用来衡量真实模型的成功率。

三个案例共用桌面版的计划卡。点「展开」可核对验收要求，点「修改计划」可在底部选取一条预设意见。拒绝、调整和执行只更新当前页面里的模拟计划。销售案例可为下载的报告补充客单价计算过程，运费案例可增加一笔 50 元订单复测。

- [开发练习平台](https://lizyoko9.github.io/bitdance-agenthub/#practice)。选择「修改计划」增加收藏功能，执行后展开前端工程师的工具调用。在预览区勾选题目或按难度筛选。
- [修复运费计算](https://lizyoko9.github.io/bitdance-agenthub/#repair)。复现满 100 元仍收运费的错误，审查一行改动。拒绝会保留原规则，重新审核并批准后可以查看复测结果。
- [生成销售报告](https://lizyoko9.github.io/bitdance-agenthub/#sales)。核对渠道明细和汇总，完成后下载 Markdown 报告。

## 本地复现

在仓库根目录使用 Node 24、pnpm 10 和已安装的 Chrome。仅运行演示时可以跳过 Electron 和 SQLite 安装脚本。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm demo:build
pnpm demo:test
pnpm demo:preview
```

终端会显示本地预览地址。验证已部署版本可运行下方命令。

```sh
DEMO_URL=https://lizyoko9.github.io/bitdance-agenthub/ pnpm demo:test
```

## 部署边界

演示与正式版共用 `DispatchPlanCard`、`MessageHeader`、`MessageBubble`、`PartList`、`AgentAvatar` 和按钮组件。调整对话界面时优先修改这些组件。场景导航、预设修改意见和示例结果由 Demo 提供。

演示入口使用工作区已有的 Vite，构建只输出到 `out/demo/`。Vite 将审批接口映射到 `demo/offline.ts`，用 `applyEvent` 更新内存中的模拟计划。构建隔离了服务端模块、在线 API 和高亮语言包，浏览器策略禁止连接外部接口。页面的下载及文档链接由访客主动打开。

GitHub Pages 使用 GitHub Actions 作为发布源。主分支相关文件更新后，工作流先在仓库子路径下跑 Chrome 交互回归，再上传静态目录。也可以在 Actions 页面手动触发。完整客户端继续使用 Next.js standalone、Electron 和本地 SQLite，在自己的设备上配置模型和工作区。
