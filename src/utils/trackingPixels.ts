import { normalizeWhatwgUrl } from "./imageBlocker";

export interface DetectedTracker {
  provider: string;
  url: string;
}

export interface TrackingAuditResult {
  hasTrackers: boolean;
  trackers: DetectedTracker[];
  sanitizedHtml: string;
}

const KNOWN_TRACKING_SERVICES: Array<{ name: string; pattern: RegExp }> = [
  { name: "Mailchimp", pattern: /mandrillapp\.com\/track|list-manage\.com\/track/i },
  { name: "Superhuman", pattern: /superhuman\.com\/track/i },
  { name: "HubSpot", pattern: /hubspot\.com|sidekickopen\.com|hsms06\.com|hs-analytics\.net/i },
  { name: "Mixmax", pattern: /mixmax\.com\/api\/track/i },
  { name: "Yesware", pattern: /yesware\.com/i },
  { name: "Streak", pattern: /mailfoogae\.appspot\.com|streak\.com/i },
  { name: "SendGrid", pattern: /sendgrid\.net\/wf\/open|ct\.sendgrid\.net/i },
  { name: "Mailgun", pattern: /email\.mailgun\.net|mailgun\.org\/tag/i },
  { name: "Salesforce / Pardot", pattern: /pardot\.com|exacttarget\.com/i },
  { name: "Marketo", pattern: /marketo\.com|mktoresp\.com/i },
  { name: "Klaviyo", pattern: /klaviyo\.com|trk\.klaviyo\.com/i },
  { name: "ActiveCampaign", pattern: /activehosted\.com|lt\.acemlna\.com/i },
  { name: "Intercom", pattern: /intercom-mail\.com/i },
  { name: "ConvertKit", pattern: /convertkit-mail\.com/i },
  { name: "Apollo", pattern: /apollo\.io\/api\/v1\/email_accounts\/track/i },
];

/**
 * Audit an HTML string for tracking pixels (known spy pixel services or 0/1px hidden images).
 * Removes tracking pixels and returns the list of detected trackers.
 */
export function auditTrackingPixels(html: string): TrackingAuditResult {
  if (!html) {
    return { hasTrackers: false, trackers: [], sanitizedHtml: "" };
  }

  const trackers: DetectedTracker[] = [];
  const seenUrls = new Set<string>();

  // Match <img> tags (quote-aware so '>' inside an attribute value cannot truncate the tag)
  const imgRegex = /<img\b((?:[^>"']|"[^"]*"|'[^']*')*?)>/gi;

  const sanitizedHtml = html.replace(imgRegex, (fullImg, attributes: string) => {
    // Read complete attributes so URL parameters and alt text cannot look like dimensions.
    const values = new Map<string, string>();
    for (const [, rawName, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(
      /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g,
    )) {
      const name = rawName!.toLowerCase();
      if (!values.has(name)) values.set(name, doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    }
    const url = normalizeWhatwgUrl(values.get("src") || values.get("data-blocked-src") || "");
    if (!/^(?:https?:)?\/\//i.test(url)) return fullImg;

    // Check 1: Known tracker domain/path
    let matchedProvider: string | null = null;
    for (const service of KNOWN_TRACKING_SERVICES) {
      if (service.pattern.test(url)) {
        matchedProvider = service.name;
        break;
      }
    }

    // Check 2: 1x1 or 0x0 image dimensions or hidden styles
    const style = values.get("style") ?? "";
    const isDimensionPixel =
      ["width", "height"].some((name) => /^[01](?:px)?$/i.test(values.get(name)?.trim() ?? "")) ||
      /(?:^|;)\s*(?:width|height)\s*:\s*[01]px\s*(?:!important\s*)?(?:;|$)/i.test(style) ||
      /(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/i.test(style);

    if (matchedProvider || isDimensionPixel) {
      const provider = matchedProvider ?? "Tracking Pixel";
      if (!seenUrls.has(url)) {
        seenUrls.add(url);
        trackers.push({ provider, url });
      }
      // Replace with harmless placeholder comment
      return `<!-- blocked tracking pixel: ${provider} -->`;
    }

    return fullImg;
  });

  return {
    hasTrackers: trackers.length > 0,
    trackers,
    sanitizedHtml,
  };
}
