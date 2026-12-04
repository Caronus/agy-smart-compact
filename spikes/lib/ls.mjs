/**
 * Minimal Connect HTTP+JSON client for Antigravity's ConversationService.
 * Uses only documented ConversationService endpoints.
 */
export async function call(method, body = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN env vars are required');
  }

  const url = `http://${addr}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ConversationService/${method} failed HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

export async function createConversation({
  title,
  prompt,
  model = 'flash',
  projectId = process.env.ANTIGRAVITY_PROJECT_ID,
  tags = ['agy-spike'],
} = {}) {
  const payload = { model, tags };
  if (projectId) payload.projectId = projectId;
  if (title) payload.title = title;
  if (prompt) {
    payload.prompt = typeof prompt === 'string' ? [{ text: prompt }] : prompt;
  }
  const res = await call('CreateConversation', payload);
  if (!res?.conversation?.id) {
    throw new Error('CreateConversation response missing conversation.id');
  }
  return res.conversation;
}

export async function getConversation(conversationId) {
  const res = await call('GetConversation', { conversationId });
  return res?.conversation ?? (res?.id ? res : null);
}

export async function archiveConversation(conversationId) {
  return call('UpdateConversation', {
    conversationId,
    annotations: { archived: true },
  });
}
