// A Cloudflare Worker that offers to open the team's web pages in UE Dev Hub.
//
// Someone opens a link to one of the sites the Worker is attached to from outside (a chat, an
// email, a bookmark). Instead of the page, the Worker sends a tiny page that tries
// uedevhub://open?url=<the address>. With the hub installed, the hub shows the page in its own
// web view and the tab says so. Without it, the real page loads after about 1.5 seconds, and a
// cookie remembers that, so that browser goes straight to the pages from then on.
//
// Let through untouched: everything but page visits (scripts, images, API calls), clicks within
// the sites, the hub's own web pages (their user agent has "UEDevHub/"), and anyone who chose the
// browser. Attach it with routes in the Worker's settings (Domains & Routes), with "fail open",
// so the sites keep working if the Worker ever can't run.

const SECONDS_PER_DAY = 24 * 60 * 60;

export default {
  async fetch(request) {
    const h = request.headers;
    const pageVisit = request.method === "GET" && h.get("Sec-Fetch-Mode") === "navigate" && h.get("Sec-Fetch-Dest") === "document";
    const fromOutside = ["none", "cross-site"].includes(h.get("Sec-Fetch-Site") ?? "");
    const fromHub = (h.get("User-Agent") ?? "").includes("UEDevHub/");
    const cookies = h.get("Cookie") ?? "";
    const decided = /(?:^|;\s*)hub-choice=(browser|none)(?:;|$)/.test(cookies) || /(?:^|;\s*)hub-skip=1(?:;|$)/.test(cookies);
    if (!pageVisit || !fromOutside || fromHub || decided) return fetch(request);
    const url = new URL(request.url);
    return new Response(page(url.href, cookieDomain(url.hostname)), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  },
};

/// docs.example.com -> example.com, so one choice covers all the team's sites.
function cookieDomain(host) {
  const parts = host.split(".");
  return parts.length > 2 ? parts.slice(-2).join(".") : host;
}

function page(target, domain) {
  const t = JSON.stringify(target);
  const d = JSON.stringify(domain);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Opening…</title>
<style>
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-items: center; background: #0f1115; color: #e8ebf0; font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 420px; padding: 24px; text-align: center; }
  p { color: #9aa3b3; }
  .actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-top: 16px; }
  button { font: inherit; padding: 7px 14px; border-radius: 8px; border: 1px solid #2c3341; background: #1a1f28; color: #e8ebf0; cursor: pointer; }
  button.primary { background: #3a68e8; border-color: #3a68e8; }
  [hidden] { display: none; }
</style>
</head>
<body>
<main>
  <h1 id="title" style="font-size:20px">Opening…</h1>
  <p id="text">Checking for UE Dev Hub.</p>
  <div class="actions" id="actions" hidden>
    <button class="primary" id="browser">Continue in browser</button>
    <button id="always">Always open in browser</button>
  </div>
</main>
<script>
  const target = ${t};
  const domain = ${d};
  const cookie = (name, value, seconds) =>
    (document.cookie = name + "=" + value + "; Max-Age=" + seconds + "; Domain=" + domain + "; Path=/; Secure; SameSite=Lax");
  const goOn = () => { cookie("hub-skip", "1", 30); location.replace(target); };
  let handedOver = false;
  // The browser asks to open the hub, or the hub comes to the front: either way this tab loses
  // focus. Without the hub, nothing happens and the page goes on.
  const onLeave = () => {
    if (handedOver) return;
    handedOver = true;
    document.getElementById("title").textContent = "Opened in UE Dev Hub";
    document.getElementById("text").textContent = "You can close this tab.";
    document.getElementById("actions").hidden = false;
  };
  window.addEventListener("blur", onLeave);
  document.addEventListener("visibilitychange", () => document.hidden && onLeave());
  document.getElementById("browser").onclick = goOn;
  document.getElementById("always").onclick = () => { cookie("hub-choice", "browser", 365 * ${SECONDS_PER_DAY}); goOn(); };
  location.href = "uedevhub://open?url=" + encodeURIComponent(target);
  setTimeout(() => {
    if (handedOver) return;
    // No hub on this computer: remember it for a while, then load the page.
    cookie("hub-choice", "none", 30 * ${SECONDS_PER_DAY});
    location.replace(target);
  }, 1500);
</script>
</body>
</html>`;
}
