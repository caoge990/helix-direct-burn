/* HELIX 直接燃烧页：只读链上数据 + 由浏览器钱包签名发送 approve / burnForPower。
 * 不保存私钥/助记词，不经过后端广播，也不使用托管节点或中继。 */
(function () {
  "use strict";

  const RPC_LIST = ["https://rpc.anubispace.org", "https://rpc2.anubispace.org"];
  const CHAIN_ID = 6714;
  const CHAIN_HEX = "0x1a3a";
  const A = {
    LGNS: "0x4D1D808a081FdAc440703b3765FC61f8028C06B8",
    LEDGER: "0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b",
    GATE: "0xb975Fd9B03fF440d6a43a52A7F072154CB520a4B",
    CLOCK: "0x6C5352E15A8327C3F44898FE220100Edc2989C58",
    EXPLORER: "https://browser.anubispace.org"
  };
  const SEL = {
    burnForPower: "0xffa6b88a",
    approve: "0x095ea7b3",
    balanceOf: "0x70a08231",
    allowance: "0xdd62ed3e",
    stakeOf: "0x42623360",
    burnEpochOf: "0x99e02c2d",
    burnIntervalEpochs: "0x29e55d58",
    currentDay: "0x5c9302c9",
    currentEpoch: "0x76671808",
    epochStart: "0xaa9354a3"
  };
  const AMOUNT = 500n * 10n ** 9n; // LGNS has 9 decimals
  const STAKE_MIN = 20000n * 10n ** 9n;
  const GAS_LIMIT = 450000n;
  const APPROVE_GAS = 150000n;
  const EST_GAS = 300000n; // 直接的 burnForPower 通常约 27~30 万 gas
  const OPEN_SEC = 43140; // 11:59:00 UTC+8
  const GRACE_SEC = 300;
  const PRESET_GWEI = [12, 30, 60, 120, 300, 1000];
  const RPC_TIMEOUT_MS = 7000;
  const STATUS_KEY = "helixDirectLastTxStatus_v1";
  const WALLET_WAIT_NOTICE_MS = 30000;

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const hexBig = (h) => (h && h !== "0x" ? BigInt(h) : 0n);
  const padAddr = (a) => String(a).toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const u256 = (n) => BigInt(n).toString(16).padStart(64, "0");
  const shortAddr = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");

  const state = {
    eth: null,
    boundEth: null,
    me: null,
    chainId: null,
    epoch: null,
    day: null,
    blockNum: null,
    blockTs: null,
    skew: 0,
    phase: null,
    targetChainTs: null,
    targetLocalTs: null,
    netGasWei: null,
    stake: null,
    lgns: null,
    allowance: null,
    burnEpoch: null,
    intervalEpochs: 4,
    nextEligibleEpoch: null,
    nextEligibleChainTs: null,
    nextEligibleLocalTs: null,
    cooldown: false,
    dai: null,
    sim: null,
    armed: false,
    windowFailSince: null,
    busy: false,
    busyKind: "",
    refreshing: false,
    looping: false,
    fastChecking: false,
    lastLoopErrAt: 0,
    gasInit: false,
    gasEdited: false,
    lastSuccessHash: null,
    walletPromptTimer: null,
    txStatus: null
  };

  // --------------------------------------------------------------------- utils
  function log(msg, cls) {
    const el = $("log");
    if (!el) return;
    const d = new Date();
    const t = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0") + "." + String(d.getMilliseconds()).padStart(3, "0");
    const line = document.createElement("div");
    line.textContent = t + "  " + String(msg);
    if (cls) line.className = cls;
    el.prepend(line);
    while (el.childNodes.length > 260) el.removeChild(el.lastChild);
  }

  let toastTimer = null;
  function toast(msg, cls) {
    const t = $("toast");
    if (!t) return;
    t.textContent = String(msg);
    t.className = "toast" + (cls ? " " + cls : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 5000);
  }

  function shortHash(h) {
    return h ? h.slice(0, 10) + "…" + h.slice(-8) : "";
  }

  function clearWalletWaitNotice() {
    if (state.walletPromptTimer) {
      clearTimeout(state.walletPromptTimer);
      state.walletPromptTimer = null;
    }
  }

  function renderTxStatus() {
    const el = $("txStatus");
    if (!el) return;
    const s = state.txStatus;
    if (!s) {
      el.classList.add("hidden");
      return;
    }
    el.className = "tx-status " + (s.kind || "info");
    $("txStatusIcon").textContent = s.kind === "ok" ? "✓" : s.kind === "bad" ? "✕" : s.kind === "warn" ? "?" : "…";
    $("txStatusTitle").textContent = s.title || "";
    $("txStatusText").textContent = s.text || "";
    const when = s.at ? new Date(s.at).toLocaleString("zh-CN", { hour12: false }) : "";
    $("txStatusMeta").textContent = [when, s.hash ? "交易哈希 " + s.hash : ""].filter(Boolean).join(" · ");
    el.classList.remove("hidden");
  }

  function setTxStatus(kind, title, text, hash, opts) {
    const o = opts || {};
    state.txStatus = {
      kind: kind || "info",
      title: title || "",
      text: text || "",
      hash: hash || "",
      at: Date.now(),
      pending: !!o.pending
    };
    renderTxStatus();
    if (o.persist !== false) {
      try { localStorage.setItem(STATUS_KEY, JSON.stringify(state.txStatus)); } catch (_) {}
    }
  }

  function showResult(kind, title, message, opts) {
    const o = opts || {};
    const k = kind || "info";
    $("resultBox").className = "modal-box result-box " + k;
    const icon = $("resultIcon");
    icon.className = "win-icon " + k;
    icon.textContent = k === "ok" ? "✓" : k === "bad" ? "✕" : k === "warn" ? "?" : "i";
    $("resultTitle").textContent = title || "";
    $("resultMsg").textContent = message || "";
    const hasHash = !!o.hash;
    $("resultKv").classList.toggle("hidden", !hasHash);
    if (hasHash) {
      $("resultHash").textContent = o.hash;
      $("resultLink").href = A.EXPLORER + "/tx/" + o.hash;
      $("resultLink").classList.remove("hidden");
    } else {
      $("resultLink").classList.add("hidden");
    }
    $("resultModal").classList.remove("hidden");
  }

  function startWalletWaitNotice(kind) {
    clearWalletWaitNotice();
    state.walletPromptTimer = setTimeout(() => {
      state.walletPromptTimer = null;
      if (!state.busy || state.busyKind !== kind) return;
      const msg = "钱包在 30 秒内没有返回交易结果。页面无法判断是尚未发出、已经发出但未返回，还是钱包界面卡住。\n\n请到钱包的交易记录里核对；在确认没有待确认/已广播记录前，不要重复发送。";
      log("等待钱包返回结果超过 30 秒，页面仍没有拿到交易哈希。", "warn");
      setTxStatus("warn", "等待钱包结果超时，状态未知", msg, "", {});
      showResult("warn", "钱包没有返回结果", msg + "\n\n如果钱包里始终没有这笔交易，可以在核对钱包交易记录后刷新本页面重新开始。", {});
    }, WALLET_WAIT_NOTICE_MS);
  }

  function loadLastTxStatus() {
    try {
      const raw = localStorage.getItem(STATUS_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      if (!s || !s.at || Date.now() - s.at > 7 * 24 * 3600 * 1000) return;
      if (s.pending) {
        s.title = "上次交易结果未确认";
        s.text = s.hash
          ? "页面上次最后记录：钱包已返回交易哈希，但页面没有等到最终回执。请用钱包或链上浏览器核对这笔交易。"
          : "页面上次在等待钱包返回结果，没有留下交易哈希。请在钱包交易记录中核对当时是否发出了燃烧交易。";
        s.kind = "warn";
        s.pending = false;
      } else if (!String(s.title || "").startsWith("上次")) {
        s.title = "上次：" + s.title;
      }
      state.txStatus = s;
      renderTxStatus();
    } catch (_) {}
  }

  async function waitHashVisible(hash, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tx = await rpc("eth_getTransactionByHash", [hash]);
        if (tx) return true;
      } catch (_) {}
      await sleep(500);
    }
    return false;
  }

  function fmtLgns(wei) {
    if (wei == null) return "—";
    const n = Number(wei) / 1e9;
    return n.toLocaleString("zh-CN", { maximumFractionDigits: n >= 100 ? 2 : 6 });
  }

  function fmtDai(wei) {
    if (wei == null) return "—";
    const n = Number(wei) / 1e18;
    const frac = n > 0 && n < 0.01 ? 6 : 4;
    return n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: frac }) + " DAI";
  }

  function fmtNum(n) {
    return Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }

  function fmtCountdown(totalSec) {
    totalSec = Math.max(0, Math.floor(totalSec));
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return (d ? d + "天 " : "") + pad(h) + ":" + pad(m) + ":" + pad(s);
  }

  function fmtBj(unix) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
      }).format(new Date(unix * 1000));
    } catch (_) {
      return new Date(unix * 1000).toISOString();
    }
  }

  function parseGwei(raw) {
    const s = String(raw == null ? "" : raw).trim().replace(/,/g, "");
    if (!/^\d+(\.\d{1,9})?$/.test(s)) return null;
    const parts = s.split(".");
    const whole = BigInt(parts[0] || "0");
    const frac = BigInt(((parts[1] || "") + "000000000").slice(0, 9));
    const wei = whole * 1000000000n + frac;
    return wei > 0n ? wei : null;
  }

  function suggestedGwei() {
    if (state.netGasWei == null) return null;
    return Math.max(1, Math.round(Number(state.netGasWei) / 1e9));
  }

  function selectedGasWei() {
    return parseGwei($("gasPrice").value);
  }

  function isUserReject(e) {
    return !!(e && (e.code === 4001 || e.code === "4001" || /user rejected|user denied|rejected the request|denied transaction/i.test(String(e.message || e))));
  }

  function decodeRevert(e) {
    const rawMsg = String((e && e.message) || e || "");
    let d = e && e.data;
    if (d && typeof d === "object") d = d.data || d.message || "";
    let h = String(d || "").replace(/^0x/, "");
    if (!h) {
      const m = rawMsg.match(/(0x[0-9a-fA-F]{8,})/);
      if (m) h = m[1].slice(2);
    }
    const pos = h.indexOf("08c379a0");
    if (pos >= 0 && h.length >= pos + 8 + 128) {
      const len = parseInt(h.slice(pos + 8 + 64, pos + 8 + 128), 16);
      if (Number.isFinite(len) && len > 0 && len < 2000) {
        const hex = h.slice(pos + 8 + 128, pos + 8 + 128 + len * 2);
        let s = "";
        for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        if (s) return s;
      }
    }
    return rawMsg || "未知错误";
  }

  function friendlyError(e) {
    return decodeRevert(e).replace(/\s+/g, " ").slice(0, 260);
  }

  // ---------------------------------------------------------------------- RPC
  async function rpc(method, params) {
    let last = null;
    for (const url of RPC_LIST) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || [] }),
          signal: ctrl.signal,
          cache: "no-store"
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const j = await res.json();
        if (j.error) {
          const e = new Error(j.error.message || "RPC error");
          e.data = j.error.data;
          e.rpcError = true;
          throw e;
        }
        return j.result;
      } catch (e) {
        last = e;
        if (e && e.rpcError) throw e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw last || new Error("RPC 不可用");
  }

  function ethCall(to, data, from) {
    const c = { to, data };
    if (from) c.from = from;
    return rpc("eth_call", [c, "latest"]);
  }

  async function simulateBurn(me) {
    try {
      await rpc("eth_call", [{ from: me, to: A.LEDGER, data: SEL.burnForPower + u256(AMOUNT) }, "latest"]);
      return { ok: true, error: "" };
    } catch (e) {
      return { ok: false, error: decodeRevert(e) };
    }
  }

  async function waitReceipt(hash, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < (timeoutMs || 120000)) {
      try {
        const rc = await rpc("eth_getTransactionReceipt", [hash]);
        if (rc && rc.blockNumber) return rc;
      } catch (_) {}
      await sleep(450);
    }
    return null;
  }

  // --------------------------------------------------------------- chain state
  async function readBase() {
    const [block, gpHex, epochHex, dayHex, intervalHex] = await Promise.all([
      rpc("eth_getBlockByNumber", ["latest", false]),
      rpc("eth_gasPrice", []),
      ethCall(A.CLOCK, SEL.currentEpoch),
      ethCall(A.CLOCK, SEL.currentDay),
      ethCall(A.GATE, SEL.burnIntervalEpochs).catch(() => null)
    ]);
    const blockTs = Number(hexBig(block.timestamp));
    const now = Math.floor(Date.now() / 1000);
    state.blockNum = parseInt(block.number, 16);
    state.blockTs = blockTs;
    state.skew = now - blockTs;
    state.epoch = Number(hexBig(epochHex));
    state.day = Number(hexBig(dayHex));
    state.netGasWei = hexBig(gpHex);
    if (intervalHex != null) {
      const n = Number(hexBig(intervalHex));
      if (Number.isFinite(n) && n > 0) state.intervalEpochs = n;
    }

    const chainNow = now - state.skew;
    const dayStart = Math.floor((chainNow + 28800) / 86400) * 86400 - 28800;
    const todayOpen = dayStart + OPEN_SEC;
    if (chainNow < todayOpen) {
      state.phase = "before";
      state.targetChainTs = todayOpen;
    } else if (chainNow <= todayOpen + GRACE_SEC) {
      state.phase = "open";
      state.targetChainTs = todayOpen;
    } else {
      state.phase = "done";
      state.targetChainTs = todayOpen + 86400;
    }
    state.targetLocalTs = state.targetChainTs + state.skew;
  }

  async function readWallet() {
    if (!state.me) {
      state.stake = null;
      state.lgns = null;
      state.allowance = null;
      state.burnEpoch = null;
      state.dai = null;
      state.sim = null;
      state.cooldown = false;
      state.nextEligibleEpoch = null;
      state.nextEligibleChainTs = null;
      state.nextEligibleLocalTs = null;
      return;
    }
    const me = state.me;
    const a = padAddr(me);
    const [stakeHex, lgnsHex, allowanceHex, burnEpochHex, daiHex] = await Promise.all([
      ethCall(A.GATE, SEL.stakeOf + a, me),
      ethCall(A.LGNS, SEL.balanceOf + a),
      ethCall(A.LGNS, SEL.allowance + a + padAddr(A.LEDGER)),
      ethCall(A.GATE, SEL.burnEpochOf + a, me),
      rpc("eth_getBalance", [me, "latest"])
    ]);
    state.stake = hexBig(stakeHex);
    state.lgns = hexBig(lgnsHex);
    state.allowance = hexBig(allowanceHex);
    state.burnEpoch = Number(hexBig(burnEpochHex));
    state.dai = hexBig(daiHex);
    state.sim = await simulateBurn(me);

    const interval = Number.isFinite(state.intervalEpochs) && state.intervalEpochs > 0 ? state.intervalEpochs : 4;
    if (state.epoch != null) {
      const nextEp = state.burnEpoch === 0 ? state.epoch : state.burnEpoch + interval;
      state.nextEligibleEpoch = nextEp;
      state.cooldown = nextEp > state.epoch;
      if (state.cooldown) {
        let esTs = null;
        try {
          esTs = Number(hexBig(await ethCall(A.CLOCK, SEL.epochStart + u256(nextEp))));
        } catch (_) {}
        if (esTs && esTs > 0) {
          state.nextEligibleChainTs = esTs + OPEN_SEC;
          state.nextEligibleLocalTs = state.nextEligibleChainTs + state.skew;
        } else {
          state.nextEligibleChainTs = null;
          state.nextEligibleLocalTs = null;
        }
      } else {
        state.nextEligibleChainTs = null;
        state.nextEligibleLocalTs = null;
      }
    } else {
      state.cooldown = false;
      state.nextEligibleEpoch = null;
      state.nextEligibleChainTs = null;
      state.nextEligibleLocalTs = null;
    }
  }

  async function refreshAll() {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
      await readBase();
      if (state.eth) {
        try {
          state.chainId = parseInt(await state.eth.request({ method: "eth_chainId" }), 16);
        } catch (_) {}
      }
      if (!state.gasInit && !state.gasEdited && !$("gasPrice").value) {
        const sg = suggestedGwei();
        if (sg != null) $("gasPrice").value = String(sg);
        state.gasInit = true;
      }
      if (state.me) await readWallet();
      else await readWallet();
      render();
    } catch (e) {
      const now = Date.now();
      if (now - state.lastLoopErrAt > 10000) {
        state.lastLoopErrAt = now;
        log("读取链上状态失败：" + friendlyError(e), "bad");
      }
      render();
    } finally {
      state.refreshing = false;
    }
  }

  // ------------------------------------------------------------- wallet helpers
  function pickProvider() {
    const cands = [
      window.ethereum,
      window.okxwallet && window.okxwallet.ethereum ? window.okxwallet.ethereum : window.okxwallet,
      window.bitkeep && window.bitkeep.ethereum,
      window.tokenpocket && window.tokenpocket.ethereum,
      window.rabby,
      window.web3 && window.web3.currentProvider
    ];
    for (const p of cands) {
      if (p && typeof p.request === "function") return p;
    }
    return null;
  }

  function bindProviderEvents(eth) {
    if (!eth || state.boundEth === eth) return;
    state.boundEth = eth;
    try {
      if (typeof eth.on === "function") {
        eth.on("accountsChanged", (accounts) => {
          state.me = (accounts && accounts[0]) || null;
          state.armed = false;
          state.windowFailSince = null;
          state.busy = false;
          state.busyKind = "";
          log(state.me ? "钱包账户已切换：" + state.me : "钱包连接已断开", "warn");
          refreshAll();
        });
        eth.on("chainChanged", (cid) => {
          const n = typeof cid === "string" ? parseInt(cid, 16) : Number(cid);
          state.chainId = Number.isFinite(n) ? n : null;
          state.armed = false;
          state.windowFailSince = null;
          log("钱包网络已切换：chainId " + (state.chainId == null ? "未知" : state.chainId), "warn");
          refreshAll();
        });
        eth.on("disconnect", () => {
          state.me = null;
          state.chainId = null;
          state.armed = false;
          log("钱包连接已断开", "warn");
          refreshAll();
        });
      }
    } catch (_) {}
  }

  async function ensureChain(eth) {
    let cid;
    try {
      cid = parseInt(await eth.request({ method: "eth_chainId" }), 16);
    } catch (_) {
      cid = null;
    }
    if (cid === CHAIN_ID) {
      state.chainId = cid;
      return;
    }
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
    } catch (e) {
      if (e && e.code === 4902) {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [{
            chainId: CHAIN_HEX,
            chainName: "Anubis",
            nativeCurrency: { name: "DAI", symbol: "DAI", decimals: 18 },
            rpcUrls: RPC_LIST,
            blockExplorerUrls: [A.EXPLORER]
          }]
        });
      } else {
        throw e;
      }
    }
    state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16);
    if (state.chainId !== CHAIN_ID) throw new Error("钱包网络不是 Anubis（chainId 6714）");
  }

  let connecting = false;
  async function connectWallet() {
    if (connecting || state.busy) return;
    connecting = true;
    try {
      const eth = pickProvider();
      if (!eth) {
        log("没有检测到浏览器钱包扩展。请用装有 MetaMask / OKX 等钱包的浏览器打开本页。", "bad");
        toast("未检测到钱包扩展", "bad");
        return;
      }
      state.eth = eth;
      bindProviderEvents(eth);
      const accounts = await eth.request({ method: "eth_requestAccounts" });
      if (!accounts || !accounts[0]) throw new Error("钱包没有返回账户");
      state.me = accounts[0];
      await ensureChain(eth);
      state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16);
      log("钱包已连接：" + state.me + "（chainId " + state.chainId + "）", "ok");
      await refreshAll();
    } catch (e) {
      if (isUserReject(e)) log("你在钱包中取消了连接/切网", "warn");
      else log("连接失败：" + friendlyError(e), "bad");
    } finally {
      connecting = false;
    }
  }

  // -------------------------------------------------------------- eligibility
  function eligibility() {
    const gas = selectedGasWei();
    const reserve = gas != null ? GAS_LIMIT * gas : null;
    const interval = Number.isFinite(state.intervalEpochs) && state.intervalEpochs > 0 ? state.intervalEpochs : 4;
    // GATE.BURN_INTERVAL_EPOCHS：2026-12-29 实测为 4，即每 4 个 epoch（4 周）才能再次燃烧。
    // 旧规则 burnEpoch >= currentEpoch 仅能判断"本 epoch 烧过"，已不足以判断冷却是否结束。
    const cooled = state.burnEpoch != null && state.burnEpoch !== 0 && state.epoch != null && (state.epoch - state.burnEpoch) < interval;
    const okChain = !!state.me && state.chainId === CHAIN_ID;
    const okStake = state.stake != null && state.stake >= STAKE_MIN;
    const okLgns = state.lgns != null && state.lgns >= AMOUNT;
    const okAlw = state.allowance != null && state.allowance >= AMOUNT;
    const okEpoch = state.burnEpoch != null && state.epoch != null && !cooled;
    const okDai = state.dai != null && reserve != null && state.dai >= reserve;
    const okSim = !!state.sim && state.sim.ok;
    const readyNoSim = !!state.me && okChain && okStake && okLgns && okAlw && okEpoch && okDai && gas != null;
    return { gas, reserve, cooled, interval, okChain, okStake, okLgns, okAlw, okEpoch, okDai, okSim, readyNoSim, readyToBurn: readyNoSim && okSim };
  }

  function missingText(e) {
    const arr = [];
    if (!state.me) arr.push("未连接钱包");
    if (state.me && !e.okChain) arr.push(state.chainId == null ? "网络链 ID 未知" : "网络不是 Anubis（" + state.chainId + "）");
    if (state.me && !e.okStake) arr.push("长期质押不足 20,000");
    if (state.me && !e.okLgns) arr.push("LGNS 不足 500");
    if (state.me && !e.okAlw) arr.push("尚未授权 500 LGNS 给 LEDGER");
    if (state.me && !e.okEpoch) arr.push("冷却期未结束" + (state.nextEligibleEpoch != null ? "（下次 E" + state.nextEligibleEpoch + "）" : ""));
    if (state.me && !e.okDai) arr.push("DAI 不足预留" + (e.reserve != null ? "（" + fmtDai(e.reserve) + "）" : "（gasPrice 无效）"));
    if (e.gas == null) arr.push("gasPrice 无效");
    return arr.join("、") || "条件未满足";
  }

  // -------------------------------------------------------------------- render
  function chk(kind, label, detail) {
    const icon = kind === "ok" ? "✓" : kind === "bad" ? "!" : "…";
    return '<li class="chk ' + kind + '"><span class="chk-dot">' + icon + '</span><div class="chk-main"><div class="label">' + esc(label) + '</div>' + (detail ? '<div class="detail">' + esc(detail) + '</div>' : '') + '</div></li>';
  }

  function render() {
    if (!$("gasPrice")) return;
    const e = eligibility();
    const gasWei = e.gas;
    const reserve = e.reserve;
    const cooled = !!state.me && e.cooled;

    // Hero
    if (cooled) {
      $("openState").textContent = "冷却中";
      $("openState").className = "pill warn";
    } else if (state.phase === "before") {
      $("openState").textContent = "等待开放";
      $("openState").className = "pill";
    } else if (state.phase === "open") {
      $("openState").textContent = "窗口开放中";
      $("openState").className = "pill ok";
    } else if (state.phase === "done") {
      $("openState").textContent = "今日已结束";
      $("openState").className = "pill warn";
    } else {
      $("openState").textContent = "读取中";
      $("openState").className = "pill";
    }

    if (cooled) {
      $("nextOpen").textContent = "冷却到 E" + (state.nextEligibleEpoch == null ? "—" : state.nextEligibleEpoch) +
        "；下次可烧 " + (state.nextEligibleChainTs != null ? fmtBj(state.nextEligibleChainTs) : "等待链上 epoch 时间") + "（UTC+8）";
    } else if (state.phase === "open") {
      $("nextOpen").textContent = "本窗口开放中（以链上模拟通过为准）";
    } else if (state.targetChainTs != null) {
      $("nextOpen").textContent = "下次开放 " + fmtBj(state.targetChainTs) + "（UTC+8）";
    } else {
      $("nextOpen").textContent = "—";
    }

    let armText = "未开启自动";
    if (state.busyKind === "approve") armText = "正在等待授权确认";
    else if (state.busyKind === "burn") armText = "正在等待燃烧确认";
    else if (state.armed) armText = state.phase === "open" ? "自动已开启 · 等待模拟通过" : "自动已开启 · 到点弹钱包";
    $("armState").textContent = armText;

    let skewText = "";
    if (state.skew === 0) skewText = "与链上同步";
    else if (state.skew > 0) skewText = "本机比链上快 " + state.skew + " 秒";
    else skewText = "本机比链上慢 " + Math.abs(state.skew) + " 秒";
    $("chainInfo").textContent = state.epoch == null ? "—" : "校时：" + skewText + " · 区块 #" + state.blockNum + " · epoch " + state.epoch + " · day " + state.day;

    // KPI cards
    $("kStake").textContent = state.stake == null ? "—" : fmtLgns(state.stake);
    $("kLgns").textContent = state.lgns == null ? "—" : fmtLgns(state.lgns);
    $("kDai").textContent = state.dai == null ? "—" : fmtDai(state.dai);
    $("kDaiSub").textContent = reserve != null ? "需预留 " + fmtDai(reserve) : "原生余额";
    $("kEpoch").textContent = state.burnEpoch == null ? "—" : (e.cooled ? "冷却中" : "可烧");
    $("kEpochSub").textContent = state.burnEpoch == null ? "按链上间隔读取" : "burnEpoch " + state.burnEpoch + " · 每 " + e.interval + " 个 epoch 一次";

    // Gas cost display
    const sg = suggestedGwei();
    $("gasHint").textContent = sg == null ? "尚未读到 eth_gasPrice；可手动填写" : "当前网络建议价 " + sg + " gwei（eth_gasPrice）；可手动修改，低价可能不成交";
    $("reserve").textContent = reserve == null ? "—" : fmtDai(reserve);
    const estWei = gasWei != null ? EST_GAS * gasWei : null;
    $("estCost").textContent = estWei == null ? "—" : fmtDai(estWei);

    // Checklist: first 7 items are preparation; item 8 is live window simulation.
    const parts = [];
    let prepOk = 0;
    const addPrep = (ok, label, detail) => {
      parts.push(chk(ok ? "ok" : "bad", label, detail));
      if (ok) prepOk++;
    };
    if (state.me) {
      parts.push(chk("ok", "钱包已连接", state.me));
      prepOk++;
    } else {
      parts.push(chk("warn", "钱包已连接", "点击底部「连接钱包」"));
    }
    if (state.me) {
      parts.push(state.chainId === CHAIN_ID ? chk("ok", "网络：Anubis（chainId 6714）", "已连接正确网络") : chk("bad", "网络：Anubis（chainId 6714）", "当前链 ID " + (state.chainId == null ? "未知" : state.chainId) + "，请连接/切换"));
      if (state.chainId === CHAIN_ID) prepOk++;
    } else {
      parts.push(chk("warn", "网络：Anubis（chainId 6714）", "连接后自动确认"));
    }
    if (!state.me) {
      parts.push(chk("warn", "长期质押 ≥ 20,000", "连接后自动读取"));
      parts.push(chk("warn", "冷却期已过（可烧资格）", "连接后自动读取"));
      parts.push(chk("warn", "LGNS 余额 ≥ 500", "连接后自动读取"));
      parts.push(chk("warn", "已授权 LEDGER ≥ 500 LGNS", "连接后自动读取"));
      parts.push(chk("warn", "钱包 DAI 足够预留", "连接后按所选 gasPrice 检查"));
    } else {
      addPrep(e.okStake, "长期质押 ≥ 20,000", "当前 " + fmtLgns(state.stake) + " / 需要 ≥ 20,000");
      const cdLabel = e.cooled ? "冷却期未结束" : "冷却期已过（可烧资格）";
      let cdDetail = "burnEpoch " + (state.burnEpoch == null ? "—" : state.burnEpoch) +
        " / 当前 E" + (state.epoch == null ? "—" : state.epoch) +
        "；每 " + e.interval + " 个 epoch 可烧一次";
      if (e.cooled) {
        cdDetail += "，下次 E" + (state.nextEligibleEpoch == null ? "—" : state.nextEligibleEpoch) +
          (state.nextEligibleChainTs != null ? "（" + fmtBj(state.nextEligibleChainTs) + "）" : "");
      }
      addPrep(e.okEpoch, cdLabel, cdDetail);
      addPrep(e.okLgns, "LGNS 余额 ≥ 500", "当前 " + fmtLgns(state.lgns) + " / 需要 ≥ 500");
      addPrep(e.okAlw, "已授权 LEDGER ≥ 500 LGNS", "allowance " + fmtLgns(state.allowance) + " / 需要 ≥ 500");
      addPrep(e.okDai, "钱包 DAI 足够预留", "当前 " + fmtDai(state.dai) + " / 需预留 " + (reserve == null ? "—（gasPrice 无效）" : fmtDai(reserve)));
    }

    let simKind = "warn";
    let simLabel = "窗口与链上模拟";
    let simDetail = "连接钱包后检测";
    if (state.me) {
      if (state.sim && state.sim.ok) {
        simKind = "ok";
        simLabel = "链上模拟通过";
        simDetail = "burnForPower(500e9) 当前可执行";
      } else if (state.phase === "before") {
        simKind = "warn";
        simLabel = "等待窗口开放";
        simDetail = "11:59 开放且模拟通过后，页面才会启用燃烧";
      } else if (state.phase === "open") {
        simKind = "bad";
        simLabel = "窗口期但链上模拟未通过";
        simDetail = (state.sim && state.sim.error) || "未知原因";
      } else {
        simKind = "warn";
        simLabel = "今日窗口已结束（或名额已满）";
        simDetail = "以链上模拟为准；当前：" + ((state.sim && state.sim.error) || "—");
      }
    }
    parts.push(chk(simKind, simLabel, simDetail));
    $("checklist").innerHTML = parts.join("");
    $("checkSummary").textContent = prepOk + "/7 资格 · " + (!state.me ? "未连接" : (e.cooled ? "冷却中" : (state.sim && state.sim.ok ? "可烧" : (state.phase === "open" ? "窗口期" : "等待窗口"))));

    // Approve button
    const approved = state.me && state.allowance != null && state.allowance >= AMOUNT;
    $("btnApprove").disabled = !state.me || !e.okChain || approved || state.busy;
    $("btnApprove").textContent = approved ? "已授权 500 LGNS" : (state.busyKind === "approve" ? "等待授权确认…" : "授权 500 LGNS 给 LEDGER");
    $("approveHint").textContent = approved
      ? "已授权 500 LGNS 给 LEDGER，无需重复授权。"
      : "授权是真实交易，只允许 LEDGER 拉取 500 LGNS；会改变钱包 nonce（直接模式无需离线签名包）。";

    // Burn button + hint
    $("btnBurn").disabled = !e.readyToBurn || state.busy;
    $("btnBurn").textContent = state.busyKind === "burn" ? "等待钱包/链上确认…" : "立即燃烧 500 LGNS";
    let hintCls = "hint";
    let hintText = "";
    if (!state.me) {
      hintText = "请先连接钱包；只有窗口开放且链上模拟通过时，燃烧按钮才会启用。";
    } else if (state.busyKind === "approve") {
      hintText = "请在钱包中确认授权交易…";
    } else if (state.busyKind === "burn") {
      hintText = "交易请求已发出，请在钱包确认；等待回执期间不要重复发送。";
    } else if (!e.okChain) {
      hintText = "请先在钱包切到 Anubis 网络（chainId 6714），再点「连接钱包」确认。";
      hintCls += " bad";
    } else if (e.cooled) {
      hintText = "按链上新规则，每 " + e.interval + " 个 epoch 才能再次燃烧：本钱包 burnEpoch " + state.burnEpoch +
        "，当前 E" + state.epoch + "，冷却到 E" + (state.nextEligibleEpoch == null ? "—" : state.nextEligibleEpoch) +
        "；下次可烧 " + (state.nextEligibleChainTs != null ? fmtBj(state.nextEligibleChainTs) : "等待链上 epoch 时间") +
        "（UTC+8）。当前不能开启自动弹钱包，也不能发送燃烧交易。";
      hintCls += " warn";
    } else if (!e.readyNoSim) {
      hintText = "还差：" + missingText(e);
      hintCls += " warn";
    } else if (e.okSim) {
      hintText = "链上模拟通过，可以点击立即燃烧。请在钱包确认；低价不保证进块。";
      hintCls += " ok";
    } else if (state.phase === "before") {
      hintText = "资格已就绪，等待 11:59 开放。可以开启「自动弹钱包」：钱包会在窗口开放、链上模拟通过时弹出（约 11:59:00 后 1 秒内），你仍需亲手确认；没有托管节点/中继，不能保证秒抢。";
    } else if (state.phase === "open") {
      hintText = "窗口期但链上模拟未通过：" + ((state.sim && state.sim.error) || "未知原因");
      hintCls += " bad";
    } else {
      hintText = "今日窗口已结束（以链上模拟为准）；明天再来。当前模拟：" + ((state.sim && state.sim.error) || "—");
    }
    $("burnHint").className = hintCls;
    $("burnHint").textContent = hintText;

    // Dock / arm buttons
    $("btnConnect").textContent = state.me ? "刷新状态" : "连接钱包";
    $("btnConnect").disabled = state.busy;
    $("btnArm").disabled = !e.readyNoSim || state.armed || state.busy;
    $("btnArm").textContent = state.armed ? "已开启自动弹钱包" : "开启自动弹钱包";
    $("btnStop").classList.toggle("hidden", !state.armed);
    $("btnStop").disabled = state.busy;
    $("addr").textContent = state.me ? shortAddr(state.me) : "未连接";
    $("addr").title = state.me || "";

    // Fee table
    const presets = PRESET_GWEI.slice();
    const rawSel = parseFloat(String($("gasPrice").value || "").replace(/,/g, ""));
    if (Number.isFinite(rawSel) && rawSel > 0 && !presets.some((x) => Math.abs(x - rawSel) < 1e-9)) presets.push(rawSel);
    presets.sort((a, b) => a - b);
    $("feeRows").innerHTML = presets.map((p) => {
      const wei = parseGwei(String(p));
      if (!wei) return "";
      const isCur = Number.isFinite(rawSel) && Math.abs(p - rawSel) < 1e-9;
      return '<tr class="' + (isCur ? "cur" : "") + '"><td>' + esc(fmtNum(p)) + " gwei" + (isCur ? " · 当前" : "") + "</td><td>" + esc(fmtDai(GAS_LIMIT * wei)) + "</td><td>" + esc(fmtDai(EST_GAS * wei)) + "</td></tr>";
    }).join("");
    $("feeNote").textContent = "按 gasLimit 450,000、成功约 300,000 gas 估算；当前 eth_gasPrice 建议 " + (sg == null ? "—" : sg + " gwei") + "；以钱包确认页和回执为准。";
  }

  // --------------------------------------------------------------------- tick
  function tick() {
    const el = $("countdown");
    if (!el) return;
    if (state.phase === "open" && !state.cooldown) {
      el.textContent = state.busyKind === "burn" ? "等待结果" : "窗口开放中";
      el.classList.add("open-label");
      el.classList.remove("near");
      return;
    }
    el.classList.remove("open-label");
    const cooled = !!state.me && state.cooldown && state.nextEligibleLocalTs != null;
    if (state.cooldown && !cooled) {
      el.textContent = "--:--:--";
      el.classList.remove("near");
      return;
    }
    const targetLocal = cooled ? state.nextEligibleLocalTs : state.targetLocalTs;
    let sec = null;
    if (targetLocal != null) sec = Math.max(0, targetLocal - Math.floor(Date.now() / 1000));
    if (!cooled && state.phase === "before" && sec === 0) {
      el.textContent = "正在确认窗口";
      el.classList.add("open-label");
      el.classList.remove("near");
      return;
    }
    el.textContent = sec == null ? "--:--:--" : fmtCountdown(sec);
    el.classList.toggle("near", sec != null && sec <= 60 && (cooled || state.phase === "before"));
  }

  // ------------------------------------------------------------------- actions
  function showWin(rc, hash) {
    let fee = null;
    try {
      fee = hexBig(rc.gasUsed) * hexBig(rc.effectiveGasPrice || rc.gasPrice || "0x0");
    } catch (_) {}
    const blockText = rc && rc.blockNumber ? parseInt(rc.blockNumber, 16).toLocaleString("zh-CN") : "—";
    $("winBlock").textContent = blockText;
    $("winFee").textContent = fee == null ? "—" : fmtDai(fee);
    $("winHash").textContent = hash || "—";
    const link = A.EXPLORER + "/tx/" + hash;
    $("winLink").href = link;
    $("resultModal").classList.add("hidden");
    setTxStatus("ok", "抢到了：已上链成功", "500 LGNS 燃烧交易已成功上链。区块 " + blockText + "，实际 gas 费 " + (fee == null ? "—" : fmtDai(fee)) + "。", hash, {});
    $("winModal").classList.remove("hidden");
  }

  async function approve() {
    if (state.busy) return;
    if (!state.me || !state.eth) {
      log("请先连接钱包", "warn");
      return;
    }
    const gasWei = selectedGasWei();
    if (gasWei == null) {
      log("请先填写有效的 gasPrice", "warn");
      return;
    }
    state.busy = true;
    state.busyKind = "approve";
    state.armed = false;
    render();
    try {
      await ensureChain(state.eth);
      if (state.allowance != null && state.allowance >= AMOUNT) {
        log("已经授权足够额度，无需重复授权", "warn");
        return;
      }
      const data = SEL.approve + padAddr(A.LEDGER) + u256(AMOUNT);
      log("请在钱包确认授权 500 LGNS 给 LEDGER（gasPrice " + $("gasPrice").value + " gwei）", "warn");
      let hash;
      try {
        hash = await state.eth.request({
          method: "eth_sendTransaction",
          params: [{ from: state.me, to: A.LGNS, data, gas: "0x" + APPROVE_GAS.toString(16), gasPrice: "0x" + gasWei.toString(16), type: "0x0" }]
        });
      } catch (err) {
        if (isUserReject(err)) throw err;
        log("钱包不接受页面的 gas 参数，授权改用钱包默认设置重发；请在确认页检查。", "warn");
        hash = await state.eth.request({ method: "eth_sendTransaction", params: [{ from: state.me, to: A.LGNS, data }] });
      }
      log("授权交易已广播：" + hash, "ok");
      const rc = await waitReceipt(hash, 120000);
      if (rc && rc.status === "0x1") log("授权成功 ✓", "ok");
      else if (rc) log("授权交易回滚（status " + rc.status + "）", "bad");
      else log("120 秒内未拿到授权回执；请到钱包/浏览器查看交易状态。", "warn");
    } catch (err) {
      if (isUserReject(err)) log("你在钱包中取消了授权", "warn");
      else log("授权失败：" + friendlyError(err), "bad");
      toast(isUserReject(err) ? "已取消授权" : "授权失败", isUserReject(err) ? "warn" : "bad");
    } finally {
      state.busy = false;
      state.busyKind = "";
      await refreshAll();
      render();
    }
  }

  async function doBurn(kind) {
    if (state.busy) return;
    if (!state.me || !state.eth) {
      log("请先连接钱包", "warn");
      return;
    }
    // 手动/自动一旦开始发送，就停止任何自动重试，避免重复弹钱包。
    state.armed = false;
    state.windowFailSince = null;
    state.busy = true;
    state.busyKind = "burn";
    clearWalletWaitNotice();
    setTxStatus("info", "等待钱包确认", kind === "auto"
      ? "已自动触发燃烧请求，请在钱包里确认 500 LGNS 的燃烧交易；页面还没有收到交易哈希。"
      : "请在钱包里确认 500 LGNS 的燃烧交易；页面还没有收到交易哈希。", "", { pending: true });
    render();
    try {
      await ensureChain(state.eth);
      const gasWei = selectedGasWei();
      if (gasWei == null) throw new Error("gasPrice 无效");
      const e = eligibility();
      if (!e.readyNoSim) throw new Error("资格未满足：" + missingText(e));
      const fresh = await simulateBurn(state.me);
      state.sim = fresh;
      if (!fresh.ok) {
        log("链上模拟未通过：" + fresh.error, "bad");
        toast("链上模拟未通过", "bad");
        setTxStatus("bad", "本次燃烧未发送：链上模拟未通过", "钱包没有被要求发送交易，也没有扣 gas。原因：" + fresh.error, "", {});
        showResult("bad", "本次燃烧未发送", "链上模拟未通过，钱包没有被要求发送交易。\n\n" + fresh.error, {});
        return;
      }
      const data = SEL.burnForPower + u256(AMOUNT);
      const gasHex = "0x" + GAS_LIMIT.toString(16);
      const gasPriceHex = "0x" + gasWei.toString(16);
      const primary = { from: state.me, to: A.LEDGER, data, gas: gasHex, gasPrice: gasPriceHex, type: "0x0" };
      const fallback = { from: state.me, to: A.LEDGER, data };
      log((kind === "auto" ? "自动触发：" : "") + "请在钱包确认燃烧 500 LGNS（gasPrice " + $("gasPrice").value + " gwei，gasLimit 450,000）", "warn");
      let hash = null;
      startWalletWaitNotice("burn");
      try {
        hash = await state.eth.request({ method: "eth_sendTransaction", params: [primary] });
      } catch (err) {
        if (isUserReject(err)) throw err;
        clearWalletWaitNotice();
        log("钱包不接受页面的 gas 参数，退回钱包默认设置重发；请在确认页检查 gasPrice 与 gasLimit。", "warn");
        setTxStatus("info", "等待钱包确认（改用钱包默认 gas 设置）", "第一个交易请求没有被钱包接受。页面已改用钱包默认设置重新发起；请在钱包里核对 gasPrice 与 gasLimit 后再确认。", "", { pending: true });
        startWalletWaitNotice("burn");
        hash = await state.eth.request({ method: "eth_sendTransaction", params: [fallback] });
      }
      clearWalletWaitNotice();
      log("燃烧交易已广播（钱包已返回哈希）：" + hash, "ok");
      setTxStatus("info", "交易已广播，等待链上确认", "钱包已返回交易哈希。页面正在等待链上回执（最多约 120 秒），请勿重复发送。", hash, { pending: true });
      showResult("info", "交易已广播，等待确认", "钱包已返回交易哈希，页面正在等待链上回执（最多约 120 秒）。\n请勿重复发送；最终结果会在这里更新。", { hash });
      const visible = await waitHashVisible(hash, 3000);
      if (!visible) {
        log("提示：公共 RPC 暂未查到这笔交易哈希；钱包虽已返回哈希，但可能尚未真正传播或节点尚未收录。继续等待回执。", "warn");
        setTxStatus("warn", "钱包返回了哈希，但公共节点暂未查到", "交易可能尚未传播或被节点丢弃。页面会继续等待回执；请到钱包或链上浏览器核对，不要重复发送。", hash, { pending: true });
        showResult("warn", "公共节点暂未查到这笔交易", "钱包已经返回交易哈希，但公共 RPC 目前查不到这笔交易，可能尚未真正广播或节点尚未收录。\n\n页面会继续等待回执。请到钱包或链上浏览器核对，不要重复发送。", { hash });
      }
      const rc = await waitReceipt(hash, 120000);
      if (rc && rc.status === "0x1") {
        let fee = null;
        try { fee = hexBig(rc.gasUsed) * hexBig(rc.effectiveGasPrice || rc.gasPrice || gasPriceHex); } catch (_) {}
        log("🎉 抢到了！区块 " + parseInt(rc.blockNumber, 16) + "，gasUsed " + rc.gasUsed + "，实际 gas 费 " + fmtDai(fee), "ok");
        state.lastSuccessHash = hash;
        showWin(rc, hash);
      } else if (rc) {
        let fee = null;
        try { fee = hexBig(rc.gasUsed) * hexBig(rc.effectiveGasPrice || rc.gasPrice || gasPriceHex); } catch (_) {}
        log("交易已上链但回滚（status " + rc.status + "）；gas 已消耗：" + fmtDai(fee), "bad");
        toast("交易回滚，gas 已消耗", "bad");
        setTxStatus("bad", "交易已上链但回滚", "500 LGNS 燃烧未成功；gas 已消耗 " + fmtDai(fee) + "。", hash, {});
        showResult("bad", "交易失败：已上链但回滚", "交易已经上链，但执行失败，gas 已消耗 " + fmtDai(fee) + "。\n通常表示名额已满、窗口已过或链上条件变化。", { hash });
      } else {
        log("120 秒内未拿到回执：交易可能仍在 pending，也可能已被节点丢弃。不要连续重复发送；请在钱包中取消/加速，并在链上浏览器查交易状态。", "warn");
        toast("交易未确认，请查看钱包", "warn");
        setTxStatus("warn", "等待回执超时，交易状态未确认", "120 秒内没有收到链上回执。交易可能仍在排队、已被丢弃或节点未同步；请在钱包或链上浏览器核对，不要重复发送。", hash, {});
        showResult("warn", "暂未确认（不是成功）", "120 秒内没有收到链上回执。这笔交易可能仍在排队、已被丢弃或节点未同步。\n\n请用交易哈希到钱包或链上浏览器核对，不要重复发送。", { hash });
      }
    } catch (err) {
      clearWalletWaitNotice();
      if (isUserReject(err)) {
        log("你在钱包中取消了燃烧交易", "warn");
        setTxStatus("warn", "已取消，本次燃烧未发送", "你在钱包中取消了交易，没有消耗 gas，也没有燃烧 LGNS。", "", {});
        showResult("warn", "已取消本次燃烧", "你在钱包中没有确认交易，本次没有发送，不会燃烧或扣 gas。", {});
      } else {
        log("燃烧失败：" + friendlyError(err), "bad");
        setTxStatus("bad", "燃烧失败，交易未发送", "钱包/节点拒绝或发送出错，页面没有拿到交易哈希。\n" + friendlyError(err), "", {});
        showResult("bad", "燃烧失败", "钱包/节点拒绝或发送出错，页面没有拿到交易哈希。\n\n" + friendlyError(err) + "\n\n请以钱包交易记录为准，不要重复发送。", {});
      }
      toast(isUserReject(err) ? "已取消燃烧" : "燃烧失败", isUserReject(err) ? "warn" : "bad");
    } finally {
      clearWalletWaitNotice();
      state.busy = false;
      state.busyKind = "";
      await refreshAll();
      render();
    }
  }

  function arm() {
    if (state.armed || state.busy) return;
    if (!state.me || !state.eth) {
      log("请先连接钱包", "warn");
      return;
    }
    const e = eligibility();
    if (!e.okChain) {
      log("请先在钱包切到 Anubis 网络（chainId 6714）", "bad");
      return;
    }
    if (!e.readyNoSim) {
      log("还不能开启自动：" + missingText(e), "bad");
      return;
    }
    state.armed = true;
    state.windowFailSince = null;
    log("已开启自动弹钱包：钱包会在窗口开放、链上模拟通过时自动弹出（约 11:59:00 后 1 秒内），仍需你在钱包里确认。没有托管节点/中继，不能保证秒抢。", "ok");
    render();
  }

  function disarm(reason) {
    if (!state.armed) return;
    state.armed = false;
    state.windowFailSince = null;
    log(reason || "已停止自动弹钱包", "warn");
    render();
  }

  async function maybeAuto() {
    if (!state.armed || state.busy) return;
    const e = eligibility();
    if (!e.readyNoSim) {
      const why = "资格/资金/参数发生变化（" + missingText(e) + "）";
      disarm("自动已停止：" + why);
      setTxStatus("warn", "自动已停止，本次未发射", why, "", {});
      showResult("warn", "自动已停止", "本次未能在窗口内自动发射，原因：" + why + "。\n请检查页面状态后再决定是否重新开启。", {});
      return;
    }
    if (!e.okSim) {
      if (state.phase === "open") {
        if (!state.windowFailSince) state.windowFailSince = Date.now();
        else if (Date.now() - state.windowFailSince > 20000) {
          const why = "窗口期 20 秒内链上模拟仍未通过（可能已抢完或条件变化）";
          disarm("自动已停止：" + why);
          setTxStatus("warn", "本次未抢到", why, "", {});
          showResult("warn", "本次未抢到", "自动已停止：" + why + "。\n页面没有发出燃烧交易；请以链上模拟和钱包交易记录为准。", {});
        }
      } else {
        state.windowFailSince = null;
      }
      return;
    }
    state.windowFailSince = null;
    state.armed = false;
    log("链上模拟通过，自动触发钱包确认。", "ok");
    await doBurn("auto");
  }

  // 窗口附近的快速通道：只做一次 eth_call 模拟，不等待整轮钱包状态刷新。
  // 仍然只在链上模拟通过（窗口真正开放）后才弹钱包，不会提前发出会导致回滚的交易。
  async function fastAutoTick() {
    if (!state.armed || state.busy || state.fastChecking || !state.me) return;
    const now = Date.now();
    const targetMs = state.targetLocalTs != null ? state.targetLocalTs * 1000 : 0;
    if (state.phase !== "open" && (!targetMs || now < targetMs - 20000)) return;
    state.fastChecking = true;
    try {
      const sim = await simulateBurn(state.me);
      state.sim = sim;
      if (!sim.ok) return;
      const e = eligibility();
      if (!state.armed || state.busy || !e.readyNoSim) return;
      state.armed = false;
      state.windowFailSince = null;
      log("链上模拟通过（快速通道），自动触发钱包确认。", "ok");
      await doBurn("auto");
    } catch (_) {
      // 让主循环重试和刷新状态
    } finally {
      state.fastChecking = false;
    }
  }

  // --------------------------------------------------------------------- loop
  let loopTimer = null;
  async function loop() {
    if (state.looping) {
      loopTimer = setTimeout(loop, 500);
      return;
    }
    state.looping = true;
    try {
      await refreshAll();
      await maybeAuto();
    } catch (e) {
      const now = Date.now();
      if (now - state.lastLoopErrAt > 10000) {
        state.lastLoopErrAt = now;
        log("刷新失败：" + friendlyError(e), "bad");
      }
    } finally {
      state.looping = false;
    }
    const nowMs = Date.now();
    const near = state.phase === "open" || (state.targetLocalTs != null && state.targetLocalTs * 1000 - nowMs <= 15000);
    let delay = 2500;
    if (state.armed && near) delay = 500;
    else if (state.armed) delay = 1500;
    else if (near) delay = 900;
    loopTimer = setTimeout(loop, delay);
  }

  // --------------------------------------------------------------------- boot
  function boot() {
    log("页面就绪。直接模式只由你的钱包签名；不会经过托管节点或中继。");
    loadLastTxStatus();
    render();

    $("btnConnect").addEventListener("click", connectWallet);
    $("btnRefresh").addEventListener("click", async () => {
      const e = eligibility();
      log("重新检测中…");
      await refreshAll();
      log("检测完成：" + (state.me ? (state.sim && state.sim.ok ? "资格已就绪且链上模拟通过" : "资格状态已更新，模拟/窗口见清单") : "尚未连接钱包"), "ok");
    });
    $("btnUseGas").addEventListener("click", () => {
      const sg = suggestedGwei();
      if (sg == null) {
        log("还没读到网络建议价", "warn");
        return;
      }
      $("gasPrice").value = String(sg);
      state.gasEdited = true;
      log("已把 gasPrice 设为当前建议价 " + sg + " gwei", "ok");
      render();
    });
    $("gasPrice").addEventListener("input", () => {
      state.gasEdited = true;
      render();
    });
    $("btnApprove").addEventListener("click", approve);
    $("btnBurn").addEventListener("click", () => doBurn("manual"));
    $("btnArm").addEventListener("click", arm);
    $("btnStop").addEventListener("click", () => disarm());
    $("winClose").addEventListener("click", () => $("winModal").classList.add("hidden"));
    $("resultClose").addEventListener("click", () => $("resultModal").classList.add("hidden"));
    $("txStatus").addEventListener("click", () => {
      const s = state.txStatus;
      if (s) showResult(s.kind, s.title, s.text, { hash: s.hash });
    });

    const eth = pickProvider();
    if (eth) {
      state.eth = eth;
      bindProviderEvents(eth);
      (async () => {
        try {
          const accounts = await eth.request({ method: "eth_accounts" });
          if (accounts && accounts[0]) {
            state.me = accounts[0];
            try { state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16); } catch (_) {}
            log("检测到已授权钱包：" + state.me + "（如非目标账户请在钱包中切换）", "ok");
            await refreshAll();
          }
        } catch (_) {}
      })();
    }

    loop();
    setInterval(tick, 250);
    setInterval(fastAutoTick, 250);
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
