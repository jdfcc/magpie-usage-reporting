const DEFAULT_PORT = 3490;

(async () => {
  try {
    await magpie.ready;
  } catch {}
  let options = {};
  try {
    options = await magpie.options.get();
  } catch {}
  const port = Number(options?.port) || DEFAULT_PORT;
  const base = magpie.service || `http://127.0.0.1:${port}/`;
  let target;
  try {
    target = new URL(base, location.href);
  } catch {
    target = new URL(`http://127.0.0.1:${port}/`);
  }
  const theme = magpie.theme || {};
  if (theme.lang) target.searchParams.set("lang", theme.lang);
  if (typeof theme.dark === "boolean") {
    target.searchParams.set("theme", theme.dark ? "dark" : "light");
  }
  location.replace(target.href);
})();
