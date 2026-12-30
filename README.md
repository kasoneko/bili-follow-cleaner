# B 站关注清理助手

读取你在 B 站的关注列表，筛出长时间没更新的账号，供你勾选并批量取关。提供 Windows 单文件版和 Chrome / Edge 扩展。

- [下载 Windows 单文件 EXE](https://github.com/kasoneko/bili-follow-cleaner/releases/download/v1.2.1/BiliFollowCleaner-win-x64.exe)
- [下载 Chrome / Edge 扩展 ZIP](https://github.com/kasoneko/bili-follow-cleaner/releases/download/v1.2.1/bili-follow-cleaner-v1.2.1.zip)

![扩展中的关注筛选结果，使用模拟账户和模拟关注](docs/results-demo.png)

## Windows 单文件版

1. 在 64 位 Windows 10 或 11 上双击 `BiliFollowCleaner-win-x64.exe`。分享时发送这一个文件即可。
2. 点「去 B 站登录」，在随程序打开的 B 站官方网页上扫码或登录。登录后点窗口顶部的「返回助手并检查登录」。
3. 助手显示你的 B 站昵称后，点「开始扫描」。扫描、筛选和取关的操作见下文。

桌面版使用 Windows 的 Microsoft Edge WebView2 运行时。若电脑缺少该运行时，程序会提示打开微软安装页。登录状态、关注名单和扫描进度保存在当前 Windows 用户的 `%LOCALAPPDATA%\BiliFollowCleaner\` 目录下。

## 安装浏览器扩展

1. 下载上方的扩展 ZIP 安装包并解压。
2. 在 Chrome 地址栏输入 `chrome://extensions/`。Edge 使用 `edge://extensions/`。
3. 开启「开发者模式」，点击「加载已解压的扩展程序」，选中包含 `manifest.json` 的文件夹。
4. 在已加载扩展的浏览器里打开并登录 B 站。点击地址栏右侧的拼图图标，在菜单里选「B 站关注清理助手」。

扩展会选择可用的 B 站标签页。遇到休眠提示时，切到 B 站等页面加载，再回扩展点「检查登录」。

## 扫描和取关

1. 选择 1 周、1 个月或 1 年，对应 7、30 或 365 天。默认开启「仅看未互关」。
2. 点「开始扫描」。名单会陆续显示昵称、停更天数和最近更新时间。关注很多时，可以暂停并稍后续扫。
3. 在「符合条件」或「待核对」中勾选要取关的账号，支持全选本页或当前筛选结果，再点「批量取关」。待核对账号不代表已经停更，确认前请自行核对。核对名单并确认后，助手会核实关注关系并逐个提交。处理中可点「停止取关」结束后续操作。

停更按检查时距最近一次可见动态或视频投稿的时间计算。转发动态也计入。置顶动态使用原发布时间。缺少可靠时间或互关信息时，界面会显示「待核对」。该分类支持手动勾选批量取关；取关前仍重新验证关注关系，开启「仅看未互关」时互关账号会跳过。无法确认关注关系、或重新检查到近期更新的账号也会跳过。

扫描遇到短时限流时，助手会保留进度并显示倒计时。保持助手打开（扩展版还需保留 B 站标签页），冷却后会自动续扫。在同一进度反复限流时，依次等待至少 1、3、10 分钟。服务器给出更晚的时间时以它为准，三次都未恢复就暂停。手动暂停会取消自动续扫，登录和安全验证仍需在 B 站处理。

## 数据与权限

两个版本均在 B 站网页内发起请求，由网页运行时提供登录状态。账号昵称、关注名单和进度保存在本机。浏览器扩展的站点权限限于 B 站首页和个人空间。桌面版使用独立的 WebView2 登录会话。

## 开发和测试

在 Chrome 116 或更新版本、或当前版本的 Edge 中，通过「加载已解压的扩展程序」直接加载仓库的 `extension/` 目录。

构建 Windows 版需要 Node.js 20 或更新版本，以及 Visual Studio 2022 的「使用 C++ 的桌面开发」组件（含 Windows SDK）。从仓库根目录在 PowerShell 运行以下命令。构建脚本会安装构建所用的 WebView2 SDK 到仓库的构建目录，并输出 `dist/BiliFollowCleaner-win-x64.exe`。

```powershell
.\desktop\build.ps1
```

使用 Node.js 20 或更新版本运行回归测试。

```sh
node --test
```

测试覆盖 5000 条模拟关注的分页与续扫、限流后的自动续扫、停更筛选、待核对批量取关、互关复查和中断后的取关结果核对。还可运行浏览器模拟账户回归（不连接真实 B 站账号）：

```sh
node tests/dashboard-smoke.mjs "C:/Program Files/Google/Chrome/Application/chrome.exe"
```

## 许可证

[MIT](LICENSE)
