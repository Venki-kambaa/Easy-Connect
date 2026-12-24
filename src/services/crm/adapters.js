import { normalizePhone } from '../../utils/phone.js';
import { sanitizeErrorMessage } from '../../utils/sync-logger.js';
import { CrmApiError } from './zoho.adapter.js';

function splitName(fullName) {
  const clean = String(fullName || '').trim();
  if (!clean) return { firstName: '', lastName: 'WhatsApp Lead' };
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return { firstName: '', lastName: parts[0] };
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

async function parseResponse(response, providerLabel) {
  if (response.status === 204) return null;
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text.slice(0, 2000) };
    }
  }
  if (!response.ok) {
    const detailedError = Array.isArray(payload?.errors) && payload.errors.length
      ? payload.errors.map((e) => [e.field, e.message].filter(Boolean).join(': ')).join('; ')
      : null;
    const msg = sanitizeErrorMessage(
      detailedError ||
      payload?.message ||
      payload?.error ||
      payload?.[0]?.message ||
      `${providerLabel} request failed (HTTP ${response.status})`
    );
    throw new CrmApiError(msg, { status: response.status, payload });
  }
  return payload;
}

function mapFreshdeskStatus(status) {
  switch (String(status || '').toLowerCase()) {
    case 'won':
      return 5; // Closed
    case 'lost':
      return 4; // Resolved
    case 'contacted':
    case 'proposal':
    case 'negotiation':
      return 3; // Pending
    default:
      return 2; // Open
  }
}

function mapFreshdeskPriority(priority) {
  switch (String(priority || '').toLowerCase()) {
    case 'urgent':
      return 4;
    case 'high':
      return 3;
    case 'low':
      return 1;
    default:
      return 2; // Medium
  }
}

export class FreshdeskAdapter {
  constructor({ domain, apiKey, fetchImpl = globalThis.fetch }) {
    this.domain = String(domain || '').replace(/\/$/, '');
    this.authHeader = `Basic ${Buffer.from(`${apiKey}:X`).toString('base64')}`;
    this.fetchImpl = fetchImpl;
  }

  recordUrl(_module, id) {
    return `${this.domain}/a/contacts/${encodeURIComponent(id)}`;
  }

  async request(path, { method = 'GET', body } = {}) {
    const response = await this.fetchImpl(`${this.domain}/api/v2${path}`, {
      method,
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return parseResponse(response, 'Freshdesk');
  }

  async findDuplicate(_module, { phone, email } = {}) {
    if (email) {
      const list = await this.request(`/contacts?email=${encodeURIComponent(email)}`).catch(() => []);
      if (Array.isArray(list) && list.length) return { id: String(list[0].id), data: list[0] };
    }
    if (phone) {
      const byPhone = await this.request(`/contacts?phone=${encodeURIComponent(phone)}`).catch(() => []);
      if (Array.isArray(byPhone) && byPhone.length) return { id: String(byPhone[0].id), data: byPhone[0] };
      const byMobile = await this.request(`/contacts?mobile=${encodeURIComponent(phone)}`).catch(() => []);
      if (Array.isArray(byMobile) && byMobile.length) return { id: String(byMobile[0].id), data: byMobile[0] };
    }
    return null;
  }

  buildContactBody(lead) {
    const body = {
      name: lead.name || lead.phone || 'WhatsApp Lead',
      description: [lead.description, lead.chatMessages].filter(Boolean).join('\n\n').slice(0, 10000) || undefined
    };
    if (lead.email) body.email = lead.email;
    if (lead.phone) {
      body.phone = lead.phone;
      body.mobile = lead.phone;
    }
    if (!body.email && !body.phone) {
      body.unique_external_id = lead.id ? `easyconnect-lead-${lead.id}` : `easyconnect-${Date.now()}`;
    }
    if (lead.productService) body.job_title = String(lead.productService).slice(0, 200);
    return body;
  }

  async syncTicketForContact(contactId, lead, { isUpdate = false } = {}) {
    const desiredStatus = mapFreshdeskStatus(lead.status);
    const desiredPriority = mapFreshdeskPriority(lead.priority);
    const existingTickets = await this.request(
      `/tickets?requester_id=${encodeURIComponent(contactId)}&order_by=updated_at&order_type=desc`
    ).catch(() => []);
    const latestTicket = Array.isArray(existingTickets) && existingTickets.length ? existingTickets[0] : null;

    if (latestTicket) {
      if (latestTicket.status !== desiredStatus || latestTicket.priority !== desiredPriority) {
        await this.request(`/tickets/${encodeURIComponent(latestTicket.id)}`, {
          method: 'PUT',
          body: { status: desiredStatus, priority: desiredPriority }
        });
      }
      return latestTicket;
    }

    if (isUpdate && !lead.chatMessages && !lead.requirements) return null;

    const desc = [lead.description, lead.chatMessages].filter(Boolean).join('\n\n') || 'Lead captured from WhatsApp.';
    const htmlDesc = String(desc)
      .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
      .replace(/\n/g, '<br/>');

    return this.request('/tickets', {
      method: 'POST',
      body: {
        requester_id: Number(contactId),
        subject: `WhatsApp: ${lead.name || lead.phone || `Lead #${lead.id || ''}`}`.slice(0, 200),
        description: htmlDesc,
        status: desiredStatus,
        priority: desiredPriority
      }
    });
  }

  async createLead(lead) {
    const created = await this.request('/contacts', {
      method: 'POST',
      body: this.buildContactBody(lead)
    });
    if (!created?.id) throw new CrmApiError('Freshdesk did not return a contact ID.', { status: 502 });
    const id = String(created.id);
    const warnings = [];
    try {
      this._lastTicket = await this.syncTicketForContact(id, lead);
    } catch (err) {
      warnings.push(`Contact created, but Freshdesk ticket could not be created: ${err.message}`);
    }
    return {
      id,
      url: this.recordUrl('Leads', id),
      ticketId: this._lastTicket?.id ? String(this._lastTicket.id) : null,
      ticketSubject: this._lastTicket?.subject || null,
      ticketUrl: this._lastTicket?.id ? `${this.domain}/a/tickets/${encodeURIComponent(this._lastTicket.id)}` : null,
      ticketAction: 'created',
      warnings
    };
  }

  async updateLead(id, lead) {
    await this.request(`/contacts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: this.buildContactBody(lead)
    });
    const warnings = [];
    try {
      this._lastTicket = await this.syncTicketForContact(id, lead, { isUpdate: true });
    } catch (err) {
      warnings.push(`Contact updated, but Freshdesk ticket status could not be updated: ${err.message}`);
    }
    return {
      id: String(id),
      url: this.recordUrl('Leads', id),
      ticketId: this._lastTicket?.id ? String(this._lastTicket.id) : null,
      ticketSubject: this._lastTicket?.subject || null,
      ticketUrl: this._lastTicket?.id ? `${this.domain}/a/tickets/${encodeURIComponent(this._lastTicket.id)}` : null,
      ticketAction: 'updated',
      warnings
    };
  }

  async addNote(contactId, body, { title } = {}) {
    const htmlBody = String(body || '')
      .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
      .replace(/\n/g, '<br/>');

    let ticket = this._lastTicket;
    this._lastTicket = null;
    if (!ticket) {
      const existing = await this.request(
        `/tickets?requester_id=${encodeURIComponent(contactId)}&order_by=updated_at&order_type=desc`
      ).catch(() => []);
      ticket = Array.isArray(existing) && existing.length ? existing[0] : null;
    }

    if (ticket?.id) {
      await this.request(`/tickets/${encodeURIComponent(ticket.id)}/notes`, {
        method: 'POST',
        body: {
          body: htmlBody || 'WhatsApp conversation sync',
          private: true
        }
      });
      return;
    }

    await this.request('/tickets', {
      method: 'POST',
      body: {
        requester_id: Number(contactId),
        subject: title || 'WhatsApp conversation sync',
        description: htmlBody || 'WhatsApp conversation sync',
        status: 2,
        priority: 2
      }
    });
  }

  async searchRecords(_module, { phone, email, word } = {}) {
    let rows = [];
    if (email) rows = await this.request(`/contacts?email=${encodeURIComponent(email)}`).catch(() => []);
    else if (phone) rows = await this.request(`/contacts?phone=${encodeURIComponent(phone)}`).catch(() => []);
    else if (word) rows = await this.request(`/contacts/autocomplete?term=${encodeURIComponent(word)}`).catch(() => []);
    if (!Array.isArray(rows)) return [];
    return rows.map((c) => ({
      id: String(c.id),
      Full_Name: c.name,
      Phone: c.phone || c.mobile || null,
      Email: c.email || null,
      Company: c.company_id ? `Company #${c.company_id}` : null
    }));
  }
}

export class MondayAdapter {
  constructor({ apiToken, boardId = '', fetchImpl = globalThis.fetch }) {
    this.apiToken = apiToken;
    this.boardId = String(boardId || '').trim();
    this.fetchImpl = fetchImpl;
  }

  recordUrl(_module, id) {
    return this.boardId
      ? `https://monday.com/boards/${encodeURIComponent(this.boardId)}/pulses/${encodeURIComponent(id)}`
      : `https://monday.com`;
  }

  async graphql(query, variables = {}) {
    const response = await this.fetchImpl('https://api.monday.com/v2', {
      method: 'POST',
      headers: {
        Authorization: this.apiToken,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ query, variables })
    });
    const payload = await parseResponse(response, 'monday.com');
    if (payload?.errors?.length) {
      throw new CrmApiError(payload.errors[0].message || 'monday.com GraphQL error', {
        status: 400,
        payload
      });
    }
    return payload?.data;
  }

  async resolveBoardId() {
    if (this.boardId) return this.boardId;
    const data = await this.graphql('{ boards(limit: 1) { id } }');
    const first = data?.boards?.[0]?.id;
    if (!first) {
      throw new CrmApiError('No monday.com board found. Configure a Board ID in CRM Connections.', { status: 400 });
    }
    this.boardId = String(first);
    return this.boardId;
  }

  async findDuplicate(_module, { phone, name } = {}) {
    const boardId = await this.resolveBoardId();
    const data = await this.graphql(
      'query ($boardId: [ID!]) { boards(ids: $boardId) { items_page(limit: 50) { items { id name } } } }',
      { boardId: [boardId] }
    );
    const items = data?.boards?.[0]?.items_page?.items || [];
    const targetPhone = phone ? String(phone).trim() : '';
    const targetName = name ? String(name).trim().toLowerCase() : '';
    const match = items.find((item) => {
      const itemName = String(item.name || '');
      if (targetPhone && itemName.includes(targetPhone)) return true;
      if (targetName && itemName.toLowerCase() === targetName) return true;
      return false;
    });
    return match ? { id: String(match.id), data: match } : null;
  }

  async createLead(lead) {
    const boardId = await this.resolveBoardId();
    const itemName = `${lead.name || 'WhatsApp Lead'}${lead.phone ? ` (${lead.phone})` : ''}`.slice(0, 255);
    const data = await this.graphql(
      'mutation ($boardId: ID!, $itemName: String!) { create_item(board_id: $boardId, item_name: $itemName) { id } }',
      { boardId, itemName }
    );
    const rawId = data?.create_item?.id;
    if (!rawId) throw new CrmApiError('monday.com did not return an item ID.', { status: 502 });
    const id = String(rawId);
    return { id, url: this.recordUrl('Leads', id), warnings: [] };
  }

  async updateLead(id, lead) {
    const summary = [
      `Lead updated from EasyConnect`,
      lead.company ? `Company: ${lead.company}` : null,
      lead.email ? `Email: ${lead.email}` : null,
      lead.phone ? `Phone: ${lead.phone}` : null,
      lead.status ? `Status: ${lead.status}` : null,
      lead.description ? `Details: ${lead.description}` : null
    ]
      .filter(Boolean)
      .join('\n');
    await this.addNote(id, summary);
    return { id: String(id), url: this.recordUrl('Leads', id), warnings: [] };
  }

  async addNote(itemId, body) {
    await this.graphql(
      'mutation ($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }',
      { itemId: String(itemId), body: String(body || '').slice(0, 10000) }
    );
  }

  async searchRecords(_module, { phone, email, word } = {}) {
    const boardId = await this.resolveBoardId();
    const data = await this.graphql(
      'query ($boardId: [ID!]) { boards(ids: $boardId) { items_page(limit: 50) { items { id name } } } }',
      { boardId: [boardId] }
    );
    const term = String(word || phone || email || '').trim().toLowerCase();
    const items = data?.boards?.[0]?.items_page?.items || [];
    return items
      .filter((item) => !term || String(item.name || '').toLowerCase().includes(term))
      .slice(0, 20)
      .map((item) => ({ id: String(item.id), Full_Name: item.name }));
  }
}

export class HubspotAdapter {
  constructor({ apiToken, fetchImpl = globalThis.fetch }) {
    this.apiToken = apiToken;
    this.fetchImpl = fetchImpl;
  }

  recordUrl(_module, id) {
    return `https://app.hubspot.com/contacts/0/record/0-1/${encodeURIComponent(id)}`;
  }

  async request(path, { method = 'GET', body } = {}) {
    const response = await this.fetchImpl(`https://api.hubapi.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return parseResponse(response, 'HubSpot');
  }

  async findDuplicate(_module, { phone, email } = {}) {
    const filters = [];
    if (email) filters.push({ filters: [{ propertyName: 'email', operator: 'EQ', value: email.trim().toLowerCase() }] });
    const digits = normalizePhone(phone)?.normalized;
    if (digits) {
      const local10 = digits.length > 10 ? digits.slice(-10) : null;
      const values = [...new Set([phone, digits, '+' + digits, ...(local10 ? [local10] : [])].filter(Boolean))];
      for (const propertyName of ['phone', 'mobilephone']) {
        filters.push({ filters: [{ propertyName, operator: 'IN', values }] });
      }
    }
    if (!filters.length) throw new Error('A phone number or email is required for HubSpot sync.');
    const res = await this.request('/crm/v3/objects/contacts/search', {
      method: 'POST',
      body: { filterGroups: filters, limit: 2 }
    });
    if (!Array.isArray(res?.results)) throw new Error('HubSpot returned an invalid contact search response.');
    if (res.results.length > 1 || res.total > 1) throw new Error('Several HubSpot contacts match. Review the duplicates before syncing.');
    const match = res.results[0];
    if (match && !match.id) throw new Error('HubSpot returned a contact without an ID.');
    return match ? { id: String(match.id), data: match } : null;
  }

  buildProperties(lead, { includeCustom = true } = {}) {
    const { firstName, lastName } = splitName(lead.name || lead.phone);
    const props = { lastname: lastName };
    if (firstName) props.firstname = firstName;
    const cleanEmail = String(lead.email || '').trim();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) props.email = cleanEmail.toLowerCase();
    if (lead.phone) {
      props.phone = String(lead.phone).trim();
      props.mobilephone = String(lead.phone).trim();
    }
    if (lead.company) props.company = String(lead.company).trim();
    if (lead.city) props.city = String(lead.city).trim();
    if (lead.country) props.country = String(lead.country).trim();
    if (includeCustom && lead._customProperties && typeof lead._customProperties === 'object') {
      for (const [key, val] of Object.entries(lead._customProperties)) {
        if (key === 'lastname' || key === 'firstname') continue;
        if (val !== undefined && val !== null && val !== '') {
          props[key] = typeof val === 'string' ? val.slice(0, 65000) : String(val);
        }
      }
    }
    return props;
  }

  mapTicketPriority(priority) {
    switch (String(priority || '').toLowerCase()) {
      case 'urgent':
      case 'high':
        return 'HIGH';
      case 'low':
        return 'LOW';
      default:
        return 'MEDIUM';
    }
  }

  buildTicketSubject(lead) {
    const base = `WhatsApp: ${lead.name || lead.phone || `Lead #${lead.id || ''}`}`;
    return `${base}${lead.productService ? ` - ${lead.productService}` : ''}`.slice(0, 255);
  }

  buildTicketContent(lead) {
    const contactLines = [
      lead.name ? `Name: ${lead.name}` : null,
      lead.phone ? `Mobile / Phone: ${lead.phone}` : null,
      lead.email ? `Email: ${lead.email}` : null,
      lead.company ? `Company: ${lead.company}` : null,
      [lead.location, lead.city, lead.country].filter(Boolean).length
        ? `Location: ${[lead.location, lead.city, lead.country].filter(Boolean).join(', ')}`
        : null,
      `Status: ${lead.status || 'new'} | Priority: ${lead.priority || 'medium'} | Source: ${lead.source || 'WhatsApp'}`
    ].filter(Boolean);

    const enquiryLines = [
      lead.productService || lead.product_service ? `Product / Service: ${lead.productService || lead.product_service}` : null,
      lead.category ? `Category: ${lead.category}` : null,
      lead.quantity ? `Quantity: ${lead.quantity}` : null,
      lead.budget ? `Budget: ${lead.budget}` : null,
      lead.deal_value !== null && lead.deal_value !== undefined ? `Deal Value: ${lead.deal_value}` : null,
      lead.timeline ? `Timeline: ${lead.timeline}` : null,
      lead.delivery_date ? `Delivery Date: ${String(lead.delivery_date).slice(0, 10)}` : null,
      lead.requirements ? `Requirements: ${lead.requirements}` : null,
      lead.next_action ? `Next Action: ${lead.next_action}` : null,
      lead.follow_up_at ? `Follow-up: ${String(lead.follow_up_at).slice(0, 16)}` : null
    ].filter(Boolean);

    const marker = lead.id ? `[EasyConnect Lead #${lead.id}]` : null;
    const summarySection = lead.conversationSummary ? `Summary:\n${lead.conversationSummary}` : null;
    const messagesSection = lead.chatMessages || null;

    const sections = [
      contactLines.length ? `Lead & Contact Details:\n${contactLines.join('\n')}` : null,
      enquiryLines.length ? `Enquiry Details:\n${enquiryLines.join('\n')}` : null,
      summarySection,
      messagesSection,
      !summarySection && !messagesSection ? lead.description : null,
      marker
    ].filter(Boolean);

    return (sections.join('\n\n').trim() || 'Lead captured from WhatsApp.').slice(0, 65000);
  }

  async resolveTicketPipelineAndStage(lead) {
    try {
      const pipelines = await this.request('/crm/v3/pipelines/tickets');
      const available = (pipelines?.results || []).filter((p) => !p.archived);
      const pipeline = available.find((p) => p.id === '0') || available[0];
      if (pipeline?.stages?.length) {
        const activeStages = pipeline.stages.filter((s) => !s.archived).sort((a, b) => a.displayOrder - b.displayOrder);
        const status = String(lead.status || '').toLowerCase();
        const wantClosed = status === 'converted' || status === 'won' || status === 'lost';
        const matching = activeStages.filter((s) => (String(s.metadata?.isClosed) === 'true') === wantClosed);
        const pool = matching.length ? matching : activeStages;
        const stage =
          !wantClosed && ['contacted', 'proposal', 'negotiation'].includes(status) && pool[1]
            ? pool[1]
            : pool[0];
        if (stage?.id) return { pipeline, stage };
      }
    } catch {
      /* fall back to HubSpot default Support pipeline & New stage */
    }
    return { pipeline: { id: '0' }, stage: { id: '1' } };
  }

  async findExistingTicketForLead(contactId, lead, subject) {
    const assoc = await this.request(
      `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}/associations/tickets`
    ).catch(() => null);
    const ids = (assoc?.results || []).map((r) => String(r.id || r.toObjectId || '')).filter(Boolean);
    if (!ids.length) return null;

    const batch = await this.request('/crm/v3/objects/tickets/batch/read', {
      method: 'POST',
      body: {
        properties: ['subject', 'content', 'hs_pipeline_stage', 'hs_ticket_priority'],
        inputs: ids.slice(0, 20).map((id) => ({ id }))
      }
    }).catch(() => null);
    const tickets = Array.isArray(batch?.results) ? batch.results : [];
    const marker = lead.id ? `[EasyConnect Lead #${lead.id}]` : null;
    return (
      tickets.find((t) => marker && String(t.properties?.content || '').includes(marker)) ||
      tickets.find((t) => String(t.properties?.subject || '').trim() === subject) ||
      null
    );
  }

  async syncTicketForContact(contactId, lead) {
    const subject = this.buildTicketSubject(lead);
    const content = this.buildTicketContent(lead);
    const priority = this.mapTicketPriority(lead.priority);
    const existing = await this.findExistingTicketForLead(contactId, lead, subject);

    if (existing?.id) {
      let stageId;
      try {
        const { stage } = await this.resolveTicketPipelineAndStage(lead);
        stageId = stage.id;
      } catch {
        stageId = undefined;
      }
      await this.request(`/crm/v3/objects/tickets/${encodeURIComponent(existing.id)}`, {
        method: 'PATCH',
        body: {
          properties: {
            subject,
            content,
            hs_ticket_priority: priority,
            ...(stageId ? { hs_pipeline_stage: stageId } : {})
          }
        }
      });
      return {
        id: String(existing.id),
        subject,
        url: `https://app.hubspot.com/contacts/0/record/0-5/${encodeURIComponent(existing.id)}`,
        action: 'updated',
        createdAt: existing.createdAt || null
      };
    }

    const { pipeline, stage } = await this.resolveTicketPipelineAndStage(lead);
    let created;
    try {
      created = await this.request('/crm/v3/objects/tickets', {
        method: 'POST',
        body: {
          properties: {
            subject,
            content,
            hs_pipeline: pipeline.id,
            hs_pipeline_stage: stage.id,
            hs_ticket_priority: priority
          },
          associations: [
            {
              to: { id: String(contactId) },
              types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 16 }]
            }
          ]
        }
      });
    } catch {
      created = await this.request('/crm/v3/objects/tickets', {
        method: 'POST',
        body: {
          properties: {
            subject,
            content,
            hs_pipeline: pipeline.id,
            hs_pipeline_stage: stage.id
          }
        }
      });
      if (created?.id) {
        await this.request(
          `/crm/v4/objects/tickets/${encodeURIComponent(created.id)}/associations/default/contacts/${encodeURIComponent(contactId)}`,
          { method: 'PUT' }
        ).catch(() =>
          this.request(
            `/crm/v3/objects/tickets/${encodeURIComponent(created.id)}/associations/contact/${encodeURIComponent(contactId)}/16`,
            { method: 'PUT' }
          ).catch(() => {})
        );
      }
    }
    if (!created?.id) throw new Error('HubSpot did not return a ticket ID.');
    const ticketId = String(created.id);
    const rawUrl = String(created.url || '');
    const ticketUrl = /^https:\/\/app(?:-[a-z0-9]+)?\.hubspot\.com\//i.test(rawUrl)
      ? rawUrl.replace('/record/0-1/', '/record/0-5/')
      : `https://app.hubspot.com/contacts/0/record/0-5/${encodeURIComponent(ticketId)}`;
    return {
      id: ticketId,
      subject,
      url: ticketUrl,
      action: 'created',
      createdAt: created.createdAt || new Date().toISOString()
    };
  }

  async createLead(lead) {
    const warnings = [];
    let created;
    try {
      created = await this.request('/crm/v3/objects/contacts', {
        method: 'POST',
        body: { properties: { ...this.buildProperties(lead), lifecyclestage: 'lead' } }
      });
    } catch (err) {
      if (err.status === 409) {
        const match = String(err.message || '').match(/Existing ID:\s*(\d+)/i);
        if (match?.[1]) {
          return this.updateLead(match[1], lead);
        }
      }
      if (/PROPERTY_DOESNT_EXIST|does not exist/i.test(String(err.message || ''))) {
        created = await this.request('/crm/v3/objects/contacts', {
          method: 'POST',
          body: { properties: { ...this.buildProperties(lead, { includeCustom: false }), lifecyclestage: 'lead' } }
        });
        warnings.push('Some custom HubSpot contact properties do not exist in your portal and were skipped.');
      } else {
        throw err;
      }
    }
    if (!created?.id) throw new Error('HubSpot did not return a contact ID.');
    const id = String(created.id);
    this._lastTicket = null;
    try {
      this._lastTicket = await this.syncTicketForContact(id, lead);
    } catch (err) {
      warnings.push(`HubSpot contact created, but ticket could not be created: ${err.message}`);
    }
    return {
      id,
      url: this.contactUrl(created, id),
      ticketId: this._lastTicket?.id || null,
      ticketSubject: this._lastTicket?.subject || null,
      ticketUrl: this._lastTicket?.url || null,
      ticketAction: this._lastTicket?.action || null,
      ticketCreatedAt: this._lastTicket?.createdAt || null,
      warnings
    };
  }

  contactUrl(record, id) {
    const url = String(record?.url || '');
    return /^https:\/\/app(?:-[a-z0-9]+)?\.hubspot\.com\//i.test(url) ? url : this.recordUrl('Leads', id);
  }

  async updateLead(id, lead) {
    const warnings = [];
    let updated;
    try {
      updated = await this.request(`/crm/v3/objects/contacts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { properties: this.buildProperties(lead) }
      });
    } catch (err) {
      if (/PROPERTY_DOESNT_EXIST|does not exist/i.test(String(err.message || ''))) {
        updated = await this.request(`/crm/v3/objects/contacts/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { properties: this.buildProperties(lead, { includeCustom: false }) }
        });
        warnings.push('Some custom HubSpot contact properties do not exist in your portal and were skipped.');
      } else {
        throw err;
      }
    }
    this._lastTicket = null;
    try {
      this._lastTicket = await this.syncTicketForContact(id, lead);
    } catch (err) {
      warnings.push(`HubSpot contact updated, but ticket could not be synced: ${err.message}`);
    }
    return {
      id: String(id),
      url: this.contactUrl(updated, id),
      ticketId: this._lastTicket?.id || null,
      ticketSubject: this._lastTicket?.subject || null,
      ticketUrl: this._lastTicket?.url || null,
      ticketAction: this._lastTicket?.action || null,
      ticketCreatedAt: this._lastTicket?.createdAt || null,
      warnings
    };
  }

  async addNote(contactId, body) {
    const ticketId = this._lastTicket?.id || null;
    this._lastTicket = null;
    const noteProperties = {
      hs_timestamp: new Date().toISOString(),
      hs_note_body: String(body || '').slice(0, 65000)
    };
    const associations = [
      {
        to: { id: String(contactId) },
        types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }]
      }
    ];
    if (ticketId) {
      associations.push({
        to: { id: String(ticketId) },
        types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 228 }]
      });
    }
    try {
      await this.request('/crm/v3/objects/notes', {
        method: 'POST',
        body: { properties: noteProperties, associations }
      });
    } catch (err) {
      if (!ticketId) throw err;
      await this.request('/crm/v3/objects/notes', {
        method: 'POST',
        body: { properties: noteProperties, associations: associations.slice(0, 1) }
      });
    }
  }

  async searchRecords(_module, { phone, email, word } = {}) {
    const query = word || phone || email;
    if (!query) return [];
    const res = await this.request('/crm/v3/objects/contacts/search', {
      method: 'POST',
      body: {
        query,
        properties: ['firstname', 'lastname', 'email', 'phone', 'company'],
        limit: 20
      }
    });
    return (res?.results || []).map((r) => ({
      id: String(r.id),
      Full_Name: [r.properties?.firstname, r.properties?.lastname].filter(Boolean).join(' ') || r.properties?.email || `Contact #${r.id}`,
      Phone: r.properties?.phone || null,
      Email: r.properties?.email || null,
      Company: r.properties?.company || null
    }));
  }
}

export class SalesforceAdapter {
  constructor({ instanceUrl, apiToken, fetchImpl = globalThis.fetch }) {
    this.instanceUrl = String(instanceUrl || '').replace(/\/$/, '');
    this.apiToken = apiToken;
    this.fetchImpl = fetchImpl;
  }

  recordUrl(_module, id) {
    return `${this.instanceUrl}/lightning/r/Lead/${encodeURIComponent(id)}/view`;
  }

  async request(path, { method = 'GET', body } = {}) {
    const response = await this.fetchImpl(`${this.instanceUrl}/services/data/v59.0${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return parseResponse(response, 'Salesforce');
  }

  async findDuplicate(_module, { phone, email } = {}) {
    const esc = (v) => String(v).replace(/['\\]/g, '\\$&');
    const clauses = [];
    if (email) clauses.push(`Email = '${esc(email)}'`);
    if (phone) clauses.push(`Phone = '${esc(phone)}'`);
    if (!clauses.length) return null;
    const soql = `SELECT Id, Name FROM Lead WHERE ${clauses.join(' OR ')} LIMIT 1`;
    const res = await this.request(`/query?q=${encodeURIComponent(soql)}`).catch(() => null);
    const match = res?.records?.[0];
    return match ? { id: String(match.Id), data: match } : null;
  }

  buildFields(lead) {
    const { firstName, lastName } = splitName(lead.name || lead.phone);
    const fields = {
      LastName: lastName,
      Company: lead.company || 'WhatsApp Lead',
      LeadSource: lead.source || 'WhatsApp'
    };
    if (firstName) fields.FirstName = firstName;
    if (lead.email) fields.Email = lead.email;
    if (lead.phone) fields.Phone = lead.phone;
    if (lead.city) fields.City = lead.city;
    if (lead.country) fields.Country = lead.country;
    if (lead.description || lead.chatMessages) {
      fields.Description = [lead.description, lead.chatMessages].filter(Boolean).join('\n\n').slice(0, 32000);
    }
    if (lead._customProperties && typeof lead._customProperties === 'object') {
      for (const [key, val] of Object.entries(lead._customProperties)) {
        if (val !== undefined && val !== null && val !== '' && fields[key] === undefined) {
          fields[key] = typeof val === 'string' ? val.slice(0, 32000) : String(val);
        }
      }
    }
    return fields;
  }

  async createLead(lead) {
    const created = await this.request('/sobjects/Lead', {
      method: 'POST',
      body: this.buildFields(lead)
    });
    if (!created?.id) throw new CrmApiError('Salesforce did not return a lead ID.', { status: 502 });
    const id = String(created.id);
    return { id, url: this.recordUrl('Leads', id), warnings: [] };
  }

  async updateLead(id, lead) {
    await this.request(`/sobjects/Lead/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: this.buildFields(lead)
    });
    return { id: String(id), url: this.recordUrl('Leads', id), warnings: [] };
  }

  async addNote(leadId, body, { title } = {}) {
    await this.request('/sobjects/Note', {
      method: 'POST',
      body: {
        ParentId: String(leadId),
        Title: (title || 'WhatsApp conversation sync').slice(0, 80),
        Body: String(body || '').slice(0, 32000)
      }
    });
  }

  async searchRecords(_module, { phone, email, word } = {}) {
    const term = String(word || phone || email || '').trim().replace(/['\\%_]/g, '');
    if (!term) return [];
    const soql = `SELECT Id, Name, Phone, Email, Company FROM Lead WHERE Name LIKE '%${term}%' OR Phone LIKE '%${term}%' OR Email LIKE '%${term}%' LIMIT 20`;
    const res = await this.request(`/query?q=${encodeURIComponent(soql)}`).catch(() => null);
    return (res?.records || []).map((r) => ({
      id: String(r.Id),
      Full_Name: r.Name,
      Phone: r.Phone || null,
      Email: r.Email || null,
      Company: r.Company || null
    }));
  }
}

export class PipedriveAdapter {
  constructor({ apiToken, fetchImpl = globalThis.fetch }) {
    this.apiToken = apiToken;
    this.fetchImpl = fetchImpl;
  }

  recordUrl(_module, id) {
    return `https://app.pipedrive.com/leads/inbox/${encodeURIComponent(id)}`;
  }

  async request(path, { method = 'GET', body } = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const response = await this.fetchImpl(
      `https://api.pipedrive.com/v1${path}${sep}api_token=${encodeURIComponent(this.apiToken)}`,
      {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }
    );
    const payload = await parseResponse(response, 'Pipedrive');
    return payload?.data ?? payload;
  }

  async findDuplicate(_module, { phone, email } = {}) {
    const term = email || phone;
    if (!term) return null;
    const res = await this.request(`/leads/search?term=${encodeURIComponent(term)}&limit=1`).catch(() => null);
    const match = res?.items?.[0]?.item;
    return match ? { id: String(match.id), data: match } : null;
  }

  async createLead(lead) {
    let personId = null;
    const term = lead.email || lead.phone;
    if (term) {
      const existingPerson = await this.request(
        `/persons/search?term=${encodeURIComponent(term)}&limit=1`
      ).catch(() => null);
      personId = existingPerson?.items?.[0]?.item?.id || null;
    }
    if (!personId) {
      const person = await this.request('/persons', {
        method: 'POST',
        body: {
          name: lead.name || lead.phone || 'WhatsApp Lead',
          ...(lead.email ? { email: [lead.email] } : {}),
          ...(lead.phone ? { phone: [lead.phone] } : {})
        }
      });
      personId = person.id;
    }
    const title = `${lead.name || lead.phone || 'WhatsApp Lead'}${lead.company ? ` - ${lead.company}` : ''}`.slice(0, 200);
    const created = await this.request('/leads', {
      method: 'POST',
      body: {
        title,
        person_id: personId
      }
    });
    if (!created?.id) throw new CrmApiError('Pipedrive did not return a lead ID.', { status: 502 });
    const id = String(created.id);
    return { id, url: this.recordUrl('Leads', id), warnings: [] };
  }

  async updateLead(id, lead) {
    const title = `${lead.name || lead.phone || 'WhatsApp Lead'}${lead.company ? ` - ${lead.company}` : ''}`.slice(0, 200);
    await this.request(`/leads/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { title }
    });
    return { id: String(id), url: this.recordUrl('Leads', id), warnings: [] };
  }

  async addNote(leadId, body) {
    const html = String(body || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]).replace(/\n/g, '<br/>');
    await this.request('/notes', {
      method: 'POST',
      body: {
        content: html || 'WhatsApp conversation sync',
        lead_id: String(leadId)
      }
    });
  }

  async searchRecords(_module, { phone, email, word } = {}) {
    const term = word || phone || email;
    if (!term) return [];
    const res = await this.request(`/leads/search?term=${encodeURIComponent(term)}&limit=20`).catch(() => null);
    return (res?.items || []).map(({ item }) => ({
      id: String(item.id),
      Full_Name: item.title,
      Phone: item.person?.phone?.[0] || null,
      Email: item.person?.email?.[0] || null,
      Company: item.organization?.name || null
    }));
  }
}
