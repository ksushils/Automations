/*
 * One-screen checkout inside WhatsApp (Meta "WhatsApp Flows"): delivery or collection, address, time slot and a
 * note on ONE form, instead of 3–4 back-and-forth messages.
 *  - Set up once per business from the dashboard: we create and publish the Flow on the business's WhatsApp account
 *    (POST /{waba}/flows with the flow JSON below) and keep its id in settings.ordering.flowCheckout.
 *  - Live choices (collection/delivery and this shop's time slots) go in the message itself (flow_action_payload
 *    data), so no extra server endpoint or encryption keys are needed.
 *  - The answers come back as an nfm_reply; the normal checkout then carries on (zone check, payment, tip, summary).
 *  - Anything goes wrong (not set up, website chat, Meta refuses) → the normal button checkout, unchanged.
 */
import { graphPost } from './whatsapp/cloudApi.js';
import { updateTenantSettings } from './tenants.js';

export const FLOW_SCREEN = 'CHECKOUT';

/** The Flow definition (Flow JSON 6.0). Choices arrive as data when the form is opened. */
export function checkoutFlowJson() {
  return {
    version: '6.0',
    screens: [{
      id: FLOW_SCREEN,
      title: 'Your order',
      terminal: true,
      success: true,
      data: {
        fulfilment_options: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } }, __example__: [{ id: 'delivery', title: 'Delivery' }, { id: 'pickup', title: 'Collection' }] },
        slots: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } }, __example__: [{ id: '2026-12-01|18:00-19:00', title: 'Tomorrow · 18:00–19:00' }] },
        has_slots: { type: 'boolean', __example__: true },
        address: { type: 'string', __example__: '' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'RadioButtonsGroup', name: 'fulfilment', label: 'Delivery or collection?', required: true, 'data-source': '${data.fulfilment_options}' },
          { type: 'TextArea', name: 'address', label: 'Delivery address and postcode', required: false, 'init-value': '${data.address}', 'helper-text': 'Only needed for delivery' },
          { type: 'Dropdown', name: 'slot', label: 'Time', required: false, visible: '${data.has_slots}', 'data-source': '${data.slots}' },
          { type: 'TextInput', name: 'note', label: 'Note (optional)', required: false, 'helper-text': 'Gift message, instructions…' },
          { type: 'Footer', label: 'Continue', 'on-click-action': { name: 'complete', payload: { fulfilment: '${form.fulfilment}', address: '${form.address}', slot: '${form.slot}', note: '${form.note}' } } },
        ],
      },
    }],
  };
}

/** Create + publish the Flow on the business's WhatsApp account and switch it on. Returns { flowId }. */
export async function setupFlowCheckout(tenant) {
  const W = tenant.settings.whatsapp || {};
  if (!W.wabaId || !W.accessToken) throw Object.assign(new Error('Connect WhatsApp first (it needs your WhatsApp Business Account).'), { status: 400 });
  const r = await graphPost(tenant, `${W.wabaId}/flows`, { name: `Checkout ${new Date().toISOString().slice(0, 10)}`, categories: ['OTHER'], flow_json: JSON.stringify(checkoutFlowJson()), publish: true });
  if (!r?.id) throw new Error('Meta did not return a flow id');
  if (Array.isArray(r.validation_errors) && r.validation_errors.length) throw new Error(`Meta found problems in the form: ${r.validation_errors.map((e) => e.message || e.error).join('; ').slice(0, 300)}`);
  updateTenantSettings(tenant.id, { ordering: { flowCheckout: { enabled: true, flowId: String(r.id) } } });
  return { flowId: String(r.id) };
}

/** Should this checkout use the one-screen form? */
export const flowCheckoutOn = (S, waId) => !!(S.ordering?.flowCheckout?.enabled && S.ordering.flowCheckout.flowId && !String(waId).startsWith('web:') && !String(waId).startsWith('qa:'));

/** The form message, with this shop's choices. */
export function flowCheckoutMessage(S, { fulfilment = [], slots = [], address = '', token }) {
  const LABEL = { delivery: '🚚 Delivery', pickup: '🏬 Collection' };
  return {
    type: 'flow',
    text: '📝 Tap below to choose delivery or collection' + (slots.length ? ', a time' : '') + ' and add a note – all on one screen.',
    cta: 'Choose & continue',
    flowId: S.ordering.flowCheckout.flowId,
    token,
    screen: FLOW_SCREEN,
    data: {
      fulfilment_options: fulfilment.map((f) => ({ id: f, title: LABEL[f] || f })),
      slots: slots.slice(0, 20).map((x) => ({ id: x.id, title: x.label.slice(0, 30) })),
      has_slots: slots.length > 0,
      address: String(address || '').slice(0, 500),
    },
  };
}
