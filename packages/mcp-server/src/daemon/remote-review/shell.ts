/** Dedicated remote shell. The route supplies the remote response headers. */
export const REMOTE_REVIEW_SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>DeepPairing remote review</title>
<script defer src="/remote/bootstrap.js"></script>
</head>
<body>
<main>
<h1>Read-only review</h1>
<p id="review-status" role="status">Loading review…</p>
<section id="review-artifacts" aria-label="Review artifacts"></section>
</main>
</body>
</html>`;

export const REMOTE_REVIEW_BOOTSTRAP_JS = `(async () => {
  const status = document.getElementById("review-status");
  const artifacts = document.getElementById("review-artifacts");

  let checking = false;
  let accessLost = false;

  function reportFailure(statusCode) {
    accessLost = [401, 403, 410].includes(statusCode);
    artifacts.replaceChildren();
    status.textContent = accessLost
      ? "This review link has expired or is unavailable. Ask the operator for a new link."
      : "The review is unavailable. Try again later.";
  }

  const request = {
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  };

  async function checkSnapshot() {
    if (accessLost || checking || document.visibilityState !== "visible") return;
    checking = true;
    try {
      const response = await fetch("/remote/snapshot", { ...request, signal: AbortSignal.timeout(10000) });
      if (!response.ok) {
        reportFailure(response.status);
        return;
      }
      const snapshot = await response.json();
      const rows = document.createDocumentFragment();
      for (const artifact of snapshot.artifacts) {
        const article = document.createElement("article");
        const title = document.createElement("h2");
        title.textContent = artifact.title || "Untitled artifact";
        const details = document.createElement("p");
        details.textContent = artifact.type + " · " + artifact.status;
        article.append(title, details);
        if (artifact.excerpt) {
          const excerpt = document.createElement("p");
          excerpt.textContent = artifact.excerpt;
          article.append(excerpt);
        }
        rows.append(article);
      }
      artifacts.replaceChildren(rows);
      status.textContent = snapshot.truncated
        ? "Showing a limited snapshot of recent artifacts."
        : snapshot.artifacts.length ? "" : "No artifacts are available in this review.";
    } catch {
      reportFailure();
    } finally {
      checking = false;
    }
  }

  try {
    const fragment = window.location.hash;
    if (fragment) {
      window.history.replaceState(null, "", window.location.pathname);
      const invite = /^#invite=([a-f0-9]{32}[.][a-f0-9]{64})$/.exec(fragment);
      if (!invite) {
        status.textContent = "This review link is invalid. Ask the operator for a new link.";
        return;
      }
      const response = await fetch("/remote/redeem", {
        ...request,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitation: invite[1] }),
      });
      if (!response.ok) {
        reportFailure(response.status);
        return;
      }
    }

    await checkSnapshot();
    if (!accessLost) {
      const timer = window.setInterval(recheck, 30000);
      function stopOnAccessLoss() {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", recheck);
        window.removeEventListener("focus", recheck);
      }
      async function recheck() {
        await checkSnapshot();
        if (accessLost) stopOnAccessLoss();
      }
      document.addEventListener("visibilitychange", recheck);
      window.addEventListener("focus", recheck);
    }
  } catch {
    reportFailure();
  }
})();`;
