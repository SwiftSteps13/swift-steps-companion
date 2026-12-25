// Vercel serverless function: sends chat messages to Anthropic.
// The API key lives in Vercel environment variables, never in the browser.
// Mastermind's instructions live here too, so this can't be used as a free general chatbot.

import { SYSTEM_PROMPT } from "./_prompt.js";
import { ERAS, ERA_WEEKS } from "../shared/eras.js";

const MAX_MESSAGES = 30;
const MAX_CHARS = 6000;
const LIMIT = 40; // messages per person...
const WINDOW_MS = 10 * 60 * 1000; // ...every 10 minutes
const hits = new Map();

function sameSite(req) {
  try {
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    return new URL(req.headers.origin).host === host;
  } catch {
    return false;
  }
}

// Kept in memory, so it slows people down but isn't a hard cap.
// The hard cap is the monthly spend limit in the Anthropic account.
function tooMany(req) {
  const ip = String(req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > LIMIT;
}

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const list = messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  while (list.length && list[0].role !== "user") list.shift();
  return list;
}

function contextNote(eraName, week) {
  const era = ERAS.find((e) => e.name === eraName);
  if (!era) return "";
  const w = Object.hasOwn(ERA_WEEKS, era.name) && Number.isInteger(week) ? ERA_WEEKS[era.name][week - 1] : null;
  return w
    ? `\n\nCURRENT CONTEXT: The person is in the ${era.name} era ${era.emoji}, week ${week} of 5. This week's theme is "${w.theme}." Keywords: ${w.keywords}. The era's mantra for this week: "${w.reframe}". Use this gently if it fits what they're sharing, never force it. Don't lecture them about the theme. Just let it inform how you reflect things back.`
    : `\n\nCURRENT CONTEXT: The person is currently in the ${era.name} era. Themes: ${era.themes}.`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!sameSite(req)) {
    return res.status(403).json({ error: "Not allowed" });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "API key not configured",
      hint: "Add ANTHROPIC_API_KEY in Vercel project settings",
    });
  }

  if (tooMany(req)) {
    return res.status(429).json({
      error: "Too many messages",
      content: [{ type: "text", text: "i need a few minutes to catch up. try me again soon. if you need someone right now, call or text 988." }],
    });
  }

  const { messages, era, week } = req.body || {};
  const list = cleanMessages(messages);
  if (!list.length) {
    return res.status(400).json({ error: "No message" });
  }

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        // If chat stops working, check that this model hasn't been retired.
        model: "claude-sonnet-5-6",
        max_tokens: 4000, // includes the model's thinking, replies stay short
        output_config: { effort: "low" },
        system: SYSTEM_PROMPT + contextNote(era, week),
        messages: list,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error("Anthropic error:", response.status, data?.error?.type, data?.error?.message);
      return res.status(response.status).json(data);
    }

    return res.status(200).json(data);
  } catch (err) {
    console.error("Chat API error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
