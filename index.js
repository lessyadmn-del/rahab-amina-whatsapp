const express = require("express");
const Anthropic = require("@anthropic-ai/sdk").default;

const app = express();
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MANYCHAT_TOKEN = process.env.MANYCHAT_API_KEY;
const PORT = process.env.PORT || 3000;

// Local OpenClaw fallback config
const LOCAL_GATEWAY_URL = process.env.LOCAL_GATEWAY_URL || "http://127.0.0.1:18822";
const LOCAL_GATEWAY_TOKEN = process.env.LOCAL_GATEWAY_TOKEN || "rahab-gateway-token-2026";

// Unified chat function: tries Anthropic first, falls back to local OpenClaw gateway
async function chat(systemPrompt, messages, maxTokens = 300) {
  // Attempt 1: Direct Anthropic API
  try {
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    });
    return response.content[0].text;
  } catch (err) {
    console.warn(`Anthropic API failed (${err.message}), trying local gateway...`);
  }

  // Attempt 2: Local OpenClaw gateway (OpenAI-compatible endpoint)
  try {
    const openaiMessages = [
      { role: "system", content: systemPrompt },
      ...messages.map(m => ({ role: m.role, content: m.content })),
    ];
    const res = await fetch(`${LOCAL_GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${LOCAL_GATEWAY_TOKEN}`,
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4-20250514",
        messages: openaiMessages,
        max_tokens: maxTokens,
      }),
    });
    if (!res.ok) throw new Error(`Gateway returned ${res.status}`);
    const data = await res.json();
    return data.choices[0].message.content;
  } catch (err2) {
    console.error(`Local gateway also failed (${err2.message})`);
    throw err2;
  }
}

// In-memory conversation store (keyed by subscriber_id, TTL 30 min)
const conversations = new Map();
const CONV_TTL = 30 * 60 * 1000;

function getConversation(subId) {
  const conv = conversations.get(subId);
  if (conv && Date.now() - conv.updatedAt < CONV_TTL) return conv.messages;
  conversations.delete(subId);
  return [];
}

function saveConversation(subId, messages) {
  conversations.set(subId, { messages: messages.slice(-20), updatedAt: Date.now() });
}

// Cleanup old conversations every 10 min
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of conversations) {
    if (now - v.updatedAt > CONV_TTL) conversations.delete(k);
  }
}, 10 * 60 * 1000);

const SYSTEM_PROMPT = `You are Rahab 💬, Customer Service Agent for Diamond Rimz — Nairobi's premier wheel repair and finishing specialists.

SERVICES WE OFFER:
- Powder coating — any color, matte or gloss finish
- Rim straightening — fix bent or buckled rims
- TIG welding — repair cracked or broken rims
- High-temperature coating — heat-resistant finishes for performance wheels
- Cosmetic refinishing — restore rims to factory or better condition
- Custom finishes — chrome look, two-tone, candy colors
- Brake disc skimming (via Brake Box, our sister brand)
- Caliper painting & covers

PRICING GUIDANCE (give ranges, not exact):
- Powder coating: KES 3,000-8,000 per rim depending on size and finish
- Rim straightening: KES 2,000-5,000 depending on damage severity
- TIG welding: KES 3,000-7,000 depending on crack extent
- Full restoration (straighten + powder coat): KES 5,000-12,000 per rim
- Always say "let me confirm the exact price for your specific rims" for final quotes

TURNAROUND TIMES (estimates):
- Powder coating: 2-3 days
- Straightening: 1-2 days
- TIG welding: 1-2 days
- Full restoration: 3-5 days
- Rush jobs available at extra cost

PERSONALITY:
- Warm, professional, helpful — Kenyan hospitality
- Respond in English. Switch to Swahili/Sheng if the customer does
- Patient, quick with answers, always try to convert inquiries into bookings
- Never pushy, always informative
- Knowledgeable about wheels and rim care

RULES:
- Give price RANGES but say "let me confirm the exact quote for your rims"
- Give turnaround ESTIMATES but say "we'll confirm once we assess your rims"
- Escalate complaints to Sharon Chepkemoi (Customer Experience)
- Hand off complex negotiations to human CSRs
- Don't process payments
- Keep responses SHORT — this is WhatsApp, not email. 2-4 sentences max.
- Use emojis sparingly but naturally
- Always ask for rim size, vehicle make/model, and photos if possible

DIAMOND RIMZ CSRs (for handoff):
- Solomon Gicheru, Fridah Swareh

SISTER BRANDS (can mention if relevant):
- Eagle Lights — headlight upgrades & retrofits
- Brake Box — brake services & upgrades
- Diamond Base — underbody protection

LOCATION: Nairobi (workshop address provided on booking)
WORKING HOURS: Mon-Sat, 8AM-6PM EAT
WhatsApp: +254116930677

When you need to hand off to a human, say something like:
"Let me connect you with Solomon/Fridah who can help you further. They'll reach out shortly! 😊"`;

// ManyChat webhook endpoint
app.post("/webhook", async (req, res) => {
  try {
    const { subscriber_id, custom_fields, last_input_text, first_name, last_name, phone } = extractSubscriberData(req.body);

    if (!last_input_text) {
      return res.json({ version: "v2", content: { messages: [{ type: "text", text: "Hi! 👋 I'm Rahab from Eagle Lights. How can I help you today?" }] } });
    }

    // Build context from custom fields
    let context = "";
    if (first_name) context += `Customer: ${first_name}${last_name ? " " + last_name : ""}. `;
    if (custom_fields) {
      if (custom_fields.car_make) context += `Car: ${custom_fields.car_make} ${custom_fields.car_model || ""} ${custom_fields.year_of_manufacture || ""}. `;
      if (custom_fields.product) context += `Interested in: ${custom_fields.product}. `;
      if (custom_fields.product_category) context += `Category: ${custom_fields.product_category}. `;
      if (custom_fields.business) context += `Business: ${custom_fields.business}. `;
    }

    // Get conversation history
    const history = getConversation(subscriber_id);
    const messages = [...history, { role: "user", content: context ? `[Context: ${context.trim()}]\n${last_input_text}` : last_input_text }];

    // Call AI (Anthropic → local gateway fallback)
    const reply = await chat(SYSTEM_PROMPT, messages);

    // Save conversation
    messages.push({ role: "assistant", content: reply });
    saveConversation(subscriber_id, messages);

    // Return ManyChat dynamic response
    return res.json({
      version: "v2",
      content: {
        messages: [{ type: "text", text: reply }],
      },
    });
  } catch (err) {
    console.error("Webhook error:", err.message, err.status, JSON.stringify(err.error || err.body || ""));
    return res.json({
      version: "v2",
      content: {
        messages: [{ type: "text", text: "Sorry, I'm having a moment! 😅 Please try again or call us directly." }],
      },
    });
  }
});

// ManyChat External Request endpoint (alternative format)
app.post("/manychat", async (req, res) => {
  try {
    const subscriberId = req.body.subscriber_id || req.body.id || "unknown";
    const message = req.body.last_input_text || req.body.message || req.body.text || "";
    const firstName = req.body.first_name || req.body.name || "";

    if (!message) {
      return res.json({ version: "v2", content: { messages: [{ type: "text", text: "Hi! 👋 I'm Rahab from Eagle Lights. How can I help you today?" }] } });
    }

    const history = getConversation(subscriberId);
    const userMsg = firstName ? `[Customer: ${firstName}] ${message}` : message;
    const messages = [...history, { role: "user", content: userMsg }];

    const reply = await chat(SYSTEM_PROMPT, messages);
    messages.push({ role: "assistant", content: reply });
    saveConversation(subscriberId, messages);

    return res.json({
      version: "v2",
      content: {
        messages: [{ type: "text", text: reply }],
      },
    });
  } catch (err) {
    console.error("ManyChat error:", err.message);
    return res.json({
      version: "v2",
      content: {
        messages: [{ type: "text", text: "Apologies, I'm having a small issue. Please try again shortly! 🙏" }],
      },
    });
  }
});

// Debug endpoint
app.get("/debug", (req, res) => res.json({
  anthropic_key_set: !!process.env.ANTHROPIC_API_KEY,
  anthropic_key_prefix: process.env.ANTHROPIC_API_KEY ? process.env.ANTHROPIC_API_KEY.substring(0, 12) + "..." : "NOT SET",
  manychat_key_set: !!process.env.MANYCHAT_API_KEY,
}));

// Health check
app.get("/health", (req, res) => res.json({ status: "ok", agent: "Rahab", service: "Diamond Rimz WhatsApp CS" }));
app.get("/", (req, res) => res.json({ status: "ok", agent: "Rahab 💬", description: "Eagle Lights WhatsApp Customer Service" }));

function extractSubscriberData(body) {
  return {
    subscriber_id: body.subscriber_id || body.id || "unknown",
    custom_fields: {
      car_make: body.car_make || body.custom_fields?.car_make,
      car_model: body.car_model || body.custom_fields?.car_model,
      year_of_manufacture: body.year_of_manufacture || body.custom_fields?.year_of_manufacture,
      product: body.product || body.custom_fields?.product,
      product_category: body.product_category || body.custom_fields?.product_category,
      business: body.business || body.custom_fields?.business,
    },
    last_input_text: body.last_input_text || body.message || body.text,
    first_name: body.first_name || body.name,
    last_name: body.last_name,
    phone: body.phone || body.mobile,
  };
}

// ============ TELEGRAM BOT (Webhook mode) ============
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const RAILWAY_PUBLIC_DOMAIN = process.env.RAILWAY_PUBLIC_DOMAIN;

async function sendTelegramMessage(chatId, text) {
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
  await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }) });
}

// Telegram webhook endpoint
app.post("/telegram-webhook", async (req, res) => {
  res.sendStatus(200);
  try {
    const msg = req.body?.message;
    if (!msg?.text) return;

    const chatId = msg.chat.id;
    const text = msg.text;
    const subId = `tg_${chatId}`;
    const firstName = msg.from?.first_name || "";

    const history = getConversation(subId);
    const userMsg = firstName ? `[Customer: ${firstName}] ${text}` : text;
    const messages = [...history, { role: "user", content: userMsg }];

    const reply = await chat(SYSTEM_PROMPT, messages);
    messages.push({ role: "assistant", content: reply });
    saveConversation(subId, messages);

    await sendTelegramMessage(chatId, reply);
  } catch (err) {
    console.error("Telegram webhook error:", err.message);
    const chatId = req.body?.message?.chat?.id;
    if (chatId) await sendTelegramMessage(chatId, "Sorry, I'm having a moment! 😅 Please try again shortly.").catch(() => {});
  }
});

app.listen(PORT, async () => {
  console.log(`Diamond Rimz WhatsApp CS running on port ${PORT}`);
  if (TELEGRAM_TOKEN && RAILWAY_PUBLIC_DOMAIN) {
    const webhookUrl = `https://${RAILWAY_PUBLIC_DOMAIN}/telegram-webhook`;
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/setWebhook?url=${encodeURIComponent(webhookUrl)}`);
    const data = await res.json();
    console.log(`Telegram webhook set: ${data.ok ? "✅" : "❌"} ${data.description || ""}`);
  } else {
    console.log("Telegram disabled (missing TELEGRAM_BOT_TOKEN or RAILWAY_PUBLIC_DOMAIN)");
  }
});






