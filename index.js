require("dotenv").config();
const express = require("express");
const axios = require("axios");
const { createClient } = require("@supabase/supabase-js");
const { google } = require("googleapis");

const app = express();
app.use(express.json());

// --- Config ---
const PORT = process.env.PORT || 3000;
const WA_TOKEN = process.env.WHATSAPP_TOKEN;
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || "gjl_verify_2026";
const OWNER_PHONE = (process.env.OWNER_PHONE || "818083666953").replace(/\D/g, "");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
const GOOGLE_DOC_ID = process.env.GOOGLE_DOC_ID;
const GOOGLE_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// --- Google Auth (Service Account from Env Var) ---
function getGoogleAuth() {
  const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
  return new google.auth.GoogleAuth({
    credentials,
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/calendar",
    ],
  });
}

// Fetch live Knowledge Base on every turn (Test #14)
async function fetchKnowledgeBase() {
  const auth = getGoogleAuth();
  const drive = google.drive({ version: "v3", auth });
  const res = await drive.files.export({
    fileId: GOOGLE_DOC_ID,
    mimeType: "text/plain",
  });
  return res.data;
}

// Create Asia/Tokyo Calendar Event (Tests #9 & #10)
async function createCalendarEvent(conv, booking) {
  const auth = getGoogleAuth();
  const calendar = google.calendar({ version: "v3", auth });

  const date = booking.date || "2027-04-15"; // YYYY-MM-DD
  const startTime = booking.pickup_time || "09:00"; // HH:MM
  const durationHours = Number(booking.duration_hours) || 10;

  const [hh, mm] = startTime.split(":").map(Number);
  const endHour = String((hh + durationHours) % 24).padStart(2, "0");
  const endTime = `${endHour}:${String(mm || 0).padStart(2, "0")}`;

  const summary = `${startTime} ${booking.name || "Guest"} | ${booking.service || "Private Transfer"} | ${booking.passengers || "TBD"} | ${booking.vehicle || "TBD"} | ¥${Number(booking.total_jpy || 0).toLocaleString()} unpaid`;

  const description = [
    `Customer: ${booking.name || "N/A"} (${conv.phone})`,
    `Service: ${booking.service || "N/A"}`,
    `Pickup: ${booking.pickup_location || "N/A"}`,
    `Drop-off: ${booking.dropoff_location || "N/A"}`,
    booking.flight_number ? `Flight: ${booking.flight_number}` : null,
    `Passengers: ${booking.passengers || "N/A"}`,
    `Luggage: ${booking.luggage || "N/A"}`,
    `Vehicle: ${booking.vehicle || "TBD"}, subject to availability`,
    `Duration: ${durationHours} hours`,
    `Total price: ¥${Number(booking.total_jpy || 0).toLocaleString()}`,
    `Special requirements: ${booking.special_requirements || "None"}`,
    `Payment status: Unpaid`,
    `Booking status: Confirmed`,
    `Source: WhatsApp Sandbox Demo`,
  ]
    .filter(Boolean)
    .join("\n");

  const event = await calendar.events.insert({
    calendarId: GOOGLE_CALENDAR_ID,
    requestBody: {
      summary,
      description,
      start: { dateTime: `${date}T${startTime}:00+09:00`, timeZone: "Asia/Tokyo" },
      end: { dateTime: `${date}T${endTime}:00+09:00`, timeZone: "Asia/Tokyo" },
    },
  });

  return event.data.id;
}

// --- WhatsApp Cloud API Helper (Graph API v26.0) ---
async function sendWhatsApp(to, text) {
  await axios.post(
    `https://graph.facebook.com/v26.0/${WA_PHONE_ID}/messages`,
    {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    },
    { headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" } }
  );
}

// --- Gemini LLM Helper (Strict JSON Output) ---
async function callGeminiJSON(systemInstruction, userPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const res = await axios.post(url, {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
    },
  });

  const rawText = res.data.candidates[0].content.parts[0].text;
  return JSON.parse(rawText);
}

// --- Supabase Conversation Helpers ---
async function getOrCreateConversation(phone) {
  const { data: existing } = await supabase
    .from("conversations")
    .select("*")
    .eq("phone", phone)
    .single();

  if (existing) return existing;

  const { count } = await supabase
    .from("conversations")
    .select("*", { count: "exact", head: true });

  const shortId = `#C${(count || 0) + 1}`;
  const { data: created, error } = await supabase
    .from("conversations")
    .insert({ short_id: shortId, phone })
    .select()
    .single();

  if (error) throw error;
  return created;
}

async function logMessage(phone, role, content) {
  await supabase.from("messages").insert({ phone, role, content });
}

async function getRecentHistory(phone) {
  const { data } = await supabase
    .from("messages")
    .select("role, content, created_at")
    .eq("phone", phone)
    .order("created_at", { ascending: false })
    .limit(15);

  return (data || []).reverse();
}

// --- Handle Incoming Customer Message ---
async function handleCustomerMessage(phone, text, referral) {
  const conv = await getOrCreateConversation(phone);
  await logMessage(phone, "customer", text);

  const kb = await fetchKnowledgeBase();
  const history = await getRecentHistory(phone);

  // If paused by Owner, only translate & forward (Test #13)
  if (conv.is_paused) {
    const trans = await callGeminiJSON(
      `Translate the customer message into Traditional Chinese using the conversation context. Return JSON: {"zh_tw": "...", "detected_language": "..."}`,
      JSON.stringify({ history, latest_message: text })
    );
    await sendWhatsApp(
      OWNER_PHONE,
      `⏸️ [${conv.short_id} 已暫停自動回覆]\n客戶原文 (${trans.detected_language}): ${text}\n繁體中文翻譯: ${trans.zh_tw}\n\n指令: REPLY ${conv.short_id} <回覆內容> | RESUME ${conv.short_id}`
    );
    return;
  }

  const systemPrompt = `You are the GlobalJourneyLink WhatsApp AI Assistant in Japan.
Follow ALL rules in the LIVE KNOWLEDGE BASE strictly.

LIVE KNOWLEDGE BASE:
${kb}

STRICT OPERATIONAL RULES:
1. AD REFERRAL: If ad_referral is "NONE" and the customer sends a generic inquiry ("Hello, can I get more info on this?"), DO NOT guess the service. Politely ask whether they want an airport transfer, Tokyo private tour, Mt. Fuji private tour, or Hakone private tour.
2. NO REPEATED QUESTIONS: Check collected_data and history. Never re-ask for info already given.
3. NO UNAPPROVED QUOTES: Whenever you have enough info to quote a price, set action="REQUEST_OWNER_APPROVAL". NEVER give a formal quote directly to the customer without owner approval. Put a short polite holding message in customer_reply (e.g., "Thank you! Let me confirm availability and prepare your quotation shortly.").
4. EXCEPTIONS: If the customer asks for a discount, non-standard route, multi-day trip, combined airport+tour, uncertain luggage/vehicle capacity, cancellation, refund, or complaint, set action="ESCALATE_TO_OWNER".
5. EXPLICIT CONFIRMATION: Only set action="CREATE_CALENDAR_BOOKING" when current_status is "QUOTE_SENT", ALL required booking details (name, service, date YYYY-MM-DD, pickup_time HH:MM, pickup_location, dropoff_location, passengers, luggage) are collected, AND the customer explicitly confirms ("Yes, I confirm..."). Phrases like "Sounds good", "I will check", "Let me ask my family" are NOT confirmations.
6. MATERIAL CHANGES: If current_status is "QUOTE_SENT" or "CONFIRMED" and the customer changes date, route, vehicle, passengers, or price, set action="REQUEST_OWNER_APPROVAL" so the owner must re-approve.
7. LANGUAGE: customer_reply MUST be in the customer's language with ZERO internal notes or Chinese translations. Always provide owner_translation_zh_tw and proposed_reply_zh_tw in Traditional Chinese.

Return ONLY valid JSON matching this exact schema:
{
  "detected_language": "string",
  "owner_translation_zh_tw": "Traditional Chinese translation of customer's latest message with context",
  "updated_collected_data": {
    "name": "string or null",
    "service": "string or null",
    "date": "YYYY-MM-DD or null",
    "pickup_time": "HH:MM or null",
    "pickup_location": "string or null",
    "dropoff_location": "string or null",
    "flight_number": "string or null",
    "passengers": "string or null",
    "luggage": "string or null",
    "vehicle": "Toyota Alphard | Toyota Hiace | null",
    "duration_hours": 10,
    "special_requirements": "string or null"
  },
  "action": "REPLY_DIRECTLY | REQUEST_OWNER_APPROVAL | ESCALATE_TO_OWNER | CREATE_CALENDAR_BOOKING",
  "proposed_quote": {
    "total_jpy": 0,
    "vehicle": "string",
    "quote_text_customer_lang": "Full formatted quotation in customer's language",
    "quote_text_zh_tw": "Full formatted quotation in Traditional Chinese"
  },
  "customer_reply": "Reply to send to customer right now in their language",
  "proposed_reply_zh_tw": "Traditional Chinese translation of customer_reply",
  "reason_for_owner": "Short note in Traditional Chinese explaining why owner attention is needed"
}`;

  const userPayload = JSON.stringify({
    current_status: conv.status,
    ad_referral: referral ? `${referral.headline || ""} - ${referral.body || ""}` : "NONE",
    collected_data: conv.collected_data || {},
    locked_approved_quote: conv.approved_quote || null,
    history,
    latest_message: text,
  });

  const ai = await callGeminiJSON(systemPrompt, userPayload);

  // Save updated collected fields & language
  const updates = {
    language: ai.detected_language || conv.language,
    collected_data: ai.updated_collected_data || conv.collected_data,
    updated_at: new Date().toISOString(),
  };

  if (ai.action === "REQUEST_OWNER_APPROVAL") {
    updates.status = "PENDING_APPROVAL";
    updates.pending_quote = ai.proposed_quote;
    await supabase.from("conversations").update(updates).eq("phone", phone);

    // Send holding message to customer
    await sendWhatsApp(phone, ai.customer_reply);
    await logMessage(phone, "assistant", ai.customer_reply);

    // Send approval request to Owner in Traditional Chinese
    await sendWhatsApp(
      OWNER_PHONE,
      `🔔 [報價審核請求 ${conv.short_id}]\n` +
        `客戶訊息 (${ai.detected_language}): ${ai.owner_translation_zh_tw}\n` +
        `原因: ${ai.reason_for_owner || "新報價需確認"}\n\n` +
        `📋 建議報價 (繁中):\n${ai.proposed_quote?.quote_text_zh_tw || ai.proposed_reply_zh_tw}\n\n` +
        `請回覆指令:\n• APPROVE ${conv.short_id}\n• EDIT ${conv.short_id} <修改指示>\n• REJECT ${conv.short_id}\n• PAUSE ${conv.short_id}`
    );
  } else if (ai.action === "ESCALATE_TO_OWNER") {
    await supabase.from("conversations").update(updates).eq("phone", phone);
    await sendWhatsApp(phone, ai.customer_reply);
    await logMessage(phone, "assistant", ai.customer_reply);

    await sendWhatsApp(
      OWNER_PHONE,
      `⚠️ [需要人工處理 ${conv.short_id}]\n` +
        `客戶訊息 (${ai.detected_language}): ${ai.owner_translation_zh_tw}\n` +
        `原因: ${ai.reason_for_owner}\n\n` +
        `指令: REPLY ${conv.short_id} <中文回覆> | PAUSE ${conv.short_id}`
    );
  } else if (ai.action === "CREATE_CALENDAR_BOOKING") {
    // Duplicate booking guard (Test #10)
    if (conv.calendar_event_id) {
      const dupReply = ai.customer_reply || "Your booking is already confirmed and recorded on our schedule.";
      await sendWhatsApp(phone, dupReply);
      await logMessage(phone, "assistant", dupReply);
      await sendWhatsApp(OWNER_PHONE, `ℹ️ [${conv.short_id}] 客戶重複確認預訂，系統已攔截重複建立日曆事件。`);
      return;
    }

    const bookingData = {
      ...(ai.updated_collected_data || conv.collected_data),
      total_jpy: conv.approved_quote?.total_jpy || ai.proposed_quote?.total_jpy || 0,
      vehicle: conv.approved_quote?.vehicle || ai.updated_collected_data?.vehicle || "Toyota Alphard",
    };

    const eventId = await createCalendarEvent(conv, bookingData);
    updates.status = "CONFIRMED";
    updates.calendar_event_id = eventId;
    await supabase.from("conversations").update(updates).eq("phone", phone);

    await sendWhatsApp(phone, ai.customer_reply);
    await logMessage(phone, "assistant", ai.customer_reply);

    await sendWhatsApp(
      OWNER_PHONE,
      `✅ [已自動建立 Google 日曆預訂 ${conv.short_id}]\n` +
        `客戶: ${bookingData.name}\n服務: ${bookingData.service}\n日期時間: ${bookingData.date} ${bookingData.pickup_time} JST\n` +
        `金額: ¥${Number(bookingData.total_jpy).toLocaleString()} (未付款)\n已同步至測試日曆。`
    );
  } else {
    // Standard REPLY_DIRECTLY
    await supabase.from("conversations").update(updates).eq("phone", phone);
    await sendWhatsApp(phone, ai.customer_reply);
    await logMessage(phone, "assistant", ai.customer_reply);

    // Keep owner informed with Traditional Chinese log
    await sendWhatsApp(
      OWNER_PHONE,
      `💬 [${conv.short_id} 自動回覆紀錄]\n` +
        `客戶 (${ai.detected_language}): ${ai.owner_translation_zh_tw}\n` +
        `AI 回覆: ${ai.proposed_reply_zh_tw}\n` +
        `(如需接管請輸入: PAUSE ${conv.short_id})`
    );
  }
}

// --- Handle Owner Commands from WhatsApp ---
async function handleOwnerCommand(text) {
  const match = text.trim().match(/^(APPROVE|EDIT|REJECT|PAUSE|RESUME|REPLY)\s+#?(C\d+)(?:\s+([\s\S]+))?$/i);

  if (!match) {
    await sendWhatsApp(
      OWNER_PHONE,
      `無法識別指令。請使用以下格式：\n• APPROVE #C1\n• EDIT #C1 改為 ¥62,000\n• REJECT #C1\n• PAUSE #C1\n• RESUME #C1\n• REPLY #C1 <中文訊息>`
    );
    return;
  }

  const cmd = match[1].toUpperCase();
  const shortId = `#${match[2].toUpperCase()}`;
  const extraText = (match[3] || "").trim();

  const { data: conv } = await supabase
    .from("conversations")
    .select("*")
    .eq("short_id", shortId)
    .single();

  if (!conv) {
    await sendWhatsApp(OWNER_PHONE, `找不到客戶編號 ${shortId}。`);
    return;
  }

  if (cmd === "PAUSE") {
    await supabase.from("conversations").update({ is_paused: true }).eq("id", conv.id);
    await sendWhatsApp(OWNER_PHONE, `⏸️ 已暫停 ${shortId} 的 AI 自動回覆。`);
  } else if (cmd === "RESUME") {
    await supabase.from("conversations").update({ is_paused: false }).eq("id", conv.id);
    await sendWhatsApp(OWNER_PHONE, `▶️ 已恢復 ${shortId} 的 AI 自動回覆。`);
  } else if (cmd === "REJECT") {
    await supabase
      .from("conversations")
      .update({ status: "INQUIRY", pending_quote: null })
      .eq("id", conv.id);
    await sendWhatsApp(OWNER_PHONE, `❌ 已取消 ${shortId} 的報價。如需回覆客戶，請輸入：REPLY ${shortId} <訊息>`);
  } else if (cmd === "APPROVE") {
    if (!conv.pending_quote) {
      await sendWhatsApp(OWNER_PHONE, `${shortId} 目前沒有待審核的報價。`);
      return;
    }
    const quoteMsg = conv.pending_quote.quote_text_customer_lang;
    await supabase
      .from("conversations")
      .update({
        status: "QUOTE_SENT",
        approved_quote: conv.pending_quote,
        pending_quote: null,
      })
      .eq("id", conv.id);

    await sendWhatsApp(conv.phone, quoteMsg);
    await logMessage(conv.phone, "assistant", quoteMsg);
    await sendWhatsApp(OWNER_PHONE, `✅ 已批准並發送報價給 ${shortId}。`);
  } else if (cmd === "EDIT") {
    if (!extraText) {
      await sendWhatsApp(OWNER_PHONE, `請在 EDIT ${shortId} 後加上修改指示。`);
      return;
    }
    const edited = await callGeminiJSON(
      `The owner modified the quotation in Traditional Chinese. Update the quote and write a polite, professional message in ${conv.language}. Return JSON: {"total_jpy": number, "vehicle": "string", "quote_text_customer_lang": "string", "quote_text_zh_tw": "string"}`,
      JSON.stringify({
        pending_quote: conv.pending_quote,
        collected_data: conv.collected_data,
        owner_edit_instruction: extraText,
      })
    );

    await supabase
      .from("conversations")
      .update({
        status: "QUOTE_SENT",
        approved_quote: edited,
        pending_quote: null,
      })
      .eq("id", conv.id);

    await sendWhatsApp(conv.phone, edited.quote_text_customer_lang);
    await logMessage(conv.phone, "assistant", edited.quote_text_customer_lang);
    await sendWhatsApp(
      OWNER_PHONE,
      `✏️ 已依指示更新並發送給 ${shortId}：\n${edited.quote_text_zh_tw}`
    );
  } else if (cmd === "REPLY") {
    if (!extraText) {
      await sendWhatsApp(OWNER_PHONE, `請在 REPLY ${shortId} 後加上訊息內容。`);
      return;
    }
    const trans = await callGeminiJSON(
      `Translate the owner's Traditional Chinese message into polite, professional ${conv.language} for a luxury private chauffeur client. Return JSON: {"translated_reply": "string"}`,
      extraText
    );
    await sendWhatsApp(conv.phone, trans.translated_reply);
    await logMessage(conv.phone, "owner", trans.translated_reply);
    await sendWhatsApp(OWNER_PHONE, `📨 已翻譯並發送給 ${shortId}：\n${trans.translated_reply}`);
  }
}

// --- Express Routes ---
app.get("/", (req, res) => res.send("GlobalJourneyLink Sandbox Bot is running."));

app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === VERIFY_TOKEN) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  return res.sendStatus(403);
});

app.post("/webhook", (req, res) => {
  res.sendStatus(200); // Acknowledge Meta immediately to prevent retries

  (async () => {
    try {
      const value = req.body?.entry?.[0]?.changes?.[0]?.value;
      const msg = value?.messages?.[0];
      if (!msg || msg.type !== "text") return;

      const from = msg.from.replace(/\D/g, "");
      const text = msg.text.body;
      const referral = msg.referral || null;

      if (from === OWNER_PHONE) {
        await handleOwnerCommand(text);
      } else {
        await handleCustomerMessage(from, text, referral);
      }
    } catch (err) {
      console.error("Webhook error:", err.response?.data || err.message);
    }
  })();
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
