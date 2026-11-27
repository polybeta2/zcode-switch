import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { esc, toast, openPwModal, installDelegation, dismissSplash } from "./ui.js";
import { ic } from "./icons.js";
import { init, t, lang, stripErr } from "./i18n.js";
import { IS_MAC, initGlass } from "./glass.js";

const $app = document.getElementById("app");
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];
let state = null;
let autostart = false;
let gateway = null;
// 监听地址是否对外：只看后端回头给的 host，0.0.0.0 / :: 才算开放给 WSL 与局域网
let lanOpen = false;
let busy = false;
let appVer = "";

async function refresh() {
  state = await invoke("get_state");
  autostart = await invoke("autostart_status").catch(() => false);
  gateway = await invoke("gateway_status").catch(() => null);
  lanOpen = !!gateway && !LOCAL_HOSTS.includes(gateway.host || "");
  if (state?.language) init(state.language);
}

async function guard(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } catch (e) {
    toast(stripErr(e), "err");
  } finally {
    busy = false;
  }
}

const actions = {
  async refresh() { await refresh(); render(); },

  async openGitHub() {
    await invoke("open_external", { url: "https://github.com/pjpv/zcode-switch" });
  },

  async setLang(l) {
    if (l === lang()) return;
    await guard(async () => {
      await invoke("set_language", { lang: l });
      await refresh(); render();
    });
  },

  async toggleAutostart() {
    await guard(async () => {
      const v = await invoke("autostart_set", { enable: !autostart });
      autostart = v;
      toast(v ? t("s.autostartOnToast") : t("s.autostartOffToast"));
      render();
    });
  },

  async toggleBehavior(key) {
    await guard(async () => {
      await invoke("set_behavior", {
        launchAfterSwitch: key === "launch" ? !state.launch_after_switch : null,
        closeToTray: key === "tray" ? !state.close_to_tray : null,
        hotSwitch: key === "hot" ? !state.hot_switch : null,
        activityProbe: key === "probe" ? !state.activity_probe : null,
        claimAtEffective: key === "atm" ? !state.claim_at_effective : null,
      });
      await refresh(); render();
      toast(t("s.savedToast"));
    });
  },

  /// 导出脱敏诊断日志：对方把 JSON 发过来即可排查「为什么他刷不出活动」
  async exportDiag() {
    await guard(async () => {
      const r = await invoke("export_diagnostics", {});
      if (!r?.picked) return;
      toast(t("m.diagExported", { path: r.path }), "ok");
    });
  },

  async exportAll() {
    await guard(async () => {
      const p = await invoke("export_all_pick_path");
      if (!p.picked) { toast(t("m.exportCanceled")); return; }
      openPwModal({ mode: "exportAll", path: p.path, count: p.count, onDone: () => actions.refresh() });
    });
  },

  async importFiles() {
    await guard(async () => {
      const p = await invoke("import_pick_files");
      if (!p.picked) return;
      const sealed = p.sealed || [];
      const preErrors = p.errors || [];
      if (sealed.length) {
        openPwModal({ mode: "import", files: sealed, preErrors, onDone: (rep) => actions.finishImport(rep) });
        return;
      }
      actions.finishImport({ added: [], skipped: [], errors: preErrors });
    });
  },

  finishImport(report) {
    if (report.added.length === 0 && report.skipped.length === 0) {
      toast(t("s.importNone"), "err", report.errors.join(t("common.listSep")) || undefined);
    } else {
      const parts = [];
      if (report.added.length) parts.push(t("s.importAdded", { count: report.added.length, names: report.added.join(t("common.listSep")) }));
      if (report.skipped.length) parts.push(t("s.importSkipped", { count: report.skipped.length }));
      if (report.errors.length) parts.push(t("s.importFailed", { count: report.errors.length }));
      toast(parts[0], report.errors.length ? "err" : "ok", parts.slice(1).join(t("common.listSep")));
    }
    refresh().then(render);
  },

  async browsePath() {
    await guard(async () => {
      const r = await invoke("pick_zcode_path");
      if (r.picked) {
        await invoke("set_zcode_path", { path: r.path });
        toast(t("s.pathUpdated"));
        await refresh(); render();
      }
    });
  },

  async savePath() {
    const input = document.querySelector(".settings input.zcode-path:not(.auth-proxy)");
    if (!input) return;
    const v = input.value.trim();
    await guard(async () => {
      await invoke("set_zcode_path", { path: v });
      toast(v ? t("s.pathUpdated") : t("s.pathAuto"));
      await refresh(); render();
    });
  },

  async toggleAuthProxy() {
    const input = document.querySelector(".settings input.auth-proxy");
    const url = (input?.value || "").trim() || state.auth_proxy_url || null;
    await guard(async () => {
      await invoke("set_auth_proxy", { on: !state.auth_proxy_on, url });
      await refresh(); render();
      toast(state.auth_proxy_on ? t("s.proxyOnToast") : t("s.proxyOffToast"), "ok", t("s.proxyOnDetail"));
    });
  },

  async saveProxy() {
    const input = document.querySelector(".settings input.auth-proxy");
    if (!input) return;
    await guard(async () => {
      await invoke("set_auth_proxy", { on: state.auth_proxy_on, url: input.value.trim() });
      await refresh(); render();
      toast(t("s.proxySaved"), "ok",
        state.auth_proxy_on ? t("s.proxySavedOn") : t("s.proxySavedOff"));
    });
  },

  // 网关：一个开关，一句地址。开始/停止之后从后端拿回真实状态（端口被占时会挪号），
  // 界面只显示后端说的那个端口，不自己猜。
  async toggleGateway() {
    if (busy) return;
    busy = true;
    try {
      const on = !(gateway && gateway.running);
      // host 明着传：勾了「允许 WSL / 局域网」就是 0.0.0.0，否则只钉在本机
      const host = lanOpen ? "0.0.0.0" : "127.0.0.1";
      gateway = on ? await invoke("gateway_start", { port: null, host }) : await invoke("gateway_stop");
      render();
      toast(on ? t("s.gatewayOn") : t("s.gatewayOff"), "ok", gateway.base || "");
    } catch (e) {
      toast(t("s.gatewayToggle"), "err", stripErr(e));
    } finally {
      busy = false;
    }
  },

  // 「允许 WSL / 局域网访问」：无论网关是否在跑，后端都会校验并持久化 host；
  // 若正在运行，则优雅重启到新地址；失败时从后端重新对齐状态，避免前端假显示。
  async toggleLan() {
    if (busy) return;
    busy = true;
    try {
      const next = !lanOpen;
      gateway = await invoke("gateway_set_host", { host: next ? "0.0.0.0" : "127.0.0.1" });
      lanOpen = !!gateway && !LOCAL_HOSTS.includes(gateway.host || "");
      render();
      toast(lanOpen ? t("s.gatewayLanOn") : t("s.gatewayLanOff"), "ok", (gateway && gateway.base) || "");
    } catch (e) {
      gateway = await invoke("gateway_status").catch(() => gateway);
      lanOpen = !!gateway && !LOCAL_HOSTS.includes(gateway.host || "");
      render();
      toast(t("s.gatewayLan"), "err", stripErr(e));
    } finally {
      busy = false;
    }
  },

  // 两个节流旋钮：并发和每分钟预算。后端写进 gateway.json 并立刻作用到正在跑的网关上。
  async saveGatewayLimits() {
    const read = (sel, lo, hi) => {
      const el = document.querySelector(sel);
      const n = el ? Math.round(Number(el.value)) : NaN;
      return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null;
    };
    const inflight = read(".gw-inflight", 1, 8);
    const rpm = read(".gw-rpm", 1, 120);
    if (inflight === null && rpm === null) return;
    await guard(async () => {
      gateway = await invoke("gateway_set_limits", { inflight, rpm });
      render();
      const lim = (gateway && gateway.limits) || {};
      toast(t("s.gatewayLimitsSaved"), "ok", `${lim.inflight || "-"} / ${lim.rpm || "-"}`);
    });
  },

  async copyGateway() {
    const text = (gateway && gateway.base) || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t("s.gatewayCopied"), "ok", text);
    } catch (e) {
      toast(t("s.gatewayCopy"), "err", String(e));
    }
  },

  async copyGatewayToken() {
    const text = (gateway && gateway.token) || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t("s.gatewayCopiedToken"), "ok", "");
    } catch (e) {
      toast(t("s.gatewayCopyToken"), "err", String(e));
    }
  },
};

const toggle = (on, onclickAttr, label, desc) => `
  <div class="tog-row">
    <div class="tog-info"><div class="tog-label">${label}</div><div class="tog-desc">${desc}</div></div>
    <button class="toggle${on ? " on" : ""}" role="switch" aria-checked="${on}" aria-label="${label}" click="${onclickAttr}">
      <span class="knob"></span>
    </button>
  </div>`;

const langSeg = (cur) => `
  <div class="tog-row">
    <div class="tog-info"><div class="tog-label">${IS_MAC ? t("mac.language") : t("s.langLabel")}</div></div>
    <div class="lang-seg" role="radiogroup" aria-label="${t("s.langLabel")}">
      <button class="lang-opt${cur === "zh" ? " on" : ""}" role="radio" aria-checked="${cur === "zh"}" click="actions.setLang('zh')">${t("s.langZh")}</button>
      <button class="lang-opt${cur === "en" ? " on" : ""}" role="radio" aria-checked="${cur === "en"}" click="actions.setLang('en')">${t("s.langEn")}</button>
    </div>
  </div>`;

function render() {
  if (!state) {
    $app.innerHTML = `<div class="loading">LOADING</div>`;
    return;
  }
  const s = state;
  // 节流那一对：跑着的是正在用的，没跑的是下次会用的
  const lim = (gateway && gateway.limits) || { inflight: 1, rpm: 12 };
  document.title = `Z·SWITCH ${t("s.title")}`;
  if (IS_MAC) {
    renderMac(s);
    return;
  }
  $app.innerHTML = `
    <header class="topbar">
      <div class="wordmark">Z·SWITCH <span class="ver">/ ${t("s.title")}</span></div>
    </header>
    <section class="settings open">
      ${langSeg(s.language || "zh")}
      <label>BEHAVIOR · ${t("s.behaviorLabel")}</label>
      ${toggle(autostart, "actions.toggleAutostart()", t("s.autostart"), t("s.autostartDesc"))}
      ${toggle(s.launch_after_switch, "actions.toggleBehavior('launch')", t("s.launchAfter"), t("s.launchAfterDesc"))}
      ${toggle(s.close_to_tray, "actions.toggleBehavior('tray')", t("s.closeTray"), t("s.closeTrayDesc"))}
      ${toggle(s.hot_switch, "actions.toggleBehavior('hot')", t("s.hotSwitch"), t("s.hotSwitchDesc"))}
      ${toggle(s.activity_probe, "actions.toggleBehavior('probe')", t("s.activityProbe"), t("s.activityProbeDesc"))}
      ${toggle(s.claim_at_effective, "actions.toggleBehavior('atm')", t("s.claimAtEffective"), t("s.claimAtEffectiveDesc"))}
      <label style="margin-top:14px">${t("s.authLabel")}</label>
      ${toggle(s.auth_proxy_on, "actions.toggleAuthProxy()", t("s.proxyToggle"), t("s.proxyToggleDesc"))}
      <div class="path-line" style="margin-top:6px">
        <input class="zcode-path auth-proxy" type="text" value="${esc(s.auth_proxy_url || "")}"
          placeholder="${t("s.proxyPh")}" keydown="onProxyKey(event)">
        <button class="btn-ghost" click="actions.saveProxy()">${t("common.save")}</button>
      </div>
      <label style="margin-top:14px">${t("s.gatewayLabel")}</label>
      ${toggle(gateway && gateway.running, "actions.toggleGateway()", t("s.gatewayToggle"), t("s.gatewayToggleDesc"))}
      ${toggle(lanOpen, "actions.toggleLan()", t("s.gatewayLan"), t("s.gatewayLanDesc"))}
      <div class="path-line" style="margin-top:6px">
        <input class="zcode-path" type="text" readonly value="${esc((gateway && gateway.base) || "")}" />
        <button class="btn-ghost" click="actions.copyGateway()">${t("s.gatewayCopy")}</button>
        <button class="btn-ghost" click="actions.copyGatewayToken()">${t("s.gatewayCopyToken")}</button>
      </div>
      <div class="hint">${t("s.gatewayHint", { n: (gateway && gateway.targets) || 0, m: ((gateway && gateway.models) || []).join(", ") || "—" })}</div>
      <div class="path-line gw-limits" style="margin-top:6px">
        <span class="gw-limit">${t("s.gatewayInflight")}</span>
        <input class="zcode-path gw-inflight" type="number" min="1" max="8" value="${lim.inflight}" />
        <span class="gw-limit">${t("s.gatewayRpm")}</span>
        <input class="zcode-path gw-rpm" type="number" min="1" max="120" value="${lim.rpm}" />
        <button class="btn-ghost" click="actions.saveGatewayLimits()">${t("common.save")}</button>
      </div>
      <div class="hint">${t("s.gatewayLimitsHint")}</div>
      <label style="margin-top:14px">${t("s.libLabel")}</label>
      <div class="lib-row">
        <button class="btn-ghost has-ic" click="actions.importFiles()">${ic("import", 14)} ${t("s.importBtn")}</button>
        <button class="btn-ghost has-ic" click="actions.exportAll()" ${s.accounts.length ? "" : "disabled"}>${ic("exportAll", 14)} ${t("s.exportAllBtn")}</button>
        <button class="btn-ghost has-ic" click="actions.exportDiag()">${ic("export", 14)} ${t("s.diagExport")}</button>
      </div>
      <label style="margin-top:14px">${t("s.pathLabel")}</label>
      <div class="path-line">
        <input class="zcode-path" type="text" value="${esc(s.zcode_path)}" placeholder="C:\\Program Files\\ZCode\\ZCode.exe" keydown="onPathKey(event)">
        <button class="btn-ghost" click="actions.browsePath()">${t("s.browse")}</button>
        <button class="btn-ghost" click="actions.savePath()">${t("common.save")}</button>
      </div>
      <div class="hint">${t("s.hint")}</div>
      <div class="gh-row"><a class="gh-link" href="https://github.com/pjpv/zcode-switch" target="_blank" rel="noopener" click="actions.openGitHub()">${t("s.githubLink")}</a>${appVer ? `<span class="ver">v${esc(appVer)}</span>` : ""}</div>
    </section>`;
}

// macOS：整窗外框是取样桌面的原生玻璃（.glass-backdrop），设置项按系统设置的分组样式排列
function renderMac(s) {
  $app.innerHTML = `
    <div class="glass-backdrop" data-glass="window" data-glass-source="desktop"></div>
    <header class="s-titlebar" data-tauri-drag-region="deep"></header>
    <section class="settings open">
      <div class="s-group-label">${t("mac.general")}</div>
      <div class="s-group">
        ${langSeg(s.language || "zh")}
        ${toggle(autostart, "actions.toggleAutostart()", t("s.autostart"), t("s.autostartDesc"))}
      </div>

      <div class="s-group-label">${t("s.behaviorLabel")}</div>
      <div class="s-group">
        ${toggle(s.launch_after_switch, "actions.toggleBehavior('launch')", t("s.launchAfter"), t("s.launchAfterDesc"))}
        ${toggle(s.close_to_tray, "actions.toggleBehavior('tray')", t("s.closeTray"), t("s.closeTrayDesc"))}
        ${toggle(s.hot_switch, "actions.toggleBehavior('hot')", t("s.hotSwitch"), t("s.hotSwitchDesc"))}
        ${toggle(s.activity_probe, "actions.toggleBehavior('probe')", t("s.activityProbe"), t("s.activityProbeDesc"))}
        ${toggle(s.claim_at_effective, "actions.toggleBehavior('atm')", t("s.claimAtEffective"), t("s.claimAtEffectiveDesc"))}
      </div>

      <div class="s-group-label">${t("mac.auth")}</div>
      <div class="s-group">
        ${toggle(s.auth_proxy_on, "actions.toggleAuthProxy()", t("s.proxyToggle"), t("s.proxyToggleDesc"))}
        <div class="path-line s-field">
          <input class="zcode-path auth-proxy" type="text" value="${esc(s.auth_proxy_url || "")}"
            placeholder="${t("s.proxyPh")}" keydown="onProxyKey(event)">
          <button class="btn-ghost" click="actions.saveProxy()">${t("common.save")}</button>
        </div>
      </div>

      <div class="s-group-label">${t("s.gatewayLabel")}</div>
      <div class="s-group s-pad">
        ${toggle(gateway && gateway.running, "actions.toggleGateway()", t("s.gatewayToggle"), t("s.gatewayToggleDesc"))}
        ${toggle(lanOpen, "actions.toggleLan()", t("s.gatewayLan"), t("s.gatewayLanDesc"))}
        <div class="path-line" style="margin-top:6px">
          <input class="zcode-path" type="text" readonly value="${esc((gateway && gateway.base) || "")}" />
          <button class="btn-ghost" click="actions.copyGateway()">${t("s.gatewayCopy")}</button>
          <button class="btn-ghost" click="actions.copyGatewayToken()">${t("s.gatewayCopyToken")}</button>
        </div>
        <div class="hint">${t("s.gatewayHint", { n: (gateway && gateway.targets) || 0, m: ((gateway && gateway.models) || []).join(", ") || "—" })}</div>
        <div class="path-line gw-limits" style="margin-top:6px">
          <span class="gw-limit">${t("s.gatewayInflight")}</span>
          <input class="zcode-path gw-inflight" type="number" min="1" max="8" value="${lim.inflight}" />
          <span class="gw-limit">${t("s.gatewayRpm")}</span>
          <input class="zcode-path gw-rpm" type="number" min="1" max="120" value="${lim.rpm}" />
          <button class="btn-ghost" click="actions.saveGatewayLimits()">${t("common.save")}</button>
        </div>
        <div class="hint">${t("s.gatewayLimitsHint")}</div>
      </div>

      <div class="s-group-label">${t("mac.accounts")}</div>
      <div class="s-group s-pad">
        <div class="lib-row">
          <button class="btn-ghost has-ic" click="actions.importFiles()">${ic("import", 14)} ${t("s.importBtn")}</button>
          <button class="btn-ghost has-ic" click="actions.exportAll()" ${s.accounts.length ? "" : "disabled"}>${ic("exportAll", 14)} ${t("s.exportAllBtn")}</button>
        </div>
      </div>

      <div class="s-group-label">${t("mac.path")}</div>
      <div class="s-group s-pad">
        <div class="path-line">
          <input class="zcode-path" type="text" value="${esc(s.zcode_path)}" placeholder="/Applications/ZCode.app" keydown="onPathKey(event)">
          <button class="btn-ghost" click="actions.browsePath()">${t("s.browse")}</button>
          <button class="btn-ghost" click="actions.savePath()">${t("common.save")}</button>
        </div>
      </div>

      <div class="hint">${t("s.hint")}</div>
      <div class="gh-row"><a class="gh-link" href="https://github.com/pjpv/zcode-switch" target="_blank" rel="noopener" click="actions.openGitHub()">${t("s.githubLink")}</a>${appVer ? `<span class="ver">v${esc(appVer)}</span>` : ""}</div>
    </section>`;
}

window.actions = actions;
window.onPathKey = (e) => { if (e.key === "Enter") actions.savePath(); };
window.onProxyKey = (e) => { if (e.key === "Enter") actions.saveProxy(); };
installDelegation();
initGlass();

listen("state-changed", () => {
  refresh().then(render).catch(() => {});
});

(async () => {
  try {
    appVer = await invoke("app_version").catch(() => "");
    await refresh();
    render();
    dismissSplash();
  } catch (e) {
    $app.innerHTML = `<div class="loading" style="color:var(--red)">${t("common.loadFail", { e: esc(String(e)) })}</div>`;
    dismissSplash();
  }
})();
