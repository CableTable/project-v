// scale-watch.js — another screen scale with the same window size gives no resize event; `onChange()` runs for each new one.
export function watchScale(onChange) {
  // the query is for one scale, so watch again
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
    watchScale(onChange);
    onChange();
  }, { once: true });
}
