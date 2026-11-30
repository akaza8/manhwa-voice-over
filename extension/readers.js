(() => {
  const fixtureOrigin = "http://127.0.0.1:8765";
  const fixtureDefaults = {
    rootSelector: "#reader",
    imageSelector: "img.panel",
    imageOrigins: [fixtureOrigin],
    placeholderUrls: [`${fixtureOrigin}/panel-c.png?placeholder=1`],
  };
  const profiles = [
    { ...fixtureDefaults, url: `${fixtureOrigin}/scroll.html`, mode: "scroll" },
    {
      ...fixtureDefaults,
      url: `${fixtureOrigin}/click-next.html`,
      mode: "click-next",
      activePageSelector: ".page[data-page-id]",
      pageIdentityAttribute: "data-page-id",
    },
  ];

  function parsePublicUrl(value) {
    if (typeof value !== "string" || !/^https?:\/\//.test(value) || value.length > 8192) {
      return null;
    }
    try {
      const url = new URL(value);
      return url.username || url.password ? null : url;
    } catch {
      return null;
    }
  }

  function findProfile(value) {
    const url = parsePublicUrl(value);
    return url && profiles.find((profile) => profile.url === url.origin + url.pathname);
  }

  function panelUrl(profile, value) {
    const url = parsePublicUrl(value);
    if (!url || !profile.imageOrigins.includes(url.origin)) return null;
    url.hash = "";
    return profile.placeholderUrls.includes(url.href) ? null : url.href;
  }

  globalThis.ManhwaReaders = { findProfile, panelUrl, portName: "manhwa-panels" };
})();
