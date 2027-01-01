// Timer-driven, finite illustrative demo. No requests, persisted demo state or
// real agent calls. The final state is readable even without JavaScript.
const captions = [
  "The agent saves a convention it learned about this repository.",
  "Fossel keeps the convention in its local, repository-scoped database.",
  "A fresh session gets the relevant convention back.",
];

export function createRecallController({ render, schedule = setTimeout, cancel = clearTimeout, reducedMotion = () => false }) {
  let timer;
  let run = 0;
  function stop() {
    run++;
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }
  function select(stage) {
    if (!Number.isInteger(stage) || stage < 0 || stage > 2) return;
    stop();
    render(stage, captions[stage]);
  }
  function replay() {
    stop();
    if (reducedMotion()) {
      render(2, captions[2]);
      return;
    }
    const generation = run;
    function step(stage) {
      if (generation !== run) return;
      if (reducedMotion()) {
        select(2);
        return;
      }
      timer = undefined;
      render(stage, captions[stage]);
      if (stage < 2) timer = schedule(() => step(stage + 1), 1450);
    }
    step(0);
  }
  return { select, replay, stop };
}

export async function copyCommand(value, clipboard) {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export function initLanding(doc, win) {
  const theme = doc.querySelector("[data-theme-toggle]");
  function paintTheme(value) {
    const next = value === "light" ? "light" : "dark";
    doc.documentElement.dataset.theme = next;
    theme.textContent = next === "light" ? "☾" : "☼";
    theme.setAttribute("aria-label", next === "light" ? "Switch to dark theme" : "Switch to light theme");
  }
  if (theme) {
    let saved;
    try { saved = win.localStorage.getItem("fossel-theme"); } catch { /* optional preference */ }
    paintTheme(saved === "light" || saved === "dark"
      ? saved
      : win.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    theme.hidden = false;
    theme.addEventListener("click", () => {
      const next = doc.documentElement.dataset.theme === "light" ? "dark" : "light";
      paintTheme(next);
      try { win.localStorage.setItem("fossel-theme", next); } catch { /* optional preference */ }
    });
  }

  const demo = doc.querySelector("[data-demo-stage]");
  if (demo) {
    const buttons = [...demo.querySelectorAll("[data-stage]")];
    const caption = demo.querySelector("#demo-caption");
    const replay = demo.querySelector("[data-replay]");
    const motion = win.matchMedia("(prefers-reduced-motion: reduce)");
    const controller = createRecallController({
      reducedMotion: () => motion.matches,
      render(stage, text) {
        demo.dataset.demoStage = String(stage);
        caption.textContent = text;
        for (const button of buttons) button.setAttribute("aria-pressed", String(Number(button.dataset.stage) === stage));
      },
    });
    for (const button of buttons) {
      button.disabled = false;
      button.addEventListener("click", () => controller.select(Number(button.dataset.stage)));
    }
    replay.hidden = false;
    replay.addEventListener("click", () => controller.replay());
    motion.addEventListener("change", () => { if (motion.matches) controller.select(2); });
    doc.addEventListener("visibilitychange", () => { if (doc.hidden) controller.stop(); });
    // One short sequence when the demo first enters view. No scroll hijacking.
    if (!motion.matches && "IntersectionObserver" in win) {
      const observer = new win.IntersectionObserver((entries) => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        if (!doc.hidden && !demo.contains(doc.activeElement)) controller.replay();
      }, { threshold: 0.35 });
      observer.observe(demo);
      // Explicit interaction wins over the automatic preview.
      demo.addEventListener("click", () => observer.disconnect(), { once: true });
      demo.addEventListener("focusin", () => observer.disconnect(), { once: true });
    }
  }

  for (const button of doc.querySelectorAll("[data-copy]")) {
    button.hidden = false;
    let timer;
    button.addEventListener("click", async () => {
      clearTimeout(timer);
      const ok = await copyCommand(button.dataset.copy, win.navigator.clipboard);
      button.textContent = ok ? "Copied" : "Select text";
      timer = setTimeout(() => { button.textContent = "Copy"; }, 1800);
    });
  }
  // Deep links to the tool catalogue should open it.
  const openTools = () => {
    if (win.location.hash === "#tools") doc.getElementById("tools").open = true;
  };
  openTools();
  win.addEventListener("hashchange", openTools);
}

if (typeof document !== "undefined") initLanding(document, window);
