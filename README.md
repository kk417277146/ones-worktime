# <img src="assets/xiaozi.gif" alt="小紫" width="48" height="48" align="absmiddle"> ONES 批量填工时

为指定 ONES 团队配置的篡改猴脚本，支持批量建任务、登记工时、月历排期和快捷登记。

在任务日历中左键点击任务条，选择「编辑任务」或「登记工时」，即可在弹窗中直接提交。跨天任务默认按点击的日期登记，支持添加多行、下一天和同时完成任务。

## 安装与升级

1. 安装并启用 [Tampermonkey](https://www.tampermonkey.net/)。
2. **Chrome 和 Edge 都需要为篡改猴开启「允许用户脚本」。** 仅在信任该扩展时开启此权限。

   - **Google Chrome（138 及以上）** 在地址栏输入 `chrome://extensions/` 并按回车，找到「篡改猴」，点击「详情」，开启「允许用户脚本」。若使用旧版 Chrome，请参阅 [Chrome 官方说明](https://developer.chrome.com/docs/extensions/reference/api/userScripts)。
   - **Microsoft Edge** 在地址栏输入 `edge://extensions/` 并按回车，找到「篡改猴」，点击「详细信息」，开启「允许用户脚本」。

   下图以 Edge 为例，红框标出了需要开启的选项。

   <img src="assets/edge-allow-user-scripts.png" alt="Edge 篡改猴扩展详情页，红框标出了已开启的「允许用户脚本」开关" width="620">

3. 点击下方按钮，在篡改猴中检查脚本来源和内容后确认安装。

   [![点击安装或升级 ONES 批量填工时](assets/install.svg)](https://raw.githubusercontent.com/kk417277146/ones-worktime/main/ones-worktime.user.js)

4. 刷新 ONES 项目页面，点击小紫打开工具。

旧版手动粘贴安装的用户请通过上面的按钮更新一次。若出现两个同名脚本，请仅启用新版。第一次升级前请先保存未提交的工作。

从 4.10.0 起，篡改猴可按自己的更新设置检查 GitHub 上的版本。请启用脚本更新检查，并确认浏览器可以访问 raw.githubusercontent.com。新版本可能需要确认。若刚发布仍显示旧版，请稍后再检查。

## 权限与数据

脚本仅匹配 task.zto56.com 的项目页面。使用当前登录账号的 ONES 权限读写任务及工时，草稿和偏好保存在浏览器本地。请先核对登录人、项目与提交内容。安装后会信任本仓库维护者发布的后续脚本，请仅从可信仓库安装。

## 维护者发布步骤

修改 ones-worktime.user.js 并递增 @version，保持 @name、@namespace 和两个更新地址稳定。运行以下命令生成版本检查文件并核对改动。

```sh
node prepare-release.mjs
git diff --stat
git add ones-worktime.user.js ones-worktime.meta.js
git commit -m "更新脚本版本"
git push origin main
```

发布后核对[版本检查文件](https://raw.githubusercontent.com/kk417277146/ones-worktime/main/ones-worktime.meta.js)和安装脚本版本一致。若需回退功能，请将修复内容作为更高版本发布。
