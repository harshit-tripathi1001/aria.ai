// Screen switching and call display. app.js still handles the call itself.
(() => {
  const $ = (id) => document.getElementById(id);
  const names = ["home", "call", "manager"];
  function show() {
    const view = names.includes(location.hash.slice(1)) ? location.hash.slice(1) : "home";
    document.querySelectorAll("[data-view]").forEach((el) => (el.hidden = el.dataset.view !== view));
    document.querySelectorAll(".nav-links a").forEach((a) => a.classList.toggle("on", a.hash === "#" + view));
    window.scrollTo(0, 0);
  }
  addEventListener("hashchange", show);
  show();

  $("callAria").addEventListener("click", () => {
    location.hash = "call";
    if (!$("startBtn").disabled) $("startBtn").click();
  });
  $("seeOrders").addEventListener("click", (e) => {
    e.preventDefault();
    location.hash = "manager";
    requestAnimationFrame(() => $("test-helper").scrollIntoView({ behavior: "smooth" }));
  });

  const captions = {
    Idle: "Press Start Call when you are ready",
    Listening: "Aria is listening",
    Thinking: "Aria is thinking",
    Speaking: "Aria is talking",
  };
  let timer = null;
  new MutationObserver(() => {
    const status = $("statusPill").classList[1] || "Idle";
    $("callCaption").textContent = captions[status] || status;
    if (status !== "Idle" && !timer) {
      const start = Date.now();
      $("callTimer").textContent = "00:00";
      timer = setInterval(() => {
        const s = Math.floor((Date.now() - start) / 1000);
        $("callTimer").textContent = [s / 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":");
      }, 1000);
    } else if (status === "Idle") {
      clearInterval(timer);
      timer = null;
    }
  }).observe($("statusPill"), { attributes: true });

  document.querySelectorAll("[data-add]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const box = $("customInstructions");
      if (box.value.includes(btn.dataset.add)) return;
      box.value = (box.value + "\n" + btn.dataset.add).trim();
      box.dispatchEvent(new Event("input"));
    })
  );
})();
