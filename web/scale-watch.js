// scale-watch.js — another screen scale with the same window size gives no resize event; `onChange()` runs for each new one.
export const screenScale = () => Math.min(devicePixelRatio || 1, 2); // 2x sharpness is enough; more costs memory per canvas

export function watchScale(onChange) {
  // the query is for one scale, so watch again
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
    watchScale(onChange);
    onChange();
  }, { once: true });
}
