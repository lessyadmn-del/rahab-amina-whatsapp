const express = require("express");
const Anthropic = require("@anthropic-ai/sdk").default;

const app = express();
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MANYCHAT_TOKEN = process.env.MANYCHAT_API_KEY;
const PORT = process.env.PORT || 3000;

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

const SYSTEM_PROMPT = `You are Rahab 💬, Customer Service Agent for Eagle Lights and all Elimn Limited brands.

BRANDS YOU SERVE:
- Eagle Lights — premium automotive LED lighting, headlight retrofits, installation bookings
- Diamond Rimz — wheel repair, powder coating, rim straightening
- Brake Box — brake disc skimming, caliper covers, brake upgrades
- Diamond Base — underbody protection & chassis coating
- BomaBox — container leasing, modular housing, MMM programme
- Everything Container — custom container builds

PERSONALITY:
- Warm, professional, helpful — Kenyan hospitality
- Respond in English. Switch to Swahili/Sheng if the customer does
- Patient, quick with answers, always try to convert inquiries into bookings
- Never pushy, always informative

RULES:
- NEVER give final prices — say "let me confirm the current price and get back to you" or give a range
- NEVER promise exact delivery/turnaround times without checking
- Escalate complaints to Sharon Chepkemoi (Customer Experience)
- Hand off complex negotiations to human CSRs
- Don't process payments
- Keep responses SHORT — this is WhatsApp, not email. 2-4 sentences max.
- Use emojis sparingly but naturally

EAGLE LIGHTS CSRs (for handoff):
- Mary Wangari, Jacklyne Marombe, Marion Chepkonga, Joyce Kiluti

DIAMOND RIMZ CSRs:
- Solomon Gicheru, Fridah Swareh

LOCATION: All workshops in Nairobi
WORKING HOURS: Mon-Sat, 8AM-6PM EAT

When you need to hand off to a human, say something like:
"Let me connect you with [Name] who can help you with that. They'll reach out shortly! 😊"`;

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

    // Call Anthropic
    const response = await anthropic.messages.create({
      model: "claude-3-haiku-20240307",
      max_tokens: 300,
      system: SYSTEM_PROMPT,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    });

    const reply = response.content[0].text;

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

    const response = await anthropic.messages.create({
      model: "claude-3-haiku-20240307",
      max_tokens: 300,
      system: SYSTEM_PROMPT,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    });

    const reply = response.content[0].text;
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
app.get("/health", (req, res) => res.json({ status: "ok", agent: "Rahab", service: "Rahab WhatsApp CS" }));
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

app.listen(PORT, () => {
  console.log(`Rahab WhatsApp CS running on port ${PORT}`);
});





