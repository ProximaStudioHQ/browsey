import { LABEL } from "./labels.mjs";

// Full-page bot-check interstitials that block an agent until a human passes
// them. Matching requires a short page so an article that merely quotes these
// phrases is not mistaken for a challenge.
const MAX_INTERSTITIAL_TEXT = 1000;

const CLOUDFLARE_MARKERS = [
  /cloudflare security challenge/i,
  /^just a moment\.\.\./im,
  /verify(ing)? you are human/i,
  /checking (your browser|if the site connection is secure)/i,
  /needs to review the security of your connection/i,
];

export function detectChallenge(pageMap) {
  const text = pageText(pageMap);
  if (!text || text.length > MAX_INTERSTITIAL_TEXT) return null;
  if (!CLOUDFLARE_MARKERS.some((marker) => marker.test(text))) return null;
  return {
    label: LABEL.CAPTCHA_REQUIRED,
    description: "The page is a Cloudflare bot-check interstitial; a human must pass it.",
  };
}

// Action-mode maps leave `text` empty when visibility is not computed; the
// content items still carry the page's words.
function pageText(pageMap) {
  if (typeof pageMap?.text === "string" && pageMap.text) return pageMap.text;
  if (!Array.isArray(pageMap?.content)) return "";
  return pageMap.content
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .join("\n");
}
