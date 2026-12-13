if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").then(() => {
      addNotificationControl();
    }).catch(() => {
      // PWA installation is optional; normal site navigation remains available.
    });
  });
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(character => character.charCodeAt(0)));
}

async function subscribeToNotifications(audience = "public", accessToken = "") {
  if (!("PushManager" in window) || !("Notification" in window)) {
    throw new Error("This browser does not support notifications.");
  }
  if (Notification.permission === "denied") {
    throw new Error("Notifications are blocked in browser settings.");
  }
  let permission = Notification.permission;
  if (permission !== "granted") permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission was not granted.");

  const keyResponse = await fetch("/api/push/vapid-public-key", { cache: "no-store" });
  const keyData = await keyResponse.json();
  if (!keyResponse.ok) throw new Error(keyData.error || "Notifications are not configured.");

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
    });
  }
  const response = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      subscription: subscription.toJSON(),
      audience,
      accessToken
    }),
    credentials: "same-origin"
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Notifications could not be enabled.");
  return subscription;
}

async function unsubscribeFromNotifications() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await fetch("/api/push/unsubscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
      credentials: "same-origin"
    });
    await subscription.unsubscribe();
  }
}

window.enableTalantaNotifications = subscribeToNotifications;
window.disableTalantaNotifications = unsubscribeFromNotifications;

function addLiveSupportControl() {
  if (document.querySelector("#live-support-control")) return;

  const wrapper = document.createElement("div");
  wrapper.id = "live-support-control";
  wrapper.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:1000;";

  const button = document.createElement("button");
  button.type = "button";
  button.style.cssText = "border:0;border-radius:999px;padding:12px 16px;background:#101b17;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.18);cursor:pointer;font:700 14px Georgia,serif;";
  button.textContent = "Live support";
  button.setAttribute("aria-expanded", "false");

  const menu = document.createElement("div");
  menu.hidden = true;
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-label", "Live support options");
  menu.style.cssText = "position:absolute;right:0;bottom:52px;width:220px;padding:8px;border-radius:12px;background:#fff;box-shadow:0 12px 32px rgba(0,0,0,.24);";

  wrapper.append(menu, button);
  document.body.append(wrapper);

  async function loadSupportOptions() {
    menu.replaceChildren();
    const status = document.createElement("p");
    status.textContent = "Loading support options...";
    status.style.cssText = "margin:8px;font-size:13px;color:#56615c;";
    menu.append(status);
    try {
      const response = await fetch("/api/site-settings", { cache: "no-store" });
      const settings = await response.json();
      if (!response.ok) throw new Error(settings.error || "Support is currently unavailable.");

      menu.replaceChildren();
      const options = [
        {
          visible: settings.whatsappVisible,
          url: settings.whatsappUrl,
          label: "Chat on WhatsApp"
        },
        {
          visible: settings.telegramVisible,
          url: settings.telegramUrl,
          label: "Message on Telegram"
        }
      ].filter(option => option.visible && /^https?:\/\//i.test(option.url));

      if (!options.length) {
        const empty = document.createElement("p");
        empty.textContent = "Live support is not configured yet.";
        empty.style.cssText = "margin:8px;font-size:13px;color:#56615c;";
        menu.append(empty);
        return;
      }

      for (const option of options) {
        const link = document.createElement("a");
        link.href = option.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = option.label;
        link.style.cssText = "display:block;margin:4px;padding:11px 12px;border-radius:8px;background:#f2f5f3;color:#101b17;text-decoration:none;font-weight:700;";
        menu.append(link);
      }
    } catch (error) {
      menu.replaceChildren();
      const failure = document.createElement("p");
      failure.textContent = error.message;
      failure.style.cssText = "margin:8px;font-size:13px;color:#842b25;";
      menu.append(failure);
    }
  }

  button.addEventListener("click", async () => {
    menu.hidden = !menu.hidden;
    button.setAttribute("aria-expanded", String(!menu.hidden));
    if (!menu.hidden) await loadSupportOptions();
  });

  document.addEventListener("click", event => {
    if (!wrapper.contains(event.target)) {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
      button.focus();
    }
  });
}

function addNotificationControl() {
  const isPublicPage = !["/admin.html", "/tickets.html"].includes(window.location.pathname);
  if (isPublicPage) {
    addLiveSupportControl();
    return;
  }
  if (!("PushManager" in window) || !("Notification" in window)) return;
  if (document.querySelector("#notification-control")) return;
  const button = document.createElement("button");
  button.id = "notification-control";
  button.type = "button";
  button.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:1000;border:1px solid #c8d1cc;border-radius:999px;padding:10px 14px;background:#101b17;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.18);cursor:pointer;";
  button.textContent = "Enable notifications";
  document.body.append(button);

  navigator.serviceWorker.ready.then(async registration => {
    const subscription = await registration.pushManager.getSubscription();
    button.textContent = subscription ? "Disable notifications" : "Enable notifications";
  });

  button.addEventListener("click", async () => {
    const registration = await navigator.serviceWorker.ready;
    const subscribed = Boolean(await registration.pushManager.getSubscription());
    button.disabled = true;
    try {
      if (subscribed) {
        await unsubscribeFromNotifications();
        button.textContent = "Enable notifications";
      } else {
        const isAdmin = window.location.pathname === "/admin.html";
        const isTickets = window.location.pathname === "/tickets.html";
        const audience = isAdmin ? "admin" : isTickets ? "booking" : "public";
        const accessToken = isTickets ? window.location.hash.slice(1) : "";
        await subscribeToNotifications(audience, accessToken);
        button.textContent = "Disable notifications";
      }
    } catch (error) {
      button.title = error.message;
      window.alert(error.message);
    } finally {
      button.disabled = false;
    }
  });
}
