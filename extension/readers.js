(() => {
  const fixtureOrigin = "http://127.0.0.1:8765";
  const webtoonOrigin = "https://www.webtoons.com";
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
    {
      matches: (url) => url.origin === webtoonOrigin &&
        /^\/en\/[\w-]+\/[\w-]+\/[\w-]+\/viewer$/.test(url.pathname) &&
        /^\d+$/.test(url.searchParams.get("title_no")) &&
        /^\d+$/.test(url.searchParams.get("episode_no")),
      mode: "scroll",
      rootSelector: "#_imageList",
      imageSelector: "img._images[data-url]",
      lazyImageAttribute: "data-url",
      imageOrigins: ["https://webtoon-phinf.pstatic.net"],
      placeholderUrls: ["https://webtoons-static.pstatic.net/image/bg_transparency.png"],
      imageReferrer: `${webtoonOrigin}/`,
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
    return url && profiles.find((profile) =>
      profile.matches ? profile.matches(url) : profile.url === url.origin + url.pathname);
  }

  function panelUrl(profile, value) {
    const url = parsePublicUrl(value);
    if (!url || !profile.imageOrigins.includes(url.origin)) return null;
    url.hash = "";
    return profile.placeholderUrls.includes(url.href) ? null : url.href;
  }

  function loadedPanelUrl(profile, image) {
    if (profile.lazyImageAttribute && profile.placeholderUrls.includes(image.currentSrc)) {
      return panelUrl(profile, image.getAttribute(profile.lazyImageAttribute));
    }
    return panelUrl(profile, image.currentSrc);
  }

  globalThis.ManhwaReaders = { findProfile, panelUrl, loadedPanelUrl, portName: "manhwa-panels" };
})();
