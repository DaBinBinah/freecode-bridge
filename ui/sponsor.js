// The SDK owns ad selection, viewability callbacks and clicks. The plugin owns
// the local visibility check and freecode receipts. Never recreate SDK events.
export async function loadSponsor(config, target, words, signal, notify) {
  let sdk, cleanup, stage = "init"
  const dispose = () => {
    cleanup?.()
    sdk?.destroy()
    target.remove()
  }
  signal.addEventListener("abort", dispose, { once: true })
  try {
    const { VelocitySDK } = await import("./velocity.js")
    signal.throwIfAborted()
    const { publisherKey, publisherUserId, siteUrl, adUnitId, prompt, aiResponse } = config
    sdk = new VelocitySDK({ publisherKey, siteUrl, retries: 0, timeout: 4000 })
    sdk.setPublisherUserId(publisherUserId)
    const ready = await sdk.init()
    signal.throwIfAborted()
    if (!ready.success) throw ready.error
    stage = "load"
    const result = await sdk.loadNativeAd({ target, adUnitId, prompt, aiResponse, siteUrl }, {
      onAdImpression: () => notify({ impression: true }),
      onAdClicked: () => notify({ action: true }),
    })
    cleanup = result.data?.cleanup
    if (signal.aborted) return cleanup?.()
    if (!result.success) throw result.error
    stage = "creative"
    const ad = result.data.adData
    if (!ad.title && !ad.advertiserName && !ad.description) throw Error()
    function add(tag, text, className) {
      const el = document.createElement(tag)
      if (text) el.textContent = text
      if (className) el.className = className
      target.append(el)
      return el
    }
    const images = []
    function picture(url, icon) {
      if (!url) return
      if (new URL(url).protocol !== "https:") throw Error()
      const img = add("img", "", icon ? "brand" : "art")
      img.alt = ""
      img.src = url
      images.push(img.decode())
    }
    add("div", [...new Set([words.ad, ad.badgeLabel].filter(Boolean))].join(" · "), "label")
    picture(ad.advertiserIconUrl, true)
    add("strong", ad.advertiserName)
    if (ad.preliminaryText) add("p", ad.preliminaryText)
    if (ad.title) add("h2", ad.title)
    if (ad.description) add("p", ad.description)
    picture(ad.imagesByAspectRatio?.["1.9:1"]?.[0] || ad.imagesByAspectRatio?.["1:1"]?.[0])
    add("button", ad.callToAction || words.visit, "cta").type = "button"
    stage = "image"
    let timer
    try {
      await Promise.race([Promise.all(images), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 5000)
      })])
    } finally { clearTimeout(timer) }
    if (!signal.aborted) notify({ outcome: "filled" })
  } catch (error) {
    if (signal.aborted) return
    if (stage === "load" && ((error?.code === "AD_SERVER_ERROR" && error.statusCode === 204) ||
        (error?.code === "VALIDATION_ERROR" && error.message === "No ads returned from server")))
      return notify({ outcome: "no_fill" })
    const reasonCode = stage === "creative" ? "velocity_creative_invalid"
      : stage === "image" ? (error?.message === "timeout" ? "velocity_image_timeout" : "velocity_image_failed")
      : `velocity_${stage}_${String(error?.code || "unknown").toLowerCase()}${error?.statusCode ? "_" + error.statusCode : ""}`
    notify({ outcome: "error", reasonCode })
  }
}
