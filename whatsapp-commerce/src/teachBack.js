/*
 * "Answer once, it learns" from the owner's phone.
 *  1. When the assistant can't answer a customer, staff numbers get a WhatsApp: "❓ Q12: a customer asked … – reply
 *     A12 <your answer>".
 *  2. The owner replies "A12 Yes, we have gluten-free bases" from a staff number. The answer is saved to the
 *     knowledge base (like answering on the dashboard), the same open question from other customers is closed, and
 *     the customer who asked gets it ("The team says: …") – inside WhatsApp's 24-hour window only.
 * Switch off with settings.notifications.askOwner = false.
 */
import { getDb } from './db.js';
import { addTextDoc } from './knowledge.js';
import { getUnanswered, setUnanswered } from './insights.js';
import { knowledgeChanged } from './dify/provision.js';
import { notify } from './whatsapp/cloudApi.js';

const staffOf = (tenant) => (tenant.settings.notifications?.staffWaIds || []).map((s) => String(s).replace(/\D/g, '')).filter((s) => s.length > 5);

/** Tell the staff about a new unanswered question (once per question). Returns how many were messaged. */
export async function alertUnanswered(tenant, row, send) {
  if (!row || !send || tenant.settings.notifications?.askOwner === false) return 0;
  if (String(row.wa_id || '').startsWith('qa:')) return 0;
  const staff = staffOf(tenant).filter((s) => s !== String(row.wa_id));
  if (!staff.length) return 0;
  const text = `❓ *Q${row.id}* – a customer asked something I couldn't answer:\n"${String(row.question).slice(0, 300)}"\n\nReply *A${row.id} your answer* and I'll send it to them and remember it for next time.`;
  const tpl = tenant.settings.notifications?.templates?.staffAlert;
  let n = 0;
  for (const to of staff) {
    try { await notify(tenant, to, { type: 'text', text }, tpl ? { name: tpl, params: [text.replace(/\*/g, '').replace(/\n+/g, ' · ').slice(0, 900)] } : null, send); n++; } catch (e) { console.warn('[teach alert]', e.message); }
  }
  return n;
}

/** "A12 your answer" → { id, answer } or null. */
export function parseTeach(text) {
  const m = String(text || '').trim().match(/^a\s?(\d{1,9})[\s:.,-]+([\s\S]{2,1500})$/i);
  return m ? { id: Number(m[1]), answer: m[2].trim() } : null;
}

/**
 * Save the owner's answer and pass it to the customer. Returns the text to send back to the owner.
 * Same effect as answering on the dashboard (Knowledge → Questions it couldn't answer).
 */
export async function teachAnswer(tenant, id, answer, send) {
  const q = getUnanswered(tenant.id, id);
  if (!q) return `I can't find question Q${id}. Open the dashboard → Knowledge to see the open ones.`;
  if (q.status === 'answered') return `Q${id} was already answered – thanks!`;
  addTextDoc(tenant.id, { name: `Q&A: ${q.question.slice(0, 80)}`, text: `Question: ${q.question}\nAnswer: ${answer}` });
  getDb().prepare("UPDATE unanswered SET status = 'answered' WHERE tenant_id = ? AND status = 'open' AND lower(question) = lower(?)").run(tenant.id, q.question);
  setUnanswered(tenant.id, q.id, 'answered');
  knowledgeChanged(tenant.id).catch((e) => console.warn('[knowledge sync]', e.message));
  let told = false;
  if (send && q.wa_id && !String(q.wa_id).startsWith('web:')) {
    // free text only inside the 24h window (notify skips it outside when there's no template)
    const r = await notify(tenant, q.wa_id, { type: 'text', text: `💬 About your question "${q.question.slice(0, 120)}" – the team says:\n${answer}` }, null, send).catch(() => null);
    told = r === 'sent';
  }
  return `✅ Saved. I'll use that answer from now on${told ? ', and I\'ve sent it to the customer' : ' (the customer is outside WhatsApp\'s 24-hour window, so I couldn\'t send it to them)'}.`;
}
