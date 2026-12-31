# HELIX 直接抢烧

Anubis Chain（chainId 6714）上 HELIX 的直接燃烧单页：连接浏览器钱包，直接调用 `LEDGER.burnForPower(500e9)` 燃烧 500 LGNS。

- 线上地址：**https://caoge990.github.io/helix-direct-burn/**
- 中继模式页：**https://caoge990.github.io/helix-direct-burn/relay.html**（需在电脑上另运行自建 RPC 中继并填入地址）
- 行情看板：**https://caoge990.github.io/helix-burn-radar/**
- 本仓库是**纯静态站点**：GitHub Pages 托管 `index.html`、`direct.css`、`direct.js` 以及 `relay.html`、`relay.css`、`relay.js`，没有后端、数据库或 operator 私钥。中继模式页只是一个前端；自建 RPC 中继（`E:\deepseekfiles\helix-rpc-relay`，本机 Node 服务 + 临时 HTTPS 隧道）不在本仓库，也不托管在 GitHub Pages。
- 页面不含任何私钥或助记词；所有授权与燃烧交易都必须由用户在自己的浏览器钱包中确认。

## 功能

- 11:59:00（UTC+8）窗口倒计时，显示链上时钟校准
- 资格检查：长期质押 ≥ 20,000、距离上次燃烧已满链上冷却间隔、LGNS ≥ 500、已授权 LEDGER ≥ 500、DAI 足够按所选 gasPrice 预留
- 冷却规则从链上读取，不再写死 7 天：GATE.BURN_INTERVAL_EPOCHS() 在 2026-12-29 实测为 **4**（每 4 个 epoch ≈ 4 周才能再烧一次）。页面会显示每个钱包的下次可烧 epoch 与日期（`CLOCK.epochStart(nextEpoch) + 11:59:00 UTC+8`）；冷却中会禁用授权以外的燃烧/自动按钮。
- 自定义 gasPrice（gwei），默认取 RPC `eth_gasPrice`；gasLimit 450,000
- 授权 500 LGNS 给 LEDGER、立即燃烧 500 LGNS
- 「开启自动弹钱包」：在窗口开放且链上 `eth_call` 模拟通过时自动弹出钱包交易请求；用户仍需在钱包确认
- 费用参考表、过程记录与浏览器链接
- 明确的交易结果反馈：状态栏持续显示等待钱包确认、已返回哈希等待回执、成功、失败、取消或超时未知；成功/取消/模拟失败/链上回滚/回执超时都会弹出结果框。钱包 30 秒不返回结果会弹窗提示“状态未知”，但不会替用户重复发送；公共 RPC 查不到钱包返回的哈希时也会提示。最近一次结果保存在本机 localStorage，刷新后仍可查看。窗口开放时倒计时显示“窗口开放中 / 等待结果”，不再固定在 00:00:00

## 重要说明

- **不是官方工具**，与 AWAKE HELIX 无关。
- 500 LGNS 燃烧不可逆。
- 直接模式不使用 EIP-7702 委托、operator 或离线签名包。
- 直接模式（`index.html`）没有托管节点/中继：钱包只在窗口开放、链上模拟通过时弹出（约 11:59:00 后 1 秒内），不会提前几十秒弹出。自动模式需要页面保持前台打开，且打开它的设备不能睡眠；关闭页面或设备休眠后自动模式停止。
- 中继模式（`relay.html`）在窗口前约 45 秒弹 OKX 确认，已签名交易先由自建中继暂存，到 11:59 自动广播。中继看不到私钥，但能看到/延迟钱包的 Anubis 交易，且中继和隧道必须全程在线；只用于专用小额钱包，抢完应把 OKX RPC 改回公共节点。
- 页面只在浏览器内读取公共 Anubis RPC 并调用钱包签名；如果交易停留在 pending，请在钱包内取消/加速，不要连续重复发送。
- 选择低价可能抢不到；是否成交以链上回执为准。

## 本地预览

用任意静态文件服务器打开本目录即可，例如（需要本机已有 Python）：

```powershell
cd E:\deepseekfiles\helix-direct-burn
python -m http.server 8799
```

然后打开 `http://127.0.0.1:8799/`。本仓库没有 Node 服务器脚本；也可以直接用浏览器打开 `index.html`（但部分钱包扩展需要允许访问本地文件，推荐用本地 HTTP 服务器）。

## 部署

推送到 `main` 或手动运行 GitHub Actions 工作流 `Deploy HELIX Direct Burn to GitHub Pages` 即可。工作流把直接页和中继页所需的静态文件复制到 `dist/` 并部署到 GitHub Pages。

原始来源：`E:\deepseekfiles\awake-helix-platform\public\direct.*`（本地管理平台中的同一页面；本地版也继续可用）。

部署维护：

- 修改页面时同时更新本仓库与 `awake-helix-platform/public/direct.*`，保持两边一致。
- 本仓库不需要任何 .env、数据库、私钥或 operator 配置。
