import { normalizePhone } from '../../utils/phone.js';

export class CrmApiError extends Error {
  constructor(message, { status = 500, zohoCode = null, payload = null } = {}) {
    super(message);
    this.name = 'CrmApiError';
    this.status = status;
    this.zohoCode = zohoCode;
    this.payload = payload;
  }
}

const MODULE_PATHS = { Leads: 'Leads', Contacts: 'Contacts', Notes: 'Notes' };

function moduleFor(module) {
  if (!MODULE_PATHS[module]) throw new Error(`Unsupported CRM module: ${module}`);
  return MODULE_PATHS[module];
}

function isInvalidData(error) {
  return (
    error instanceof CrmApiError &&
    ['INVALID_DATA', 'MANDATORY_NOT_FOUND', 'INVALID_URL_PATTERN'].includes(error.zohoCode)
  );
}

export class ZohoAdapter {
  constructor({ accessToken, apiDomain, webDomain, fetchImpl = globalThis.fetch, onTokenExpired }) {
    this.accessToken = accessToken;
    this.apiDomain = String(apiDomain || 'https://www.zohoapis.com').replace(/\/$/, '');
    this.webDomain = String(webDomain || 'https://crm.zoho.com').replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    this.onTokenExpired = onTokenExpired;
  }

  recordUrl(module, id) {
    return `${this.webDomain}/crm/tab/${moduleFor(module)}/${encodeURIComponent(id)}`;
  }

  async request(path, { method = 'GET', body, params, retry = true } = {}) {
    const url = new URL(`${this.apiDomain}/crm/v8${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
      }
    }

    const response = await this.fetchImpl(url.toString(), {
      method,
      headers: {
        Authorization: `Zoho-oauthtoken ${this.accessToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });

    if (response.status === 204) return null;

    let payload = null;
    const text = await response.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text.slice(0, 2000) };
      }
    }

    const recordError = payload?.data?.[0];
    const errorCode = payload?.code || recordError?.code;
    const unauthorized = response.status === 401 || errorCode === 'INVALID_TOKEN' || errorCode === 'AUTHENTICATION_FAILURE';

    if (unauthorized && retry && typeof this.onTokenExpired === 'function') {
      this.accessToken = await this.onTokenExpired();
      return this.request(path, { method, body, params, retry: false });
    }

    if (!response.ok || (errorCode && !['SUCCESS', 'DUPLICATE_DATA'].includes(errorCode) && recordError)) {
      const message =
        recordError?.message ||
        payload?.message ||
        `Zoho CRM request failed (HTTP ${response.status})`;
      throw new CrmApiError(message, {
        status: response.status,
        zohoCode: errorCode || null,
        payload
      });
    }

    return payload;
  }

  async searchRecords(module, { phone, email, word } = {}) {
    const moduleName = moduleFor(module);
    const attempts = [];
    if (phone) attempts.push({ path: `/${moduleName}/search`, params: { phone } });
    if (email) attempts.push({ path: `/${moduleName}/search`, params: { email } });
    if (word) attempts.push({ path: `/${moduleName}/search`, params: { word } });

    const results = [];
    const seen = new Set();
    let lastError = null;

    for (const attempt of attempts) {
      try {
        const payload = await this.request(attempt.path, { params: attempt.params });
        for (const record of payload?.data ?? []) {
          if (record?.id && !seen.has(record.id)) {
            seen.add(record.id);
            results.push(record);
          }
        }
      } catch (error) {
        lastError = error;
        // Search rejects some values (too short or invalid); try the next strategy.
        if (!(error instanceof CrmApiError) || ![400, 404].includes(error.status)) {
          throw error;
        }
      }
    }

    if (!results.length && lastError && ![204].includes(lastError.status)) {
      // All strategies failed; surface the last error only if it was not a benign empty result.
      if (lastError.status === 400) return [];
      throw lastError;
    }
    return results;
  }

  async findDuplicate(module, { phone, email } = {}) {
    const candidates = [];
    const seen = new Set();
    const add = (records) => {
      for (const record of records) {
        if (record?.id && !seen.has(record.id)) {
          seen.add(record.id);
          candidates.push(record);
        }
      }
    };
    if (phone) add(await this.searchRecords(module, { phone }));
    if (email) add(await this.searchRecords(module, { email }));

    const normalizedPhone = phone ? normalizePhone(phone)?.normalized : null;
    if (normalizedPhone) {
      const exact = candidates.find((record) => {
        const recordPhone = record.Phone || record.Mobile;
        return recordPhone && normalizePhone(recordPhone)?.normalized === normalizedPhone;
      });
      if (exact) return exact;
    }
    if (email) {
      const exact = candidates.find(
        (record) => record.Email && String(record.Email).toLowerCase() === String(email).toLowerCase()
      );
      if (exact) return exact;
    }
    return candidates[0] ?? null;
  }

  async createLead(payload) {
    try {
      return await this.createRecord('Leads', payload);
    } catch (error) {
      if (!isInvalidData(error)) throw error;
      const core = {
        Last_Name: payload.Last_Name,
        ...(payload.Company ? { Company: payload.Company } : {}),
        ...(payload.Phone ? { Phone: payload.Phone } : {}),
        ...(payload.Email ? { Email: payload.Email } : {}),
        ...(payload.Description ? { Description: payload.Description } : {})
      };
      const result = await this.createRecord('Leads', core);
      return {
        ...result,
        warnings: [
          'Some optional CRM fields were rejected by Zoho (likely picklist/validation rules) and were skipped.'
        ]
      };
    }
  }

  async updateLead(id, payload) {
    try {
      return await this.updateRecord('Leads', id, payload);
    } catch (error) {
      if (!isInvalidData(error)) throw error;
      const core = {
        Last_Name: payload.Last_Name,
        ...(payload.Phone ? { Phone: payload.Phone } : {}),
        ...(payload.Email ? { Email: payload.Email } : {}),
        ...(payload.Description ? { Description: payload.Description } : {})
      };
      const result = await this.updateRecord('Leads', id, core);
      return {
        ...result,
        warnings: [
          'Some optional CRM fields were rejected by Zoho (likely picklist/validation rules) and were skipped.'
        ]
      };
    }
  }

  async createRecord(module, payload) {
    const moduleName = moduleFor(module);
    const response = await this.request(`/${moduleName}`, {
      method: 'POST',
      body: { data: [payload], trigger: [] }
    });
    const record = response?.data?.[0];
    if (!record) throw new CrmApiError('Zoho returned no record data', { payload: response });
    if (record.code !== 'SUCCESS') {
      throw new CrmApiError(record.message || 'Zoho rejected the record', {
        status: 422,
        zohoCode: record.code,
        payload: response
      });
    }
    const id = record.details?.id ? String(record.details.id).trim() : '';
    if (!id) {
      throw new CrmApiError('Zoho did not return a valid record ID', {
        status: 502,
        zohoCode: record.code || 'MISSING_RECORD_ID',
        payload: response
      });
    }
    return {
      id,
      raw: response,
      module,
      url: this.recordUrl(module, id)
    };
  }

  async updateRecord(module, id, payload) {
    const moduleName = moduleFor(module);
    const response = await this.request(`/${moduleName}/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: { data: [payload], trigger: [] }
    });
    const record = response?.data?.[0];
    if (!record) throw new CrmApiError('Zoho returned no record data', { payload: response });
    if (record.code !== 'SUCCESS') {
      throw new CrmApiError(record.message || 'Zoho rejected the update', {
        status: 422,
        zohoCode: record.code,
        payload: response
      });
    }
    return { id: String(id), raw: response, module, url: this.recordUrl(module, id) };
  }

  async addNote(recordId, content, { module = 'Leads', title = 'EasyConnect' } = {}) {
    const response = await this.request('/Notes', {
      method: 'POST',
      body: {
        data: [
          {
            Note_Title: String(title).slice(0, 120),
            Note_Content: String(content).slice(0, 32000),
            Parent_Id: {
              id: String(recordId),
              module: { api_name: moduleFor(module) }
            }
          }
        ]
      }
    });
    const record = response?.data?.[0];
    if (record && record.code !== 'SUCCESS') {
      throw new CrmApiError(record.message || 'Zoho rejected the note', {
        status: 422,
        zohoCode: record.code,
        payload: response
      });
    }
    return { id: record?.details?.id ?? null };
  }

  async getRecord(module, id) {
    const payload = await this.request(`/${moduleFor(module)}/${encodeURIComponent(id)}`);
    return payload?.data?.[0] ?? null;
  }
}
