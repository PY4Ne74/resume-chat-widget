// Emails Rob when a visitor starts a new conversation. Does nothing until
// RESEND_API_KEY and ALERT_EMAIL are set in Vercel, never runs on preview
// deployments, and never throws: a failed alert must not affect the chat.
const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 4000;

async function sendNewChatAlert({ conversationId, message }) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.ALERT_EMAIL;
  if (!key || !to || process.env.VERCEL_ENV === "preview") return false;
  const oneLine = message.replace(/\s+/g, " ").trim();
  const preview = oneLine.length > 70 ? `${oneLine.slice(0, 70)}...` : oneLine;
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.ALERT_FROM || "Website chat <onboarding@resend.dev>",
        to: [to],
        subject: `New website chat: ${preview}`,
        text: [
          "Someone just started a chat on your website.",
          "",
          "Their first message:",
          message.trim(),
          "",
          conversationId ? `Conversation ${conversationId}` : null,
          "Read the full chat: https://resume-chat-widget.vercel.app/dashboard.html",
        ]
          .filter((line) => line !== null)
          .join("\n"),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.error("New chat alert failed:", res.status);
    return res.ok;
  } catch (err) {
    console.error("New chat alert failed:", err.name);
    return false;
  }
}

module.exports = { sendNewChatAlert };
