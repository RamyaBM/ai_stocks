// Sends an alert to Telegram and/or email, whichever is configured in the environment.
//   Telegram: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
//   Email:    SMTP_HOST, SMTP_PORT (default 465), SMTP_USER, SMTP_PASS, ALERT_EMAIL_TO (default SMTP_USER)
const env = process.env;

export const channels = () => ({
  telegram: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
  email: !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS),
});

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** msg: { subject, lines: [string], link } → sends everywhere configured. Returns what was sent. */
export async function notify(msg, { fetchImpl = fetch } = {}) {
  const sent = [], c = channels();
  if (c.telegram) {
    const text = `<b>${escHtml(msg.subject)}</b>\n\n${msg.lines.map(escHtml).join('\n')}${msg.link ? `\n\n<a href="${escHtml(msg.link)}">Open chart</a>` : ''}`;
    const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram refused the message: ${data.description || res.status}. Check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, and that you pressed Start in your bot's chat.`);
    sent.push('telegram');
  }
  if (c.email) {
    let nodemailer;
    try { nodemailer = (await import('nodemailer')).default; }
    catch { throw new Error('Email is configured but the nodemailer package is missing. Run: npm install --no-save nodemailer'); }
    const port = Number(env.SMTP_PORT || 465);
    const t = nodemailer.createTransport({ host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } });
    await t.sendMail({
      from: `AI Boop stock watch <${env.SMTP_USER}>`,
      to: env.ALERT_EMAIL_TO || env.SMTP_USER,
      subject: msg.subject,
      text: `${msg.lines.join('\n')}${msg.link ? `\n\n${msg.link}` : ''}`,
    });
    sent.push('email');
  }
  return sent;
}

/** Prints the chat ids that have messaged your bot, so you can set TELEGRAM_CHAT_ID. */
export async function findTelegramChatIds({ fetchImpl = fetch } = {}) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error('Set TELEGRAM_BOT_TOKEN first.');
  const data = await (await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates`)).json();
  if (!data.ok) throw new Error(`Telegram: ${data.description}`);
  const chats = new Map();
  for (const u of data.result || []) { const ch = (u.message || u.channel_post)?.chat; if (ch) chats.set(ch.id, ch.first_name || ch.title || ch.username || ''); }
  return [...chats].map(([id, name]) => ({ id, name }));
}
