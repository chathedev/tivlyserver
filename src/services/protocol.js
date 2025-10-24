'use strict';

const { extractJsonObject, fetchWithTimeout, isNonEmptyString, normalizeProtocol } = require('../utils');

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'llama-3.1-8b-instant';

const buildPrompt = (transcript, meetingName) => {
  const title = isNonEmptyString(meetingName) ? meetingName.trim() : 'Meeting';
  return [
    'Du är en hjälpsam svensk mötessekreterare. Svara endast med rå JSON, ingen text runtom.',
    'Använd följande nycklar: title (string), summary (string), mainPoints (minst 4 strängar), decisions (minst 2 strängar om möjligt annars tom array), actionItems (array av objekt med description, owner, dueDate).',
    'Sammanfattningen ska vara 4–6 meningar (minst 150 ord) på svenska, med konkreta detaljer från transkriptet.',
    'mainPoints ska vara informativa meningar på svenska som återger viktiga fakta, siffror eller resonemang från transkriptet.',
    'actionItems ska, om detaljer saknas, fylla i owner med "Att tilldela" och dueDate med "Ej angivet".',
    'Om information saknas, använd tomma strängar eller tomma arrayer, men försök alltid använda fakta från transkriptet.',
    `Meeting title: ${title}`,
    'Transkript:',
    `"""${transcript.trim()}"""`,
  ].join('\n');
};

const createProtocolService = ({ apiKey, model = DEFAULT_MODEL }) => {
  if (!isNonEmptyString(apiKey)) {
    throw new Error('Groq API key is required');
  }
  if (!isNonEmptyString(model)) {
    throw new Error('Groq model identifier is required');
  }

  const analyzeTranscript = async ({ transcript, meetingName }) => {
    const requestStartedAt = Date.now();
    console.info('[groq] Analyzing transcript', {
      meetingName,
      transcriptLength: transcript.length,
      model,
    });

    const response = await fetchWithTimeout(GROQ_ENDPOINT, {
      method: 'POST',
      timeout: 25000,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 1400,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are an assistant that generates concise meeting protocols. Always reply with valid JSON that matches the requested schema.',
          },
          { role: 'user', content: buildPrompt(transcript, meetingName || '') },
        ],
      }),
    });

    const elapsed = Date.now() - requestStartedAt;

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      if (response.status === 404 && /not\s+found/i.test(errorText)) {
        console.error('[groq] Model unavailable', { model, status: response.status, elapsed });
        throw new Error(`Groq model "${model}" is not available. Update GROQ_MODEL and retry.`);
      }
      console.error('[groq] API error', { status: response.status, elapsed, message: errorText });
      throw new Error(`Groq API error ${response.status}: ${errorText}`);
    }

    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (!isNonEmptyString(content)) {
      console.error('[groq] Empty response payload', { elapsed });
      throw new Error('Groq API returned an empty response');
    }

    const parsed = extractJsonObject(content);
    if (parsed) {
      const normalized = normalizeProtocol(parsed, meetingName);
      if (!isNonEmptyString(normalized.summary)) {
        normalized.summary = 'Summary pending - no summary provided by model.';
      }
      console.info('[groq] Parsed protocol successfully', {
        meetingName: normalized.title,
        elapsed,
        points: normalized.mainPoints.length,
        decisions: normalized.decisions.length,
        actionItems: normalized.actionItems.length,
      });
      return normalized;
    }

    console.warn('[groq] Unable to parse structured response, returning fallback protocol', {
      elapsed,
      preview: content.slice(0, 200),
    });
    return normalizeProtocol(
      {
        title: isNonEmptyString(meetingName) ? `${meetingName.trim()} Protocol` : 'Meeting Protocol',
        summary: content.trim().slice(0, 2000),
        mainPoints: [],
        decisions: [],
        actionItems: [],
      },
      meetingName,
    );
  };

  return { analyzeTranscript };
};

module.exports = { createProtocolService, GROQ_ENDPOINT, DEFAULT_MODEL };
