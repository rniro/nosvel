(function () {
  "use strict";

  document.addEventListener("play", function (e) {
    const audio = e.target;
    if (!(audio instanceof HTMLAudioElement) || !audio.dataset.trackId) return;
    fetch("/share/library/song/" + encodeURIComponent(audio.dataset.trackId) + "/play", {
      method: "POST",
      credentials: "same-origin",
    }).catch(function () {});
  }, true);

  document.addEventListener("error", function (e) {
    if (e.target && e.target.classList && e.target.classList.contains("avatar-img")) e.target.hidden = true;
  }, true);

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/share/sw.js", { scope: "/" }).catch(() => {});
    });
  }

  const b64uToBuf = (s) => {
    const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return u;
  };
  const b64uFromBuf = (buf) => {
    const u = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  const passkeyLogin = document.getElementById("passkey-login");
  if (passkeyLogin) {
    passkeyLogin.addEventListener("click", async () => {
      const msg = document.getElementById("passkey-login-msg");
      try {
        const r = await fetch("/share/passkey/login/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!r.ok) { msg.hidden = false; msg.textContent = "パスキーログインを開始できませんでした"; return; }
        const { options, challengeId } = await r.json();
        const pk = { ...options, challenge: b64uToBuf(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
        const cred = await navigator.credentials.get({ publicKey: pk });
        const response = {
          id: cred.id,
          rawId: b64uFromBuf(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: b64uFromBuf(cred.response.clientDataJSON),
            authenticatorData: b64uFromBuf(cred.response.authenticatorData),
            signature: b64uFromBuf(cred.response.signature),
            userHandle: cred.response.userHandle ? b64uFromBuf(cred.response.userHandle) : undefined,
          },
          clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
          authenticatorAttachment: cred.authenticatorAttachment,
        };
        const vr = await fetch("/share/passkey/login/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challengeId, response }) });
        if (vr.ok) { location.href = "/share/mypage"; } else { msg.hidden = false; msg.textContent = "パスキーログインに失敗しました"; }
      } catch (e) { msg.hidden = false; msg.textContent = "パスキーログインをキャンセルしました"; }
    });
  }

  const passkeyRegister = document.getElementById("passkey-register");
  if (passkeyRegister) {
    passkeyRegister.addEventListener("click", async () => {
      const msg = document.getElementById("passkey-register-msg");
      try {
        const r = await fetch("/share/passkey/register/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!r.ok) { msg.hidden = false; msg.textContent = "パスキー登録を開始できませんでした"; return; }
        const { options, challengeId } = await r.json();
        const pk = { ...options, challenge: b64uToBuf(options.challenge), user: { ...options.user, id: b64uToBuf(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
        const cred = await navigator.credentials.create({ publicKey: pk });
        const response = {
          id: cred.id,
          rawId: b64uFromBuf(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: b64uFromBuf(cred.response.clientDataJSON),
            attestationObject: b64uFromBuf(cred.response.attestationObject),
            transports: cred.response.getTransports ? cred.response.getTransports() : [],
          },
          clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
          authenticatorAttachment: cred.authenticatorAttachment,
        };
        const vr = await fetch("/share/passkey/register/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challengeId, response }) });
        if (vr.ok) { msg.hidden = false; msg.textContent = "パスキーを登録しました"; setTimeout(() => location.reload(), 800); } else { msg.hidden = false; msg.textContent = "パスキー登録に失敗しました"; }
      } catch (e) { msg.hidden = false; msg.textContent = "パスキー登録をキャンセルしました"; }
    });
  }

  let joinData = null;
  const joinForm = document.getElementById("join");
  if (joinForm) {
    const out = document.getElementById("out");
    const result = document.getElementById("result");
    const copy = document.getElementById("copy");
    const copyShort = document.getElementById("copyShort");
    if (copy) {
      copy.addEventListener("click", async () => {
        if (!joinData) return;
        try { await navigator.clipboard.writeText(joinData.link); copy.textContent = "コピーしました"; }
        catch { copy.textContent = "コピーできませんでした。リンクを選択してください"; }
      });
    }
    if (copyShort) {
      copyShort.addEventListener("click", async () => {
        if (!joinData) return;
        try { await navigator.clipboard.writeText(joinData.shortLink); copyShort.textContent = "コピーしました"; }
        catch { copyShort.textContent = "コピーできませんでした。リンクを選択してください"; }
      });
    }
    joinForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const widget = form.querySelector("altcha-widget");
      const payload = (form.elements.altcha && form.elements.altcha.value) || widget.value;
      result.hidden = true;
      out.hidden = false; out.textContent = "発行中...";
      const res = await fetch("/share/api/invite", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { out.textContent = data.error || "発行できませんでした"; return; }
      out.hidden = true;
      joinData = data;
      const linkEl = document.getElementById("link");
      linkEl.textContent = data.link; linkEl.href = data.link;
      const shortEl = document.getElementById("shortLink");
      shortEl.textContent = data.shortLink || ""; shortEl.href = data.shortLink || "#";
      document.getElementById("qr").innerHTML = data.qr || "";
      result.hidden = false;
      if (copy) copy.textContent = "リンクをコピー";
      if (copyShort) copyShort.textContent = "短縮リンクをコピー";
    });
  }

  const uploadForm = document.getElementById("upload-form");
  if (uploadForm) {
    uploadForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const file = document.getElementById("upload-file").files[0];
      const msg = document.getElementById("upload-msg");
      const submit = uploadForm.querySelector('button[type="submit"]');
      if (!file) return;
      msg.hidden = false; msg.textContent = "アップロード中...";
      if (submit) submit.disabled = true;
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/share/upload");
      xhr.setRequestHeader("content-type", "application/octet-stream");
      xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) msg.textContent = "アップロード中... " + Math.round((ev.loaded / ev.total) * 100) + "%";
      };
      xhr.onload = () => {
        if (submit) submit.disabled = false;
        if (xhr.status === 200 || xhr.status === 303 || (xhr.responseURL && xhr.responseURL.includes("/share/add"))) {
          location.href = "/share/add?uploaded=1";
          return;
        }
        msg.textContent = xhr.status === 409 ? "残り容量が不足しています" : xhr.status === 413 ? "ファイルサイズは100MB以下にしてください" : xhr.status === 400 ? "対応していないファイル形式です" : "アップロードに失敗しました";
      };
      xhr.onerror = () => { if (submit) submit.disabled = false; msg.textContent = "アップロードに失敗しました"; };
      xhr.send(file);
    });
  }

  document.addEventListener("click", async (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const pv = target.closest(".preview-btn");
    if (pv) {
      e.preventDefault();
      const box = pv.closest("li")?.querySelector(".mini-preview");
      if (!box) return;
      if (box.hidden) {
        box.innerHTML = '<iframe width="200" height="113" src="https://www.youtube-nocookie.com/embed/' + encodeURIComponent(pv.dataset.videoId || "") + '?rel=0" title="試聴" allow="autoplay; encrypted-media" allowfullscreen></iframe>';
        box.hidden = false;
        pv.textContent = "閉じる";
      } else {
        box.hidden = true;
        box.innerHTML = "";
        pv.textContent = "試聴";
      }
      return;
    }
    const btn = target.closest(".add-single");
    if (!btn) return;
    e.preventDefault();
    btn.disabled = true;
    try {
      const res = await fetch("/share/add/url", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ url: btn.dataset.url, uploader: btn.dataset.uploader || "" }) });
      location.href = res.redirected ? res.url : "/share/add?accepted=single";
    } catch { btn.disabled = false; btn.textContent = "追加に失敗しました"; }
  });

  for (const form of [document.getElementById("channel-form"), document.getElementById("batch-form")]) {
    if (!form) continue;
    const boxes = [...form.querySelectorAll('input[name="pick"]')];
    const count = document.getElementById("selected-count");
    const submit = document.getElementById("bulk-submit");
    const update = () => {
      const n = boxes.filter((b) => b.checked).length;
      count.textContent = n + " 曲選択";
      submit.disabled = n === 0;
    };
    const first20 = document.getElementById("select-first-20");
    if (first20) first20.addEventListener("click", () => { boxes.forEach((b, i) => { b.checked = i < 20; }); update(); });
    const first50 = document.getElementById("select-first-50");
    if (first50) first50.addEventListener("click", () => { boxes.forEach((b, i) => { b.checked = i < 50; }); update(); });
    const selectAll = document.getElementById("select-all");
    if (selectAll) selectAll.addEventListener("click", () => { boxes.forEach((b) => { b.checked = true; }); update(); });
    const clearAll = document.getElementById("clear-all");
    if (clearAll) clearAll.addEventListener("click", () => { boxes.forEach((b) => { b.checked = false; }); update(); });
    boxes.forEach((b) => b.addEventListener("change", update));
    update();
  }

  if (document.getElementById("net-result")) {
    const netTest = async () => {
      const el = document.getElementById("net-result");
      const t = performance.now();
      try {
        const r = await fetch("/share/health", { cache: "no-store" });
        const ms = Math.round(performance.now() - t);
        el.textContent = "この端末からWeb: " + (r.ok ? "OK" : "NG") + "（" + ms + "ms）";
      } catch (e) {
        el.textContent = "この端末からWeb: 接続できません";
      }
    };
    const retest = document.getElementById("net-retest");
    if (retest) retest.addEventListener("click", netTest);
    netTest();
  }

  const pushErrorMessage = (err) => {
    const raw = err instanceof Error ? err.message : String(err || "");
    if (/retrieving push subscription|push service|registration failed|not available|permission|denied/i.test(raw)) {
      return "このブラウザではWeb通知を利用できません。Firefox Focusやプライベートウィンドウでは利用できない場合があります。通常のChrome/Firefox/Safari（iPhoneはホーム画面に追加したPWA）で開いてください。";
    }
    return raw || "通知を有効にできませんでした";
  };

  const ensureWebPushSubscription = async () => {
    if (!window.isSecureContext) throw new Error("HTTPSでアクセスしてください");
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      throw new Error("このブラウザはWeb通知に対応していません。通常のChrome/Firefox/Safariで開いてください。");
    }
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new Error("通知が許可されていません。ブラウザ設定で通知を許可してください");
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error("通知の準備に失敗しました。ページを再読み込みしてください。")), 12000)),
    ]);
    const keyRes = await fetch("/share/api/push/public-key");
    const keyData = await keyRes.json().catch(() => ({}));
    if (!keyRes.ok || !keyData.publicKey) throw new Error("通知の公開鍵を取得できませんでした");
    let sub;
    try {
      sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBuf(keyData.publicKey) });
      }
    } catch (err) {
      throw new Error(pushErrorMessage(err));
    }
    return sub.toJSON();
  };

  const enablePush = document.getElementById("enable-push");
  if (enablePush) {
    enablePush.addEventListener("click", async () => {
      const msg = document.getElementById("push-msg");
      enablePush.disabled = true;
      if (msg) { msg.hidden = false; msg.textContent = "通知を設定中..."; }
      try {
        const subscription = await ensureWebPushSubscription();
        const res = await fetch("/share/api/push/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subscription }),
        });
        if (!res.ok) throw new Error("通知の登録に失敗しました");
        if (msg) msg.textContent = "通知を有効にしました";
        location.href = "/share/mypage";
      } catch (e) {
        if (msg) msg.textContent = pushErrorMessage(e);
        enablePush.disabled = false;
      }
    });
  }

  const registerForm = document.getElementById("register-form");
  if (registerForm) {
    const pushInput = document.getElementById("push-subscription");
    const msg = document.getElementById("push-msg");
    registerForm.addEventListener("submit", async (e) => {
      if (pushInput && pushInput.value) return;
      e.preventDefault();
      if (msg) { msg.hidden = false; msg.textContent = "通知を設定中..."; }
      try {
        const subscription = await ensureWebPushSubscription();
        if (pushInput) pushInput.value = JSON.stringify(subscription);
        HTMLFormElement.prototype.submit.call(registerForm);
      } catch (err) {
        if (msg) msg.textContent = pushErrorMessage(err);
      }
    });
  }
})();
