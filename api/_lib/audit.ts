import * as cheerio from "cheerio";
import { callGeminiWithFallback, isGeminiConfigured } from "./gemini.js";

export class AuditHttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "AuditHttpError";
  }
}

interface AuditFinding {
  id: string;
  category: "Performance" | "Accessibility" | "UX Heuristics" | "SEO";
  severity: "Critical" | "High" | "Medium" | "Low";
  issue: string;
  impact: string;
  recommendation: string;
  businessImpact: string;
}

const VALID_CATEGORIES = new Set(["Performance", "Accessibility", "UX Heuristics", "SEO"]);
const VALID_SEVERITIES = new Set(["Critical", "High", "Medium", "Low"]);

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
};

function clampScore(value: unknown, fallback: number, min = 30, max = 100): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function positiveNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.round(num);
}

function safeCls(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return parseFloat(Math.min(1, num).toFixed(3));
}

function inferSiteCategory(finalUrl: string, pageTitle: string, domSize: number, htmlLower: string): string {
  const combined = `${finalUrl} ${pageTitle}`.toLowerCase();
  if (/wikipedia|britannica|docs\.|mdn|wiki|documentation/.test(combined)) return "Knowledge / Reference";
  if (/news|ycombinator|medium|blog|nytimes|bbc|reddit|forum/.test(combined)) return "Media / Community";
  if (/shop|store|cart|checkout|amazon|ebay|price/.test(combined) || htmlLower.includes("add to cart")) {
    return "E-Commerce";
  }
  if (/github|gitlab|vercel|netlify|stripe|saas|dashboard|app/.test(combined)) return "SaaS / Developer Tool";
  if (domSize < 80) return "Minimal / Informational";
  return domSize > 500 ? "Content / Web Application" : "Corporate / Informational";
}

function computeBrandTrustGrade(overallScore: number): string {
  if (overallScore >= 93) return "A";
  if (overallScore >= 88) return "A-";
  if (overallScore >= 82) return "B+";
  if (overallScore >= 76) return "B";
  if (overallScore >= 70) return "B-";
  if (overallScore >= 62) return "C+";
  if (overallScore >= 55) return "C";
  if (overallScore >= 45) return "D";
  return "F";
}

function computeRevenueEstimate(overallScore: number): { risk: string; loss: string; lift: string } {
  if (overallScore >= 90) {
    return { risk: "Low", loss: "$1,200 - $2,500 / year", lift: "+1.1% - +2.0%" };
  }
  if (overallScore >= 78) {
    return { risk: "Medium", loss: "$3,500 - $6,500 / year", lift: "+2.4% - +3.8%" };
  }
  if (overallScore >= 62) {
    return { risk: "High", loss: "$8,500 - $14,000 / year", lift: "+4.2% - +6.5%" };
  }
  return { risk: "Critical", loss: "$18,000+ / year", lift: "+7.5% - +11.0%" };
}

function normalizeAndValidateUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AuditHttpError(400, "Please provide a valid website URL.");
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AuditHttpError(
      400,
      `Invalid URL format: "${trimmed}". Please enter a valid web address such as https://example.com.`
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AuditHttpError(
      400,
      `Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// URLs are supported.`
    );
  }

  if (!parsed.hostname) {
    throw new AuditHttpError(400, "URL must include a valid hostname.");
  }

  return parsed.toString();
}

function resolveAbsoluteHttpUrl(href: string, baseUrl: string): string | null {
  try {
    if (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://")) {
      return /^https?:\/\//i.test(href) ? href : null;
    }
    const resolved = new URL(href, baseUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return resolved.toString();
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchTargetHtml(formattedUrl: string): Promise<{ html: string; finalUrl: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);

  try {
    let response: Response;
    try {
      response = await fetch(formattedUrl, {
        headers: BROWSER_HEADERS,
        redirect: "follow",
        signal: controller.signal,
      });
    } catch (fetchErr: any) {
      if (fetchErr?.name === "AbortError") {
        throw new AuditHttpError(
          504,
          `Timed out while connecting to ${formattedUrl} after 12 seconds. Try again or paste the webpage HTML source code directly.`
        );
      }
      throw new AuditHttpError(
        502,
        `Could not connect to ${formattedUrl}. Please double-check the URL, confirm the site is publicly reachable, or paste the webpage HTML source code directly.`
      );
    }

    if (!response.ok) {
      throw new AuditHttpError(
        502,
        `The target website (${formattedUrl}) returned HTTP ${response.status} ${response.statusText || ""}. Some servers block automated requests — try copy-pasting the page's HTML source directly for a complete audit.`
      );
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (
      contentType &&
      !contentType.includes("text/html") &&
      !contentType.includes("application/xhtml+xml") &&
      !contentType.includes("text/plain") &&
      !contentType.includes("application/xml")
    ) {
      throw new AuditHttpError(
        422,
        `Target URL returned non-HTML content (${contentType}). Please provide an HTML webpage URL.`
      );
    }

    const html = await response.text();
    if (!html.trim()) {
      throw new AuditHttpError(
        422,
        `The target website (${formattedUrl}) returned an empty response body. Paste the rendered HTML source directly if this is a client-side app.`
      );
    }

    return {
      html,
      finalUrl: response.url || formattedUrl,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function testSampleLinks(
  links: Array<{ href: string; text: string }>,
  baseUrl: string
): Promise<{ brokenLinksSample: string[]; testedLinks: Array<{ href: string; status: string }> }> {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const link of links) {
    const absolute = resolveAbsoluteHttpUrl(link.href, baseUrl);
    if (absolute && !seen.has(absolute)) {
      seen.add(absolute);
      candidates.push(absolute);
    }
    if (candidates.length >= 4) break;
  }

  const results = await Promise.allSettled(
    candidates.map(async (href) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1800);
      try {
        const res = await fetch(href, {
          method: "HEAD",
          headers: { "User-Agent": BROWSER_HEADERS["User-Agent"] },
          redirect: "follow",
          signal: controller.signal,
        });

        if (res.status === 405 || res.status === 403 || res.status === 429) {
          return { href, broken: false, status: `Protected / Unverified (HTTP ${res.status})` };
        }
        if (res.status >= 400) {
          return { href, broken: true, status: `Broken ❌ (HTTP ${res.status})` };
        }
        return { href, broken: false, status: "Active Live Link" };
      } catch (err: any) {
        if (err?.name === "AbortError") {
          return { href, broken: false, status: "Timed Out (1.8s)" };
        }
        return { href, broken: true, status: "Connection / DNS Failed" };
      } finally {
        clearTimeout(timeoutId);
      }
    })
  );

  const brokenLinksSample: string[] = [];
  const testedLinks: Array<{ href: string; status: string }> = [];

  for (const result of results) {
    if (result.status === "fulfilled") {
      testedLinks.push({ href: result.value.href, status: result.value.status });
      if (result.value.broken) {
        brokenLinksSample.push(result.value.href);
      }
    }
  }

  return { brokenLinksSample, testedLinks };
}

function parseAiJson(rawText: string): any {
  let cleaned = (rawText || "").trim();
  const fencedMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    cleaned = fencedMatch[1].trim();
  }
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI response was not a JSON object.");
  }
  return parsed;
}

export async function runWebsiteAudit(input: { url?: unknown; htmlContent?: unknown }) {
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  const rawHtml = typeof input.htmlContent === "string" ? input.htmlContent : "";

  if (!rawUrl && !rawHtml.trim()) {
    throw new AuditHttpError(
      400,
      "Please provide a website URL or copy-paste HTML content to continue."
    );
  }

  let html = rawHtml;
  let finalUrl = rawUrl || "Direct HTML Input";

  if (!rawHtml.trim()) {
    const formattedUrl = normalizeAndValidateUrl(rawUrl);
    const fetched = await fetchTargetHtml(formattedUrl);
    html = fetched.html;
    finalUrl = fetched.finalUrl;
  } else if (rawUrl) {
    try {
      finalUrl = normalizeAndValidateUrl(rawUrl);
    } catch {
      finalUrl = rawUrl;
    }
  }

  // Parse HTML with Cheerio
  const $ = cheerio.load(html);

  const htmlLang = ($("html").attr("lang") || "").trim();
  const hasLang = htmlLang.length > 0;
  const pageTitle =
    $("head title").first().text().trim() ||
    $("title").first().text().trim() ||
    $("h1").first().text().trim() ||
    "Untitled Webpage";
  const metaDescription =
    $('meta[name="description"]').attr("content")?.trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    "";

  const h1s: string[] = [];
  $("h1").each((_, el) => {
    const text = $(el).text().trim();
    if (text) h1s.push(text);
  });

  const h2s: string[] = [];
  $("h2").each((_, el) => {
    const text = $(el).text().trim();
    if (text) h2s.push(text);
  });

  const h3s: string[] = [];
  $("h3").each((_, el) => {
    const text = $(el).text().trim();
    if (text) h3s.push(text);
  });

  // Scripts
  const totalScripts = $("script").length;
  const blockingScriptsInHead = $("head script").not("[async]").not("[defer]").length;

  // Images & Alt attributes
  const totalImages = $("img").length;
  let missingAltCount = 0;
  const imagesMeta: Array<{ src: string; alt: string | null; hasAlt: boolean }> = [];
  $("img").each((i, el) => {
    const src = $(el).attr("src") || "";
    const alt = $(el).attr("alt");
    const hasAlt = alt !== undefined && alt !== null && alt.trim() !== "";
    if (!hasAlt) {
      missingAltCount++;
    }
    if (i < 10) {
      imagesMeta.push({ src, alt: alt ?? null, hasAlt });
    }
  });

  // Links & anchor quality
  const links: Array<{ href: string; text: string }> = [];
  $("a").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    const text = $(el).text().trim();
    const ariaLabel = ($(el).attr("aria-label") || "").trim();
    const imgAlt = $(el).find("img[alt]").first().attr("alt")?.trim() || "";
    if (href && !href.startsWith("#") && !href.toLowerCase().startsWith("javascript:")) {
      links.push({ href, text: text || ariaLabel || imgAlt });
    }
  });

  const totalLinks = links.length;
  let badLinkLabelsCount = 0;
  for (const link of links) {
    const label = link.text.toLowerCase();
    if (!label || label === "click here" || label === "read more" || label === "here" || label === "link") {
      badLinkLabelsCount++;
    }
  }

  // Heading hierarchy validation
  const irregularHeadingHierarchy = h1s.length === 0 && (h2s.length > 0 || h3s.length > 0);

  // DOM Size
  const domSize = $("*").length;

  // Fast parallel link verification
  const { brokenLinksSample, testedLinks } = await testSampleLinks(links, finalUrl);

  // Core Web Vitals heuristic estimators
  const estFcp = Math.round(Math.max(400, 500 + blockingScriptsInHead * 180 + domSize * 0.45 + totalScripts * 25));
  const estSpeedIndex = Math.round(Math.max(estFcp + 150, estFcp + totalImages * 75 + domSize * 0.5));
  const estLcp = Math.round(Math.max(estSpeedIndex + 200, estSpeedIndex + 350));
  const estTti = Math.round(Math.max(estLcp + 150, estLcp + totalScripts * 95));
  const estTbt = Math.round(Math.max(10, blockingScriptsInHead * 75 + totalScripts * 10));
  const estCls = parseFloat(Math.min(0.45, totalImages * 0.015 + (domSize > 800 ? 0.08 : 0.01)).toFixed(3));

  // Real deterministic rule-based scores derived from parsed DOM diagnostics
  const performanceScore = Math.max(
    30,
    Math.min(100, Math.round(100 - Math.max(0, estFcp - 600) / 110 - blockingScriptsInHead * 5 - (domSize > 1200 ? 10 : 0)))
  );
  const accessibilityScore = Math.max(
    30,
    Math.min(
      100,
      Math.round(
        100 -
          Math.min(40, missingAltCount * 8) -
          Math.min(24, badLinkLabelsCount * 3) -
          (h1s.length === 0 ? 12 : 0) -
          (!hasLang ? 6 : 0)
      )
    )
  );
  const uxHeuristicsScore = Math.max(
    35,
    Math.min(
      100,
      Math.round(
        100 -
          (irregularHeadingHierarchy ? 10 : 0) -
          (h1s.length > 1 ? 8 : 0) -
          (totalScripts > 20 ? 8 : 0) -
          (domSize > 1000 ? 12 : 0) -
          Math.min(15, brokenLinksSample.length * 5) -
          (pageTitle === "Untitled Webpage" ? 10 : 0)
      )
    )
  );

  // SEO Diagnostics & Rules Engine
  const canonical = $('link[rel="canonical"]').attr("href")?.trim() || "";
  const hasCanonical = canonical !== "";
  const viewport = $('meta[name="viewport"]').attr("content")?.trim() || "";
  const hasViewport = viewport !== "";
  const robots = $('meta[name="robots"]').attr("content")?.trim() || "";
  const hasRobots = robots !== "";
  const ogCount = $('meta[property^="og:"]').length;
  const hasMetaKeywords = $('meta[name="keywords"]').attr("content") !== undefined;

  let seoScore = 100;
  if (!pageTitle || pageTitle === "Untitled Webpage") seoScore -= 20;
  else if (pageTitle.length < 10 || pageTitle.length > 70) seoScore -= 6;
  if (!metaDescription) seoScore -= 20;
  else if (metaDescription.length < 50 || metaDescription.length > 160) seoScore -= 6;
  if (!hasViewport) seoScore -= 15;
  if (!hasCanonical) seoScore -= 12;
  if (ogCount === 0) seoScore -= 10;
  if (missingAltCount > 2) seoScore -= 8;
  seoScore = Math.max(30, seoScore);

  const siteCategory = inferSiteCategory(finalUrl, pageTitle, domSize, html.slice(0, 8000).toLowerCase());
  const baseBusinessScore = Math.round(performanceScore * 0.3 + uxHeuristicsScore * 0.4 + seoScore * 0.3);
  const baseOverallScore = Math.round((performanceScore + accessibilityScore + uxHeuristicsScore + seoScore) / 4);
  const baseRevenue = computeRevenueEstimate(baseOverallScore);

  // Build dynamic findings directly from actual HTML measurements
  const localFindings: AuditFinding[] = [];
  if (blockingScriptsInHead > 0) {
    localFindings.push({
      id: "perf-blocking-scripts",
      category: "Performance",
      severity: blockingScriptsInHead >= 3 ? "Critical" : "High",
      issue: `${blockingScriptsInHead} render-blocking script${blockingScriptsInHead === 1 ? "" : "s"} detected in <head>`,
      impact: "Blocks initial HTML parsing and delays First Contentful Paint on slower connections.",
      recommendation: "Add `defer` or `async` attributes to non-critical <script> tags or move them to the end of <body>.",
      businessImpact: "Slow first paints increase bounce rate and reduce mobile session retention.",
    });
  }
  if (domSize > 1000) {
    localFindings.push({
      id: "perf-dom-size",
      category: "Performance",
      severity: domSize > 1800 ? "High" : "Medium",
      issue: `Large DOM tree (${domSize} elements)`,
      impact: "Increases memory usage, style recalculation time, and layout work during interaction.",
      recommendation: "Simplify deeply nested wrappers, paginate long lists, or virtualize off-screen sections.",
      businessImpact: "Degrades responsiveness on mid-range mobile devices, hurting engagement.",
    });
  }
  if (missingAltCount > 0) {
    localFindings.push({
      id: "access-missing-alt",
      category: "Accessibility",
      severity: "Critical",
      issue: `${missingAltCount} of ${totalImages} image${totalImages === 1 ? "" : "s"} missing descriptive alt text`,
      impact: "Screen reader users cannot perceive the meaning or action of unlabeled images (WCAG 1.1.1).",
      recommendation: "Add concise, meaningful `alt=\"...\"` attributes (or `alt=\"\"` for purely decorative images).",
      businessImpact: "Increases accessibility compliance risk and excludes assistive-technology users.",
    });
  }
  if (!hasLang) {
    localFindings.push({
      id: "access-missing-lang",
      category: "Accessibility",
      severity: "Medium",
      issue: "Missing `lang` attribute on <html> element",
      impact: "Assistive technologies may mispronounce text without a declared page language (WCAG 3.1.1).",
      recommendation: "Add the appropriate language tag, e.g. `<html lang=\"en\">`.",
      businessImpact: "Reduces screen-reader usability and weakens international SEO signals.",
    });
  }
  if (h1s.length === 0) {
    localFindings.push({
      id: "ux-missing-h1",
      category: "UX Heuristics",
      severity: "High",
      issue: "No primary <h1> heading found",
      impact: "Weakens information hierarchy and Nielsen's visibility/orientation heuristics for scanning users.",
      recommendation: "Add a single clear `<h1>` describing the page's primary purpose.",
      businessImpact: "Lower comprehension reduces scroll depth and organic keyword relevance.",
    });
  } else if (h1s.length > 1) {
    localFindings.push({
      id: "ux-multiple-h1",
      category: "UX Heuristics",
      severity: "Medium",
      issue: `Multiple <h1> headings detected (${h1s.length})`,
      impact: "Dilutes semantic structure and makes document outlines harder for screen readers to scan.",
      recommendation: "Reserve `<h1>` for the main page heading and demote secondary headings to `<h2>`/`<h3>`.",
      businessImpact: "Creates visual and structural inconsistency across sections.",
    });
  }
  if (badLinkLabelsCount > 0) {
    localFindings.push({
      id: "access-vague-links",
      category: "Accessibility",
      severity: badLinkLabelsCount > 3 ? "High" : "Medium",
      issue: `${badLinkLabelsCount} link${badLinkLabelsCount === 1 ? "" : "s"} use empty or vague label text`,
      impact: "Users navigating by link list cannot determine destination intent (WCAG 2.4.4).",
      recommendation: "Replace generic labels like 'click here' or empty anchors with descriptive action text or `aria-label`.",
      businessImpact: "Weakens navigation clarity and reduces click-through confidence.",
    });
  }
  if (brokenLinksSample.length > 0) {
    localFindings.push({
      id: "ux-broken-links",
      category: "UX Heuristics",
      severity: "High",
      issue: `${brokenLinksSample.length} broken or unreachable link${brokenLinksSample.length === 1 ? "" : "s"} detected in sample`,
      impact: "Dead links interrupt user journeys and violate Nielsen's Error Prevention heuristic.",
      recommendation: `Verify and repair or remove failing destinations: ${brokenLinksSample.join(", ")}.`,
      businessImpact: "Damages brand trust and causes immediate task abandonment.",
    });
  }
  if (!metaDescription) {
    localFindings.push({
      id: "seo-meta-description",
      category: "SEO",
      severity: "High",
      issue: "Missing meta description tag",
      impact: "Search engines auto-generate snippets from arbitrary page text, often lowering CTR.",
      recommendation: "Add `<meta name=\"description\" content=\"...\">` (50–160 characters) inside `<head>`.",
      businessImpact: "Reduces organic click-through rate from search result pages.",
    });
  } else if (metaDescription.length < 50 || metaDescription.length > 160) {
    localFindings.push({
      id: "seo-meta-length",
      category: "SEO",
      severity: "Low",
      issue: `Meta description length (${metaDescription.length} chars) is outside optimal 50–160 char range`,
      impact: "Descriptions that are too short under-inform; too long get truncated in search results.",
      recommendation: "Tighten or expand the meta description to stay between 50 and 160 characters.",
      businessImpact: "Improves search snippet readability and qualified traffic.",
    });
  }
  if (!hasViewport) {
    localFindings.push({
      id: "seo-missing-viewport",
      category: "SEO",
      severity: "High",
      issue: "Missing responsive viewport meta tag",
      impact: "Mobile browsers render a zoomed-out desktop layout, hurting readability and mobile rankings.",
      recommendation: "Add `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">` in `<head>`.",
      businessImpact: "Severely degrades mobile usability and conversion rates.",
    });
  }
  if (!hasCanonical) {
    localFindings.push({
      id: "seo-missing-canonical",
      category: "SEO",
      severity: "Medium",
      issue: "No canonical link tag detected",
      impact: "Query parameters or alternate URLs can cause duplicate-content indexing.",
      recommendation: `Add \`<link rel="canonical" href="${finalUrl}" />\` inside \`<head>\`.`,
      businessImpact: "Consolidates search authority and protects organic ranking equity.",
    });
  }
  if (ogCount === 0) {
    localFindings.push({
      id: "seo-missing-og",
      category: "SEO",
      severity: "Low",
      issue: "Missing Open Graph (`og:*`) social preview metadata",
      impact: "Links shared on social and chat platforms display plain previews without rich context.",
      recommendation: "Add `og:title`, `og:description`, and `og:image` meta tags inside `<head>`.",
      businessImpact: "Reduces click-through rates on shared links and referral traffic.",
    });
  }
  if (localFindings.length === 0) {
    localFindings.push({
      id: "ux-baseline-pass",
      category: "UX Heuristics",
      severity: "Low",
      issue: "No critical static HTML violations detected",
      impact: "Core structure, metadata, and link checks passed automated static analysis.",
      recommendation: "Continue validating live user journeys, color contrast ratios, and keyboard focus states.",
      businessImpact: "Strong technical hygiene supports higher trust and conversion efficiency.",
    });
  }

  const localFallbackReport = {
    summary: {
      overallScore: baseOverallScore,
      performanceScore,
      accessibilityScore,
      uxHeuristicsScore,
      seoScore,
      businessImpactScore: baseBusinessScore,
      siteCategory,
      loadTimeMs: estFcp + 300,
      speedIndexMs: estSpeedIndex,
      fcpMs: estFcp,
      ttiMs: estTti,
      tbtMs: estTbt,
      cls: estCls,
    },
    businessImpact: {
      conversionRisk: baseRevenue.risk,
      estimatedRevenueLoss: baseRevenue.loss,
      conversionLiftPotential: baseRevenue.lift,
      brandTrustRating: computeBrandTrustGrade(baseOverallScore),
      roiAnalysis: `Based on live DOM diagnostics for ${finalUrl} (${domSize} elements, ${blockingScriptsInHead} blocking head scripts, ${missingAltCount} images missing alt text, ${seoScore}/100 SEO hygiene), overall UX health scores ${baseOverallScore}/100. Resolving the ${localFindings.filter((f) => f.severity === "Critical" || f.severity === "High").length} high-priority findings can meaningfully reduce bounce risk and strengthen user trust.`,
    },
    competitorBenchmarking: [
      { category: "Performance", yourSite: performanceScore, industryAvg: 72, competitor: 88 },
      { category: "Accessibility", yourSite: accessibilityScore, industryAvg: 75, competitor: 92 },
      { category: "UX Heuristics", yourSite: uxHeuristicsScore, industryAvg: 70, competitor: 85 },
      { category: "SEO", yourSite: seoScore, industryAvg: 68, competitor: 89 },
      { category: "Business ROI", yourSite: baseBusinessScore, industryAvg: 74, competitor: 89 },
    ],
    cardSuggestions: {
      performance: {
        ai:
          blockingScriptsInHead > 0
            ? "Defer non-critical JavaScript and prioritize above-the-fold rendering to reduce First Contentful Paint."
            : "Maintain lightweight HTML delivery and monitor asset caching headers as page complexity grows.",
        ruleBased: `Detected ${totalScripts} script tag${totalScripts === 1 ? "" : "s"}, ${blockingScriptsInHead} render-blocking in <head>, and ${domSize} DOM nodes.`,
        lighthouse: `Estimated FCP: ${(estFcp / 1000).toFixed(2)}s, Speed Index: ${(estSpeedIndex / 1000).toFixed(2)}s, CLS: ${estCls}.`,
      },
      accessibility: {
        ai:
          missingAltCount > 0 || badLinkLabelsCount > 0
            ? "Add descriptive alt attributes to images and clarify vague anchor labels for assistive technology users."
            : "Verify color contrast ratios (>= 4.5:1) and keyboard focus indicators to sustain WCAG 2.1 AA compliance.",
        ruleBased: `Images missing alt: ${missingAltCount}/${totalImages}. Vague/empty links: ${badLinkLabelsCount}. HTML lang present: ${hasLang ? "Yes" : "No"}.`,
        lighthouse: `Primary H1 count: ${h1s.length}. Heading hierarchy: ${irregularHeadingHierarchy ? "Irregular" : "Consistent"}.`,
      },
      uxHeuristics: {
        ai: "Align heading hierarchy, link labels, and navigation landmarks to Jakob Nielsen's 10 usability heuristics.",
        ruleBased: `Headings: H1=${h1s.length}, H2=${h2s.length}, H3=${h3s.length}. Broken links in sample: ${brokenLinksSample.length}.`,
        lighthouse:
          totalLinks > 0
            ? `Analyzed ${totalLinks} links (${testedLinks.length} live-tested) and ${domSize} structural elements.`
            : "Minimal navigation surface detected — confirm clear calls-to-action for user control & freedom.",
      },
      seo: {
        ai: "Strengthen metadata completeness, canonical tagging, and Open Graph previews to maximize organic discovery.",
        ruleBased: `Title (${pageTitle.length} chars): ${pageTitle !== "Untitled Webpage" ? "Yes" : "No"}, Meta description: ${metaDescription ? `${metaDescription.length} chars` : "Missing"}, Canonical: ${hasCanonical ? "Yes" : "No"}, Viewport: ${hasViewport ? "Yes" : "No"}.`,
        lighthouse: `Open Graph tags: ${ogCount}. Robots tag: ${hasRobots ? robots : "Default"}.`,
      },
      businessImpact: {
        ai: `Addressing top findings can unlock an estimated ${baseRevenue.lift} conversion lift and improve brand trust (${computeBrandTrustGrade(baseOverallScore)}).`,
        ruleBased: `Conversion risk is classified as ${baseRevenue.risk} based on combined Performance (${performanceScore}), UX (${uxHeuristicsScore}), and SEO (${seoScore}).`,
        lighthouse: `Estimated Time to Interactive (TTI): ${(estTti / 1000).toFixed(2)}s, Total Blocking Time: ${estTbt}ms.`,
      },
    },
    findings: localFindings,
  };

  let aiReport: any = localFallbackReport;
  let aiPowered = false;
  let analysisMode: "gemini" | "local-diagnostics" = "local-diagnostics";
  let aiWarning: string | undefined;

  if (isGeminiConfigured()) {
    const pageSummaryText = `
      URL: ${finalUrl}
      Page Title: ${pageTitle} (Length: ${pageTitle.length})
      Meta Description: ${metaDescription} (Length: ${metaDescription.length})
      HTML lang attribute present: ${hasLang} (${htmlLang || "missing"})
      Total DOM Elements: ${domSize}
      Headings: H1s: ${h1s.length} (${h1s.join(", ")}), H2s: ${h2s.length}, H3s: ${h3s.length}
      Scripts: Total: ${totalScripts}, Blocking in head: ${blockingScriptsInHead}
      Images: Total images: ${totalImages}, Missing 'alt' attribute: ${missingAltCount}
      Links: Total: ${totalLinks}, Sample broken links checked: ${brokenLinksSample.join(", ") || "none"}
      Vague Link Labels (e.g. click here): ${badLinkLabelsCount}
      Irregular Heading Order: ${irregularHeadingHierarchy}
      SEO Markers: Has Viewport: ${hasViewport}, Has Canonical: ${hasCanonical}, OG Tag Count: ${ogCount}, Has Keywords Tag: ${hasMetaKeywords}
      Rule-based baseline scores: Performance=${performanceScore}, Accessibility=${accessibilityScore}, UX=${uxHeuristicsScore}, SEO=${seoScore}
    `;

    const prompt = `
      You are an expert full-stack UX/UI Architect, search engine optimization (SEO) strategist, digital accessibility specialist (IAAP Web Accessibility Specialist / CPACC), and performance scientist.
      Analyze the scraped website diagnostics data provided below and produce a comprehensive, structured evaluation report in JSON format.

      Diagnostics Data:
      ${pageSummaryText}

      Determine the Site Category (e.g., E-Commerce, SaaS/Product, Portfolio/Agency, Media/Blog, Knowledge/Reference).

      Based on your deep knowledge, generate:
      1. A professional overall review and scores (Overall, Performance, Accessibility, UX Heuristics, SEO, Business Impact). Adjust scores to align with the diagnostics.
      2. Dynamic Business Impact stats:
         - conversionRisk ("Critical" | "High" | "Medium" | "Low")
         - estimatedRevenueLoss (annualized monetary estimation or traffic loss based on performance & ux dropoffs)
         - conversionLiftPotential (e.g. "+4.5%")
         - brandTrustRating ("A" to "F" grade, like B-, A+, etc.)
         - roiAnalysis (A paragraph translating technical web metrics into bottom-line sales and retention metrics).
      3. A set of competitor benchmarks comparing this site to the Industry Average and the Top Competitor in 5 categories: Performance, Accessibility, UX Heuristics, SEO, and Business ROI.
      4. Suggestion cards (Performance, Accessibility, UX, Business Impact, SEO). For each card, generate:
         - "ai": A customized AI-driven optimization recommendation.
         - "ruleBased": An observation based on the provided diagnostics and HTML rules.
         - "lighthouse": A Lighthouse-style audit fix.
      5. A list of 4 to 8 highly targeted "findings". Each finding must have:
         - "id" (unique string like "perf-1", "access-1", "ux-1", "seo-1")
         - "category" ("Performance" | "Accessibility" | "UX Heuristics" | "SEO")
         - "severity" ("Critical" | "High" | "Medium" | "Low")
         - "issue" (clear name of the bug)
         - "impact" (why it hurts users or search rank)
         - "recommendation" (clear code or structural fix)
         - "businessImpact" (estimated business/monetary metrics affected by this issue)

      You MUST respond ONLY with the raw JSON object matching the schema below. Do not wrap in markdown \`\`\`json blocks.

      Expected Schema:
      {
        "summary": {
          "overallScore": number (30-100),
          "performanceScore": number (30-100),
          "accessibilityScore": number (30-100),
          "uxHeuristicsScore": number (30-100),
          "seoScore": number (30-100),
          "businessImpactScore": number (30-100),
          "siteCategory": "string",
          "loadTimeMs": number,
          "speedIndexMs": number,
          "fcpMs": number,
          "ttiMs": number,
          "tbtMs": number,
          "cls": number
        },
        "businessImpact": {
          "conversionRisk": "string",
          "estimatedRevenueLoss": "string",
          "conversionLiftPotential": "string",
          "brandTrustRating": "string",
          "roiAnalysis": "string"
        },
        "competitorBenchmarking": [
          { "category": "Performance", "yourSite": number, "industryAvg": number, "competitor": number },
          { "category": "Accessibility", "yourSite": number, "industryAvg": number, "competitor": number },
          { "category": "UX Heuristics", "yourSite": number, "industryAvg": number, "competitor": number },
          { "category": "SEO", "yourSite": number, "industryAvg": number, "competitor": number },
          { "category": "Business ROI", "yourSite": number, "industryAvg": number, "competitor": number }
        ],
        "cardSuggestions": {
          "performance": { "ai": "string", "ruleBased": "string", "lighthouse": "string" },
          "accessibility": { "ai": "string", "ruleBased": "string", "lighthouse": "string" },
          "uxHeuristics": { "ai": "string", "ruleBased": "string", "lighthouse": "string" },
          "businessImpact": { "ai": "string", "ruleBased": "string", "lighthouse": "string" },
          "seo": { "ai": "string", "ruleBased": "string", "lighthouse": "string" }
        },
        "findings": [
          {
            "id": "string",
            "category": "Performance" | "Accessibility" | "UX Heuristics" | "SEO",
            "severity": "Critical" | "High" | "Medium" | "Low",
            "issue": "string",
            "impact": "string",
            "recommendation": "string",
            "businessImpact": "string"
          }
        ]
      }
    `;

    try {
      const aiResponse = await callGeminiWithFallback({
        contents: prompt,
        timeoutMs: 15000,
      });
      aiReport = parseAiJson(aiResponse.text || "");
      aiPowered = true;
      analysisMode = "gemini";
    } catch (err: any) {
      aiWarning = err?.message || "Gemini AI unavailable; used real HTML diagnostics engine.";
      console.warn("[Audit] Falling back to local Cheerio diagnostics engine:", aiWarning);
      aiReport = localFallbackReport;
    }
  } else {
    aiWarning = "GEMINI_API_KEY is not configured; report generated using the live HTML diagnostics engine.";
  }

  // Strictly normalize final structure to guarantee valid UI rendering
  const rawSummary = aiReport?.summary && typeof aiReport.summary === "object" ? aiReport.summary : {};
  const perfScore = clampScore(rawSummary.performanceScore, performanceScore);
  const accessScore = clampScore(rawSummary.accessibilityScore, accessibilityScore);
  const uxScore = clampScore(rawSummary.uxHeuristicsScore, uxHeuristicsScore);
  const finalSeoScore = clampScore(rawSummary.seoScore, seoScore);
  const businessScore = clampScore(
    rawSummary.businessImpactScore,
    Math.round(perfScore * 0.3 + uxScore * 0.4 + finalSeoScore * 0.3)
  );
  const overallScore = clampScore(
    rawSummary.overallScore,
    Math.round((perfScore + accessScore + uxScore + finalSeoScore) / 4)
  );

  const summary = {
    overallScore,
    performanceScore: perfScore,
    accessibilityScore: accessScore,
    uxHeuristicsScore: uxScore,
    seoScore: finalSeoScore,
    businessImpactScore: businessScore,
    siteCategory:
      typeof rawSummary.siteCategory === "string" && rawSummary.siteCategory.trim()
        ? rawSummary.siteCategory.trim()
        : siteCategory,
    loadTimeMs: positiveNumber(rawSummary.loadTimeMs, estFcp + 300),
    speedIndexMs: positiveNumber(rawSummary.speedIndexMs, estSpeedIndex),
    fcpMs: positiveNumber(rawSummary.fcpMs, estFcp),
    ttiMs: positiveNumber(rawSummary.ttiMs, estTti),
    tbtMs: positiveNumber(rawSummary.tbtMs, estTbt),
    cls: safeCls(rawSummary.cls, estCls),
  };

  const rawBiz = aiReport?.businessImpact && typeof aiReport.businessImpact === "object" ? aiReport.businessImpact : {};
  const fallbackBiz = localFallbackReport.businessImpact;
  const businessImpact = {
    conversionRisk:
      typeof rawBiz.conversionRisk === "string" && rawBiz.conversionRisk.trim()
        ? rawBiz.conversionRisk.trim()
        : fallbackBiz.conversionRisk,
    estimatedRevenueLoss:
      typeof rawBiz.estimatedRevenueLoss === "string" && rawBiz.estimatedRevenueLoss.trim()
        ? rawBiz.estimatedRevenueLoss.trim()
        : fallbackBiz.estimatedRevenueLoss,
    conversionLiftPotential:
      typeof rawBiz.conversionLiftPotential === "string" && rawBiz.conversionLiftPotential.trim()
        ? rawBiz.conversionLiftPotential.trim()
        : fallbackBiz.conversionLiftPotential,
    brandTrustRating:
      typeof rawBiz.brandTrustRating === "string" && rawBiz.brandTrustRating.trim()
        ? rawBiz.brandTrustRating.trim()
        : fallbackBiz.brandTrustRating,
    roiAnalysis:
      typeof rawBiz.roiAnalysis === "string" && rawBiz.roiAnalysis.trim()
        ? rawBiz.roiAnalysis.trim()
        : fallbackBiz.roiAnalysis,
  };

  const competitorBenchmarking =
    Array.isArray(aiReport?.competitorBenchmarking) && aiReport.competitorBenchmarking.length > 0
      ? aiReport.competitorBenchmarking
          .filter((item: any) => item && typeof item === "object" && typeof item.category === "string")
          .map((item: any) => ({
            category: item.category,
            yourSite: clampScore(item.yourSite, overallScore, 0, 100),
            industryAvg: clampScore(item.industryAvg, 72, 0, 100),
            competitor: clampScore(item.competitor, 88, 0, 100),
          }))
      : localFallbackReport.competitorBenchmarking;

  const rawCards = aiReport?.cardSuggestions && typeof aiReport.cardSuggestions === "object" ? aiReport.cardSuggestions : {};
  const fallbackCards = localFallbackReport.cardSuggestions;
  const cardKeys = ["performance", "accessibility", "uxHeuristics", "businessImpact", "seo"] as const;
  const cardSuggestions: Record<string, { ai: string; ruleBased: string; lighthouse: string }> = {};

  for (const key of cardKeys) {
    const incoming = rawCards[key] && typeof rawCards[key] === "object" ? rawCards[key] : {};
    cardSuggestions[key] = {
      ai: typeof incoming.ai === "string" && incoming.ai.trim() ? incoming.ai.trim() : fallbackCards[key].ai,
      ruleBased:
        typeof incoming.ruleBased === "string" && incoming.ruleBased.trim()
          ? incoming.ruleBased.trim()
          : fallbackCards[key].ruleBased,
      lighthouse:
        typeof incoming.lighthouse === "string" && incoming.lighthouse.trim()
          ? incoming.lighthouse.trim()
          : fallbackCards[key].lighthouse,
    };
  }

  const normalizedFindings: AuditFinding[] = Array.isArray(aiReport?.findings)
    ? aiReport.findings
        .filter((f: any) => f && typeof f === "object" && typeof f.issue === "string" && f.issue.trim())
        .map((f: any, idx: number) => ({
          id: typeof f.id === "string" && f.id.trim() ? f.id.trim() : `finding-${idx + 1}`,
          category: VALID_CATEGORIES.has(f.category) ? f.category : "UX Heuristics",
          severity: VALID_SEVERITIES.has(f.severity) ? f.severity : "Medium",
          issue: f.issue.trim(),
          impact: typeof f.impact === "string" && f.impact.trim() ? f.impact.trim() : "Impacts usability or search quality.",
          recommendation:
            typeof f.recommendation === "string" && f.recommendation.trim()
              ? f.recommendation.trim()
              : "Inspect the element in browser DevTools and apply semantic best practices.",
          businessImpact:
            typeof f.businessImpact === "string" && f.businessImpact.trim()
              ? f.businessImpact.trim()
              : "Potential drop in engagement or conversion efficiency.",
        }))
    : [];

  return {
    success: true,
    aiPowered,
    analysisMode,
    ...(aiWarning ? { aiWarning } : {}),
    url: finalUrl,
    title: pageTitle,
    domSize,
    scripts: {
      total: totalScripts,
      blocking: blockingScriptsInHead,
    },
    images: {
      total: totalImages,
      missingAlt: missingAltCount,
      sample: imagesMeta,
    },
    links: {
      total: totalLinks,
      brokenCount: brokenLinksSample.length,
      broken: brokenLinksSample,
      tested: testedLinks,
    },
    headings: {
      h1: h1s,
      h2Count: h2s.length,
      h3Count: h3s.length,
      irregularOrder: irregularHeadingHierarchy,
    },
    summary,
    businessImpact,
    competitorBenchmarking,
    cardSuggestions,
    findings: normalizedFindings.length > 0 ? normalizedFindings : localFindings,
  };
}
