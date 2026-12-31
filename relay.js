/* HELIX 提前签中继页：OKX 只负责签名；自建 RPC 中继暂存交易，到窗口自动广播。 */
(function () {
  "use strict";

  const CHAIN_ID = 6714;
  const CHAIN_HEX = "0x1a3a";
  const RPC_LIST = ["https://rpc.anubispace.org", "https://rpc2.anubispace.org"];
  const A = {
    LGNS: "0x4D1D808a081FdAc440703b3765FC61f8028C06B8",
    LEDGER: "0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b",
    GATE: "0xb975Fd9B03fF440d6a43a52A7F072154CB520a4B",
    CLOCK: "0x6C5352E15A8327C3F44898FE220100Edc2989C58",
    EXPLORER: "https://browser.anubispace.org"
  };
  const SEL = {
    burnForPower: "0xffa6b88a",
    balanceOf: "0x70a08231",
    allowance: "0xdd62ed3e",
    stakeOf: "0x42623360",
    burnEpochOf: "0x99e02c2d",
    burnIntervalEpochs: "0x29e55d58",
    currentDay: "0x5c9302c9",
    currentEpoch: "0x76671808"
  };
  const AMOUNT = 500n * 10n ** 9n;
  const STAKE_MIN = 20000n * 10n ** 9n;
  const GAS_LIMIT = 450000n;
  const LEAD_MS = 45000;
  const RPC_TIMEOUT_MS = 8000;
  const WALLET_WAIT_NOTICE_MS = 30000;
  const SAVED_RPC_KEY = "helixRelayRpcV1";
  const SAVED_GAS_KEY = "helixRelayGasV1";
  const PENDING_KEY = "helixRelayPendingBurnV1";
  const STATUS_KEY = "helixRelayLastStatusV1";

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const hexBig = (h) => (h && h !== "0x" ? BigInt(h) : 0n);
  const padAddr = (a) => String(a).toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const u256 = (n) => BigInt(n).toString(16).padStart(64, "0");
  const shortAddr = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
  const normAddr = (a) => String(a || "").toLowerCase();

  const state = {
    provider: null,
    boundEth: null,
    me: null,
    chainId: null,
    epoch: null,
    day: null,
    stake: null,
    lgns: null,
    allowance: null,
    burnEpoch: null,
    intervalEpochs: 4,
    dai: null,
    blockTs: null,
    skew: 0,
    relayCfg: null,
    relay: null,
    relayFetchedAt: 0,
    relaySkewSec: 0,
    relaySuggestedGasGwei: null,
    windowLocalMs: null,
    triggerLocalMs: null,
    nextWindowChainTs: null,
    armed: false,
    armedWindowLocalMs: null,
    armedTriggerLocalMs: null,
    armedWindowChainTs: null,
    sending: false,
    busyKind: "",
    sentGasGwei: null,
    testAskOpen: false,
    txHash: null,
    polling: false,
    pollBusy: false,
    pollTimer: null,
    pollCount: 0,
    heldModalShown: false,
    walletWaitTimer: null,
    txStatus: null,
    lastError: null,
    lastRelayError: null
  };

  // ------------------------------------------------------------------ helpers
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
  function fmtCountdown(totalSec) {
    totalSec = Math.max(0, Math.floor(totalSec));
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return (d ? d + "天 " : "") + pad(h) + ":" + pad(m) + ":" + pad(s);
  }
  function fmtBj(unix, opts) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, ...(opts || {})
      }).format(new Date(unix * 1000));
    } catch (_) {
      return new Date(unix * 1000).toISOString();
    }
  }
  function fmtLocal(ms) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
      }).format(new Date(ms));
    } catch (_) { return new Date(ms).toISOString(); }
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

  function userReject(e) {
    return !!e && (e.code === 4001 || /user rejected|user denied|rejected the request|request rejected/i.test(String(e.message || e)));
  }
  function errText(e) {
    let s = String(e && (e.message || e.data || e) || e);
    try {
      if (e && typeof e.data === "string" && /^0x[0-9a-fA-F]+$/.test(e.data) && e.data.length > 10) {
        const hex = e.data.slice(10);
        let out = "";
        for (let i = 0; i + 1 < hex.length; i += 2) {
          const c = parseInt(hex.slice(i, i + 2), 16);
          if (c === 0) continue;
          if (c >= 32 && c < 127) out += String.fromCharCode(c); else return s;
        }
        if (out) s = out;
      }
    } catch (_) {}
    return s.replace(/\s+/g, " ").slice(0, 320);
  }

  // ------------------------------------------------------------------ RPC/read
  async function rpc(method, params) {
    let last = null;
    for (const url of RPC_LIST) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || [] }),
          signal: ctrl.signal, cache: "no-store"
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const j = await res.json();
        if (j.error) {
          const e = new Error(j.error.message || "RPC error");
          e.code = j.error.code;
          e.data = j.error.data;
          e.rpcError = true;
          throw e;
        }
        return j.result;
      } catch (e) {
        last = e;
        if (e && e.rpcError) throw e;
      } finally { clearTimeout(timer); }
    }
    throw last || new Error("RPC 不可用");
  }
  const ethCall = (to, data, from) => {
    const c = { to, data };
    if (from) c.from = from;
    return rpc("eth_call", [c, "latest"]);
  };

  function relayRpcUrl(raw) {
    const s = String(raw || "").trim();
    if (!s) throw new Error("请填写中继 RPC 地址");
    let u;
    try { u = new URL(s); } catch (_) { throw new Error("中继 RPC 地址格式不正确"); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("中继 RPC 必须是 http(s) 地址");
    const m = u.pathname.match(/^(.*?)\/rpc\/([^/]+)\/?$/);
    if (!m) throw new Error("中继 RPC 地址格式应为 https://主机/rpc/令牌");
    const base = u.origin + (m[1] || "");
    const token = decodeURIComponent(m[2]);
    return { base, token, rpcUrl: base + "/rpc/" + encodeURIComponent(token) };
  }

  function applyRelayInput() {
    const raw = $("relayRpcUrl").value.trim();
    if (!raw) { state.relayCfg = null; return null; }
    try {
      const cfg = relayRpcUrl(raw);
      state.relayCfg = cfg;
      $("relayRpcUrl").value = cfg.rpcUrl;
      try { localStorage.setItem(SAVED_RPC_KEY, cfg.rpcUrl); } catch (_) {}
      return cfg;
    } catch (e) {
      state.relayCfg = null;
      throw e;
    }
  }

  async function fetchRelayStatus() {
    if (!state.relayCfg) throw new Error("请先填写并检测中继 RPC 地址");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const res = await fetch(state.relayCfg.base + "/api/status/" + encodeURIComponent(state.relayCfg.token), { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) {
        let msg = "HTTP " + res.status;
        try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (_) {}
        throw new Error(msg);
      }
      const j = await res.json();
      if (!j || !j.ok) throw new Error((j && j.error) || "中继状态异常");
      return j;
    } catch (e) {
      throw new Error("中继连接失败：" + errText(e));
    } finally { clearTimeout(timer); }
  }

  function applyRelayStatus(j) {
    const fetchedAt = Date.now();
    state.relay = j;
    state.relayFetchedAt = fetchedAt;
    state.relaySkewSec = fetchedAt / 1000 - Number(j.chainNow);
    const suggested = Number(j.suggestedGasPriceGwei);
    state.relaySuggestedGasGwei = Number.isFinite(suggested) && suggested > 0 ? suggested : null;
    const inFlight = !!state.txHash || (state.sending && state.busyKind === "burn");
    if (!inFlight) {
      state.nextWindowChainTs = Number(j.nextWindowChainTs);
      state.windowLocalMs = (Number(j.nextWindowChainTs) + state.relaySkewSec) * 1000;
      state.triggerLocalMs = state.windowLocalMs - LEAD_MS;
    }
    state.lastRelayError = null;
  }

  async function refreshRelay() {
    const j = await fetchRelayStatus();
    applyRelayStatus(j);
    return j;
  }

  async function refreshChain() {
    const [block, epochHex, dayHex, intervalHex, stakeHex, lgnsHex, allowanceHex, burnEpochHex, daiHex] = await Promise.all([
      rpc("eth_getBlockByNumber", ["latest", false]),
      ethCall(A.CLOCK, SEL.currentEpoch),
      ethCall(A.CLOCK, SEL.currentDay),
      ethCall(A.GATE, SEL.burnIntervalEpochs).catch(() => null),
      state.me ? ethCall(A.GATE, SEL.stakeOf + padAddr(state.me), state.me) : Promise.resolve(null),
      state.me ? ethCall(A.LGNS, SEL.balanceOf + padAddr(state.me)) : Promise.resolve(null),
      state.me ? ethCall(A.LGNS, SEL.allowance + padAddr(state.me) + padAddr(A.LEDGER)) : Promise.resolve(null),
      state.me ? ethCall(A.GATE, SEL.burnEpochOf + padAddr(state.me), state.me) : Promise.resolve(null),
      state.me ? rpc("eth_getBalance", [state.me, "latest"]) : Promise.resolve(null)
    ]);
    state.blockTs = Number(hexBig(block.timestamp));
    state.skew = Date.now() / 1000 - state.blockTs;
    state.epoch = Number(hexBig(epochHex));
    state.day = Number(hexBig(dayHex));
    if (intervalHex != null) {
      const n = Number(hexBig(intervalHex));
      if (Number.isFinite(n) && n > 0) state.intervalEpochs = n;
    }
    if (state.me) {
      state.stake = hexBig(stakeHex);
      state.lgns = hexBig(lgnsHex);
      state.allowance = hexBig(allowanceHex);
      state.burnEpoch = Number(hexBig(burnEpochHex));
      state.dai = hexBig(daiHex);
    } else {
      state.stake = state.lgns = state.allowance = state.burnEpoch = state.dai = null;
    }
  }

  function selectedGasWei() {
    return parseGwei($("gasPrice") ? $("gasPrice").value : "");
  }

  function eligibility() {
    const gasWei = selectedGasWei();
    const reserve = gasWei != null ? GAS_LIMIT * gasWei : null;
    const cooled = state.burnEpoch != null && state.burnEpoch !== 0 && state.epoch != null && (state.epoch - state.burnEpoch) < state.intervalEpochs;
    const okChain = !!state.me && state.chainId === CHAIN_ID;
    const okStake = state.stake != null && state.stake >= STAKE_MIN;
    const okLgns = state.lgns != null && state.lgns >= AMOUNT;
    const okAlw = state.allowance != null && state.allowance >= AMOUNT;
    const okEpoch = state.burnEpoch != null && state.epoch != null && !cooled;
    const okDai = state.dai != null && reserve != null && state.dai >= reserve;
    const minGwei = state.relay ? Number(state.relay.minBurnGasPriceGwei || 0) : null;
    const minWei = minGwei != null ? BigInt(Math.ceil(minGwei)) * 10n ** 9n : null;
    const relayFresh = !!state.relay && !!state.relayCfg && Date.now() - state.relayFetchedAt < 15000;
    const okRelay = relayFresh && state.relay.chainId === CHAIN_ID && !!state.me && (state.relay.allowedWallets || []).map(normAddr).includes(normAddr(state.me));
    const okGas = gasWei != null && (minWei == null || gasWei >= minWei);
    const ready = !!state.me && okChain && okStake && okLgns && okAlw && okEpoch && okDai && okRelay && okGas;
    return { gasWei, reserve, cooled, okChain, okStake, okLgns, okAlw, okEpoch, okDai, okRelay, okGas, minGwei, ready };
  }

  function missingText(e) {
    const a = [];
    if (!state.me) a.push("未连接 OKX");
    if (state.me && !e.okChain) a.push("网络不是 Anubis（6714）");
    if (state.me && !e.okStake) a.push("长期质押不足 20,000");
    if (state.me && !e.okLgns) a.push("LGNS 不足 500");
    if (state.me && !e.okAlw) a.push("授权不足 500");
    if (state.me && !e.okEpoch) a.push("钱包仍在冷却期");
    if (state.me && !e.okDai) a.push("DAI 不足预留");
    if (!e.okRelay) a.push("中继未检测/钱包不在白名单");
    if (!e.okGas) a.push("gasPrice 低于中继最低门槛");
    return a.join("、") || "条件未满足";
  }

  // ------------------------------------------------------------------ status/modal
  function renderTxStatus() {
    const el = $("txStatus");
    if (!el) return;
    const s = state.txStatus;
    if (!s) { el.classList.add("hidden"); return; }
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
    state.txStatus = { kind: kind || "info", title: title || "", text: text || "", hash: hash || "", at: Date.now(), pending: !!o.pending };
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
  function askConfirm(title, message, okLabel) {
    return new Promise((resolve) => {
      $("confirmTitle").textContent = title || "";
      $("confirmText").textContent = message || "";
      $("confirmOk").textContent = okLabel || "确认";
      $("confirmModal").classList.remove("hidden");
      const finish = (value) => {
        $("confirmModal").classList.add("hidden");
        $("confirmOk").onclick = null;
        $("confirmCancel").onclick = null;
        resolve(value);
      };
      $("confirmOk").onclick = () => finish(true);
      $("confirmCancel").onclick = () => finish(false);
    });
  }
  function loadLastStatus() {
    try {
      const raw = localStorage.getItem(STATUS_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      if (!s || !s.at || Date.now() - s.at > 7 * 86400 * 1000) return;
      if (s.pending) { s.title = "上次状态未确认"; s.text = "页面上次停在等待中，请以中继、钱包或链上记录为准。"; s.kind = "warn"; s.pending = false; }
      else if (!String(s.title || "").startsWith("上次")) s.title = "上次：" + s.title;
      state.txStatus = s;
      renderTxStatus();
    } catch (_) {}
  }

  function clearWalletWaitNotice() {
    if (state.walletWaitTimer) { clearTimeout(state.walletWaitTimer); state.walletWaitTimer = null; }
  }
  function startWalletWaitNotice() {
    clearWalletWaitNotice();
    state.walletWaitTimer = setTimeout(() => {
      state.walletWaitTimer = null;
      if (!state.sending) return;
      const msg = "钱包在 30 秒内没有返回交易结果。页面无法判断是尚未发出、已经发出但未返回，还是钱包界面卡住。请到钱包交易记录核对；不要重复发送。";
      log(msg, "warn");
      setTxStatus("warn", "等待钱包结果超时，状态未知", msg, "", {});
      showResult("warn", "钱包没有返回结果", msg + "\n\n核对钱包记录后如确未发出，可刷新页面重新开始。", {});
    }, WALLET_WAIT_NOTICE_MS);
  }

  // ------------------------------------------------------------------ rendering
  function chk(kind, label, detail) {
    const icon = kind === "ok" ? "✓" : kind === "bad" ? "!" : "…";
    return '<li class="chk ' + kind + '"><span class="chk-dot">' + icon + '</span><div class="chk-main"><div class="label">' + label + '</div>' + (detail ? '<div class="detail">' + detail + '</div>' : '') + '</div></li>';
  }

  function render() {
    const e = eligibility();
    const now = Date.now();
    $("addr").textContent = state.me ? shortAddr(state.me) : "未连接";
    $("addr").title = state.me || "";
    $("chainInfo").textContent = state.relay ? "校时：本机相对中继快 " + state.relaySkewSec.toFixed(1) + " 秒 · epoch " + (state.epoch == null ? "—" : state.epoch) : "中继未连接";
    let phaseText = "中继未连接";
    let phaseClass = "pill";
    if (state.sending && state.busyKind === "burn") { phaseText = "等待钱包确认"; phaseClass += " warn"; }
    else if (state.txHash) { phaseText = "中继处理中"; phaseClass += " warn"; }
    else if (!state.relayCfg) { phaseText = "中继未连接"; }
    else if (!state.relay) { phaseText = "等待检测"; }
    else if (now < state.triggerLocalMs) { phaseText = "等待提前签"; }
    else if (now < state.windowLocalMs) { phaseText = "可提前签"; phaseClass += " warn"; }
    else { phaseText = "窗口开放/刷新中"; phaseClass += " ok"; }
    $("phasePill").textContent = phaseText;
    $("phasePill").className = phaseClass;
    $("armState").textContent = state.sending ? "正在等待钱包确认" : (state.armed ? "已开启提前签 · 到点弹 OKX" : (state.txHash ? "已交给中继，等待广播" : "未开启提前签"));
    $("nextOpen").textContent = state.windowLocalMs
      ? "窗口 " + fmtBj(state.nextWindowChainTs) + "（UTC+8） · 提前签时点 " + fmtLocal(state.triggerLocalMs)
      : "请先填写并检测中继";

    // Relay panel
    const relayBadge = $("relayBadge");
    if (!state.relayCfg) { relayBadge.textContent = "未填写"; relayBadge.className = "pill"; }
    else if (!state.relay) { relayBadge.textContent = "未检测"; relayBadge.className = "pill"; }
    else { relayBadge.textContent = "在线"; relayBadge.className = "pill ok"; }
    if (state.relay && state.relayCfg) {
      $("relayHint").textContent = "中继在线：" + state.relayCfg.base + " · 白名单 " + (state.relay.allowedWallets || []).length + " 个钱包 · " + (state.relay.allowedWallets || []).length + " 个地址可用于本令牌。请在 OKX 网络设置里把 Anubis RPC 改成上面的 /rpc 地址。";
    } else if (state.lastRelayError) {
      $("relayHint").textContent = state.lastRelayError;
    }

    // Checklist
    const parts = [];
    let okCount = 0;
    const add = (ok, label, detail) => { parts.push(chk(ok ? "ok" : "bad", label, detail)); if (ok) okCount++; };
    if (state.me) {
      add(e.okChain, "OKX 钱包与网络", state.me + " · chainId " + (state.chainId == null ? "—" : state.chainId));
      add(e.okStake, "长期质押 ≥ 20,000", state.stake == null ? "读取中" : "当前 " + fmtLgns(state.stake));
      add(e.okEpoch, e.cooled ? "冷却期未结束" : "可烧资格", "burnEpoch " + (state.burnEpoch == null ? "—" : state.burnEpoch) + " / E" + (state.epoch == null ? "—" : state.epoch) + " · 每 " + state.intervalEpochs + " 个 epoch");
      add(e.okLgns, "LGNS ≥ 500", state.lgns == null ? "读取中" : "当前 " + fmtLgns(state.lgns));
      add(e.okAlw, "授权 LEDGER ≥ 500", state.allowance == null ? "读取中" : "当前 " + fmtLgns(state.allowance));
      add(e.okDai, "DAI 足够预留", (state.dai == null ? "读取中" : fmtDai(state.dai)) + " · 需 " + (e.reserve == null ? "—" : fmtDai(e.reserve)));
      add(e.okRelay, "中继白名单已包含此钱包", e.okRelay ? "中继检测通过" : "重新检测中继并确认白名单");
      add(e.okGas, "gasPrice 不低于中继门槛", "当前 " + ($("gasPrice").value || "—") + " gwei · 最低 " + (e.minGwei == null ? "—" : e.minGwei) + " gwei");
    } else {
      add(false, "连接 OKX", "先点下方连接 OKX");
      add(false, "资格检查", "连接后读取质押、LGNS、授权、冷却与 DAI");
      add(false, "中继白名单", "连接后再检测中继");
    }
    $("checklist").innerHTML = parts.join("");
    $("checkSummary").textContent = state.me ? okCount + "/" + (parts.length) + " · " + (e.ready ? "可提前签" : "未就绪") : "未连接";
    $("checkSummary").style.color = e.ready ? "var(--ok)" : "var(--warn)";

    // Inputs / buttons
    $("relayRpcUrl").disabled = state.sending || state.armed || !!state.txHash;
    $("gasPrice").disabled = state.sending;
    $("btnRelayCheck").textContent = "检测中继";
    $("btnRelayCheck").disabled = state.sending || state.armed || !!state.txHash;
    $("btnConnect").textContent = state.me ? "切换/重新连接 OKX" : "连接 OKX";
    $("btnConnect").disabled = state.sending;
    $("btnRefresh").disabled = state.sending;
    $("btnArm").disabled = !e.ready || state.armed || state.sending || !!state.txHash;
    $("btnArm").textContent = state.armed ? "已开启提前签" : (state.sending ? "等待钱包…" : "开启提前签");
    $("btnStop").classList.toggle("hidden", !state.armed);
    $("btnStop").disabled = state.sending;
    $("btnTest").disabled = state.sending || state.armed || !!state.txHash || !state.relay || !state.me || !state.chainId || state.chainId !== CHAIN_ID || !(state.relay && state.relay.allowTestSelfTransfer) || !(state.relay && (state.relay.allowedWallets || []).map(normAddr).includes(normAddr(state.me)));

    $("reserve").textContent = e.reserve == null ? "—" : fmtDai(e.reserve);
    $("minGas").textContent = e.minGwei == null ? "—" : e.minGwei + " gwei";
    $("gasHint").textContent = "中继向 OKX 建议的默认 gasPrice：" + (state.relaySuggestedGasGwei == null ? "未配置" : state.relaySuggestedGasGwei + " gwei") + "；页面当前设置 " + ($("gasPrice").value || "—") + " gwei。OKX 可能采用网络建议值并覆盖页面设置；最终以 OKX 确认页和实际记录为准（不一致时请用“网络费用 → 自定义”），Gas limit 保持 450,000。";

    if (state.lastError) $("armHint").textContent = state.lastError;
    else if (!state.relay) $("armHint").textContent = "先填写中继 RPC 地址并点“检测中继”，再连接 OKX、检查资格。";
    else if (!state.me) $("armHint").textContent = "连接 OKX 并确认页面显示的地址和资格。";
    else if (!e.ready) $("armHint").textContent = "还差：" + missingText(e);
    else if (state.armed) $("armHint").textContent = "已开启：将在本机 " + fmtLocal(state.armedTriggerLocalMs) + "（UTC+8 窗口前约 45 秒）弹出 OKX 确认。确认后由中继暂存至 11:59 广播；保持页面在前台、不锁屏。";
    else if (state.txHash) $("armHint").textContent = "交易已由中继暂存，等待 11:59 自动广播；不要再发送另一笔燃烧交易。";
    else $("armHint").textContent = "资格已就绪。点“开启提前签”，到点会弹出 OKX；你不用等到 11:59 再点确认。";

    if (state.me && !e.okRelay && state.relay) $("walletHint").textContent = "当前钱包不在中继白名单；请确认使用的是专用钱包，或在 relay.config.json 中加入该地址并重启中继。";
    else if (state.me && state.relay && e.ready) $("walletHint").textContent = "OKX 地址、链上资格和中继白名单均通过。建议先做一次 0 元自转账测试。";
    else if (state.me) $("walletHint").textContent = "资格尚未齐全：" + missingText(e);
    else $("walletHint").textContent = "连接 OKX 后读取资格；无需等窗口开放就可以先签好，但只有窗口前中继才会接收。";
  }

  function tick() {
    const el = $("countdown");
    if (!el) return;
    if (!state.windowLocalMs) { el.textContent = "--:--:--"; return; }
    const sec = Math.max(0, Math.ceil((state.windowLocalMs - Date.now()) / 1000));
    el.textContent = fmtCountdown(sec);
    el.classList.toggle("near", sec <= 60);
  }

  // ------------------------------------------------------------------ provider
  function pickProvider() {
    const c = [window.okxwallet && window.okxwallet.ethereum ? window.okxwallet.ethereum : window.okxwallet, window.ethereum];
    for (const p of c) if (p && typeof p.request === "function") return p;
    return null;
  }
  async function ensureChain(eth) {
    let cid;
    try { cid = parseInt(await eth.request({ method: "eth_chainId" }), 16); } catch (_) { cid = null; }
    if (cid === CHAIN_ID) { state.chainId = cid; return; }
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
    } catch (e) {
      if (e && e.code === 4902) {
        await eth.request({ method: "wallet_addEthereumChain", params: [{
          chainId: CHAIN_HEX, chainName: "Anubis", nativeCurrency: { name: "DAI", symbol: "DAI", decimals: 18 },
          rpcUrls: RPC_LIST, blockExplorerUrls: [A.EXPLORER]
        }] });
      } else throw e;
    }
    state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16);
  }
  function bindProvider(eth) {
    if (!eth || state.boundEth === eth) return;
    state.boundEth = eth;
    try {
      if (typeof eth.on !== "function") return;
      eth.on("accountsChanged", (accounts) => {
        state.me = accounts && accounts[0] || null;
        disarm("钱包账户已切换，提前签已停止");
        log("OKX 账户已切换：" + (state.me || "未连接"), "warn");
        refreshChain().then(() => { refreshRelay().catch(() => {}); render(); }).catch((e) => log("读取链上状态失败：" + errText(e), "bad"));
      });
      eth.on("chainChanged", (cid) => {
        state.chainId = typeof cid === "string" ? parseInt(cid, 16) : Number(cid);
        disarm("钱包网络已切换，提前签已停止");
        refreshChain().then(render).catch((e) => log("读取链上状态失败：" + errText(e), "bad"));
      });
      eth.on("disconnect", () => {
        state.me = null; state.chainId = null;
        disarm("钱包连接已断开，提前签已停止");
        render();
      });
    } catch (_) {}
  }
  async function connect() {
    if (state.sending) return;
    const eth = pickProvider();
    if (!eth) { log("没有检测到 OKX 钱包。请在 OKX App 的内置浏览器中打开此页。", "bad"); toast("未检测到 OKX 钱包", "bad"); return; }
    try {
      state.provider = eth; bindProvider(eth);
      const accounts = await eth.request({ method: "eth_requestAccounts" });
      if (!accounts || !accounts[0]) throw new Error("OKX 没有返回账户");
      state.me = accounts[0];
      await ensureChain(eth);
      state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16);
      log("OKX 已连接：" + state.me + "（chainId " + state.chainId + "）", "ok");
      await refreshChain();
      if (state.relayCfg) await refreshRelay().catch(() => {});
      render();
    } catch (e) {
      log("连接失败：" + errText(e), "bad");
      toast("连接失败", "bad");
    }
  }

  // ------------------------------------------------------------------ relay UI/actions
  async function checkRelay(showLog) {
    try {
      const cfg = applyRelayInput();
      if (!cfg) throw new Error("请填写中继 RPC 地址");
      const j = await refreshRelay();
      state.lastRelayError = null;
      if (showLog !== false) log("中继检测通过：" + cfg.base + " · 白名单 " + (j.allowedWallets || []).length + " 个钱包 · 下一窗口 " + fmtBj(j.nextWindowChainTs), "ok");
      if (!state.me) log("下一步：连接 OKX 钱包；并先把 OKX 的 Anubis RPC 改成这个中继地址。", "warn");
      render();
      const pending = readPending();
      if (pending && pending.hash && (!state.txHash)) await startPolling(pending.hash, pending);
      return j;
    } catch (e) {
      state.lastRelayError = errText(e);
      state.relay = null;
      log("中继检测失败：" + errText(e), "bad");
      render();
      return null;
    }
  }

  function setGasDefault() {
    if ($("gasPrice").value) return;
    let saved = "";
    try { saved = localStorage.getItem(SAVED_GAS_KEY) || ""; } catch (_) {}
    $("gasPrice").value = saved || "500";
  }

  function arm() {
    if (state.armed || state.sending || state.txHash) return;
    (async () => {
      try {
        const cfg = applyRelayInput();
        if (!cfg) throw new Error("请先填写中继 RPC 地址");
        await refreshRelay();
        await refreshChain();
        const e = eligibility();
        if (!e.ready) throw new Error("还不能开启：" + missingText(e));
        if (!state.nextWindowChainTs) throw new Error("没有读取到下一窗口");
        const now = Date.now();
        if (now >= state.windowLocalMs) throw new Error("本次窗口已过，中继下一窗口会按下一次开放计算，请刷新页面后重试");
        state.armed = true;
        state.armedWindowChainTs = state.nextWindowChainTs;
        state.armedWindowLocalMs = state.windowLocalMs;
        state.armedTriggerLocalMs = state.triggerLocalMs;
        state.lastError = null;
        log("已开启提前签：将在本机 " + fmtLocal(state.armedTriggerLocalMs) + " 弹出 OKX 确认（目标窗口 " + fmtBj(state.nextWindowChainTs) + "，UTC+8）。确认后交易交给中继，11:59 自动广播。", "ok");
        render();
      } catch (e) {
        state.lastError = errText(e);
        log("不能开启提前签：" + errText(e), "bad");
        toast("不能开启提前签", "bad");
        render();
      }
    })();
  }
  function disarm(reason) {
    if (!state.armed) return;
    state.armed = false;
    state.armedWindowChainTs = null;
    state.armedWindowLocalMs = null;
    state.armedTriggerLocalMs = null;
    state.lastError = null;
    log(reason || "已停止提前签", "warn");
    render();
  }

  function readPending() {
    try {
      const raw = localStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (!p || !p.hash || !p.rpcUrl || !p.at || Date.now() - p.at > 48 * 3600 * 1000) return null;
      return p;
    } catch (_) { return null; }
  }
  function savePending(hash) {
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify({
        hash, rpcUrl: state.relayCfg && state.relayCfg.rpcUrl, at: Date.now(),
        wallet: state.me, windowChainTs: state.armedWindowChainTs || state.nextWindowChainTs
      }));
    } catch (_) {}
  }
  function clearPending() {
    try { localStorage.removeItem(PENDING_KEY); } catch (_) {}
  }

  async function publicReceipt(hash, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 120000);
    while (Date.now() < deadline) {
      try { const rc = await rpc("eth_getTransactionReceipt", [hash]); if (rc && rc.blockNumber) return rc; } catch (_) {}
      await sleep(700);
    }
    return null;
  }
  async function publicTx(hash) {
    try { return await rpc("eth_getTransactionByHash", [hash]); } catch (_) { return null; }
  }
  async function relayTestEvent(hash) {
    if (!state.relayCfg) return null;
    try {
      const r = await fetch(state.relayCfg.base + "/api/events/" + encodeURIComponent(state.relayCfg.token) + "?limit=100", { cache: "no-store" });
      const j = await r.json();
      if (!j || !j.ok) return null;
      return (j.events || []).find((e) => e.event === "test-self-transfer" && String(e.hash || "").toLowerCase() === String(hash).toLowerCase()) || null;
    } catch (_) { return null; }
  }

  async function testRelay() {
    if (state.sending || state.armed || state.txHash) return;
    if (state.testAskOpen) return;
    if (!state.me || !state.provider) { log("请先连接 OKX 钱包", "warn"); return; }
    state.testAskOpen = true;
    const confirmed = await askConfirm(
      "测试中继：0 元自转账",
      "将通过 OKX 发送一笔 0 DAI 自转账，用来测试交易是否真的经过我们的中继。它会消耗少量 DAI 并把 nonce +1。继续吗？",
      "确认测试"
    );
    state.testAskOpen = false;
    if (!confirmed) { log("你取消了中继测试确认。", "warn"); return; }
    const gasWei = selectedGasWei();
    if (gasWei == null) { log("请先填写有效的 gasPrice", "warn"); return; }
    const setGwei = Number(gasWei) / 1e9;
    state.sending = true; state.busyKind = "test";
    setTxStatus("info", "中继测试：等待 OKX 确认", "即将发送一笔 0 DAI 自转账。请在 OKX 中确认；如果页面要求自定义网络费，可把 gasPrice 设为 " + $("gasPrice").value + " gwei、Gas limit 21000。", "", { pending: true });
    log("开始中继测试：弹出 OKX 确认框（0 DAI 自转账）。", "warn");
    render();
    startWalletWaitNotice();
    try {
      await ensureChain(state.provider);
      const hash = await state.provider.request({ method: "eth_sendTransaction", params: [{ from: state.me, to: state.me, value: "0x0", data: "0x", gas: "0x5208", gasPrice: "0x" + gasWei.toString(16), type: "0x0" }] });
      clearWalletWaitNotice();
      log("测试交易已返回哈希：" + hash, "ok");
      setTxStatus("info", "测试交易已发送，等待链上确认", "正在等待公共链回执，同时核验中继是否记录到这笔测试交易。", hash, { pending: true });
      const rc = await publicReceipt(hash, 120000);
      const testEvent = await relayTestEvent(hash);
      const viaRelay = !!testEvent;
      if (!viaRelay) {
        log("中继没有记录这笔测试交易。你的 OKX 很可能仍在用别的 RPC，而不是我们的中继。", "bad");
        if (rc && rc.status === "0x1") {
          setTxStatus("bad", "测试交易上链了，但没经过中继", "链上已成功，但中继没有收到测试记录。请把 OKX 的 Anubis RPC 改成我们给的中继地址，再重新测试。", hash, {});
          showResult("bad", "中继未生效：交易没有经过中继", "这笔测试交易在链上成功了，但中继没有记录到它。说明 OKX 还在用别的 RPC，必须把 Anubis 网络 RPC 改成中继地址后再测试。", { hash });
        } else if (rc) {
          setTxStatus("bad", "测试交易回滚，且中继未记录", "交易状态为失败，中继也没有测试记录；请确认 OKX 的 Anubis RPC 设置。", hash, {});
          showResult("bad", "中继未生效", "测试交易回滚，且中继没有记录到它；请先把 OKX 的 Anubis RPC 改为中继地址再测试。", { hash });
        } else {
          setTxStatus("warn", "测试交易结果未确认，中继未记录", "120 秒内没有拿到回执，且中继没有测试记录；请检查 OKX RPC 与网络。", hash, {});
          showResult("warn", "测试未确认", "没有拿到链上回执，中继也没有看到这笔测试交易；请检查 OKX 的 Anubis RPC 是否指向中继，并到钱包交易记录核对。", { hash });
        }
      } else if (rc && rc.status === "0x1") {
        const actualGwei = testEvent ? Number(testEvent.gasPriceGwei) : NaN;
        const mismatch = Number.isFinite(actualGwei) && Math.abs(actualGwei - setGwei) > Math.max(0.001, setGwei * 0.001);
        if (mismatch) {
          const msg = "交易已经通过中继并成功上链，但中继记录的实际 gasPrice 是 " + actualGwei + " gwei，不是页面设置的 " + setGwei + " gwei。OKX 可能在确认时覆盖了费用。明天燃烧前请在 OKX 确认页点“网络费用 → 自定义”，改回你设置的值（至少 100 gwei），Gas limit 保持 450000。";
          log("中继测试通过，但 gasPrice 不一致：实际 " + actualGwei + " gwei / 页面设置 " + setGwei + " gwei", "warn");
          setTxStatus("warn", "中继测试通过，但 OKX 改写了 gasPrice", msg, hash, {});
          showResult("warn", "中继测试通过，但 gasPrice 不一致", msg, { hash });
        } else {
          const g = Number.isFinite(actualGwei) ? actualGwei + " gwei" : "未知";
          log("中继测试通过：交易经中继转发并成功上链，实际 gasPrice " + g + "（页面设置 " + setGwei + " gwei）", "ok");
          setTxStatus("ok", "中继测试通过", "0 DAI 自转账已由中继转发并成功上链。OKX 实际 gasPrice：" + g + "（页面设置 " + setGwei + " gwei）。", hash, {});
          showResult("ok", "中继测试通过", "这笔 0 DAI 自转账经过了我们的中继并成功上链。实际 gasPrice：" + g + "（页面设置 " + setGwei + " gwei）。现在可以使用提前签。", { hash });
        }
      } else if (rc) {
        setTxStatus("bad", "中继测试交易回滚", "中继已记录并转发，但链上执行回滚。", hash, {});
        showResult("bad", "测试交易回滚", "中继记录到测试交易并转发了，但交易在链上回滚。", { hash });
      } else {
        setTxStatus("warn", "中继测试已转发但上链未确认", "中继确认收到测试交易；120 秒内没有拿到链上回执。", hash, {});
        showResult("warn", "测试结果未确认", "中继已收到并转发这笔测试交易，但 120 秒内没有拿到回执；请到钱包或浏览器核对。", { hash });
      }
    } catch (e) {
      clearWalletWaitNotice();
      if (userReject(e)) {
        log("你在 OKX 中取消了测试交易", "warn");
        setTxStatus("warn", "已取消测试交易", "你在 OKX 中取消了测试；没有发送。", "", {});
        showResult("warn", "已取消测试", "测试交易没有发送。", {});
      } else {
        log("中继测试失败：" + errText(e), "bad");
        setTxStatus("bad", "中继测试失败", errText(e), "", {});
        showResult("bad", "中继测试失败", errText(e), {});
      }
    } finally {
      state.sending = false; state.busyKind = "";
      render();
      await refreshChain().catch(() => {});
      render();
    }
  }

  // ------------------------------------------------------------------ early burn
  async function applyRelayEntry(entry, hash) {
    state.heldModalShown = state.heldModalShown || false;
    const fromText = entry.status === "held"
      ? "中继已收到并暂存这笔已签名交易。请在窗口前保持页面在前台；到 11:59 中继会自动广播。"
      : entry.status === "broadcast" || entry.status === "broadcast-failed"
        ? "中继已开始广播这笔交易，正在等待公共节点回执。请勿重复发送。"
        : entry.status === "success"
          ? "交易已由中继在窗口广播并成功上链。"
          : entry.status === "reverted"
            ? "交易已上链但执行回滚；通常是名额已满或窗口已过。"
            : entry.status === "unconfirmed"
              ? "中继已广播，但约 90 秒内没有确认到回执；请到链上浏览器核对。"
              : "中继已过期或未广播这笔交易。";
    const gasNote = entry.gasPriceGwei != null
      ? " 中继记录的实际 gasPrice：" + entry.gasPriceGwei + " gwei" +
        (state.sentGasGwei != null ? "（页面设置 " + state.sentGasGwei + " gwei）" : "") +
        (state.sentGasGwei != null && Math.abs(Number(entry.gasPriceGwei) - state.sentGasGwei) > Math.max(0.001, state.sentGasGwei * 0.001) ? "，与页面设置不一致！" : "") + "。"
      : "";
    const fromTextWithGas = fromText + gasNote;
    const map = {
      held: ["info", "已交给中继，等待 11:59 广播", fromTextWithGas, false],
      broadcast: ["info", "中继已广播，等待链上确认", fromTextWithGas, false],
      "broadcast-failed": ["warn", "中继尚未被公共节点接受，正在重试", fromTextWithGas, false],
      success: ["ok", "抢到了：已上链成功", fromTextWithGas + (entry.blockNumber != null ? " 区块 " + entry.blockNumber + "。" : ""), true],
      reverted: ["bad", "交易失败：已上链但回滚", fromTextWithGas, true],
      unconfirmed: ["warn", "中继已广播，但暂未确认", fromTextWithGas, true],
      expired: ["warn", "本窗口已错过，中继未广播", fromTextWithGas, true],
    };
    const [kind, title, text, final] = map[entry.status] || ["warn", "中继状态未知", fromTextWithGas, false];
    setTxStatus(kind, title, text, hash, { pending: !final });
    if (!final && entry.status === "held" && !state.heldModalShown) {
      state.heldModalShown = true;
      showResult("info", "交易已交给中继", "钱包确认已完成，中继已收到并暂存交易。你不需要再操作；中继会在 11:59 自动广播。保持页面在前台、不要刷新/关闭。", { hash });
    }
    if (final) {
      log(title + "：" + hash, kind === "ok" ? "ok" : kind === "bad" ? "bad" : "warn");
      clearPending();
      state.txHash = null;
      state.sending = false;
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      state.polling = false;
      showResult(kind, title, text, { hash });
      await refreshChain().catch(() => {});
      render();
    }
  }

  async function pollRelay() {
    if (!state.txHash || !state.relayCfg) return;
    if (state.pollBusy) return;
    state.pollBusy = true;
    const hash = state.txHash;
    try {
      const j = await refreshRelay();
      state.pollCount++;
      const entry = (j.entries || []).find((e) => String(e.hash).toLowerCase() === hash.toLowerCase());
      if (entry) {
        state.pollCount = 0;
        await applyRelayEntry(entry, hash);
      } else {
        if (state.pollCount === 8 || state.pollCount === 20) {
          const pub = await publicTx(hash);
          if (pub) {
            log("中继没有记录这笔交易，但公共 RPC 已查到哈希；OKX 很可能没有通过中继 RPC 发送！", "bad");
            setTxStatus("bad", "交易未经中继：公共链已查到该哈希", "中继没有收到这笔交易。请检查 OKX 的 Anubis RPC 是否确实指向我们的中继；这笔交易不是经中继暂存/广播的。", hash, {});
            showResult("bad", "交易没有经过中继", "中继没有收到这笔交易，但公共 RPC 已经能查到它。OKX 很可能仍在使用自己的公共 RPC。请把 Anubis RPC 改成中继地址后重新测试。", { hash });
          } else {
            log("中继尚未查到哈希 " + hash.slice(0, 12) + "…（可能状态同步延迟）", "warn");
            setTxStatus("warn", "中继暂未查到该哈希", "钱包返回了哈希，但中继状态里还没看到它。请确认 OKX 的 Anubis RPC 指向中继，并检查 rpc 地址和令牌。", hash, {});
          }
        }
      }
    } catch (e) {
      log("查询中继状态失败：" + errText(e), "warn");
    } finally { state.pollBusy = false; }
  }

  async function startPolling(hash, pending) {
    if (!hash) return;
    state.txHash = hash;
    state.heldModalShown = false;
    state.pollCount = 0;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.polling = true;
    state.pollTimer = setInterval(() => { pollRelay().catch(() => {}); }, 1000);
    log("开始等待中继确认交易：" + hash, "warn");
    if (pending) {
      setTxStatus("info", "恢复上次交易：正在向中继核对", "页面重新打开后找回了一笔挂起的交易，正在核验中继状态。", hash, { pending: true });
    }
    render();
    await pollRelay();
  }

  async function doPreBurn() {
    if (state.sending) return;
    state.sending = true; state.busyKind = "burn";
    clearWalletWaitNotice();
    state.lastError = null;
    const gasWeiEarly = selectedGasWei();
    const gasText = gasWeiEarly != null ? (Number(gasWeiEarly) / 1e9).toFixed(3) : "—";
    setTxStatus("info", "等待 OKX 确认燃烧", "已到提前签时点：请在 OKX 确认 500 LGNS 燃烧交易（gasPrice " + gasText + " gwei，Gas limit 450000）。确认后交易会先交给中继，窗口开放时由中继广播。", "", { pending: true });
    log("到达提前签时点：弹出 OKX 确认框（500 LGNS 燃烧交易）。确认后不要离开页面。", "warn");
    render();
    startWalletWaitNotice();
    try {
      await ensureChain(state.provider);
      const gasWei = selectedGasWei();
      if (gasWei == null) throw new Error("gasPrice 无效");
      state.sentGasGwei = Number(gasWei) / 1e9;
      const e = eligibility();
      if (!e.ready) throw new Error("资格/中继条件不满足：" + missingText(e));
      const data = SEL.burnForPower + u256(AMOUNT);
      const hash = await state.provider.request({ method: "eth_sendTransaction", params: [{ from: state.me, to: A.LEDGER, data, gas: "0x" + GAS_LIMIT.toString(16), gasPrice: "0x" + gasWei.toString(16), type: "0x0" }] });
      clearWalletWaitNotice();
      state.sending = false;
      log("OKX 已返回交易哈希：" + hash + "；现在确认中继是否暂存。", "ok");
      savePending(hash);
      await startPolling(hash, null);
    } catch (e) {
      clearWalletWaitNotice();
      state.sending = false; state.busyKind = "";
      const msg = errText(e);
      if (userReject(e)) {
        log("你在 OKX 中取消了燃烧确认", "warn");
        setTxStatus("warn", "已取消，本次未发送", "你取消了 OKX 确认；没有交易交给中继。", "", {});
        showResult("warn", "已取消本次燃烧", "你在 OKX 中没有确认，本次未发送。", {});
      } else if (/below relay minimum/i.test(msg)) {
        log("OKX 提交的 gasPrice 低于中继最低门槛：" + msg, "bad");
        setTxStatus("bad", "费用被钱包改低了，中继未接收", msg + "。请在 OKX 弹窗里把网络费用改成“自定义”，gasPrice 设为你填写的值，Gas limit 450000。", "", {});
        showResult("bad", "中继未接收：gasPrice 太低", msg + "\n\n下一次请在 OKX 确认页手动点“网络费用 → 自定义”，把 gasPrice 改为页面设置的值（建议 500 gwei）、Gas limit 改为 450000，再确认。", {});
      } else {
        log("提前签失败：" + msg, "bad");
        setTxStatus("bad", "提前签失败，交易未交给中继", msg, "", {});
        showResult("bad", "提前签失败", msg + "\n\n请检查 OKX 的 Anubis RPC 是否指向中继、白名单、gasPrice 和链上资格。", {});
      }
      render();
    }
  }

  function maybeFire() {
    if (!state.armed || state.sending) return;
    const now = Date.now();
    if (!state.armedTriggerLocalMs || !state.armedWindowLocalMs) return;
    if (now >= state.armedWindowLocalMs + (Number(state.relay && state.relay.acceptLateSec || 300)) * 1000) {
      disarm("已超过本窗口中继接收时限，提前签已停止");
      setTxStatus("warn", "本窗口已结束，未发送", "页面未能及时触发钱包确认；本次没有发送交易。", "", {});
      return;
    }
    if (now >= state.armedTriggerLocalMs) {
      state.armed = false;
      log("提前签时点已到，开始弹出 OKX。", "warn");
      doPreBurn();
      render();
    }
  }

  // ------------------------------------------------------------------ boot
  async function boot() {
    log("提前签中继页就绪。中继只暂存并广播已签名交易；私钥始终在 OKX 里。");
    loadLastStatus();
    setGasDefault();
    try {
      const saved = localStorage.getItem(SAVED_RPC_KEY);
      if (saved) { $("relayRpcUrl").value = saved; applyRelayInput(); }
    } catch (_) {}

    $("relayRpcUrl").addEventListener("change", () => { try { applyRelayInput(); render(); } catch (e) { state.lastRelayError = errText(e); render(); } });
    $("btnCopyRpc").addEventListener("click", async () => {
      try {
        const cfg = applyRelayInput();
        if (!cfg) throw new Error("请先填写中继 RPC 地址");
        await navigator.clipboard.writeText(cfg.rpcUrl);
        log("已复制 OKX 中继 RPC 地址。请粘贴到 OKX：网络 → Anubis → 编辑 RPC。", "ok");
        toast("已复制 RPC 地址", "ok");
      } catch (e) { log("复制失败：" + errText(e), "bad"); toast("复制失败", "bad"); }
    });
    $("btnRelayCheck").addEventListener("click", () => checkRelay(true));
    $("btnTest").addEventListener("click", testRelay);
    $("btnConnect").addEventListener("click", connect);
    $("btnRefresh").addEventListener("click", async () => {
      try { await refreshChain(); if (state.relayCfg) await refreshRelay().catch(() => {}); render(); log("链上状态与中继状态已刷新。"); }
      catch (e) { log("刷新失败：" + errText(e), "bad"); render(); }
    });
    $("btnUseGas").addEventListener("click", () => {
      $("gasPrice").value = "500";
      try { localStorage.setItem(SAVED_GAS_KEY, "500"); } catch (_) {}
      render();
      log("gasPrice 已设为 500 gwei（请在 OKX 确认页核对是否生效）。", "warn");
    });
    $("gasPrice").addEventListener("input", () => {
      try { localStorage.setItem(SAVED_GAS_KEY, $("gasPrice").value); } catch (_) {}
      state.lastError = null;
      render();
    });
    $("btnArm").addEventListener("click", arm);
    $("btnStop").addEventListener("click", () => disarm());
    $("resultClose").addEventListener("click", () => $("resultModal").classList.add("hidden"));

    const eth = pickProvider();
    if (eth) {
      state.provider = eth; bindProvider(eth);
      (async () => {
        try {
          const accounts = await eth.request({ method: "eth_accounts" });
          if (accounts && accounts[0]) {
            state.me = accounts[0];
            state.chainId = parseInt(await eth.request({ method: "eth_chainId" }), 16);
            log("检测到已授权 OKX 钱包：" + state.me, "ok");
            await refreshChain();
          }
        } catch (_) {}
        try { if (state.relayCfg) await refreshRelay(); } catch (e) { state.lastRelayError = errText(e); }
        render();
        const p = readPending();
        if (p) {
          try {
            $("relayRpcUrl").value = p.rpcUrl;
            applyRelayInput();
            if (!state.relay) await refreshRelay();
            const j = state.relay;
            if (j && (j.entries || []).some((e) => String(e.hash).toLowerCase() === String(p.hash).toLowerCase())) {
              await startPolling(p.hash, p);
            } else {
              setTxStatus("warn", "上次交易未在中继状态中找到", "页面上次保存了交易哈希，但中继当前没有查到；请用哈希到链上核对，并确认中继 URL/令牌是否变化。", p.hash, { pending: false });
            }
          } catch (e) { log("恢复上次交易失败：" + errText(e), "warn"); }
        }
      })();
    } else {
      if (!state.relayCfg) render();
    }
    if (state.relayCfg) {
      refreshRelay().then(() => {
        render();
        const p = readPending();
        if (p) {
          const j = state.relay;
          if (j && (j.entries || []).some((e) => String(e.hash).toLowerCase() === String(p.hash).toLowerCase())) startPolling(p.hash, p);
        }
      }).catch((e) => { state.lastRelayError = errText(e); render(); });
    } else {
      render();
    }

    setInterval(tick, 250);
    setInterval(maybeFire, 100);
    setInterval(() => { render(); }, 1000);
    setInterval(() => { if (state.relayCfg && !state.sending) refreshRelay().then(render).catch((e) => { state.lastRelayError = errText(e); render(); }); }, 5000);
    setInterval(() => { if (state.me && !state.sending) refreshChain().then(render).catch(() => {}); }, 15000);
    tick();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
