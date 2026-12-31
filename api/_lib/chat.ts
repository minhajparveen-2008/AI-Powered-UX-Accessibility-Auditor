import { callGeminiWithFallback, isGeminiConfigured } from "./gemini.js";

export async function handleChatMessage(input: {
  message?: unknown;
  history?: unknown;
  auditContext?: any;
}): Promise<{ success: true; reply: string; aiPowered: boolean }> {
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) {
    const err: any = new Error("Message is required.");
    err.status = 400;
    throw err;
  }

  const auditContext = input.auditContext;
  const history = input.history;

  let systemInstruction =
    "You are a specialized AI UX & Web Accessibility Consultant. You assist web developers, business owners, and student contributors with suggestions for fixing WCAG violations, optimization of page speeds, improving Core Web Vitals, and how to write elegant, accessible React, Tailwind CSS or HTML code. Keep answers extremely professional, highly actionable, concise, and easy to read. Use Markdown for formatting (lists, bullet points, and code blocks). Offer encouraging thoughts, and suggest that students can apply for open-source internships in the Internship tab if they want to contribute to fixing these issues.";

  if (auditContext && typeof auditContext === "object") {
    systemInstruction += `\n\nCURRENT WEBPAGE CONTEXT BEING VIEWED BY THE USER:
- Target URL: ${auditContext.url}
- Page Title: ${auditContext.title}
- Total DOM size: ${auditContext.domSize} elements
- Headings: H1 count: ${auditContext.headings?.h1?.length || 0}, H2 count: ${auditContext.headings?.h2Count || 0}, H3 count: ${auditContext.headings?.h3Count || 0}
- Script Files: Total ${auditContext.scripts?.total || 0}, Render-blocking in head: ${auditContext.scripts?.blocking || 0}
- Images: Total ${auditContext.images?.total || 0}, Missing alt attributes: ${auditContext.images?.missingAlt || 0}
- Links: Total ${auditContext.links?.total || 0}, Sample broken links: ${auditContext.links?.brokenCount || 0}
- Scores: Overall: ${auditContext.summary?.overallScore || 0}, Performance: ${auditContext.summary?.performanceScore || 0}, Accessibility: ${auditContext.summary?.accessibilityScore || 0}, UX Heuristics: ${auditContext.summary?.uxHeuristicsScore || 0}, Business Impact: ${auditContext.summary?.businessImpactScore || 0}

If the user asks questions about their analyzed page, refer to this context and explain the exact issue or write WCAG-compliant HTML/CSS/React solutions to fix the findings.`;
  }

  if (!isGeminiConfigured()) {
    return {
      success: true,
      aiPowered: false,
      reply:
        "I'm currently running in **local guidance mode** because `GEMINI_API_KEY` is not configured in the server environment.\n\nHere are high-impact improvements you can apply right away:\n\n1. **Add Missing Alt Attributes:** Ensure every informative `<img>` has concise `alt=\"...\"` text (use `alt=\"\"` for decorative images).\n2. **Eliminate Render-Blocking Scripts:** Add `defer` or `async` to non-critical `<script>` tags inside `<head>`.\n3. **Maintain Heading Hierarchy:** Use one `<h1>` per page followed sequentially by `<h2>` and `<h3>`.\n4. **Complete SEO Metadata:** Include `<meta name=\"description\">`, `<meta name=\"viewport\">`, and `<link rel=\"canonical\">`.\n\n*Set `GEMINI_API_KEY` in your Vercel project environment variables to enable live Gemini AI responses.*",
    };
  }

  try {
    const contents: any[] = [];
    if (Array.isArray(history)) {
      for (const turn of history) {
        if (turn?.role && Array.isArray(turn.parts)) {
          contents.push({
            role: turn.role === "model" ? "model" : "user",
            parts: turn.parts.map((p: any) => ({ text: String(p?.text || "") })),
          });
        }
      }
    }

    contents.push({
      role: "user",
      parts: [{ text: message }],
    });

    const response = await callGeminiWithFallback({
      contents,
      config: {
        systemInstruction,
        temperature: 0.7,
      },
      timeoutMs: 15000,
    });

    return {
      success: true,
      aiPowered: true,
      reply: response.text || "I'm sorry, I couldn't generate a reply.",
    };
  } catch (err: any) {
    console.error("[Chatbot] Gemini API error:", err?.message || err);
    return {
      success: true,
      aiPowered: false,
      reply:
        "⚠️ **Gemini AI Service Alert:** The AI service is temporarily busy or unreachable.\n\nWhile it recovers, here is quick actionable UX & WCAG advice:\n\n1. **Solving Missing Alt Attributes:** Ensure all `<img>` elements contain descriptive, concise `alt=\"Description here\"` tags.\n2. **Removing Head Blocking Scripts:** Move large scripts to the bottom of `<body>` or apply `defer` / `async` attributes inside `<head>`.\n3. **Resolving Heading Hierarchy Issues:** Use one primary `<h1>` tag followed sequentially by `<h2>`, `<h3>`, and `<h4>`.\n\n*Please try sending your message again in a few moments.*",
    };
  }
}
