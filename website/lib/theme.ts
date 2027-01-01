/** Shared with the current site, so a saved choice carries over. */
export const THEME_KEY = "fossel-theme";

/** Runs in the head, before first paint: saved choice, then system preference. */
export const THEME_SCRIPT = `(function(){var t;try{t=localStorage.getItem('${THEME_KEY}')}catch(e){}if(t!=='light'&&t!=='dark')t=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';document.documentElement.setAttribute('data-theme',t)})()`;
